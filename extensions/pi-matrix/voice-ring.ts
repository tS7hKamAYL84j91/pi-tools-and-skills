import { createHash } from "node:crypto";
import {
	ClientEvent, EventType, HistoryVisibility, JoinRule, KnownMembership, type MatrixClient, type MatrixEvent, MatrixEventEvent,
	RelationType, RoomEvent, RoomStateEvent, RoomStickyEventsEvent, SyncState, type IRoomTimelineData, type Room, type StickyMatrixEvent,
} from "matrix-js-sdk";
import { EventShieldColour } from "matrix-js-sdk/lib/crypto-api/index.js";
import { MatrixRTCSession, MatrixRTCSessionEvent, parseCallNotificationContent, type CallMembership } from "matrix-js-sdk/lib/matrixrtc/index.js";
import { isMatrixSuppressed } from "./config.js";
import { matchesTrustedLocalSfu, type TrustedLocalSfuPolicy, type TrustedLocalVoiceJoin, type VoiceJoin } from "./voice-stdio.js";
import type { bindPiMatrixVoice } from "./voice-host.js";

export interface RingPolicy {
	readonly enabled?: boolean;
	readonly roomId: string;
	readonly sharedRoomId?: string;
	readonly operatorMxid: string;
	readonly operatorDeviceId?: string;
	/** Explicit separate policy for a non-E2EE private room; never a fallback. */
	readonly trustedLocalSfu?: TrustedLocalSfuPolicy;
	readonly trustedSenders: readonly string[];
	readonly botMxid: string;
	/** Optional expected room member, never a caller or an RTC/media participant. */
	readonly provisioningBotMxid?: string;
}

interface CallerBinding {
	readonly roomId: string;
	readonly senderMxid: string;
	readonly ringEventId: string;
	readonly membershipEventId: string;
	readonly slotId: "m.call#ROOM";
	readonly mediaPeer: string;
}

interface AdmittedCaller extends CallerBinding {
	readonly deviceId: string;
}

interface RingGrant<Join extends VoiceJoin | TrustedLocalVoiceJoin = VoiceJoin> {
	readonly join: Join;
	/** Aborts if the attested device, media, key or grant binding stops being valid. */
	readonly revoked: AbortSignal;
	/** Release only this grant and its owned MatrixRTC membership. */
	leave(): void | Promise<void>;
}

export interface EncryptedRingBroker {
	/** Attest this exact decrypted ring and current membership as the same verified device and media peer. */
	attestDevice(ring: MatrixEvent, membership: CallMembership, signal: AbortSignal): Promise<boolean>;
	/** Acquire an owned membership/grant for the authenticated call device; honour cancellation before returning a lease. */
	issueGrant(caller: AdmittedCaller, signal: AbortSignal): Promise<RingGrant | undefined>;
}

/** Issuer-verified account/room/session/peer evidence; the request and a clear ring are not proof. */
interface LocalReceipt extends CallerBinding {
	readonly authenticatedDeviceId: string;
	readonly sessionId: string;
	readonly sfuRoom: string;
	readonly verifiedAt: number;
	readonly expiresAt: number;
}

export interface TrustedLocalRingBroker {
	issueTrustedLocalGrant(binding: CallerBinding, signal: AbortSignal): Promise<TrustedLocalRingGrant | undefined>;
}

type TrustedLocalRingGrant = RingGrant<TrustedLocalVoiceJoin> & { readonly receipt: LocalReceipt };
export type RingBroker = EncryptedRingBroker | TrustedLocalRingBroker;

const RING_WINDOW_MS = 30_000;
const MAX_REPLAY_KEYS = 256;
const MAX_BATCH_CANDIDATES = 8;
const SLOT = { application: "m.call", id: "ROOM" };

declare global {
	// Same JS realm across Pi extension re-registration. Opaque issuer IDs only.
	var __pi_matrix_local_sfu_receipts__: Map<string, number> | undefined;
}

function rememberLocalReceipt(receipt: LocalReceipt): boolean {
	globalThis.__pi_matrix_local_sfu_receipts__ ??= new Map();
	const receipts = globalThis.__pi_matrix_local_sfu_receipts__;
	const now = Date.now();
	for (const [id, expiry] of receipts) if (now >= expiry) receipts.delete(id);
	if (now >= receipt.expiresAt || receipts.has(receipt.sessionId) || receipts.size >= MAX_REPLAY_KEYS) return false;
	receipts.set(receipt.sessionId, receipt.expiresAt);
	return true;
}

/** MSC4195 participant mapping: canonical JSON of two strings, standard unpadded Base64. Not authentication. */
export function msc4195MediaPeer(sender: string, memberId: string): string | undefined {
	const tuple = [sender, memberId];
	if (tuple.some((value) => !value || value.length > 255 || Buffer.from(value, "utf8").toString("utf8") !== value)) return;
	return createHash("sha256").update(JSON.stringify(tuple), "utf8").digest("base64").replace(/=+$/, "");
}

function directed(content: ReturnType<typeof parseCallNotificationContent>, botMxid: string): boolean {
	const mentions = content["m.mentions"];
	if (!mentions) return false;
	const ids = mentions.user_ids ?? [];
	if (!Array.isArray(ids) || (ids.length !== 0 && (ids.length !== 1 || ids[0] !== botMxid))) return false;
	// SDK 41.9 rings the room. The exact trusted lead roster and two-party RTC gate establish direction.
	return mentions.room === true || ids.length === 1;
}

/**
 * @public
 * Attach only from the trusted private-call bootstrap, to an already-syncing SDK
 * client and the single durable Pi voice host. No Matrix text handler, account
 * setup, calls, or token acquisition are registered here.
 */
export function attachMatrixRtcRingAdmission(
	client: MatrixClient,
	policy: RingPolicy,
	broker: RingBroker,
	voice: Pick<ReturnType<typeof bindPiMatrixVoice>, "accept">,
): { close(): void } | undefined {
	const { enabled, roomId, sharedRoomId, operatorMxid, operatorDeviceId, botMxid, provisioningBotMxid } = policy;
	const trustedLocalSfu = policy.trustedLocalSfu && { ...policy.trustedLocalSfu };
	if (trustedLocalSfu?.peerIdentity !== undefined && trustedLocalSfu.peerIdentity !== "msc4195") return;
	const localBroker = trustedLocalSfu && "issueTrustedLocalGrant" in broker ? broker : undefined;
	const encryptedBroker = !trustedLocalSfu && "issueGrant" in broker ? broker : undefined;
	if (trustedLocalSfu ? !localBroker || !matchesTrustedLocalSfu(trustedLocalSfu.sfuUrl, trustedLocalSfu) : !encryptedBroker || !operatorDeviceId) return;
	const roster = new Set([operatorMxid, botMxid]);
	if (provisioningBotMxid !== undefined) {
		if (!/^@[^:\s]+:[^\s]+$/.test(provisioningBotMxid) || roster.has(provisioningBotMxid)) return;
		roster.add(provisioningBotMxid);
	}
	const botDeviceId = client.getDeviceId();
	if (enabled !== true || isMatrixSuppressed() || !roomId || roomId === sharedRoomId ||
		!policy.trustedSenders.includes(operatorMxid) || operatorMxid === botMxid || !botDeviceId || client.getUserId() !== botMxid) return;
	const synced = () => client.getSyncState() === SyncState.Syncing && client.getSyncStateData()?.catchingUp === false;
	const targetRoom = client.getRoom(roomId);
	if (!targetRoom || !synced()) return;
	const room = targetRoom;
	const session = client.matrixRTC.getRoomSession(room);
	let armedAt = Date.now();
	let wasSynced = true;
	let gap = false;
	let batchOpen = false;
	let expectedToken: string | undefined;
	let errored = false;
	const queued: { event: MatrixEvent; observedAt: number }[] = [];
	const seen = new Map<string, number>();
	let closed = false;
	let processing = false;
	let retiring = false;
	let active: { caller: AdmittedCaller; abort: AbortController; granted?: boolean; handle?: { hangup(): void } } | undefined;

	// The SDK advances its store sync token before processing a batch's timeline events, so admission
	// is only valid while the store token still equals the last completed Sync's nextSyncToken.
	const tokenOk = (): boolean => {
		const t = expectedToken;
		return !errored && typeof t === "string" && t.length > 0 && client.store.getSyncToken() === t;
	};

	const privateRoom = (): boolean => {
		if (closed || policy.enabled !== true || isMatrixSuppressed() || !policy.trustedSenders.includes(operatorMxid) ||
			!synced() || client.getRoom(roomId) !== room || room.getMyMembership() !== KnownMembership.Join) return false;
		if (trustedLocalSfu ? room.hasEncryptionStateEvent() : !room.hasEncryptionStateEvent() || !client.getCrypto()) return false;
		if (!room.membersLoaded() || room.getJoinedMemberCount() !== roster.size ||
			!room.currentState.getStateEvents(EventType.RoomJoinRules, "") || room.getJoinRule() !== JoinRule.Invite ||
			room.getHistoryVisibility() === HistoryVisibility.WorldReadable) return false;
		const joined = room.getJoinedMembers();
		return joined.length === roster.size && joined.every((member) => roster.has(member.userId));
	};

	function memberForCall(memberships = session.memberships): { member: CallMembership; mediaPeer: string } | undefined {
		const remote = memberships.filter((m) => m.userId !== botMxid);
		const own = memberships.filter((m) => m.userId === botMxid);
		if (remote.length !== 1 || own.length > 1 || own.some((m) => m.deviceId !== botDeviceId || m.isExpired())) return;
		const member = remote[0];
		if (member?.userId !== operatorMxid || !member.deviceId.trim() || (operatorDeviceId && member.deviceId !== operatorDeviceId) ||
			member.isExpired() || member.slotId !== "m.call#ROOM") return;
		if (trustedLocalSfu?.peerIdentity === "msc4195") {
			const pinned = (transport: ReturnType<CallMembership["getTransport"]>) => Boolean(transport &&
				(transport.type === "m.livekit" || transport.type === "livekit") && !("livekit_service_url" in transport) &&
				"url" in transport && typeof transport.url === "string" && matchesTrustedLocalSfu(transport.url, trustedLocalSfu));
			// The SDK can select an older member's route; that does not bless the caller's own fallback.
			const advertised = member.transports;
			if (!advertised?.length || !advertised.every(pinned)) return;
			try { if (!pinned(member.getTransport(memberships[0] ?? member))) return; } catch { return; }
			const mediaPeer = msc4195MediaPeer(operatorMxid, member.memberId);
			return mediaPeer ? { member, mediaPeer } : undefined;
		}
		return member.rtcBackendIdentity ? { member, mediaPeer: member.rtcBackendIdentity } : undefined;
	}

	function revoke(): void {
		const call = active;
		active = undefined;
		call?.abort.abort();
		call?.handle?.hangup();
	}

	function stillAdmitted(caller: AdmittedCaller, memberships?: CallMembership[]): boolean {
		const current = memberForCall(memberships);
		return privateRoom() && current?.member.eventId === caller.membershipEventId &&
			current.member.deviceId === caller.deviceId && current.mediaPeer === caller.mediaPeer;
	}

	function recheck(): void {
		if (active && !stillAdmitted(active.caller)) revoke();
	}

	async function processRing(event: MatrixEvent, observedAt: number): Promise<void> {
		let call: typeof active;
		let deadline: NodeJS.Timeout | undefined;
		try {
			const ts = event.getTs();
			if (batchOpen || !tokenOk() || !privateRoom() || ts <= armedAt || Date.now() - ts >= RING_WINDOW_MS) return;
			if (!trustedLocalSfu) await client.decryptEventIfNeeded(event);
			if (batchOpen || !privateRoom() || event.getType() !== EventType.RTCNotification || event.isRedacted() || event.isDecryptionFailure()) return;
			const ringEventId = event.getId();
			const relation = event.getRelation();
			const current = memberForCall(await MatrixRTCSession.sessionMembershipsForSlot(room, SLOT));
			if (batchOpen || ts <= armedAt || !privateRoom() || !ringEventId || ringEventId.length > 255 || !current || current.member.eventId.length > 255 ||
				relation?.rel_type !== RelationType.Reference || relation.event_id !== current.member.eventId) return;
			const { member, mediaPeer } = current;
			const ring = parseCallNotificationContent(event.getContent());
			if (ring.notification_type !== "ring" || !directed(ring, botMxid) || !Number.isFinite(ring.sender_ts) ||
				!Number.isFinite(ring.lifetime) || ring.lifetime <= 0 || !Number.isFinite(member.createdTs()) ||
				member.createdTs() > ts || ts - member.createdTs() >= RING_WINDOW_MS) return;
			const expires = Math.min(member.createdTs() + RING_WINDOW_MS,
				Math.min(ts, ring.sender_ts) + Math.min(ring.lifetime, RING_WINDOW_MS));
			const now = Date.now();
			if (now >= expires || ring.sender_ts > observedAt + RING_WINDOW_MS) return;
			for (const [id, expiry] of seen) if (now >= expiry) seen.delete(id);
			if (seen.has(ringEventId) || seen.has(member.eventId) || seen.size + 2 > MAX_REPLAY_KEYS) return;
			seen.set(ringEventId, ts + RING_WINDOW_MS);

			const binding: CallerBinding = Object.freeze({ roomId, senderMxid: operatorMxid,
				ringEventId, membershipEventId: member.eventId, slotId: "m.call#ROOM", mediaPeer });
			const caller: AdmittedCaller = Object.freeze({ ...binding, deviceId: member.deviceId });
			call = { caller, abort: new AbortController() };
			active = call;
			deadline = setTimeout(revoke, expires - now).unref();
			const { signal } = call.abort;
			const valid = () => !signal.aborted && !batchOpen && ts > armedAt && Date.now() < expires && !event.isRedacted() && privateRoom() && tokenOk();
			let grant: RingGrant | TrustedLocalRingGrant | undefined;
			if (localBroker) {
				if (!valid()) return;
				grant = await localBroker.issueTrustedLocalGrant(binding, signal);
			} else if (encryptedBroker) {
				const shield = await client.getCrypto()?.getEncryptionInfoForEvent(event);
				// The shield is not a device ID or a media-participant binding.
				if (shield?.shieldColour !== EventShieldColour.NONE || shield.shieldReason !== null || !valid()) return;
				if (await encryptedBroker.attestDevice(event, member, signal) !== true || !valid()) return;
				seen.set(member.eventId, member.createdTs() + RING_WINDOW_MS);
				grant = await encryptedBroker.issueGrant(caller, signal);
			}
			if (!grant) return;
			const proof = grant.revoked instanceof AbortSignal ? grant.revoked : undefined;
			const invalidate = () => { if (active === call) revoke(); };
			const leave = () => {
				proof?.removeEventListener("abort", invalidate);
				retiring = true;
				void Promise.resolve().then(() => grant.leave()).then(
					() => { retiring = false; },
					() => { /* Unknown membership state: keep this binding closed to new grants. */ },
				);
			};
			if (signal.aborted) { leave(); return; }
			signal.addEventListener("abort", leave, { once: true });
			if (!proof || proof.aborted || typeof grant.leave !== "function" || grant.join?.peer !== caller.mediaPeer || !valid()) return;
			const localReceipt = () => {
				if (!trustedLocalSfu) return !("policy" in grant.join);
				if (!("receipt" in grant) || !("policy" in grant.join) || grant.join.policy !== "trusted-local-sfu" ||
					!matchesTrustedLocalSfu(grant.join.url, trustedLocalSfu)) return false;
				const receipt = grant.receipt;
				const now = Date.now();
				return receipt?.roomId === binding.roomId && receipt.senderMxid === binding.senderMxid &&
					receipt.ringEventId === binding.ringEventId && receipt.membershipEventId === binding.membershipEventId && receipt.mediaPeer === binding.mediaPeer &&
					receipt.slotId === binding.slotId && receipt.authenticatedDeviceId === caller.deviceId &&
					typeof receipt.sessionId === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(receipt.sessionId) &&
					receipt.sfuRoom === trustedLocalSfu.sfuRoom && grant.join.sfuRoom === trustedLocalSfu.sfuRoom &&
					Number.isSafeInteger(receipt.verifiedAt) && Number.isSafeInteger(receipt.expiresAt) &&
					receipt.verifiedAt >= ts && receipt.verifiedAt <= now && now < receipt.expiresAt && receipt.expiresAt - receipt.verifiedAt <= RING_WINDOW_MS;
			};
			if (!localReceipt()) return;
			seen.set(member.eventId, member.createdTs() + RING_WINDOW_MS);
			proof.addEventListener("abort", invalidate, { once: true });
			call.granted = true;
			const latest = await MatrixRTCSession.sessionMembershipsForSlot(room, SLOT);
			if (!valid() || !localReceipt() || !stillAdmitted(caller, latest)) return;
			if (trustedLocalSfu && "receipt" in grant && !rememberLocalReceipt(grant.receipt)) return;
			const readyBy = trustedLocalSfu && "receipt" in grant ? grant.receipt.expiresAt : undefined;
			const handle = voice.accept(caller, grant.join, invalidate, readyBy);
			if (active !== call) handle?.hangup();
			else call.handle = handle;
		} catch {
			// Untrusted SDK payloads and broker failures never become raw diagnostics.
		} finally {
			clearTimeout(deadline);
			if (call && active === call && !call.handle) revoke();
		}
	}

	async function drain(batch: typeof queued): Promise<void> {
		processing = true;
		try {
			for (const { event, observedAt } of batch) {
				if (active || closed || batchOpen || retiring) return;
				await processRing(event, observedAt);
			}
		} finally { processing = false; }
	}

	const timeline = (event: MatrixEvent, source: Room | undefined, atStart: boolean | undefined, removed: boolean, data: IRoomTimelineData) => {
		if (source !== room || atStart || removed || data?.liveEvent !== true || event.status !== null) return;
		batchOpen = true;
		if (gap || processing || active || retiring || queued.length >= MAX_BATCH_CANDIDATES || !privateRoom() ||
			event.getRoomId() !== roomId || event.getSender() !== operatorMxid ||
			event.getWireType() !== (trustedLocalSfu ? EventType.RTCNotification : EventType.RoomMessageEncrypted)) return;
		const now = Date.now();
		const ts = event.getTs();
		if (!Number.isFinite(ts) || ts <= armedAt || ts > now || now - ts >= RING_WINDOW_MS) return;
		queued.push({ event, observedAt: now });
	};
	const remoteMembershipEvent = (event: MatrixEvent) => event.getSender() !== botMxid &&
		(event.getType() === EventType.RTCMembership || event.getType() === EventType.GroupCallMemberPrefix);
	const stateChanged = (event: MatrixEvent, state: { roomId: string }) => {
		if (state.roomId !== roomId) return;
		batchOpen = true;
		if (remoteMembershipEvent(event)) revoke();
		else recheck();
	};
	const stickyChanged = (added: StickyMatrixEvent[], updated: { current: StickyMatrixEvent; previous: StickyMatrixEvent }[], removed: StickyMatrixEvent[]) => {
		const changes = [...added, ...removed, ...updated.map((e) => e.current)];
		if (changes.some((event) => event.getType() === EventType.RTCMembership)) batchOpen = true;
		if (changes.some(remoteMembershipEvent)) revoke();
	};
	const redacted = (event: MatrixEvent) => {
		if (active && (event.getId() === active.caller.ringEventId || event.getId() === active.caller.membershipEventId)) revoke();
	};
	const timelineReset = (source: Room | undefined) => {
		if (source !== room) return;
		gap = true;
		batchOpen = true;
		armedAt = Date.now();
		queued.length = 0;
		revoke();
	};
	const syncChanged = (_state: SyncState, _prev: SyncState | null, data?: { nextSyncToken?: string }) => {
		// The SDK applies room summary and sticky memberships after timeline events.
		const live = synced();
		const token = data?.nextSyncToken;
		const clean = live && !errored && typeof token === "string" && token.length > 0 && client.store.getSyncToken() === token;
		const eligible = clean && wasSynced && !gap;
		if (!eligible) armedAt = Date.now();
		if (!clean) revoke();
		expectedToken = clean ? token : undefined;
		errored = false;
		wasSynced = live;
		gap = false;
		batchOpen = false;
		recheck();
		const batch = queued.splice(0);
		if (eligible && !processing && !active && !retiring && batch.length) void drain(batch);
	};
	const unexpectedError = () => {
		errored = true;
		expectedToken = undefined;
		armedAt = Date.now();
		queued.length = 0;
		revoke();
	};
	const keyChanged = () => { if (active?.granted) revoke(); };
	client.on(RoomEvent.Timeline, timeline);
	client.on(RoomEvent.TimelineReset, timelineReset);
	client.on(RoomStateEvent.Events, stateChanged);
	client.on(RoomStateEvent.Members, stateChanged);
	client.on(ClientEvent.Sync, syncChanged);
	client.on(ClientEvent.SyncUnexpectedError, unexpectedError);
	session.on(MatrixRTCSessionEvent.MembershipsChanged, recheck);
	session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, keyChanged);
	room.on(RoomEvent.MyMembership, recheck);
	room.on(RoomStickyEventsEvent.Update, stickyChanged);
	room.on(MatrixEventEvent.BeforeRedaction, redacted);
	return {
		close() {
			closed = true;
			revoke();
			client.off(RoomEvent.Timeline, timeline);
			client.off(RoomEvent.TimelineReset, timelineReset);
			client.off(RoomStateEvent.Events, stateChanged);
			client.off(RoomStateEvent.Members, stateChanged);
			client.off(ClientEvent.Sync, syncChanged);
			client.off(ClientEvent.SyncUnexpectedError, unexpectedError);
			session.off(MatrixRTCSessionEvent.MembershipsChanged, recheck);
			session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, keyChanged);
			room.off(RoomEvent.MyMembership, recheck);
			room.off(RoomStickyEventsEvent.Update, stickyChanged);
			room.off(MatrixEventEvent.BeforeRedaction, redacted);
			queued.length = 0;
			seen.clear();
		},
	};
}
