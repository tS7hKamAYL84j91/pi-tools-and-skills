/** Opt-in browser-only, one dedicated verified room. Never installed by the ordinary Matrix adapter. */
import { createClient, EventType, SyncState, type MatrixClient } from "matrix-js-sdk";
import type { RoomMessageEventContent } from "matrix-js-sdk/lib/@types/events.js";
import { EventShieldColour } from "matrix-js-sdk/lib/crypto-api/index.js";
import { decryptMedia, encryptMedia, type EncryptedMedia } from "./encrypted-media.ts";

export interface DevicePin { userId: string; deviceId: string; ed25519: string; curve25519: string }
type Login = Pick<DevicePin, "userId" | "deviceId"> & { accessToken: string; storageKey: Uint8Array };
const megolm = "m.megolm.v1.aes-sha2";
function requireThat(condition: unknown): asserts condition { if (!condition) throw Error("Encrypted Matrix gate refused"); }

export async function identityPin(id: DevicePin) {
	const encoded = new TextEncoder().encode(JSON.stringify([id.userId, id.deviceId, id.ed25519, id.curve25519]));
	const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
	return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, "0")).join("");
}

const opened = new WeakMap<MatrixClient, { roomId: string; identity: DevicePin; guard?: () => Promise<void> }>();
export class UnverifiedPeer extends Error {}

export async function openEncryptedDevice(options: {
	enabled: true; baseUrl: string; roomId: string; login: Login; storagePrefix: string;
} & ({ enroll: true } | { enroll: false; expected: string })) {
	const { baseUrl, roomId, storagePrefix, login: { userId, deviceId, accessToken, storageKey } } = options;
	requireThat(options.enabled === true && typeof indexedDB !== "undefined" && !!storagePrefix && storageKey.length === 32);
	requireThat(new URL(baseUrl).origin === baseUrl && baseUrl.startsWith("https://") && roomId.startsWith("!") && userId && deviceId && accessToken);
	const client: MatrixClient = createClient({ baseUrl, userId, deviceId, accessToken, fetchFn: async (url, init) => {
		const target = new URL(url instanceof Request ? url.url : String(url));
		requireThat(target.origin === baseUrl && target.pathname.startsWith("/_matrix/"));
		if (target.pathname.includes("/send/")) {
			const prefix = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.encrypted/`;
			requireThat(target.pathname.startsWith(prefix) && typeof init?.body === "string");
			const wire = JSON.parse(init.body);
			requireThat(wire.algorithm === megolm && typeof wire.ciphertext === "string" && wire.ciphertext && !("body" in wire) && !("file" in wire));
			// SDK encryption and retry can outlive the first admission check.
			const guard = opened.get(client)?.guard;
			requireThat(guard);
			await guard();
		}
		return fetch(url, { ...init, redirect: "error", credentials: "omit" });
	} });
	try {
		const who = await client.whoami();
		requireThat(who.user_id === userId && who.device_id === deviceId && !who.is_guest);
		await client.initRustCrypto({ useIndexedDB: true, storageKey: storageKey.slice(), cryptoDatabasePrefix: storagePrefix });
		const crypto = client.getCrypto()!;
		crypto.globalBlacklistUnverifiedDevices = true;
		const keys = await crypto.getOwnDeviceKeys();
		const identity = Object.freeze({ userId, deviceId, ...keys });
		if (options.enroll !== true) requireThat(options.expected === await identityPin(identity));
		opened.set(client, { roomId, identity });
		return { client, identity };
	} catch { client.stopClient(); throw Error("Encrypted device not available"); }
}

export async function matchesDevice(client: MatrixClient, pin: DevicePin) {
	const devices = (await client.getCrypto()!.getUserDeviceInfo([pin.userId], true)).get(pin.userId);
	if (!devices?.size) return false;
	const device = devices.get(pin.deviceId);
	return devices.size === 1 && !!device && device.getFingerprint() === pin.ed25519 && device.getIdentityKey() === pin.curve25519;
}

export function bindEncryptedRoom(client: MatrixClient, roomId: string, identity: DevicePin, other: DevicePin, maxBytes: number) {
	const binding = opened.get(client);
	requireThat(binding?.roomId === roomId && binding.identity === identity && !binding.guard);
	const self = { ...identity }, peer = { ...other };
	const crypto = client.getCrypto()!, room = client.getRoom(roomId)!;
	requireThat(crypto && room && self.userId !== peer.userId && client.getUserId() === self.userId && client.getDeviceId() === self.deviceId);
	requireThat(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 32 * 1024 * 1024);
	room.setBlacklistUnverifiedDevices(true);
	async function guard() {
		if (!await matchesDevice(client, self) || !await matchesDevice(client, peer)) throw new UnverifiedPeer();
		const device = await crypto.getDeviceVerificationStatus(peer.userId, peer.deviceId);
		if (!device?.isVerified() || !device.signedByOwner || !device.crossSigningVerified ||
			!(await crypto.getUserVerificationStatus(peer.userId)).isVerified() || !await crypto.isCrossSigningReady() ||
			!(await crypto.getDeviceVerificationStatus(self.userId, self.deviceId))?.signedByOwner) throw new UnverifiedPeer();
		requireThat(await crypto.isEncryptionEnabledInRoom(roomId) && room?.hasEncryptionStateEvent());
		const joined = room.getJoinedMembers().map(m => m.userId);
		requireThat(client.getRoom(roomId) === room && client.getSyncState() === SyncState.Syncing && client.getSyncStateData()?.catchingUp === false && room.getJoinRule() === "invite" &&
			room.currentState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm === megolm &&
			joined.length === 2 && joined.includes(self.userId) && joined.includes(peer.userId) && !room.getMembersWithMembership("invite").length);
	}
	async function mediaRequest(path: string, method: "GET" | "POST", signal: AbortSignal, bytes?: Uint8Array) {
		await guard();
		const token = client.getAccessToken();
		requireThat(token && !signal.aborted);
		return fetch(client.getHomeserverUrl().replace(/\/$/, "") + path, {
			method, signal, redirect: "error", credentials: "omit", cache: "no-store",
			headers: { Authorization: `Bearer ${token}`, ...(bytes ? { "Content-Type": "application/octet-stream" } : {}) },
			body: bytes?.slice().buffer,
		});
	}
	async function receive(id: string, signal: AbortSignal) {
		await guard();
		const event = room!.findEventById(id);
		requireThat(event && event.getRoomId() === roomId && event.getSender() === peer.userId && event.getId() === id &&
			!event.status && !event.isRedacted() && event.isEncrypted() && event.getWireContent().algorithm === megolm);
		await client.decryptEventIfNeeded(event);
		requireThat(!event.isDecryptionFailure() && event.getType() === EventType.RoomMessage && !event.isRelation("m.replace") &&
			event.getSenderKey() === peer.curve25519 && event.getClaimedEd25519Key() === peer.ed25519 &&
			(await crypto.getEncryptionInfoForEvent(event))?.shieldColour === EventShieldColour.NONE);
		const content = event.getOriginalContent();
		requireThat(typeof content.body === "string" && content.body.length <= 16384 && !content.url);
		const bytes = content.msgtype === "m.text" && !content.file ? undefined : await decryptMedia(content, maxBytes,
			(server, media, abort) => mediaRequest(`/_matrix/client/v1/media/download/${encodeURIComponent(server)}/${encodeURIComponent(media)}?allow_remote=false`, "GET", abort), signal);
		await guard();
		requireThat(!event.isRedacted() && !signal.aborted);
		return { msgtype: content.msgtype, body: content.body, bytes };
	}
	binding.guard = guard;
	return {
		guard,
		async sendText(text: string) {
			requireThat(text.trim() && text.length <= 16384);
			await guard();
			return (await client.sendTextMessage(roomId, text)).event_id;
		},
		async sendMedia(bytes: Uint8Array, msgtype: EncryptedMedia["msgtype"], body: string, mime: string) {
			await guard();
			const content = await encryptMedia(bytes, msgtype, body, mime, maxBytes, async cipher => {
				const res = await mediaRequest("/_matrix/media/v3/upload", "POST", AbortSignal.timeout(30000), cipher);
				requireThat(res.status === 200);
				return (await res.json()).content_uri;
			});
			await guard();
			return (await client.sendMessage(roomId, content as RoomMessageEventContent)).event_id;
		},
		receive: (id: string) => receive(id, AbortSignal.timeout(30000)),
	};
}
