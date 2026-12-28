/** Fixed private-room Matrix outbound attachment upload and send. */

import { pinnedFetch, readResponse, verifyRoomState } from "./private-binding.js";
import { randomUUID } from "node:crypto";
import { readMatrixOutbox } from "./outbound-outbox.js";
import { isPlainObject, parseStrictHttpsOrigin } from "./primitives.js";
import type { MatrixConfig } from "./types.js";

function requireVerified(ok: unknown): asserts ok {
	if (!ok) throw new Error("Outbound Matrix attachment not verified");
}

function asObject(value: unknown): Record<string, unknown> {
	requireVerified(isPlainObject(value));
	return value;
}

/** Fixed private route only; deliberately does not inherit the text reply cursor. */
export async function sendMatrixAttachment(config: MatrixConfig, message: string, filename: string, lifetime: AbortSignal) {
	const { outbox: policy, roomId, sharedRoomId, homeserver, userId, accessToken } = config;
	requireVerified(
		policy
		&& typeof roomId === "string"
		&& /^![^\s/]{1,255}$/.test(roomId)
		&& roomId !== sharedRoomId
		&& policy.recipient !== userId
		&& !config.allowAnySender
		&& config.trustedSenders.includes(policy.recipient)
		&& message.length <= 4000,
	);
	const base = parseStrictHttpsOrigin(homeserver);
	requireVerified(base && base.pathname === "/");
	const signal = AbortSignal.any([lifetime, AbortSignal.timeout(20_000)]);
	const call = (path: string, method = "GET", body?: BodyInit, mime?: string) => {
		signal.throwIfAborted();
		return pinnedFetch(config, `${base.origin}${path}`, {
			method,
			signal,
			body,
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: `Bearer ${accessToken}`, ...(mime ? { "Content-Type": mime } : {}) },
		}).then(readResponse);
	};

	const room = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}`;
	const verifyRoom = async () => {
		const state = await call(`${room}/state`);
		verifyRoomState(state, userId, policy.recipient);
	};

	signal.throwIfAborted();
	const { bytes, mime, msgtype } = await readMatrixOutbox(policy.directory, filename);
	const who = asObject(await call("/_matrix/client/v3/account/whoami"));
	requireVerified(who.user_id === userId && (!config.privateBinding ||
		(who.device_id === config.privateBinding.deviceId && !who.is_guest)));
	await verifyRoom();
	const { content_uri } = asObject(
		await call(`/_matrix/media/v3/upload?filename=${encodeURIComponent(filename)}`, "POST", new Uint8Array(bytes), mime),
	);
	const prefix = `mxc://${userId.slice(userId.indexOf(":") + 1)}/`;
	requireVerified(
		typeof content_uri === "string"
		&& content_uri.startsWith(prefix)
		&& /^[A-Za-z0-9_-]{1,255}$/.test(content_uri.slice(prefix.length)),
	);
	// Re-verify room state after upload to narrow the async gap before send.
	await verifyRoom();
	const { event_id } = asObject(await call(`${room}/send/m.room.message/${randomUUID()}`, "PUT", JSON.stringify({
		msgtype,
		body: message || filename,
		filename,
		url: content_uri,
		info: { size: bytes.length, mimetype: mime },
	}), "application/json"));
	requireVerified(typeof event_id === "string" && /^\$[^\s]{1,512}$/.test(event_id));
	return { eventId: event_id };
}
