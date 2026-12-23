// Offline fixture for real attachMatrixRtcRingAdmission (trusted-local-sfu dynamic
// MSC4195). Synthetic in-memory room/events only; no credentials, network or devices.
import { registerHooks } from "node:module";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

// Node 25: teach the resolver that relative ".js" specifiers inside .ts sources
// point at sibling .ts files. Must run before voice-ring.ts (and its deps) load.
registerHooks({
	resolve(specifier, context, nextResolve) {
		if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js")) {
			const jsPath = fileURLToPath(new URL(specifier, context.parentURL));
			const tsPath = jsPath.replace(/\.js$/, ".ts");
			if (existsSync(tsPath)) return { url: pathToFileURL(tsPath).href, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});

// No network, ever. The SDK must never touch a real homeserver.
globalThis.fetch = async () => {
	throw new Error("offline fixture: network disabled");
};

import { createClient, EventType, KnownMembership, MatrixEvent, RelationType, Room, RoomEvent, SyncState } from "matrix-js-sdk";
import { ClientEvent } from "matrix-js-sdk";

const ROOM = "!private:example.invalid";
const JIM = "@jim:example.invalid";
const BOT = "@gravitas:example.invalid";
const SFU_URL = "wss://pilot.example.invalid/";
const BOT_DEVICE = "VOICE";
const LEAD_MEMBER_ID = `${BOT}:${BOT_DEVICE}`;

const { attachMatrixRtcRingAdmission, msc4195MediaPeer } = await import("../extensions/pi-matrix/voice-ring.ts");

/**
 * Build a reusable offline Matrix ring fixture for the trusted-local-sfu dynamic
 * MSC4195 path (no static sfuRoom; the issuer preassigns a target per call).
 *
 * Returns everything the parent needs to attach the real admission:
 *   { client, policy, broker, ring(), leave(), close(), expected, proof, count }
 * The parent calls attachMatrixRtcRingAdmission(client, policy, broker, { accept }),
 * then `await ring()` to deliver a valid synthetic ring, then drives proof/count.
 *
 * Options:
 *   device          caller device id (default "PHONE")
 *   attestedDevice  authenticated device id the broker attests (default = device; use a
 *                   different value to exercise the wrong-device denial path)
 */
export async function ringFixture(options = {}) {
	const device = options.device ?? "PHONE";
	const attestedDevice = options.attestedDevice ?? device;

	const policy = {
		enabled: true,
		roomId: ROOM,
		sharedRoomId: "!shared:example.invalid",
		operatorMxid: JIM,
		operatorDeviceId: undefined,
		botMxid: BOT,
		trustedSenders: [JIM],
		trustedLocalSfu: { sfuUrl: SFU_URL, peerIdentity: "msc4195" },
	};

	const client = createClient({ baseUrl: "https://matrix.example.invalid", userId: BOT, deviceId: BOT_DEVICE });
	client.getSyncState = () => SyncState.Syncing;
	client.getSyncStateData = () => ({ catchingUp: false });

	const room = new Room(ROOM, client, BOT, { lazyLoadMembers: false });
	room.updateMyMembership(KnownMembership.Join);
	client.store.storeRoom(room);
	room.currentState.setStateEvents([
		new MatrixEvent({
			type: EventType.RoomJoinRules, state_key: "", room_id: ROOM, sender: BOT,
			origin_server_ts: Date.now(), content: { join_rule: "invite" },
		}),
		...["@jim:example.invalid", "@gravitas:example.invalid"].map((seat) =>
			new MatrixEvent({
				type: EventType.RoomMember, state_key: seat, room_id: ROOM, sender: BOT,
				origin_server_ts: Date.now(), content: { membership: "join" },
			})),
	]);
	client.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.TimelineReset]);

	// The real MSC4195 lead join/leave would talk to a homeserver; stub the SDK
	// session so the fixture stays offline. The lead membership is injected on join.
	const session = client.matrixRTC.getRoomSession(room);
	session.joinRoomSession = async () => {
		const roomName = current?.target.sfuRoom;
		if (roomName) queueMicrotask(() => writeLeadMembership(roomName));
	};
	let leaveSeq = 0;
	session.leaveRoomSession = async () => {
		// Vacate the bot lead so sessionMembershipsForSlot reports no own membership.
		room.currentState.setStateEvents([new MatrixEvent({
			type: EventType.GroupCallMemberPrefix, state_key: `_${BOT}_${BOT_DEVICE}_m.call`,
			room_id: ROOM, sender: BOT, event_id: `$lead-left-${++leaveSeq}`, origin_server_ts: Date.now(), content: {},
		})]);
		const token = `leave-${leaveSeq}`;
		client.store.setSyncToken(token);
		client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, { nextSyncToken: token, catchingUp: false });
		return true;
	};

	const proof = new AbortController();
	const count = { leaves: 0 };
	const expected = {
		roomId: ROOM,
		senderMxid: JIM,
		deviceId: device,
		mediaPeer: msc4195MediaPeer(JIM, `${JIM}:${device}`),
		leadMediaPeer: msc4195MediaPeer(BOT, LEAD_MEMBER_ID),
		sfuRoom: "",
	};

	let seq = 0;
	let syncSeq = 0;
	let current = null;
	let leadTimer = null;

	const writerMembership = (mxid, dev, id) => {
		const event = new MatrixEvent({
			type: EventType.GroupCallMemberPrefix,
			state_key: `_${mxid}_${dev}_m.call`,
			room_id: ROOM,
			sender: mxid,
			event_id: id,
			origin_server_ts: Date.now(),
			content: {
				application: "m.call", call_id: "", device_id: dev, scope: "m.room",
				focus_active: { type: "livekit", focus_selection: "multi_sfu" },
				foci_preferred: [{ type: "m.livekit", url: SFU_URL }],
			},
		});
		room.currentState.setStateEvents([event]);
	};

	const writeLeadMembership = (sfuRoom) => {
		writerMembership(BOT, BOT_DEVICE, `$lead-${sfuRoom}`);
	};

	const broker = {
		async issueTrustedLocalGrant(binding) {
			if (!current) return undefined;
			const { target } = current;
			const grant = {
				join: { url: SFU_URL, token: "fixture-only", peer: binding.mediaPeer, policy: "trusted-local-sfu", sfuRoom: target.sfuRoom },
				receipt: {
					...binding, authenticatedDeviceId: attestedDevice, sessionId: target.sessionId,
					sfuRoom: target.sfuRoom, verifiedAt: Date.now(), expiresAt: Date.now() + 5000,
				},
				target: {
					sessionId: target.sessionId, sfuUrl: SFU_URL, sfuRoom: target.sfuRoom,
					mediaPeer: binding.mediaPeer, leadMemberId: LEAD_MEMBER_ID, leadMediaPeer: expected.leadMediaPeer,
				},
				liveUntil: Date.now() + 60000,
				revoked: proof.signal,
				leave() { count.leaves++; },
			};
			return grant;
		},
	};

	const completeSync = (token = `T${++syncSeq}`) => {
		client.store.setSyncToken(token);
		client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, { nextSyncToken: token, catchingUp: false });
	};

	async function ring(opts = {}) {
		if (!opts.skipDelay) {
			const start = Date.now();
			while (Date.now() <= start) await delay(1); // ensure ring ts is strictly after attach time
		}
		seq++;
		const target = { sessionId: randomUUID(), sfuRoom: `room-${seq}` };
		current = { target };
		expected.sfuRoom = target.sfuRoom;
		const memberId = `$caller-member-${seq}`;
		writerMembership(JIM, device, memberId);
		const ts = Date.now();
		const ringEvent = new MatrixEvent({
			type: EventType.RTCNotification,
			room_id: ROOM,
			sender: JIM,
			event_id: `$ring-${seq}`,
			origin_server_ts: ts,
			content: {
				"m.mentions": { user_ids: [], room: true },
				"m.relates_to": { event_id: memberId, rel_type: RelationType.Reference },
				notification_type: "ring",
				sender_ts: ts,
				lifetime: 30000,
			},
		});
		client.emit(RoomEvent.Timeline, ringEvent, room, false, false, { liveEvent: true, timeline: room.getLiveTimeline() });
		completeSync();
	}

	function stop() {
		if (leadTimer) clearImmediate(leadTimer);
		leadTimer = null;
		try { client.matrixRTC.stop(); } catch { /* not started */ }
	}

	return {
		client,
		policy,
		broker,
		ring,
		leave() {
			const event = new MatrixEvent({ type: EventType.GroupCallMemberPrefix,
				state_key: `_${JIM}_${device}_m.call`, room_id: ROOM, sender: JIM,
				event_id: "$caller-left", origin_server_ts: Date.now(), content: {} });
			room.currentState.setStateEvents([event]);
			completeSync();
		},
		close: stop,
		expected,
		proof,
		count,
		attachMatrixRtcRingAdmission,
	};
}
