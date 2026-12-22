import { randomUUID } from "node:crypto";
import { readMatrixOutbox } from "./outbound-outbox.js";
import type { MatrixConfig } from "./types.js";

function requireVerified(ok: unknown): asserts ok {
	if (!ok) throw new Error("Outbound Matrix attachment not verified");
}

function object(value: unknown): Record<string, unknown> {
	requireVerified(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

async function readResponse(response: Response): Promise<unknown> {
	if (!response.ok || response.redirected || !response.body) {
		await response.body?.cancel();
		throw new Error("Outbound Matrix request not confirmed");
	}
	const reader = response.body.getReader();
	let size = 0;
	const parts: Uint8Array[] = [];
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			size += value.length;
			requireVerified(size <= 64 * 1024);
			parts.push(value);
		}
		return JSON.parse(Buffer.concat(parts).toString("utf8"));
	} finally { await reader.cancel(); reader.releaseLock(); }
}

/** Fixed private route only. This deliberately does not inherit the text reply cursor. */
export async function sendMatrixAttachment(config: MatrixConfig, message: string, filename: string, lifetime: AbortSignal) {
	const { outbox: policy, roomId, sharedRoomId, homeserver, userId, accessToken } = config;
	requireVerified(policy && typeof roomId === "string" && /^![^\s/]{1,255}$/.test(roomId) && roomId !== sharedRoomId &&
		policy.recipient !== userId && !config.allowAnySender && config.trustedSenders.includes(policy.recipient) &&
		message.length <= 4000);
	const base = new URL(homeserver);
	requireVerified(base.protocol === "https:" && !base.username && !base.password && base.pathname === "/" && !base.search && !base.hash);
	const signal = AbortSignal.any([lifetime, AbortSignal.timeout(20000)]);
	const call = (path: string, method = "GET", body?: BodyInit, mime?: string) => {
		signal.throwIfAborted();
		return fetch(`${base.origin}${path}`, { method, signal, body, redirect: "error", credentials: "omit",
			headers: { Authorization: `Bearer ${accessToken}`, ...(mime ? { "Content-Type": mime } : {}) } }).then(readResponse);
	};
	const room = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}`;
	const verifyRoom = async () => {
		const state = await call(`${room}/state`);
		requireVerified(Array.isArray(state));
		let inviteOnly = false;
		const joined = new Set<string>();
		for (const entry of state) {
			const { type, state_key, content } = object(entry);
			if (type === "m.room.join_rules" && state_key === "") inviteOnly = object(content).join_rule === "invite";
			if (type === "m.room.history_visibility") requireVerified(["joined", "invited", "shared"].includes(String(object(content).history_visibility)));
			// Raw media must never be published to an encrypted room.
			requireVerified(type !== "m.room.encryption");
			if (type === "m.room.member") {
				const { membership } = object(content);
				if (membership === "join") { requireVerified(typeof state_key === "string"); joined.add(state_key); }
				requireVerified(membership !== "invite");
			}
		}
		requireVerified(inviteOnly && joined.size === 2 && joined.has(userId) && joined.has(policy.recipient));
	};

	// Verify the same opened bytes that will be uploaded; no reading arbitrary paths.
	signal.throwIfAborted();
	const { bytes, mime, msgtype } = await readMatrixOutbox(policy.directory, filename);
	requireVerified(object(await call("/_matrix/client/v3/account/whoami")).user_id === userId);
	await verifyRoom();
	const { content_uri } = object(await call(`/_matrix/media/v3/upload?filename=${encodeURIComponent(filename)}`, "POST", new Uint8Array(bytes), mime));
	const prefix = `mxc://${userId.slice(userId.indexOf(":") + 1)}/`;
	requireVerified(typeof content_uri === "string" && content_uri.startsWith(prefix) && /^[A-Za-z0-9_-]{1,255}$/.test(content_uri.slice(prefix.length)));
	// Close the async upload gap as far as Matrix permits; this is not atomic with send.
	await verifyRoom();
	const { event_id } = object(await call(`${room}/send/m.room.message/${randomUUID()}`, "PUT", JSON.stringify({
		msgtype, body: message || filename, filename, url: content_uri, info: { size: bytes.length, mimetype: mime },
	}), "application/json"));
	requireVerified(typeof event_id === "string" && /^\$[^\s]{1,512}$/.test(event_id));
	return { eventId: event_id };
}
