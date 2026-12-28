import { afterEach, expect, test, vi } from "vitest";
import { EventType, SyncState, type MatrixClient } from "matrix-js-sdk";
import { EventShieldColour } from "matrix-js-sdk/lib/crypto-api/index.js";
import { bindEncryptedRoom, openEncryptedDevice, UnverifiedPeer } from "../extensions/pi-matrix/encrypted-room.ts";

const create = vi.hoisted(() => vi.fn());
vi.mock("matrix-js-sdk", async importOriginal => ({ ...await importOriginal<typeof import("matrix-js-sdk")>(), createClient: create }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

// Control-flow doubles only. The separate browser fixture exercises real SDK verification and decryption.
async function fixture() {
	const userId = "@self:offline.invalid", deviceId = "SELF", baseUrl = "https://offline.invalid", roomId = "!only:offline.invalid";
	const peer = { userId: "@peer:offline.invalid", deviceId: "PEER", ed25519: "peer-ed", curve25519: "peer-curve" };
	const self = { userId, deviceId, ed25519: "own-ed", curve25519: "own-curve" };
	const state = { shield: EventShieldColour.NONE, signed: true, trusted: true, catchingUp: false, encrypted: true, extra: false, device: peer.deviceId, beforeSend() {} };
	const transport = vi.fn(async () => new Response("{}"));
	vi.stubGlobal("fetch", transport);
	vi.stubGlobal("indexedDB", {});
	const event = { getRoomId: () => roomId, getId: () => "$event", getSender: () => peer.userId, isEncrypted: () => true,
		isRedacted: () => false, getWireContent: () => ({ algorithm: "m.megolm.v1.aes-sha2" }), isDecryptionFailure: () => false,
		getType: () => EventType.RoomMessage, isRelation: () => false, getSenderKey: () => peer.curve25519,
		getClaimedEd25519Key: () => peer.ed25519, getOriginalContent: () => ({ msgtype: "m.text", body: "test" }) };
	const room = { getJoinRule: () => "invite", getMembersWithMembership: () => [], setBlacklistUnverifiedDevices() {},
		getJoinedMembers: () => [self, peer, ...(state.extra ? [self] : [])], hasEncryptionStateEvent: () => state.encrypted,
		currentState: { getStateEvents: () => ({ getContent: () => ({ algorithm: "m.megolm.v1.aes-sha2" }) }) }, findEventById: () => event };
	const crypto = { getOwnDeviceKeys: () => self, getDeviceVerificationStatus: () => ({ isVerified: () => state.trusted, signedByOwner: state.signed, crossSigningVerified: state.signed }),
		getUserVerificationStatus: () => ({ isVerified: () => state.trusted }), isCrossSigningReady: () => true,
		getEncryptionInfoForEvent: () => ({ shieldColour: state.shield }), isEncryptionEnabledInRoom: () => state.encrypted,
		getUserDeviceInfo: ([id]: string[]) => {
			const p = id === userId ? self : peer;
			return new Map([[id, new Map([[p === self ? deviceId : state.device, { getFingerprint: () => p.ed25519, getIdentityKey: () => p.curve25519 }]])]]);
		} };
	let wire!: typeof fetch;
	const post = (type: string, target = roomId) => wire(`${baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(target)}/send/${type}/1`,
		{ method: "PUT", body: JSON.stringify({ algorithm: "m.megolm.v1.aes-sha2", ciphertext: "fixture" }) });
	const client = { getCrypto: () => crypto, whoami: () => ({ user_id: userId, device_id: deviceId }), initRustCrypto() {}, stopClient() {},
		getUserId: () => userId, getDeviceId: () => deviceId, getRoom: () => room, getSyncState: () => SyncState.Syncing,
		getSyncStateData: () => ({ catchingUp: state.catchingUp }), decryptEventIfNeeded() {},
		async sendTextMessage() { state.beforeSend(); await post("m.room.encrypted"); return { event_id: "$event" }; } } as unknown as MatrixClient;
	create.mockImplementation(opts => { wire = opts.fetchFn; return client; });
	const options = { enabled: true, baseUrl, roomId, storagePrefix: "fixture", login: { userId, deviceId, accessToken: "offline-only", storageKey: new Uint8Array(32) } } as const;
	const { identity } = await openEncryptedDevice({ ...options, enroll: true });
	const route = bindEncryptedRoom(client, roomId, identity, peer, 1024);
	return { state, event, route, transport, post, options };
}

test.each(["trust", "sync", "room", "device", "encryption"])("recheck %s after encryption and on retries", async reason => {
	const { state, route, transport, post } = await fixture();
	state.beforeSend = () => {
		if (reason === "trust") state.trusted = false;
		if (reason === "sync") state.catchingUp = true;
		if (reason === "room") state.extra = true;
		if (reason === "device") state.device = "OTHER";
		if (reason === "encryption") state.encrypted = false;
	};
	await expect(route.sendText("test")).rejects.toThrow();
	await expect(post("m.room.encrypted")).rejects.toThrow();
	expect(transport).not.toHaveBeenCalled();
});

test("only an encrypted envelope to the pinned room may leave; wrong resume identity fails", async () => {
	const { post, transport, route, state, options } = await fixture();
	await expect(post("m.room.message")).rejects.toThrow();
	await expect(post("m.room.encrypted", "!elsewhere:offline.invalid")).rejects.toThrow();
	await expect(route.sendText("test")).resolves.toBe("$event");
	state.trusted = false;
	await expect(route.sendText("test")).rejects.toBeInstanceOf(UnverifiedPeer);
	await expect(openEncryptedDevice({ ...options, enroll: false, expected: "wrong" })).rejects.toThrow();
	expect(transport).toHaveBeenCalledTimes(1);
});

test("an unsigned replacement cannot inherit SAS approval, even if its updated public keys match the supplied pin", async () => {
	const { state, route, transport } = await fixture();
	state.signed = false;
	await expect(route.sendText("must not send")).rejects.toBeInstanceOf(UnverifiedPeer);
	await expect(route.receive("$event")).rejects.toBeInstanceOf(UnverifiedPeer);
	expect(transport).not.toHaveBeenCalled();
});

test.each([EventShieldColour.GREY, EventShieldColour.RED])("SAS trust and decryption alone never override a non-clear shield", async shield => {
	const { state, route } = await fixture();
	state.shield = shield;
	await expect(route.guard()).resolves.toBeUndefined();
	await expect(route.receive("$event")).rejects.toThrow();
});

test.each([{ getSender: () => "@other:offline.invalid" }, { getRoomId: () => "!other:offline.invalid" }, { isEncrypted: () => false },
	{ getSenderKey: () => "other" }, { getClaimedEd25519Key: () => "other" }, { isRedacted: () => true }, { isRelation: () => true }])(
	"reject a foreign, unsigned or changed event", async change => {
		const { route, event } = await fixture();
		expect((await route.receive("$event")).body).toBe("test");
		Object.assign(event, change);
		await expect(route.receive("$event")).rejects.toThrow();
	});
