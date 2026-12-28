import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import {
	ClientEvent, createClient, EventType, KnownMembership, MatrixEvent, RelationType, Room, RoomEvent, RoomStateEvent, SyncState, type IContent,
} from "matrix-js-sdk";
import { EventShieldColour, EventShieldReason, type CryptoApi } from "matrix-js-sdk/lib/crypto-api/index.js";
import { MatrixRTCSession, MatrixRTCSessionEvent } from "matrix-js-sdk/lib/matrixrtc/index.js";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { bindPiVoice } from "../../pi-voice/lib/session.js";
import type { VoiceCallInput } from "../../../lib/voice.js";
import * as matrixConfig from "../config.js";
import { installMatrixExtension } from "../index.js";
import { silenceSdkGlobalLogger } from "../js-sdk-adapter.js";
import { bindPiMatrixVoice } from "../voice-host.js";
import { prepareOwnedLocalMatrixVoice } from "../voice-owned-sdk.js";
import { registerMatrixVoice, type MatrixVoiceBootstrap } from "../voice-runtime.js";
import { attachMatrixRtcRingAdmission, msc4195MediaPeer, type EncryptedRingBroker, type RingPolicy, type TrustedLocalRingBroker } from "../voice-ring.js";
import * as echo from "../echo-participant.js";
import { attachPrivateEcho, type EchoOptions } from "../private-echo.js";
import type { MatrixConfig } from "../types.js";
import { fixtureJoin } from "../../../tests/matrix/voice-fixture.js";

vi.mock("node:child_process", async (actual) => ({ ...await actual<typeof import("node:child_process")>(), spawn: vi.fn() }));

const ROOM = "!private:example.invalid";
const JIM = "@jim:example.invalid";
const BOT = "@gravitas:example.invalid";
const OTHER = "@other:example.invalid";
const PHONE = "ELEMENTX";
const LOCAL_SFU = { sfuUrl: "wss://pilot.example.invalid/", sfuRoom: "fixture-room" };
let fixtureSession = 0;
const POLICY = { enabled: true, roomId: ROOM, sharedRoomId: "!shared:example.invalid", operatorMxid: JIM, operatorDeviceId: PHONE, botMxid: BOT, trustedSenders: [JIM] };
const cleanups: (() => void | Promise<void>)[] = [];

beforeAll(async () => {
	await silenceSdkGlobalLogger();
});
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	vi.setSystemTime(new Date("2026-12-19T14:00:00Z"));
});
afterEach(async () => {
	for (const stop of cleanups.splice(0).reverse()) await stop();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.mocked(spawn).mockReset();
});

function state(type: EventType, key: string, content: IContent, policy: RingPolicy = POLICY) {
	return new MatrixEvent({ type, state_key: key, room_id: policy.roomId, sender: policy.botMxid, origin_server_ts: Date.now(), content });
}

function membership(id = "$member", device = PHONE, age = 0, stickyKey = device, roomId = ROOM, mxid = JIM) {
	return new MatrixEvent({
		type: EventType.RTCMembership, room_id: roomId, sender: mxid, event_id: id, origin_server_ts: Date.now() - age,
		msc4354_sticky: { duration_ms: 120_000 },
		content: { slot_id: "m.call#ROOM", member: { user_id: mxid, device_id: device, id: device }, application: { type: "m.call" },
			rtc_transports: [], versions: ["1"], msc4354_sticky_key: stickyKey },
	});
}

function fixture(options: Partial<RingPolicy> = {}, member?: MatrixEvent | null, lazyLoadMembers = false) {
	const policy: RingPolicy = { ...POLICY, ...options };
	const { roomId, botMxid, operatorMxid, operatorDeviceId, provisioningBotMxid, trustedLocalSfu } = policy;
	const client = createClient({ baseUrl: "https://matrix.example.invalid", userId: botMxid, deviceId: "VOICE" });
	const sync = vi.spyOn(client, "getSyncState").mockReturnValue(SyncState.Syncing);
	const syncData = vi.spyOn(client, "getSyncStateData").mockReturnValue({ catchingUp: false });
	const room = new Room(roomId, client, botMxid, { lazyLoadMembers });
	room.updateMyMembership(KnownMembership.Join);
	client.store.storeRoom(room);
	const seats = provisioningBotMxid ? [operatorMxid, botMxid, provisioningBotMxid] : [operatorMxid, botMxid];
	room.currentState.setStateEvents([
		state(EventType.RoomJoinRules, "", { join_rule: "invite" }, policy),
		...(trustedLocalSfu ? [] : [state(EventType.RoomEncryption, "", { algorithm: "m.megolm.v1.aes-sha2" }, policy)]),
		...seats.map((seat) => state(EventType.RoomMember, seat, { membership: "join" }, policy)),
	]);
	if (member === undefined) member = membership("$member", operatorDeviceId, 0, operatorDeviceId, roomId, operatorMxid);
	if (member) room._unstable_addStickyEvents([member]);
	client.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.TimelineReset]);
	const ciphertext = new WeakMap<MatrixEvent, { type: EventType; content: IContent }>();
	const decrypt = vi.spyOn(client, "decryptEventIfNeeded").mockImplementation(async (event) => {
		await event.attemptDecryption({ decryptEvent: async () => ({ clearEvent: ciphertext.get(event) }) } as never);
	});
	const shield = vi.fn(async () => ({ shieldColour: EventShieldColour.NONE, shieldReason: null } as Awaited<ReturnType<CryptoApi["getEncryptionInfoForEvent"]>>));
	vi.spyOn(client, "getCrypto").mockReturnValue(trustedLocalSfu ? undefined : { getEncryptionInfoForEvent: shield } as unknown as CryptoApi);
	const attestDevice = vi.fn<EncryptedRingBroker["attestDevice"]>().mockResolvedValue(true);
	const proof = new AbortController();
	const leave = vi.fn();
	const makeGrant = (peer: string) => ({ join: fixtureJoin(peer), revoked: proof.signal, leave });
	const issueGrant = vi.fn<EncryptedRingBroker["issueGrant"]>().mockImplementation(async (caller) => makeGrant(caller.mediaPeer));
	const makeLocalGrant = (binding: Parameters<TrustedLocalRingBroker["issueTrustedLocalGrant"]>[0], sessionId = `fixture-server-session-${++fixtureSession}`) => ({
		join: { url: LOCAL_SFU.sfuUrl, token: "fixture-only", peer: binding.mediaPeer, policy: "trusted-local-sfu" as const, sfuRoom: LOCAL_SFU.sfuRoom },
		receipt: { ...binding, authenticatedDeviceId: operatorDeviceId ?? PHONE, sessionId, sfuRoom: LOCAL_SFU.sfuRoom, verifiedAt: Date.now(), expiresAt: Date.now() + 5_000 },
		revoked: proof.signal, leave,
	});
	const issueTrustedLocalGrant = vi.fn<TrustedLocalRingBroker["issueTrustedLocalGrant"]>().mockImplementation(async (binding) => makeLocalGrant(binding));
	const broker = trustedLocalSfu ? { issueTrustedLocalGrant } : { attestDevice, issueGrant };
	const hangup = vi.fn();
	const accept = vi.fn<Parameters<typeof attachMatrixRtcRingAdmission>[3]["accept"]>(() => ({ hangup }));
	const adapter = attachMatrixRtcRingAdmission(client, policy, broker, { accept });
	cleanups.push(() => { adapter?.close(); client.matrixRTC.stop(); });
	vi.setSystemTime(Date.now() + 10);

	function ring(input: { id?: string; sender?: string; age?: number; parent?: string; content?: IContent; type?: EventType; clear?: boolean } = {}) {
		const ts = Date.now() - (input.age ?? 0);
		const relation = { event_id: input.parent ?? "$member", rel_type: RelationType.Reference };
		const content = { "m.mentions": { user_ids: [], room: true }, "m.relates_to": relation, notification_type: "ring", sender_ts: ts, lifetime: 30_000,
			...input.content };
		const clear = input.clear ?? Boolean(trustedLocalSfu);
		const event = new MatrixEvent({ type: clear ? input.type ?? EventType.RTCNotification : EventType.RoomMessageEncrypted,
			room_id: roomId, sender: input.sender ?? operatorMxid, event_id: input.id ?? "$ring", origin_server_ts: ts,
			content: clear ? content : { "m.relates_to": relation } });
		if (!clear) ciphertext.set(event, { type: input.type ?? EventType.RTCNotification, content });
		return event;
	}
	const completeSync = (token = "T1") => {
		client.store.setSyncToken(token);
		client.emit(ClientEvent.Sync, client.getSyncState() ?? SyncState.Error, SyncState.Syncing, { nextSyncToken: token, catchingUp: false });
	};
	const deliver = (event: MatrixEvent, liveEvent = true, source = room) => {
		client.emit(RoomEvent.Timeline, event, source, false, false, { liveEvent, timeline: source.getLiveTimeline() });
		completeSync();
	};
	return { client, room, policy, sync, syncData, decrypt, shield, attestDevice, issueGrant, makeGrant, issueTrustedLocalGrant, makeLocalGrant,
		broker, proof, leave, accept, hangup, adapter, ring, deliver, completeSync };
}

const waitFor = <T>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 1 });

async function flush() {
	await vi.advanceTimersByTimeAsync(50);
	await new Promise<void>((finish) => setImmediate(finish));
}

it("admits a live SDK 41.9 phone-style ring in the two-person invite room and revokes on sticky replacement", async () => {
	const f = fixture();
	const ring = f.ring();
	f.deliver(ring);
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
	const [event, member, signal] = f.attestDevice.mock.calls[0] ?? [];
	expect(event).toBe(ring);
	expect(member).toMatchObject({ userId: JIM, deviceId: PHONE, eventId: "$member" });
	const [caller] = f.issueGrant.mock.calls[0] ?? [];
	expect(caller).toMatchObject({ roomId: ROOM, senderMxid: JIM, deviceId: PHONE, ringEventId: "$ring", membershipEventId: "$member" });
	expect(caller).not.toHaveProperty("token");
	expect(signal?.aborted).toBe(false);
	f.room._unstable_addStickyEvents([membership("$replacement")]);
	expect(signal?.aborted).toBe(true);
	expect(f.hangup).toHaveBeenCalledOnce();
});

it("leaves ordinary media events to the message listener even when the call listener is armed", async () => {
	const f = fixture();
	const received: MatrixEvent[] = [];
	f.client.on(RoomEvent.Timeline, event => { received.push(event); });
	const events = ["m.image", "m.audio", "m.video", "m.file"].map(msgtype => f.ring({
		type: EventType.RoomMessage, id: `$${msgtype}`, content: { msgtype, body: "media", url: "mxc://example.invalid/media" },
	}));
	for (const event of events) f.deliver(event);
	await flush();
	expect(received).toEqual(events);
	expect(f.attestDevice).not.toHaveBeenCalled();
	expect(f.issueGrant).not.toHaveBeenCalled();
	expect(f.accept).not.toHaveBeenCalled();
	f.deliver(f.ring());
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
});

it("ignores disabled, shared, historical, boot-backlog, and wrong-sender events before decryption", async () => {
	for (const options of [{ enabled: false }, { sharedRoomId: ROOM }, { trustedSenders: [] }]) {
		const f = fixture(options);
		f.deliver(f.ring());
		expect(f.adapter).toBeUndefined();
		expect(f.decrypt).not.toHaveBeenCalled();
	}
	const f = fixture();
	f.deliver(f.ring(), false);
	f.deliver(f.ring({ age: 11 }));
	f.deliver(f.ring({ sender: OTHER }));
	expect(f.decrypt).not.toHaveBeenCalled();
	f.deliver(f.ring());
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
});

it.each(["not directed", "legacy", "clear room", "stale membership", "second caller device", "extra room member", "wrong device", "wrong parent", "expired ring"])("fails closed for %s", async (scenario) => {
	const f = fixture({}, scenario === "stale membership" ? membership("$member", PHONE, 31_000) :
		scenario === "wrong device" ? membership("$member", "WEB") : membership());
	if (scenario === "second caller device") f.room._unstable_addStickyEvents([membership("$extra", "WEB")]);
	if (scenario === "extra room member") f.room.currentState.setStateEvents([state(EventType.RoomMember, OTHER, { membership: "join" })]);
	if (scenario === "clear room") vi.spyOn(f.room, "hasEncryptionStateEvent").mockReturnValue(false);
	f.deliver(f.ring({
		...(scenario === "not directed" ? { content: { "m.mentions": { user_ids: [OTHER] } } } : {}),
		...(scenario === "legacy" ? { type: EventType.CallNotify } : {}),
		...(scenario === "wrong parent" ? { parent: "$unrelated" } : {}),
		...(scenario === "expired ring" ? { content: { sender_ts: Date.now() - 30_000 } } : {}),
	}));
	await flush();
	expect(f.attestDevice).not.toHaveBeenCalled();
	expect(f.issueGrant).not.toHaveBeenCalled();
	expect(f.accept).not.toHaveBeenCalled();
});

it("requires both the SDK shield and independent device/media attestation", async () => {
	const a = fixture();
	a.shield.mockResolvedValue({ shieldColour: EventShieldColour.GREY, shieldReason: EventShieldReason.UNSIGNED_DEVICE });
	a.deliver(a.ring());
	await waitFor(() => expect(a.shield).toHaveBeenCalledOnce());
	await flush();
	expect(a.attestDevice).not.toHaveBeenCalled();
	const b = fixture();
	b.attestDevice.mockResolvedValue(false);
	b.deliver(b.ring());
	await waitFor(() => expect(b.attestDevice).toHaveBeenCalledOnce());
	await flush();
	expect(b.issueGrant).not.toHaveBeenCalled();
	expect(b.accept).not.toHaveBeenCalled();
});

it("rejects a pending grant when the SDK store token advances beyond the completed sync", async () => {
	const f = fixture();
	let grant: Awaited<ReturnType<typeof f.issueGrant>>;
	let finish!: (value: typeof grant) => void;
	f.issueGrant.mockImplementation((caller) => {
		grant = f.makeGrant(caller.mediaPeer);
		return new Promise((resolve) => { finish = resolve; });
	});
	f.deliver(f.ring());
	await waitFor(() => expect(f.issueGrant).toHaveBeenCalledOnce());
	// A newer sync batch begins and advances the store token before its target-room events/Sync land.
	f.client.store.setSyncToken("T2");
	finish(grant);
	await flush();
	expect(f.accept).not.toHaveBeenCalled();
	expect(f.leave).toHaveBeenCalledOnce();
});

it("reports readiness only with a clean cursor and open admission", () => {
	const f = fixture({ trustedLocalSfu: LOCAL_SFU });
	expect(f.adapter?.isReady()).toBe(false);
	f.completeSync("clean");
	expect(f.adapter?.isReady()).toBe(true);
	f.client.store.setSyncToken("incomplete");
	expect(f.adapter?.isReady()).toBe(false);
	f.client.emit(ClientEvent.SyncUnexpectedError, new Error("fixture failed batch"));
	f.completeSync("incomplete");
	expect(f.adapter?.isReady()).toBe(false);
	f.completeSync("next-clean");
	expect(f.adapter?.isReady()).toBe(true);
	f.adapter?.close();
	expect(f.adapter?.isReady()).toBe(false);
});

it("is not ready while admission parses the current membership", async () => {
	const f = fixture({ trustedLocalSfu: LOCAL_SFU });
	let finish!: (value: []) => void;
	const pending = vi.spyOn(MatrixRTCSession, "sessionMembershipsForSlot")
		.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	f.deliver(f.ring());
	expect(pending).toHaveBeenCalled();
	expect(f.adapter?.isReady()).toBe(false);
	finish([]);
	await waitFor(() => expect(f.adapter?.isReady()).toBe(true));
});

it("a replacement runtime is not ready while the same SDK device has a retained reservation", async () => {
	const f = fixture({ enabled: false, trustedLocalSfu: LOCAL_SFU });
	const on = vi.fn();
	const rings = registerMatrixVoice({ on }, { enabled: true, owner: { open: vi.fn() },
		getSession: () => ({ client: f.client, policy: f.policy, broker: f.broker, launch: { executable: "/fixture/child", args: [] } }) });
	const reservations = globalThis.__pi_matrix_voice_reservations__;
	if (!reservations) throw new Error("missing voice reservations");
	const key = JSON.stringify([BOT, "VOICE"]);
	const prior = reservations.get(key);
	reservations.set(key, {});
	try {
		for (const [event, handler] of on.mock.calls) if (event === "session_start") await handler({}, { cwd: "/fixture", isProjectTrusted: () => true });
		f.completeSync();
		expect(rings.isReady()).toBe(false);
		reservations.delete(key);
		expect(rings.isReady()).toBe(true);
	} finally {
		rings.disarm();
		if (prior) reservations.set(key, prior); else reservations.delete(key);
	}
});

it("rejects queued rings when the batch emitted SyncUnexpectedError even if Syncing follows", async () => {
	const f = fixture();
	const ring = f.ring();
	f.client.emit(RoomEvent.Timeline, ring, f.room, false, false, { liveEvent: true, timeline: f.room.getLiveTimeline() });
	f.client.emit(ClientEvent.SyncUnexpectedError, new Error("boom"));
	f.completeSync();
	await flush();
	expect(f.attestDevice).not.toHaveBeenCalled();
	expect(f.accept).not.toHaveBeenCalled();
	f.deliver(f.ring({ id: "$ring2" }));
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
});

it("rejects mismatched grants and replay of the ring or its membership", async () => {
	const f = fixture();
	f.issueGrant.mockResolvedValue(f.makeGrant("wrong peer"));
	f.deliver(f.ring());
	await waitFor(() => expect(f.issueGrant).toHaveBeenCalledOnce());
	await flush();
	f.deliver(f.ring());
	await flush();
	f.deliver(f.ring({ id: "$re-ring" }));
	await flush();
	expect(f.attestDevice).toHaveBeenCalledOnce();
	expect(f.issueGrant).toHaveBeenCalledOnce();
	expect(f.accept).not.toHaveBeenCalled();
});

it.each(["sync loss", "summary count increases"])("revokes a pending grant independently of transcript on %s", async (scenario) => {
	const f = fixture();
	let grant: Awaited<ReturnType<typeof f.issueGrant>>;
	let finish!: (value: typeof grant) => void;
	f.issueGrant.mockImplementation((caller) => {
		grant = f.makeGrant(caller.mediaPeer);
		return new Promise((resolve) => { finish = resolve; });
	});
	f.deliver(f.ring());
	await waitFor(() => expect(f.issueGrant).toHaveBeenCalledOnce());
	if (scenario === "sync loss") f.sync.mockReturnValue(SyncState.Reconnecting);
	else f.room.setSummary({ "m.joined_member_count": 3, "m.heroes": [] });
	f.client.emit(ClientEvent.Sync, f.client.getSyncState() ?? SyncState.Error, SyncState.Syncing);
	expect(f.issueGrant.mock.calls[0]?.[1].aborted).toBe(true);
	finish(grant);
	await flush();
	expect(f.accept).not.toHaveBeenCalled();
	expect(f.leave).toHaveBeenCalledOnce();
});

it("rejects partial room rosters and a larger sync-summary count even when two user records are loaded", () => {
	const lazy = fixture({}, membership(), true);
	lazy.room.setSummary({ "m.joined_member_count": 2, "m.heroes": [] });
	expect(lazy.room.getJoinedMembers()).toHaveLength(2);
	lazy.deliver(lazy.ring());
	expect(lazy.decrypt).not.toHaveBeenCalled();
	const hidden = fixture();
	hidden.room.setSummary({ "m.joined_member_count": 3, "m.heroes": [] });
	expect(hidden.room.getJoinedMembers()).toHaveLength(2);
	hidden.deliver(hidden.ring());
	expect(hidden.decrypt).not.toHaveBeenCalled();
});

it("ignores catch-up while Syncing and rejects rings from a prior sync window", async () => {
	const f = fixture();
	const backlogRing = f.ring({ id: "$backlog" });
	f.syncData.mockReturnValue({ catchingUp: true });
	f.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
	f.deliver(backlogRing);
	vi.setSystemTime(Date.now() + 10);
	f.syncData.mockReturnValue({ catchingUp: false });
	f.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
	f.deliver(backlogRing);
	expect(f.decrypt).not.toHaveBeenCalled();
	vi.setSystemTime(Date.now() + 10);
	f.deliver(f.ring());
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
});

it("waits for the SDK to install a sticky membership from the ring's own sync batch", async () => {
	const f = fixture({}, null);
	await f.room.addLiveEvents([f.ring()], { addToState: true });
	await flush();
	expect(f.decrypt).not.toHaveBeenCalled();
	f.room._unstable_addStickyEvents([membership("$member", PHONE, 50)]);
	f.completeSync();
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
});

it("uses a classic per-device member state event without needing sticky storage", async () => {
	const f = fixture({}, null);
	const member = new MatrixEvent({
		type: EventType.GroupCallMemberPrefix, state_key: `_${JIM}_${PHONE}`, room_id: ROOM, sender: JIM,
		event_id: "$classic", origin_server_ts: Date.now(),
		content: { application: "m.call", call_id: "", device_id: PHONE, scope: "m.room", membershipID: "classic-fresh-call",
			focus_active: { type: "livekit", focus_selection: "oldest_membership" }, foci_preferred: [] },
	});
	f.room.currentState.setStateEvents([member]);
	await f.room.addLiveEvents([f.ring({ parent: "$classic" })], { addToState: true });
	f.completeSync();
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
	expect(f.attestDevice.mock.calls[0]?.[1].memberId).toBe("classic-fresh-call");
});

it.each(["ordinary batch", "limited timeline"])("rejects a ring before the %s's joined count is authoritative", async (scenario) => {
	const f = fixture();
	if (scenario === "limited timeline") {
		f.room.resetLiveTimeline(null, null);
		vi.setSystemTime(Date.now() + 10);
	}
	await f.room.addLiveEvents([f.ring()], { addToState: true });
	await flush();
	expect(f.decrypt).not.toHaveBeenCalled();
	f.room.setSummary({ "m.joined_member_count": 3, "m.heroes": [] });
	f.completeSync();
	await flush();
	expect(f.attestDevice).not.toHaveBeenCalled();
	expect(f.accept).not.toHaveBeenCalled();
});

it.each(["public join rule", "bot left"])("revokes an active call on %s", async (scenario) => {
	const f = fixture();
	f.deliver(f.ring({ content: { "m.mentions": { user_ids: [BOT] } } }));
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
	if (scenario === "bot left") f.room.updateMyMembership(KnownMembership.Leave);
	else {
		const event = state(EventType.RoomJoinRules, "", { join_rule: "public" });
		f.room.currentState.setStateEvents([event]);
		f.client.emit(RoomStateEvent.Events, event, f.room.currentState, null);
	}
	expect(f.hangup).toHaveBeenCalledOnce();
	f.adapter?.close();
	expect(f.hangup).toHaveBeenCalledOnce();
});

it("blocks new grants while the old owned membership is still leaving", async () => {
	const f = fixture();
	let finish!: () => void;
	f.leave.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
	f.deliver(f.ring());
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
	f.room._unstable_addStickyEvents([membership("$replacement")]);
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	f.deliver(f.ring({ id: "$blocked", parent: "$replacement" }));
	await flush();
	expect(f.issueGrant).toHaveBeenCalledOnce();
	finish();
	await flush();
	f.deliver(f.ring({ id: "$after-leave", parent: "$replacement" }));
	await waitFor(() => expect(f.accept).toHaveBeenCalledTimes(2));
});

async function installedVoice(trustedLocal = false) {
	const f = fixture({ enabled: false, ...(trustedLocal ? { trustedLocalSfu: LOCAL_SFU, operatorDeviceId: undefined } : {}) }); // Only the actual Pi extension lifecycle may attach this client.
	const makeMedia = () => {
		const frames: unknown[] = [];
		const child = Object.assign(new EventEmitter(), {
			stdin: new Writable({ write: (bytes, _, done) => { frames.push(JSON.parse(bytes.toString())); done(); } }),
			stdout: new PassThrough(), kill: vi.fn(),
		});
		return { child, frames };
	};
	const media: ReturnType<typeof makeMedia>[] = [];
	vi.mocked(spawn).mockImplementation(() => {
		const output = makeMedia();
		media.push(output);
		return output.child as unknown as ReturnType<typeof spawn>;
	});
	vi.spyOn(matrixConfig, "loadMatrixConfig").mockReturnValue(null); // No project/global settings or text network.
	const coreOn = vi.fn();
	let on = vi.fn();
	const core = bindPiVoice({ on: coreOn } as never, { enabled: true });
	const modelAnswer = vi.fn((_model: unknown, _data: unknown) => ({
		result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "Spoken reply" }] }),
	}));
	const ctx = { cwd: "/disposable", model: { id: "fixture", provider: "fixture" }, modelRegistry: { streamSimple: modelAnswer },
		ui: { setStatus: vi.fn() }, isProjectTrusted: () => true };
	const lifecycle = async (name: string) => {
		for (const [event, handler] of [...coreOn.mock.calls, ...on.mock.calls]) if (name === event) await handler({}, ctx);
	};
	const launch = { executable: "/fixture/python", args: ["child.py"] };
	const borrowed = { enabled: true, owner: core,
		getSession: () => ({ client: f.client, policy: f.policy, broker: f.broker, launch }) };
	let bootstrap: MatrixVoiceBootstrap = borrowed;
	if (trustedLocal) {
		vi.spyOn(f.client, "whoami").mockResolvedValue({ user_id: BOT, device_id: "VOICE" });
		vi.spyOn(f.client, "startClient").mockResolvedValue(undefined);
		const owned = await prepareOwnedLocalMatrixVoice({ enabled: true, owner: core,
			device: { homeserver: "https://matrix.example.invalid", deviceId: "VOICE", accessToken: "fixture-only" },
			policy: { ...f.policy, trustedLocalSfu: LOCAL_SFU }, broker: { issueTrustedLocalGrant: f.issueTrustedLocalGrant }, launch,
		}, () => f.client);
		if (!owned) throw new Error("fixture call SDK did not start");
		bootstrap = owned.bootstrap;
		cleanups.push(owned.close);
	}
	const install = () => {
		on = vi.fn();
		installMatrixExtension({ on, registerCommand: vi.fn() } as never, bootstrap);
	};
	install();
	cleanups.push(() => lifecycle("session_shutdown"));
	return { f, lifecycle, media, modelAnswer, install };
}

it.each(["child end", "SDK key change", "broker revocation", "Pi shutdown", "plaintext ready"])("composes Pi lifecycle, SDK ring, encrypted stdio and leave on %s", async (end) => {
	const { f, lifecycle, media, modelAnswer } = await installedVoice();
	await lifecycle("session_start");
	vi.setSystemTime(Date.now() + 1);
	f.deliver(f.ring());
	await waitFor(() => expect(spawn).toHaveBeenCalledOnce());
	const started = media[0];
	if (!started) throw new Error("fixture media did not start");
	const { frames, child } = started;
	const [caller] = f.issueGrant.mock.calls[0] ?? [];
	expect(spawn).toHaveBeenCalledWith("/fixture/python", ["child.py", "--require-e2ee"], {
		shell: false, env: {}, stdio: ["pipe", "pipe", "ignore"],
	});
	expect(frames).toEqual([{ type: "join", ...fixtureJoin(caller?.mediaPeer) }]);
	child.stdout.write(`${JSON.stringify({ type: "ready", encrypted: end !== "plaintext ready" })}\n{"type":"start","id":1}\n{"type":"turn","id":1,"text":"Hello"}\n`);
	if (end === "plaintext ready") expect(modelAnswer).not.toHaveBeenCalled();
	else {
		await waitFor(() => expect(frames.at(-1)).toEqual({ type: "reply", id: 1, text: "Spoken reply" }));
		expect(modelAnswer.mock.calls[0]?.[1]).toMatchObject({ tools: [], messages: [{ content: '{"transcript":"Hello","previousExchanges":[]}' }] });
	}
	if (end === "child end") child.stdout.write('{"type":"end"}\n');
	else if (end === "SDK key change") f.client.matrixRTC.getRoomSession(f.room).emit(MatrixRTCSessionEvent.EncryptionKeyChanged,
		new Uint8Array(16), 1, { userId: JIM, deviceId: PHONE, memberId: PHONE }, caller?.mediaPeer ?? "fixture-peer");
	else if (end === "broker revocation") f.proof.abort();
	else await lifecycle("session_shutdown");
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	expect(child.kill).toHaveBeenCalledOnce();
	child.emit("close");
	await lifecycle("session_shutdown");
	expect(f.leave).toHaveBeenCalledOnce();
});

it.each([
	["pending grant", false], ["pending leave", false], ["pending grant", true], ["pending leave", true],
] as const)("keeps the call device reserved across Pi replacement with %s (reinstall=%s)", async (pending, reinstall) => {
	const { f, lifecycle, media, install } = await installedVoice();
	let finish!: () => void;
	if (pending === "pending grant") {
		f.issueGrant.mockImplementationOnce((caller) => new Promise((resolve) => { finish = () => resolve(f.makeGrant(caller.mediaPeer)); }));
	} else {
		f.leave.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
	}
	await lifecycle("session_start");
	vi.setSystemTime(Date.now() + 1);
	f.deliver(f.ring());
	await waitFor(() => expect(f.issueGrant).toHaveBeenCalledOnce());
	if (pending === "pending leave") await waitFor(() => expect(spawn).toHaveBeenCalledOnce());
	if (reinstall) {
		await lifecycle("session_shutdown");
		install();
	}
	await lifecycle("session_start");
	expect(f.issueGrant.mock.calls[0]?.[1].aborted).toBe(true);
	if (pending === "pending leave") {
		await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
		media[0]?.child.emit("close");
	}
	vi.setSystemTime(Date.now() + 1);
	f.room._unstable_addStickyEvents([membership("$next-member")]);
	f.deliver(f.ring({ id: "$blocked", parent: "$next-member" }));
	await flush();
	expect(f.issueGrant).toHaveBeenCalledOnce();
	const oldSpawns = pending === "pending leave" ? 1 : 0;
	expect(spawn).toHaveBeenCalledTimes(oldSpawns);
	finish();
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	await flush();
	f.deliver(f.ring({ id: "$next-ring", parent: "$next-member" }));
	await waitFor(() => expect(spawn).toHaveBeenCalledTimes(oldSpawns + 1));
	expect(f.issueGrant).toHaveBeenCalledTimes(2);
	await lifecycle("session_shutdown");
	media[oldSpawns]?.child.emit("close");
});

it("isolates two trusted lead rooms, personas and call histories", async () => {
	function lead(name: string, privateRoom: string, provisioningBotMxid?: string) {
		const f = fixture({ enabled: false, roomId: privateRoom, botMxid: `@${name}:example.invalid`, provisioningBotMxid });
		const on = vi.fn();
		const core = bindPiVoice({ on } as never, { enabled: true, persona: `You are ${name}.` });
		const streamSimple = vi.fn((_model: unknown, _data: unknown) => ({
			result: async () => ({ stopReason: "stop", content: [{ type: "text", text: `${name} replies` }] }),
		}));
		on.mock.calls.find(([event]) => event === "session_start")?.[1]({}, {
			isProjectTrusted: () => true, model: { id: name, provider: "fixture" }, modelRegistry: { streamSimple },
		});
		let call: VoiceCallInput | undefined;
		const reply = vi.fn();
		const voice = bindPiMatrixVoice(core, { enabled: true, operatorMxid: JIM, matrix: f.policy },
			{ executable: "/fixture/python", args: [] }, (_launch, _join, hooks) => {
				call = hooks;
				return { reply, hangup: () => hooks.released() };
			});
		const ring = attachMatrixRtcRingAdmission(f.client, { ...f.policy, enabled: true }, { attestDevice: f.attestDevice, issueGrant: f.issueGrant }, voice);
		cleanups.push(() => { ring?.close(); voice.close(); core.close(); });
		return { f, streamSimple, reply, input: () => call };
	}
	const alpha = lead("alpha", "!alpha:example.invalid");
	const beta = lead("beta", "!beta:example.invalid", "@provision:example.invalid");
	vi.setSystemTime(Date.now() + 1);
	alpha.f.deliver(beta.f.ring());
	beta.f.deliver(alpha.f.ring());
	beta.f.deliver(beta.f.ring({ sender: "@provision:example.invalid" }));
	expect(alpha.f.decrypt).not.toHaveBeenCalled();
	expect(beta.f.decrypt).not.toHaveBeenCalled();
	for (const [name, item] of [["alpha", alpha], ["beta", beta]] as const) {
		item.f.deliver(item.f.ring());
		await waitFor(() => expect(item.input()).toBeDefined());
		const call = item.input();
		if (!call) throw new Error("fixture call missing");
		expect(call.start(1)).toBe(true);
		expect(call.final(1, `Question for ${name}`)).toBe(true);
		await waitFor(() => expect(item.reply).toHaveBeenCalledExactlyOnceWith(1, `${name} replies`));
		expect(item.streamSimple.mock.calls[0]?.[1]).toMatchObject({ systemPrompt: expect.stringContaining(`You are ${name}.`),
			messages: [{ content: JSON.stringify({ transcript: `Question for ${name}`, previousExchanges: [] }) }] });
	}
});

it("disallows the passive provisioning bot as an RTC participant", async () => {
	const provision = "@provision:example.invalid";
	const f = fixture({ provisioningBotMxid: provision });
	f.room._unstable_addStickyEvents([membership("$observer", "PROVISION", 0, "observer", ROOM, provision)]);
	f.deliver(f.ring());
	await flush();
	expect(f.attestDevice).not.toHaveBeenCalled();
	expect(f.issueGrant).not.toHaveBeenCalled();
});

it("never promotes a clear ring on the default policy, in an encrypted room, or without the local broker", async () => {
	const encrypted = fixture();
	encrypted.deliver(encrypted.ring({ clear: true }));
	const local = fixture({ enabled: false, trustedLocalSfu: LOCAL_SFU });
	expect(attachMatrixRtcRingAdmission(local.client, { ...local.policy, enabled: true },
		{ attestDevice: local.attestDevice, issueGrant: local.issueGrant }, { accept: local.accept })).toBeUndefined();
	local.deliver(local.ring());
	const noDowngrade = fixture({ trustedLocalSfu: LOCAL_SFU });
	noDowngrade.room.currentState.setStateEvents([state(EventType.RoomEncryption, "", { algorithm: "m.megolm.v1.aes-sha2" })]);
	noDowngrade.deliver(noDowngrade.ring());
	await flush();
	expect(noDowngrade.issueTrustedLocalGrant).not.toHaveBeenCalled();
	expect(encrypted.attestDevice).not.toHaveBeenCalled();
	expect(encrypted.accept).not.toHaveBeenCalled();
	expect(local.accept).not.toHaveBeenCalled();
});

it.each(["PHONE", "WEB"])("admits Jim’s independently authenticated current device %s without a static pin", async (device) => {
	const f = fixture({ trustedLocalSfu: LOCAL_SFU, operatorDeviceId: undefined }, membership("$member", device));
	f.issueTrustedLocalGrant.mockImplementationOnce(async (binding) => {
		const grant = f.makeLocalGrant(binding);
		return { ...grant, receipt: { ...grant.receipt, authenticatedDeviceId: device } };
	});
	f.deliver(f.ring());
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
	expect(f.issueTrustedLocalGrant.mock.calls[0]?.[0]).not.toHaveProperty("deviceId");
});

it.each(["prior-call receipt", "wrong authenticated device", "expired receipt", "unpinned SFU", "wrong peer", "wrong receipt SFU room", "wrong join SFU room"])("denies trusted-local %s and relinquishes the grant", async (scenario) => {
	const f = fixture({ trustedLocalSfu: LOCAL_SFU, operatorDeviceId: undefined });
	f.issueTrustedLocalGrant.mockImplementationOnce(async (binding) => {
		const grant = f.makeLocalGrant(binding);
		if (scenario === "prior-call receipt") return { ...grant, receipt: { ...grant.receipt, ringEventId: "$prior", membershipEventId: "$prior-member" } };
		if (scenario === "wrong authenticated device") return { ...grant, receipt: { ...grant.receipt, authenticatedDeviceId: "WEB" } };
		if (scenario === "expired receipt") return { ...grant, receipt: { ...grant.receipt, expiresAt: Date.now() - 1 } };
		if (scenario === "wrong receipt SFU room") return { ...grant, receipt: { ...grant.receipt, sfuRoom: "other-room" } };
		if (scenario === "wrong join SFU room") return { ...grant, join: { ...grant.join, sfuRoom: "other-room" } };
		return { ...grant, join: scenario === "wrong peer" ? { ...grant.join, peer: "other-peer" } : { ...grant.join, url: "wss://other.example.invalid/" } };
	});
	f.deliver(f.ring());
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	expect(f.accept).not.toHaveBeenCalled();
	expect(f.issueGrant).not.toHaveBeenCalled();
});

it.each(["two calls", "missing state", "stale state", "catching up", "wrong device", "video", "wrong slot", "rate limited", "bad token", "expired", "no join", "leave failed", "later hydration", "startup timeout", "stalled connect", "remote end", "remote end missing", "remote end wrong device", "remote end redial", "remote end reused", "remote end stale", "remote end lookup", "local error", "live caller first", "live lead first", "live replacement", "live expired", "live short"])(
	"sole synced owner echo: %s", async scenario => {
		const f = fixture({ trustedLocalSfu: LOCAL_SFU }, null);
		f.adapter?.close();
		const session = f.client.matrixRTC.getRoomSession(f.room);
		const started = vi.spyOn(f.client, "startClient");
		const stopped = vi.spyOn(f.client, "stopClient");
		const publish = vi.spyOn(session, "joinRoomSession").mockImplementation(() => {});
		const leave = vi.spyOn(session, "leaveRoomSession").mockImplementation(async () => {
			member(BOT, "VOICE", "$left", true);
			f.completeSync("left-" + leave.mock.calls.length);
			return scenario !== "leave failed";
		});
		const raw = [
			[EventType.RoomCreate, "", { creator: BOT }],
			[EventType.RoomJoinRules, "", { join_rule: "invite" }],
			[EventType.RoomHistoryVisibility, "", { history_visibility: "joined" }],
			...[JIM, BOT].map(id => [EventType.RoomMember, id, { membership: "join" }] as const),
		].map(([type, state_key, content], n) => ({ type, state_key, content, event_id: "$state" + n, room_id: ROOM, sender: BOT }));
		if (scenario !== "missing state" && scenario !== "later hydration") f.room.currentState.setStateEvents(raw.map(item => new MatrixEvent({ ...item } as never)));
		if (scenario === "stale state") raw[1]!.event_id = "$different";
		f.completeSync("saved");
		if (scenario === "catching up") f.syncData.mockReturnValue({ catchingUp: true });
		const publisher = { type: "m.livekit", url: LOCAL_SFU.sfuUrl };
		function member(sender: string, device: string, id: string, left = false) {
			const event = new MatrixEvent({ type: EventType.GroupCallMemberPrefix, room_id: ROOM, sender,
				state_key: `_${sender}_${device}_m.call`, event_id: id, origin_server_ts: Date.now(),
				unsigned: scenario === "remote end stale" && id === "$gone" ? { replaces_state: "$prior" } : {},
				content: left ? {} : { "m.call.intent": "audio", application: "m.call", call_id: "", device_id: device,
					membershipID: `${sender}:${device}`, scope: "m.room", expires: 90000,
					focus_active: { type: "livekit", focus_selection: "multi_sfu" }, foci_preferred: [publisher] } });
			f.room.currentState.setStateEvents([event]);
		}
		const config = { homeserver: "https://pilot.example.invalid", userId: BOT, roomId: ROOM,
			accessToken: "offline", privateBinding: { backend: "new", deviceId: "VOICE" },
			allowAnySender: false, trustedSenders: [JIM] } as MatrixConfig;
		const liveCase = scenario.startsWith("live ");
		const requests: unknown[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			expect(new Headers(init.headers).get("X-CoAS-Matrix-Backend")).toBe("new");
			expect(init.redirect).toBe("error");
			if (url.endsWith("/state")) return Response.json([...raw, ...f.room.currentState.getStateEvents(EventType.GroupCallMemberPrefix).map(e => e.event)]);
			expect(url).toBe(config.homeserver + "/_matrix/client/v1/rtc/livekit/get_token");
			requests.push(JSON.parse(String(init.body)));
			if (scenario === "rate limited") return Response.json({ retry_after_ms: 10 }, { status: 429 });
			const claims = { sub: scenario === "bad token" ? "wrong" : msc4195MediaPeer(BOT, BOT + ":VOICE"),
				video: { room: LOCAL_SFU.sfuRoom, roomJoin: scenario !== "no join" },
				exp: Math.floor(Date.now() / 1000) + (scenario === "expired" ? -1 : scenario === "live short" ? 40 : liveCase ? 800 : 90) };
			return Response.json({ jwt: "offline." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture" });
		});
		cleanups.push(() => { vi.unstubAllGlobals(); });
		const auth = new AbortController();
		const media = vi.spyOn(echo, "echoParticipant");
		const timeoutCase = scenario === "startup timeout" || scenario === "stalled connect";
		let releaseConnect: (() => void) | undefined;
		const endCase = scenario.startsWith("remote end") || scenario === "local error";
		if (endCase) media.mockImplementation(async (_join, _sdk, _dtls, _signal, _deadline, ready, _timeout, evidence) => {
			ready?.();
			if (scenario === "remote end lookup") vi.spyOn(f.client, "getRoom").mockImplementationOnce(() => { throw new Error("lookup"); });
			evidence?.("drop_track", scenario === "local error" ? undefined : true);
			return false;
		});
		else if (!timeoutCase) media.mockImplementation(async (_join, _sdk, _dtls, signal) =>
			new Promise(resolve => signal.addEventListener("abort", () => resolve(true), { once: true })));
		// Real echo state machine and status sink; only the remote participant is absent.
		const sdk = {
			RoomEvent: new Proxy({}, { get: (_, name) => name }), ConnectionState: { CONN_CONNECTED: 1 },
			Room: class extends EventEmitter {
				localParticipant = { identity: msc4195MediaPeer(BOT, BOT + ":VOICE"), sid: "local", trackPublications: new Map() };
				remoteParticipants = new Map();
				name = LOCAL_SFU.sfuRoom;
				serverUrl = LOCAL_SFU.sfuUrl;
				isRecording = false;
				connectionState = 1;
				async connect() {
					if (scenario === "stalled connect") await new Promise<void>(resolve => { releaseConnect = resolve; });
				}
				async getSid() { return "room"; }
				async disconnect() {}
			},
		} as unknown as EchoOptions["sdk"];
		const status = vi.fn();
		const close = attachPrivateEcho(f.client, config, { bot: BOT, phone: scenario === "wrong device" ? PHONE : undefined, operator: JIM, roomId: ROOM,
			sfuUrl: LOCAL_SFU.sfuUrl, serverName: "pilot.example.invalid", endpoint: "v1", signal: auth.signal,
			sessionId: "fixture", dtlsConnected: 3, sdk, status,
			live: liveCase ? { authorize: vi.fn(), WebSocket: vi.fn() as never } : undefined, trust: "private-synapse-account" });
		cleanups.push(close);
		await flush();
		expect(f.client.store.getSyncToken()).toBe("saved");
		if (scenario === "later hydration") {
			f.room.currentState.setStateEvents(raw.map(item => new MatrixEvent({ ...item } as never)));
			f.completeSync("hydrated");
			await flush();
		}
		const ring = (n: number) => {
			member(JIM, scenario === "wrong device" ? "wrong" : n === 1 ? PHONE : "SECOND", "$phone" + n);
			f.deliver(f.ring({ id: "$audio" + n, parent: "$phone" + n, content: { "m.call.intent": scenario === "video" ? "video" : "audio",
				slot_id: scenario === "wrong slot" ? "m.call#OTHER" : n === 1 ? "m.call#ROOM" : undefined, lifetime: 90000, "m.mentions": { room: true } } }));
		};
		ring(1);
		await flush();
		expect(started).not.toHaveBeenCalled();
		expect(stopped).not.toHaveBeenCalled();
		if (scenario === "rate limited") await waitFor(() => expect(requests).toHaveLength(2));
		if (scenario !== "two calls" && scenario !== "leave failed" && scenario !== "later hydration" && !timeoutCase && !endCase && !liveCase) {
			expect(requests).toHaveLength(scenario === "rate limited" ? 2 : ["bad token", "expired", "no join"].includes(scenario) ? 1 : 0);
			expect(publish).not.toHaveBeenCalled();
			expect(media).not.toHaveBeenCalled();
			return;
		}
		for (const n of [1, 2]) {
			expect(requests[n-1]).toEqual({ room_id: ROOM, slot_id: "m.call#ROOM", member_id: BOT + ":VOICE", url: LOCAL_SFU.sfuUrl, server_name: "pilot.example.invalid" });
			expect(publish).toHaveBeenCalledTimes(n);
			expect(publish).toHaveBeenCalledWith([], publisher, { callIntent: "audio", manageMediaKeys: false, membershipEventExpiryMs: 90000 });
			member(BOT, "VOICE", "$own" + n);
			session.memberships = await MatrixRTCSession.sessionMembershipsForSlot(f.room, { application: "m.call", id: "ROOM" });
			expect(media).toHaveBeenCalledTimes(n - 1);
			f.completeSync("join" + n);
			await waitFor(() => expect(media).toHaveBeenCalledTimes(n));
			if (liveCase) {
				const signal = media.mock.calls[0]?.[3];
				const admitted = media.mock.calls[0]?.[8]?.admitted;
				expect(admitted?.()).toBe(true);
				expect(signal?.aborted).toBe(false);
				f.client.reEmitter.reEmit(f.room.currentState, [RoomStateEvent.Events]);
				if (scenario === "live expired" || scenario === "live short") {
					if (scenario === "live short") expect(status).toHaveBeenCalledWith("grant_short");
					const before = Date.now();
					vi.setSystemTime(before + (scenario === "live short" ? 41000 : 90000));
					expect(admitted?.()).toBe(false);
					vi.setSystemTime(before);
					await vi.advanceTimersByTimeAsync(scenario === "live short" ? 41000 : 90000);
					expect(signal?.aborted).toBe(true);
					break;
				}
				const order = scenario === "live lead first" ? [BOT, JIM] : [JIM, BOT];
				for (let i = 1; i <= 10; i++) {
					await vi.advanceTimersByTimeAsync(61000);
					for (const sender of order) {
						const state = f.room.currentState;
						const old = state.getStateEvents(EventType.GroupCallMemberPrefix).find(e => e.getSender() === sender);
						if (!old) throw new Error("missing seat");
						const content = old.getContent();
						state.setStateEvents([new MatrixEvent({ ...old.event, origin_server_ts: Date.now(), event_id: "$renew-" + sender + i,
							unsigned: { replaces_state: old.getId() }, content: { ...content, expires: 90000 * (i + 1),
								created_ts: content.created_ts ?? old.getTs(),
								...(scenario === "live replacement" ? { device_id: "OTHER" } : {}) } })]);
						if (scenario === "live replacement") break;
						session.memberships = await MatrixRTCSession.sessionMembershipsForSlot(f.room, { application: "m.call", id: "ROOM" });
						f.completeSync("refresh-" + sender + i);
						expect(admitted?.()).toBe(true);
						expect(signal?.aborted).toBe(false);
					}
					if (scenario === "live replacement") break;
				}
				if (scenario !== "live replacement") {
					expect(media).toHaveBeenCalledOnce();
					expect(requests).toHaveLength(1);
					member(JIM, PHONE, "$hangup", true);
				}
				expect(signal?.aborted).toBe(true);
				await waitFor(() => expect(status).toHaveBeenCalledWith("retired"));
				break;
			}
			if (endCase) {
				await vi.advanceTimersByTimeAsync(90);
				expect(leave).toHaveBeenCalledOnce();
				expect(status).toHaveBeenCalledWith("retired");
				if (scenario !== "remote end missing") {
					if (scenario === "remote end reused") member(JIM, PHONE, "$second");
					member(JIM, scenario === "remote end wrong device" ? "OTHER" : PHONE, "$gone", true);
					if (scenario === "remote end redial") member(JIM, PHONE, "$second");
					f.completeSync("clear");
				}
				await vi.advanceTimersByTimeAsync(1000);
				const labels = status.mock.calls.map(([stage]) => stage).filter(stage => ["peer_left", "media_failed"].includes(stage));
				expect(labels).toEqual([scenario === "remote end" || scenario === "remote end redial" ? "peer_left" : "media_failed"]);
				break;
			}
			if (timeoutCase) {
				await vi.advanceTimersByTimeAsync(12000);
				const stalled = scenario === "stalled connect";
				const end = stalled ? "fenced" : "retired";
				await vi.waitFor(() => expect(status).toHaveBeenCalledWith(end), { timeout: 3500 });
				releaseConnect?.();
				const stages = status.mock.calls.map(([stage]) => stage as string);
				expect(stages.filter(stage => stage.startsWith("wait_") || ["media_failed", "retired", "fenced"].includes(stage)))
					.toEqual([stalled ? "wait_connect" : "wait_peer", "media_failed", end]);
				expect(stages).not.toContain("media_ready");
				break;
			}
			member(JIM, n === 1 ? PHONE : "SECOND", "$gone" + n, true);
			session.memberships = await MatrixRTCSession.sessionMembershipsForSlot(f.room, { application: "m.call", id: "ROOM" });
			f.completeSync("hangup" + n);
			await waitFor(() => expect(leave).toHaveBeenCalledTimes(n));
			await flush();
			expect(status).toHaveBeenCalledWith(scenario === "leave failed" ? "fenced" : "retired");
			if (scenario === "leave failed") expect(status).not.toHaveBeenCalledWith("retired");
			if (n === 1) {
				ring(2);
				await flush();
				if (scenario === "leave failed") {
					expect(requests).toHaveLength(1);
					break;
				}
			}
		}
		await close();
		if (!timeoutCase) expect(status).not.toHaveBeenCalledWith(expect.stringMatching(/^wait_/));
		expect(stopped).not.toHaveBeenCalled();
	});

// Golden results from the independent isolated MSC4195 C-S issuer (no JWTs).
const CS_JIM = "@jim-fixture:pilot-issuer.invalid";
const CS_PHONE = "PINNED-PHONE";
const CS_PEER = "L2EZqVptS66junyKAAU2qObgOkhUSRnMoIn902VFF/k";

it("matches the MSC4195 vector and independent issuer publisher/subscriber identities", () => {
	expect(msc4195MediaPeer("@alice:example.com", "memberABC")).toBe("M3VnsLXrkbxIDINXO64u8PZzFyD9ZYFiQULR2dshWYs");
	expect(msc4195MediaPeer(CS_JIM, `${CS_JIM}:${CS_PHONE}`)).toBe(CS_PEER);
	expect(msc4195MediaPeer("@lead-fixture:pilot-issuer.invalid", "@lead-fixture:pilot-issuer.invalid:PINNED-VOICE"))
		.toBe("6V8QYYfp450vCVsFmiLt9QubAzpWYhkowZ8dpkLHVUo");
});

it.each(["verified C-S", "wrong device", "legacy peer", "dual transport", "older seat masks dual transport"])("applies explicit MSC4195 policy to classic state (%s)", async (scenario) => {
	const f = fixture({ trustedLocalSfu: { ...LOCAL_SFU, peerIdentity: "msc4195" }, operatorMxid: CS_JIM,
		operatorDeviceId: CS_PHONE, trustedSenders: [CS_JIM] }, null);
	const masking = scenario === "older seat masks dual transport";
	const dual = masking || scenario === "dual transport";
	if (masking) f.room.currentState.setStateEvents([new MatrixEvent({ type: EventType.GroupCallMemberPrefix,
		state_key: `_${BOT}_VOICE_m.call`, room_id: ROOM, sender: BOT, event_id: "$old-own", origin_server_ts: Date.now() - 1_000,
		content: { application: "m.call", call_id: "", scope: "m.room", device_id: "VOICE",
			focus_active: { type: "livekit", focus_selection: "multi_sfu" }, foci_preferred: [{ type: "livekit", url: LOCAL_SFU.sfuUrl }] },
	})]);
	f.room.currentState.setStateEvents([new MatrixEvent({ type: EventType.GroupCallMemberPrefix,
		state_key: `_${CS_JIM}_${CS_PHONE}_m.call`, room_id: ROOM, sender: CS_JIM, event_id: "$cs-member", origin_server_ts: Date.now(),
		content: { application: "m.call", call_id: "", device_id: CS_PHONE, scope: "m.room",
			focus_active: { type: "livekit", focus_selection: masking ? "oldest_membership" : "multi_sfu" },
			foci_preferred: [{ type: "livekit", url: LOCAL_SFU.sfuUrl,
				...(dual ? { livekit_service_url: "https://other.example.invalid/" } : {}) }] },
	})]);
	if (masking) {
		const [oldest, caller] = await MatrixRTCSession.sessionMembershipsForSlot(f.room, { application: "m.call", id: "ROOM" });
		if (!oldest || !caller) throw new Error("missing masking fixture membership");
		expect(caller.transports[0]).toHaveProperty("livekit_service_url");
		expect(caller.getTransport(oldest)).toEqual({ type: "livekit", url: LOCAL_SFU.sfuUrl });
	}
	f.issueTrustedLocalGrant.mockImplementationOnce(async (binding) => {
		const grant = f.makeLocalGrant(binding);
		const peer = scenario === "legacy peer" ? `${CS_JIM}:${CS_PHONE}` : CS_PEER;
		return { ...grant, join: { ...grant.join, peer }, receipt: { ...grant.receipt, mediaPeer: peer,
			authenticatedDeviceId: scenario === "wrong device" ? "WRONG-PHONE" : CS_PHONE } };
	});
	f.deliver(f.ring({ parent: "$cs-member" }));
	if (dual) {
		await flush();
		expect(f.issueTrustedLocalGrant).not.toHaveBeenCalled();
	} else {
		await waitFor(() => expect(f.issueTrustedLocalGrant).toHaveBeenCalledOnce());
		expect(f.issueTrustedLocalGrant.mock.calls[0]?.[0].mediaPeer).toBe(CS_PEER);
		if (scenario === "verified C-S") await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
		else await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	}
	if (scenario !== "verified C-S") expect(f.accept).not.toHaveBeenCalled();
});

it.each(["two calls", "wrong target", "wrong lead peer", "lead never committed", "leave unconfirmed", "partial leave sync", "failed leave sync"])("gates dynamic calls on lead join/leave (%s)", async (scenario) => {
	const f = fixture({ trustedLocalSfu: { sfuUrl: LOCAL_SFU.sfuUrl, peerIdentity: "msc4195" }, operatorDeviceId: undefined }, null);
	const session = f.client.matrixRTC.getRoomSession(f.room);
	const publish = vi.spyOn(session, "joinRoomSession").mockImplementation(() => {});
	const leave = vi.spyOn(session, "leaveRoomSession").mockImplementation(async () => {
		writeMember(BOT, "VOICE", "$left", {});
		const token = `leave-${leave.mock.calls.length}`;
		if (scenario === "failed leave sync") {
			f.client.store.setSyncToken(token);
			f.client.emit(ClientEvent.SyncUnexpectedError, new Error("fixture failed room state batch"));
		}
		if (scenario === "partial leave sync") f.client.store.setSyncToken(token);
		else f.completeSync(token);
		return scenario !== "leave unconfirmed";
	});
	const leadMemberId = `${BOT}:VOICE`;
	const publisher = { type: "m.livekit", url: LOCAL_SFU.sfuUrl };
	function writeMember(mxid: string, device: string, id: string, content?: IContent) {
		f.room.currentState.setStateEvents([new MatrixEvent({ type: EventType.GroupCallMemberPrefix,
			state_key: `_${mxid}_${device}_m.call`, room_id: ROOM, sender: mxid, event_id: id, origin_server_ts: Date.now(),
			content: content ?? { application: "m.call", call_id: "", device_id: device, scope: "m.room",
				focus_active: { type: "livekit", focus_selection: "multi_sfu" }, foci_preferred: [publisher] },
		})]);
	}
	function ring(device: string, n: number) {
		const proof = new AbortController();
		f.issueTrustedLocalGrant.mockImplementationOnce(async (binding) => {
			const g = f.makeLocalGrant(binding);
			const room = `room-${n}`;
			return { ...g, revoked: proof.signal, liveUntil: Date.now() + 60_000,
				receipt: { ...g.receipt, authenticatedDeviceId: device, sfuRoom: room }, join: { ...g.join, sfuRoom: room },
				target: { sessionId: g.receipt.sessionId, sfuUrl: LOCAL_SFU.sfuUrl, sfuRoom: scenario === "wrong target" ? "other-room" : room,
					mediaPeer: binding.mediaPeer, leadMemberId,
					leadMediaPeer: scenario === "wrong lead peer" ? "wrong" : (msc4195MediaPeer(BOT, leadMemberId) ?? "") },
			};
		});
		writeMember(JIM, device, `$member-${n}`);
		f.deliver(f.ring({ id: `$ring-${n}`, parent: `$member-${n}` }));
		return proof;
	}
	const first = ring(PHONE, 1);
	if (scenario === "wrong target" || scenario === "wrong lead peer") {
		await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
		expect(publish).not.toHaveBeenCalled();
		expect(f.accept).not.toHaveBeenCalled();
		return;
	}
	await waitFor(() => expect(publish).toHaveBeenCalledOnce());
	expect(publish).toHaveBeenCalledWith([], publisher, { manageMediaKeys: false, membershipEventExpiryMs: 350_000 });
	expect(f.accept).not.toHaveBeenCalled();
	if (scenario === "lead never committed") {
		first.abort();
		await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
		expect(f.accept).not.toHaveBeenCalled();
		return;
	}
	writeMember(BOT, "VOICE", "$lead-1");
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
	expect(f.accept.mock.calls[0]?.[4]).toBe("room-1");
	await vi.advanceTimersByTimeAsync(6_000);
	expect(f.hangup).not.toHaveBeenCalled(); // Short receipt expiry is not the media deadline.
	await vi.advanceTimersByTimeAsync(60_000);
	expect(f.hangup).toHaveBeenCalledOnce();
	if (scenario === "partial leave sync") {
		expect(f.leave).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(11_000);
	}
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	expect(leave.mock.invocationCallOrder[0]).toBeLessThan(f.leave.mock.invocationCallOrder[0] ?? -1);
	writeMember(JIM, PHONE, "$caller-left", {});
	const second = ring("WEB", 2);
	if (scenario === "leave unconfirmed" || scenario === "partial leave sync" || scenario === "failed leave sync") {
		expect(f.leave).toHaveBeenCalledWith(false);
		await flush();
		expect(f.issueTrustedLocalGrant).toHaveBeenCalledOnce();
		return;
	}
	await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
	writeMember(BOT, "VOICE", "$lead-2");
	await waitFor(() => expect(f.accept).toHaveBeenCalledTimes(2));
	expect(f.accept.mock.calls[1]?.[4]).toBe("room-2");
	second.abort();
	await waitFor(() => expect(f.leave).toHaveBeenCalledTimes(2));
});

it("denies a recycled issuer session nonce on a new same-device local ring", async () => {
	const f = fixture({ trustedLocalSfu: LOCAL_SFU });
	f.deliver(f.ring());
	await waitFor(() => expect(f.accept).toHaveBeenCalledOnce());
	f.proof.abort();
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	const previous = await f.issueTrustedLocalGrant.mock.results[0]?.value;
	if (!previous) throw new Error("fixture grant missing");
	f.issueTrustedLocalGrant.mockImplementationOnce(async (binding) => ({ ...f.makeLocalGrant(binding, previous.receipt.sessionId), revoked: new AbortController().signal }));
	f.room._unstable_addStickyEvents([membership("$second-member")]);
	f.deliver(f.ring({ id: "$second-ring", parent: "$second-member" }));
	await waitFor(() => expect(f.leave).toHaveBeenCalledTimes(2));
	expect(f.issueTrustedLocalGrant).toHaveBeenCalledTimes(2);
	expect(f.accept).toHaveBeenCalledOnce();
});

it("rejects a recycled issuer nonce after full Pi extension re-registration", async () => {
	const { f, lifecycle, media, install } = await installedVoice(true);
	await lifecycle("session_start");
	vi.setSystemTime(Date.now() + 1);
	f.deliver(f.ring());
	await waitFor(() => expect(spawn).toHaveBeenCalledOnce());
	await lifecycle("session_shutdown");
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	media[0]?.child.emit("close");
	const previous = await f.issueTrustedLocalGrant.mock.results[0]?.value;
	if (!previous) throw new Error("fixture grant missing");
	install();
	await lifecycle("session_start");
	vi.setSystemTime(Date.now() + 1);
	f.room._unstable_addStickyEvents([membership("$reinstalled-member")]);
	f.issueTrustedLocalGrant.mockImplementationOnce(async (binding) => ({ ...f.makeLocalGrant(binding, previous.receipt.sessionId), revoked: new AbortController().signal }));
	f.deliver(f.ring({ id: "$reinstalled-ring", parent: "$reinstalled-member" }));
	await waitFor(() => expect(f.leave).toHaveBeenCalledTimes(2));
	expect(spawn).toHaveBeenCalledOnce();
});

it.each([true, false])("trust-local lifecycle requires child DTLS-SRTP evidence (verified=%s)", async (verified) => {
	const { f, lifecycle, media, modelAnswer } = await installedVoice(true);
	await lifecycle("session_start");
	f.completeSync();
	expect(f.issueTrustedLocalGrant).not.toHaveBeenCalled(); // Membership alone is not a call.
	vi.setSystemTime(Date.now() + 1);
	f.deliver(f.ring());
	await waitFor(() => expect(spawn).toHaveBeenCalledOnce());
	const started = media[0];
	if (!started) throw new Error("fixture media missing");
	const { child, frames } = started;
	const [binding] = f.issueTrustedLocalGrant.mock.calls[0] ?? [];
	expect(binding).not.toHaveProperty("deviceId"); // Verified device is issuer evidence, not copied from the event.
	expect(spawn).toHaveBeenCalledWith("/fixture/python", ["child.py", "--trusted-local-sfu"], {
		shell: false, env: {}, stdio: ["pipe", "pipe", "ignore"],
	});
	expect(frames).toEqual([{ type: "join", url: LOCAL_SFU.sfuUrl, token: "fixture-only", peer: binding?.mediaPeer, policy: "trusted-local-sfu", sfuRoom: LOCAL_SFU.sfuRoom }]);
	child.stdout.write(`${JSON.stringify({ type: "ready", encrypted: false, policy: "trusted-local-sfu", dtlsSrtp: verified, sfuRoom: LOCAL_SFU.sfuRoom })}\n{"type":"start","id":1}\n{"type":"turn","id":1,"text":"Hello"}\n`);
	if (verified) {
		await waitFor(() => expect(frames.at(-1)).toEqual({ type: "reply", id: 1, text: "Spoken reply" }));
		f.proof.abort();
	} else expect(modelAnswer).not.toHaveBeenCalled();
	await waitFor(() => expect(f.leave).toHaveBeenCalledOnce());
	expect(f.attestDevice).not.toHaveBeenCalled();
	expect(child.kill).toHaveBeenCalledOnce();
	child.emit("close");
});

it("does not acquire a voice SDK session without explicit opt-in", async () => {
	vi.spyOn(matrixConfig, "loadMatrixConfig").mockReturnValue(null);
	const on = vi.fn();
	const getSession = vi.fn();
	installMatrixExtension({ on, registerCommand: vi.fn() } as never, { owner: { open: vi.fn() }, getSession });
	for (const [event, handler] of on.mock.calls) if (event === "session_start") await handler({}, { cwd: "/disposable", ui: { setStatus: vi.fn() } });
	expect(getSession).not.toHaveBeenCalled();
	expect(spawn).not.toHaveBeenCalled();
});
