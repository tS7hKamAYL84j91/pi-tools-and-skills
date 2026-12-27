import { lstat } from "node:fs/promises";
import { type ClientRequest, type IncomingMessage, request } from "node:http";
import { dirname } from "node:path";
import { attachBoundedLineReader, bounded, isCleanAbsolutePath, isPlainObject } from "./primitives.js";
import type { TrustedLocalRingBroker } from "./voice-ring.js";

import type { RefreshProof } from "./voice-refresh.ts";

type Binding = Parameters<TrustedLocalRingBroker["issueTrustedLocalGrant"]>[0];
type Grant = NonNullable<Awaited<ReturnType<TrustedLocalRingBroker["issueTrustedLocalGrant"]>>>;

interface Target {
	readonly sessionId: string;
	readonly sfuUrl: string;
	readonly sfuRoom: string;
	readonly mediaPeer: string;
	readonly leadMemberId: string;
	readonly leadMediaPeer: string;
	readonly socketIdentity: string;
}

const CONTROL_TIMEOUT_MS = 5_000;
const TARGET_TIMEOUT_MS = 20_000;
const MAX_FRAME_BYTES = 16 * 1024;
const MAX_REMEMBERED_IDS = 256;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

declare global {
	var __pi_matrix_owner_lease_ids__: Map<string, { active: boolean; readonly expiresAt: number }> | undefined;
}

function retainIds(path: string, socketIdentity: string, leaseId: string, receipt: Grant["receipt"]): (() => void) | undefined {
	globalThis.__pi_matrix_owner_lease_ids__ ??= new Map();
	const ids = globalThis.__pi_matrix_owner_lease_ids__;
	const now = Date.now();
	for (const [k, entry] of ids) if (!entry.active && now >= entry.expiresAt) ids.delete(k);
	const keys = [path, socketIdentity].flatMap((ep, space) => [
		JSON.stringify([space, ep, "lease", leaseId]), JSON.stringify([space, ep, "session", receipt.sessionId]),
	]);
	if (ids.size + keys.length > MAX_REMEMBERED_IDS || keys.some((k) => ids.has(k))) return;
	const entry = { active: true, expiresAt: receipt.expiresAt };
	for (const k of keys) ids.set(k, entry);
	return () => { entry.active = false; };
}

async function privateSocket(path: string): Promise<string | undefined> {
	const uid = process.getuid?.();
	if (uid === undefined || !isCleanAbsolutePath(path)) return;
	try {
		let dir = dirname(path);
		const parent = await lstat(dir);
		if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) return;
		while (dirname(dir) !== dir) {
			dir = dirname(dir);
			const anc = await lstat(dir);
			if (!anc.isDirectory() || (anc.uid !== 0 && anc.uid !== uid) || ((anc.mode & 0o022) !== 0 && (anc.mode & 0o1000) === 0)) return;
		}
		const sock = await lstat(path);
		if (sock.isSocket() && sock.uid === uid && (sock.mode & 0o777) === 0o600) return `${sock.dev}:${sock.ino}`;
	} catch { /* Establish no trust on stat errors. */ }
}

/** Metadata preflight only: no connection, credentials or lease request. */
export const hasPrivateVoiceLeaseSocket = async (path: string): Promise<boolean> => Boolean(await privateSocket(path));

function checkedBinding(b: Binding): Binding | undefined {
	const exact = {
		roomId: b.roomId, senderMxid: b.senderMxid, ringEventId: b.ringEventId,
		membershipEventId: b.membershipEventId, slotId: b.slotId, mediaPeer: b.mediaPeer,
	};
	return b.slotId === "m.call#ROOM" && Object.values(exact).every((v) => bounded(v, 255)) ? exact : undefined;
}

const isSessionId = (v: unknown): v is string => bounded(v, 128) && v.length >= 16 && ID_RE.test(v);

function parseJsonObject(bytes: Buffer, utf8: TextDecoder): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(utf8.decode(bytes));
		return isPlainObject(parsed) ? parsed : undefined;
	} catch { return undefined; }
}

function parseGrantFrame(value: Record<string, unknown>, binding: Binding, target?: Target, renewable = false) {
	const { leaseId, liveUntil } = value;
	if (value.type !== "grant" || typeof leaseId !== "string" || !ID_RE.test(leaseId)) return;
	const now = Date.now();
	if (liveUntil !== undefined) {
		const maxLeadMs = renewable ? 60_000 : 300_000;
		if (typeof liveUntil !== "number" || !Number.isSafeInteger(liveUntil) || !(now < liveUntil && liveUntil <= now + maxLeadMs)) return;
	} else if (target || renewable) return;

	const r = isPlainObject(value.receipt) ? value.receipt : undefined;
	const j = isPlainObject(value.join) ? value.join : undefined;
	if (!r || !j || r.roomId !== binding.roomId || r.senderMxid !== binding.senderMxid || r.slotId !== binding.slotId
		|| r.ringEventId !== binding.ringEventId || r.membershipEventId !== binding.membershipEventId || r.mediaPeer !== binding.mediaPeer) return;
	const { sessionId, authenticatedDeviceId, sfuRoom, verifiedAt, expiresAt } = r;
	const { url, token } = j;
	if (target && (sessionId !== target.sessionId || sfuRoom !== target.sfuRoom || url !== target.sfuUrl || binding.mediaPeer !== target.mediaPeer)) return;
	if (!isSessionId(sessionId) || !bounded(authenticatedDeviceId, 255) || !bounded(sfuRoom, 255)
		|| typeof verifiedAt !== "number" || !Number.isSafeInteger(verifiedAt)
		|| typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)
		|| verifiedAt > now || now >= expiresAt || expiresAt - verifiedAt > 30_000) return;
	if (j.policy !== "trusted-local-sfu" || j.peer !== binding.mediaPeer || j.sfuRoom !== sfuRoom || "mediaKeys" in j
		|| !bounded(url, 2048) || !bounded(token, 8192)) return;

	return {
		leaseId,
		receipt: { ...binding, sessionId, authenticatedDeviceId, sfuRoom, verifiedAt, expiresAt },
		join: { url, token, peer: binding.mediaPeer, sfuRoom, policy: "trusted-local-sfu" as const },
		liveUntil,
	};
}

function parseTargetFrame(value: Record<string, unknown>, binding: Binding): Omit<Target, "socketIdentity"> | undefined {
	if (value.type !== "target") return;
	const { sessionId, sfuUrl, sfuRoom, mediaPeer, leadMemberId, leadMediaPeer } = value;
	if (!isSessionId(sessionId) || !bounded(sfuUrl, 2048) || !bounded(sfuRoom, 255)
		|| !bounded(leadMemberId, 255) || !bounded(leadMediaPeer, 255) || mediaPeer !== binding.mediaPeer) return;
	return { sessionId, sfuUrl, sfuRoom, mediaPeer, leadMemberId, leadMediaPeer };
}

function openUnixPost(
	socketPath: string, path: string, body: string, timeoutMs: number, signal: AbortSignal,
	onResponse: (res: IncomingMessage) => void, onAbort: () => void,
): { clearTimer(): void; destroy(): void } {
	let req: ClientRequest | undefined;
	let timer: NodeJS.Timeout | undefined;
	const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
	try {
		req = request({
			socketPath, path, method: "POST", agent: false, maxHeaderSize: 4096,
			headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
		}, onResponse);
		timer = setTimeout(onAbort, timeoutMs).unref();
		req.on("error", onAbort);
		signal.addEventListener("abort", onAbort, { once: true });
		req.end(body);
	} catch { onAbort(); }
	return { clearTimer: () => clearTimeout(timer), destroy: () => { cleanup(); req?.destroy(); } };
}

async function leaveLease(socketPath: string, socketIdentity: string, id: string): Promise<void> {
	if (await privateSocket(socketPath) !== socketIdentity) throw new Error("Local voice lease teardown was not acknowledged");
	await new Promise<void>((resolve, reject) => {
		let timer: NodeJS.Timeout;
		const fail = () => { clearTimeout(timer); req.destroy(); reject(new Error("Local voice lease teardown was not acknowledged")); };
		const req = request({ socketPath, path: `/leases/${id}`, method: "DELETE", agent: false }, (res) => {
			if (res.statusCode !== 204) return fail();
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

/** @public Owner preflight only: POST /target on a private same-UID Unix socket. */
export async function getUnixTrustedLocalTarget(socketPath: string, binding: Binding, signal: AbortSignal): Promise<Target | undefined> {
	if (signal.aborted) return;
	const socketIdentity = await privateSocket(socketPath);
	const requestBinding = socketIdentity && !signal.aborted ? checkedBinding(binding) : undefined;
	if (!socketIdentity || !requestBinding) return;

	return new Promise<Target | undefined>((resolve) => {
		let closed = false;
		let partial: Buffer = Buffer.alloc(0);
		let handle: ReturnType<typeof openUnixPost> | undefined;
		const utf8 = new TextDecoder("utf-8", { fatal: true });
		const done = (target?: Target) => {
			if (closed) return;
			closed = true;
			partial = Buffer.alloc(0);
			handle?.destroy();
			resolve(target);
		};
		handle = openUnixPost(socketPath, "/target", JSON.stringify(requestBinding), TARGET_TIMEOUT_MS, signal, (res) => {
			if (closed) { res.destroy(); return; }
			if (res.statusCode !== 200 || res.headers["content-type"]?.split(";")[0] !== "application/json") return done();
			res.on("error", () => done());
			res.on("close", () => done());
			res.on("data", (chunk: Buffer) => {
				if (closed) return;
				if (partial.length + chunk.length > MAX_FRAME_BYTES) return done();
				partial = Buffer.concat([partial, chunk]);
			});
			res.on("end", () => {
				if (closed) return;
				const value = parseJsonObject(partial, utf8);
				const next = value && parseTargetFrame(value, requestBinding);
				done(next ? { ...next, socketIdentity } : undefined);
			});
		}, () => done());
	});
}

/** @public Private same-UID Unix lease broker: streams one NDJSON grant then revocation. */
export function createUnixTrustedLocalBroker(socketPath: string, preassigned?: Target, renewable = false, refresh = false, readyAllowance = false): TrustedLocalRingBroker {
	if (readyAllowance && (!renewable || !refresh)) throw new Error("Ready allowance requires authenticated renewal and refresh");
	const target = preassigned && { ...preassigned };
	let occupied = false;
	return {
		async issueTrustedLocalGrant(binding, signal) {
			if (signal.aborted || occupied) return;
			const socketIdentity = await privateSocket(socketPath);
			if (!socketIdentity || signal.aborted || occupied) return;
			if (target && (socketIdentity !== target.socketIdentity || binding.mediaPeer !== target.mediaPeer)) return;
			const requestBinding = checkedBinding(binding);
			if (!requestBinding) return;
			occupied = true;

			return new Promise<Grant | undefined>((resolve, reject) => {
				let frame: ReturnType<typeof parseGrantFrame>;
				let closed = false;
				let closeReader = () => {};
				let handle: ReturnType<typeof openUnixPost> | undefined;
				const revoked = new AbortController();
				const utf8 = new TextDecoder("utf-8", { fatal: true });
				let refreshSeq = 0;
				let attest: ((proof: RefreshProof) => void) | undefined;
				let readyCap: number | undefined;
				let renewal: { expectedSequence: number; cap: number; liveUntil: number } | undefined;
				const stop = (reason: "disconnected" | "revoked" | "invalid-control" = "disconnected") => {
					if (closed) return;
					closed = true;
					closeReader();
					revoked.abort(reason);
					handle?.destroy();
					if (!frame) reject(new Error("Local voice broker did not confirm denial or teardown"));
				};
				const receive = (line: Buffer) => {
					const value = parseJsonObject(line, utf8);
					if (!value) return stop();
					if (frame) {
						if (readyCap !== undefined && Date.now() >= readyCap) return stop("invalid-control");
						if (value.type === "revoke" && value.leaseId === frame.leaseId && value.sessionId === frame.receipt.sessionId) return stop("revoked");
						if (attest && renewal && value.type === "refresh" && Object.keys(value).length === 9) {
							const { role, previousEventId, eventId, createdTs, expiresAt } = value;
							if (value.leaseId !== frame.leaseId || value.sessionId !== frame.receipt.sessionId || value.sequence !== ++refreshSeq ||
								Date.now() >= renewal.liveUntil || (role !== "caller" && role !== "lead") ||
								typeof previousEventId !== "string" || !previousEventId || previousEventId.length > 255 ||
								typeof eventId !== "string" || !eventId || eventId.length > 255 || eventId === previousEventId ||
								typeof createdTs !== "number" || !Number.isSafeInteger(createdTs) || createdTs > Date.now() ||
								typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return stop("invalid-control");
							attest({ role, previousEventId, eventId, createdTs, expiresAt });
							return;
						}
						if (renewal && value.type === "renew" && Object.keys(value).length === 5) {
							const until = value.liveUntil;
							if (value.leaseId === frame.leaseId && value.sessionId === frame.receipt.sessionId
								&& typeof until === "number" && Number.isSafeInteger(until)
								&& Number.isInteger(value.sequence) && value.sequence === renewal.expectedSequence
								&& Date.now() < renewal.liveUntil && until > renewal.liveUntil
								&& until <= Date.now() + 60_000 && until <= renewal.cap) {
								renewal.expectedSequence += 1;
								renewal.liveUntil = until;
								return;
							}
						}
						return stop("invalid-control");
					}
					const next = parseGrantFrame(value, requestBinding, target, renewable);
					const releaseIds = next && retainIds(socketPath, socketIdentity, next.leaseId, next.receipt);
					if (!next || !releaseIds) return stop();
					frame = next;
					if (renewable && frame.liveUntil !== undefined) {
						renewal = { expectedSequence: 1, cap: frame.receipt.verifiedAt + (readyAllowance ? 630_000 : 600_000), liveUntil: frame.liveUntil };
					}
					handle?.clearTimer();
					let leaving: Promise<void> | undefined;
					resolve({
						receipt: next.receipt, join: next.join, revoked: revoked.signal,
						liveUntil: next.liveUntil,
						...(renewal ? { currentDeadline: () => Math.min(renewal!.liveUntil, readyCap ?? (readyAllowance ? next.receipt.verifiedAt + 30_000 : renewal!.cap)) } : {}),
						...(readyAllowance ? { mediaReady() {
							const now = Date.now();
							if (!renewal || closed || readyCap !== undefined || now < next.receipt.verifiedAt ||
								now > next.receipt.verifiedAt + 30_000 || now >= renewal.liveUntil) return false;
							readyCap = now + 600_000;
							return true;
						} } : {}),
						...(renewal && refresh ? { onRefresh(fn: (proof: RefreshProof) => void) { attest = fn; } } : {}),
						leave() {
							stop();
							leaving ??= leaveLease(socketPath, socketIdentity, next.leaseId).then(() => { releaseIds(); occupied = false; });
							return leaving;
						},
					});
				};
				handle = openUnixPost(socketPath, "/leases", JSON.stringify(requestBinding), CONTROL_TIMEOUT_MS, signal, (res) => {
					if (closed) { res.destroy(); return; }
					if (res.statusCode === 403) { occupied = false; resolve(undefined); stop(); return; }
					if (res.statusCode !== 200 || res.headers["content-type"]?.split(";")[0] !== "application/x-ndjson") return stop();
					res.on("error", () => stop());
					res.on("close", () => stop());
					res.on("end", () => stop());
					closeReader = attachBoundedLineReader(res, MAX_FRAME_BYTES, receive, () => stop());
				}, () => stop());
			});
		},
	};
}
