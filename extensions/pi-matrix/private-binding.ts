import type { MatrixConfig } from "./types.js";
import { isMxid, isPlainObject, parseStrictHttpsOrigin } from "./primitives.js";

function requireVerified(ok: unknown): asserts ok {
	if (!ok) throw new Error("Matrix private binding not verified");
}

function asObject(value: unknown): Record<string, unknown> {
	requireVerified(isPlainObject(value));
	return value;
}

export async function readResponse(response: Response): Promise<unknown> {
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
	} finally {
		await reader.cancel();
		reader.releaseLock();
	}
}

export function verifyRoomState(state: unknown, userId: string, recipient: string, members = [userId, recipient]) {
	requireVerified(Array.isArray(state));
	let inviteOnly = false;
	const joined = new Set<string>();
	for (const entry of state) {
		const { type, state_key, content } = asObject(entry);
		if (type === "m.room.join_rules" && state_key === "") inviteOnly = asObject(content).join_rule === "invite";
		if (type === "m.room.history_visibility") {
			requireVerified(["joined", "invited", "shared"].includes(String(asObject(content).history_visibility)));
		}
		// Raw media must never be published to an encrypted room.
		requireVerified(type !== "m.room.encryption");
		if (type === "m.room.member") {
			const { membership } = asObject(content);
			if (membership === "join") { requireVerified(typeof state_key === "string"); joined.add(state_key); }
			requireVerified(membership !== "invite");
		}
	}
	requireVerified(inviteOnly && joined.size === members.length && members.every(id => joined.has(id)) && joined.has(userId) && joined.has(recipient));
}

const header = "X-CoAS-Matrix-Backend";
export function privatePin(raw: unknown, homeserver: string, userId: string, roomId: string | undefined, trusted: string[], sharedRoomId?: string) {
	requireVerified(isPlainObject(raw) && typeof raw.backend === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(raw.backend));
	requireVerified(typeof raw.deviceId === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(raw.deviceId));
	requireVerified(parseStrictHttpsOrigin(homeserver)?.origin === homeserver && roomId && /^![^\s/?#]{1,255}$/.test(roomId));
	requireVerified(isMxid(userId) && trusted.length === 1 && isMxid(trusted[0]) && trusted[0] !== userId);
	const { backend, deviceId, sharedMembers } = raw;
	if (!sharedRoomId) {
		requireVerified(sharedMembers === undefined);
		return { backend, deviceId };
	}
	requireVerified(sharedRoomId !== roomId && /^![^\s/?#]{1,255}$/.test(sharedRoomId));
	requireVerified(Array.isArray(sharedMembers) && sharedMembers.length >= 3 && sharedMembers.every(isMxid)
		&& new Set(sharedMembers).size === sharedMembers.length && sharedMembers.includes(userId) && sharedMembers.includes(trusted[0]));
	return { backend, deviceId, sharedMembers };
}

export function pinnedFetch(config: MatrixConfig, url: string | URL | Request, init?: RequestInit) {
	const pin = config.privateBinding;
	if (!pin) return fetch(url, init);
	const target = new URL(url instanceof Request ? url.url : String(url));
	requireVerified(target.origin === config.homeserver && target.pathname.startsWith("/_matrix/") && !target.searchParams.has("access_token"));
	const headers = new Headers(init?.headers ?? (url instanceof Request ? url.headers : undefined));
	headers.set(header, pin.backend);
	return fetch(url, { ...init, headers, redirect: "error", credentials: "omit" });
}

export async function verifyBoundRoom(config: MatrixConfig, roomId: string) {
	const members = roomId === config.sharedRoomId ? config.privateBinding?.sharedMembers : undefined;
	requireVerified(roomId === config.roomId || members);
	const response = await pinnedFetch(config, config.homeserver + "/_matrix/client/v3/rooms/" + encodeURIComponent(roomId) + "/state", {
		headers: { Authorization: "Bearer " + config.accessToken }, signal: AbortSignal.timeout(10000), cache: "no-store",
	});
	const state = await readResponse(response);
	verifyRoomState(state, config.userId, config.trustedSenders[0]!, members);
	return state;
}

export async function verifyBackend(origin: string, backend: string) {
	// The trusted edge must also enforce the pin on each request, including during rollback.
	const res = await fetch(origin + "/_matrix/client/versions", {
		credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000),
	});
	await res.body?.cancel();
	requireVerified(res.status === 200 && !res.redirected && res.headers.get(header) === backend);
}
