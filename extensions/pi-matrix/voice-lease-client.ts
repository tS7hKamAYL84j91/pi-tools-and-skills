import { lstat } from "node:fs/promises";
import { request, type ClientRequest } from "node:http";
import { dirname, isAbsolute, normalize } from "node:path";
import type { TrustedLocalRingBroker } from "./voice-ring.js";

type Binding = Parameters<TrustedLocalRingBroker["issueTrustedLocalGrant"]>[0];
type Grant = NonNullable<Awaited<ReturnType<TrustedLocalRingBroker["issueTrustedLocalGrant"]>>>;

const CONTROL_TIMEOUT_MS = 5_000;
const MAX_FRAME_BYTES = 16 * 1024;
const MAX_REMEMBERED_IDS = 256;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

declare global {
	// Re-registration must not accept an ID another client on this socket still owns.
	var __pi_matrix_owner_lease_ids__: Map<string, { active: boolean; readonly expiresAt: number }> | undefined;
}

function retainIds(path: string, socketIdentity: string, leaseId: string, receipt: Grant["receipt"]): (() => void) | undefined {
	globalThis.__pi_matrix_owner_lease_ids__ ??= new Map();
	const ids = globalThis.__pi_matrix_owner_lease_ids__;
	const now = Date.now();
	for (const [key, entry] of ids) if (!entry.active && now >= entry.expiresAt) ids.delete(key);
	const keys = [path, socketIdentity].flatMap((endpoint, keySpace) => [
		JSON.stringify([keySpace, endpoint, "lease", leaseId]), JSON.stringify([keySpace, endpoint, "session", receipt.sessionId]),
	]);
	if (ids.size + keys.length > MAX_REMEMBERED_IDS || keys.some((key) => ids.has(key))) return;
	const entry = { active: true, expiresAt: receipt.expiresAt };
	for (const key of keys) ids.set(key, entry);
	return () => { entry.active = false; };
}

async function privateSocket(path: string): Promise<string | undefined> {
	const uid = process.getuid?.();
	if (uid === undefined || !isAbsolute(path) || normalize(path) !== path || path.includes("\0")) return;
	try {
		let dir = dirname(path);
		const parent = await lstat(dir);
		if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) return;
		while (dirname(dir) !== dir) {
			dir = dirname(dir);
			const ancestor = await lstat(dir);
			// Allow an owner-controlled sticky ancestor (e.g. /tmp), never a symlink.
			if (!ancestor.isDirectory() || (ancestor.uid !== 0 && ancestor.uid !== uid) ||
				((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)) return;
		}
		const socket = await lstat(path);
		if (socket.isSocket() && socket.uid === uid && (socket.mode & 0o777) === 0o600) return `${socket.dev}:${socket.ino}`;
	} catch { /* Endpoint unknown. Establish no trust. */ }
}

/** Metadata preflight only: no connection, credentials or lease request. */
export async function hasPrivateVoiceLeaseSocket(path: string): Promise<boolean> {
	return Boolean(await privateSocket(path));
}

function object(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function bounded(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length <= max && Boolean(value.trim());
}

function grantFrame(value: Record<string, unknown>, binding: Binding): { leaseId: string; receipt: Grant["receipt"]; join: Grant["join"] } | undefined {
	const { leaseId } = value;
	if (value.type !== "grant" || typeof leaseId !== "string" || !ID.test(leaseId)) return;
	const r = object(value.receipt);
	const j = object(value.join);
	if (!r || !j || r.roomId !== binding.roomId || r.senderMxid !== binding.senderMxid || r.slotId !== binding.slotId ||
		r.ringEventId !== binding.ringEventId || r.membershipEventId !== binding.membershipEventId || r.mediaPeer !== binding.mediaPeer) return;
	const { sessionId, authenticatedDeviceId, sfuRoom, verifiedAt, expiresAt } = r;
	const { url, token } = j;
	const now = Date.now();
	if (!bounded(sessionId, 128) || sessionId.length < 16 || !ID.test(sessionId) || !bounded(authenticatedDeviceId, 255) || !bounded(sfuRoom, 255) ||
		typeof verifiedAt !== "number" || !Number.isSafeInteger(verifiedAt) || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) ||
		verifiedAt > now || now >= expiresAt || expiresAt - verifiedAt > 30_000) return;
	if (j.policy !== "trusted-local-sfu" || j.peer !== binding.mediaPeer || j.sfuRoom !== sfuRoom || "mediaKeys" in j ||
		!bounded(url, 2048) || !bounded(token, 8192)) return;
	return { leaseId, receipt: { ...binding, sessionId, authenticatedDeviceId, sfuRoom, verifiedAt, expiresAt },
		join: { url, token, peer: binding.mediaPeer, sfuRoom, policy: "trusted-local-sfu" } };
}

async function leaveLease(socketPath: string, socketIdentity: string, id: string): Promise<void> {
	if (await privateSocket(socketPath) !== socketIdentity) throw new Error("Local voice lease teardown was not acknowledged");
	await new Promise<void>((resolve, reject) => {
		let timer: NodeJS.Timeout;
		const fail = () => {
			clearTimeout(timer);
			req.destroy();
			reject(new Error("Local voice lease teardown was not acknowledged"));
		};
		const req = request({ socketPath, path: `/leases/${id}`, method: "DELETE", agent: false }, (res) => {
			if (res.statusCode !== 204) { fail(); return; }
			res.on("error", fail);
			res.on("close", () => { if (!res.complete) fail(); });
			res.on("end", () => { clearTimeout(timer); resolve(); });
			res.resume();
		});
		timer = setTimeout(fail, CONTROL_TIMEOUT_MS).unref();
		req.on("error", fail);
		req.end();
	});
}

/**
 * @public
 * Trusted launcher only: private same-UID lease broker. Close/error is revoke,
 * never teardown evidence. A 403 means no seat; only a 204 after owned leave
 * (or authority-confirmed terminal expiry) releases an acquired seat.
 */
export function createUnixTrustedLocalBroker(socketPath: string): TrustedLocalRingBroker {
	let occupied = false;
	return {
		async issueTrustedLocalGrant(binding, signal) {
			if (signal.aborted || occupied) return;
			const socketIdentity = await privateSocket(socketPath);
			if (!socketIdentity || signal.aborted || occupied) return;
			const requestBinding: Binding = { roomId: binding.roomId, senderMxid: binding.senderMxid,
				ringEventId: binding.ringEventId, membershipEventId: binding.membershipEventId, slotId: binding.slotId, mediaPeer: binding.mediaPeer };
			if (requestBinding.slotId !== "m.call#ROOM" || !Object.values(requestBinding).every((item) => bounded(item, 255))) return;
			occupied = true;
			const body = JSON.stringify(requestBinding);
			return await new Promise<Grant | undefined>((resolve, reject) => {
				let req: ClientRequest;
				let frame: ReturnType<typeof grantFrame>;
				let closed = false;
				let timer: NodeJS.Timeout;
				let partial: Buffer = Buffer.alloc(0);
				const revoked = new AbortController();
				const utf8 = new TextDecoder("utf-8", { fatal: true });
				const stop = (reason: "disconnected" | "revoked" | "invalid-control" = "disconnected") => {
					if (closed) return;
					closed = true;
					clearTimeout(timer);
					signal.removeEventListener("abort", disconnect);
					partial = Buffer.alloc(0);
					revoked.abort(reason);
					req?.destroy();
					if (!frame) reject(new Error("Local voice broker did not confirm denial or teardown"));
				};
				const disconnect = () => stop();
				const receive = (line: Buffer) => {
					let value: Record<string, unknown> | undefined;
					try { value = object(JSON.parse(utf8.decode(line))); } catch { /* no raw input in errors */ }
					if (!value) return stop();
					if (frame) {
						// Even an invalid frame closes only this stream; never act on its claimed ID.
						return stop(value.type === "revoke" && value.leaseId === frame.leaseId && value.sessionId === frame.receipt.sessionId ? "revoked" : "invalid-control");
					}
					const next = grantFrame(value, requestBinding);
					if (!next) return stop();
					const releaseIds = retainIds(socketPath, socketIdentity, next.leaseId, next.receipt);
					if (!releaseIds) return stop();
					frame = next;
					clearTimeout(timer);
					let leaving: Promise<void> | undefined;
					resolve({ receipt: next.receipt, join: next.join, revoked: revoked.signal, leave() {
						stop();
						leaving ??= leaveLease(socketPath, socketIdentity, next.leaseId).then(() => { releaseIds(); occupied = false; });
						return leaving;
					} });
				};
				try {
					req = request({ socketPath, path: "/leases", method: "POST", agent: false, maxHeaderSize: 4096,
						headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
					}, (res) => {
						if (closed) { res.destroy(); return; }
						if (res.statusCode === 403) { occupied = false; resolve(undefined); stop(); return; }
						if (res.statusCode !== 200 || res.headers["content-type"]?.split(";")[0] !== "application/x-ndjson") return stop();
						res.on("error", disconnect);
						res.on("close", disconnect);
						res.on("end", disconnect);
						res.on("data", (chunk: Buffer) => {
							for (let offset = 0; !closed && offset < chunk.length;) {
								const newline = chunk.indexOf(10, offset);
								const end = newline < 0 ? chunk.length : newline;
								if (partial.length + end - offset > MAX_FRAME_BYTES) return stop();
								const bytes = chunk.subarray(offset, end);
								const data = partial.length ? Buffer.concat([partial, bytes]) : bytes;
								if (newline < 0) { partial = data; return; }
								partial = Buffer.alloc(0);
								receive(data);
								offset = newline + 1;
							}
						});
					});
					timer = setTimeout(disconnect, CONTROL_TIMEOUT_MS).unref();
					req.on("error", disconnect);
					signal.addEventListener("abort", disconnect, { once: true });
					req.end(body);
				} catch { stop(); }
			});
		},
	};
}
