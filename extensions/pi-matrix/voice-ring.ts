import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
	ClientEvent, EventType, HistoryVisibility, JoinRule, KnownMembership, type MatrixClient, type MatrixEvent, MatrixEventEvent,
	RelationType, RoomEvent, RoomStateEvent, RoomStickyEventsEvent, SyncState, type IRoomTimelineData, type Room, type StickyMatrixEvent,
} from "matrix-js-sdk";
import { EventShieldColour } from "matrix-js-sdk/lib/crypto-api/index.js";
import { MatrixRTCSession, MatrixRTCSessionEvent, parseCallNotificationContent, type CallMembership } from "matrix-js-sdk/lib/matrixrtc/index.js";
import { isMatrixSuppressed } from "./config.js";
import { isMxid } from "./primitives.js";
import type { bindPiMatrixVoice } from "./voice-host.js";
import { matchesTrustedLocalSfu, type TrustedLocalSfuPolicy, type TrustedLocalVoiceJoin, type VoiceJoin } from "./voice-stdio.js";

export interface RingPolicy {
	readonly enabled?: boolean;
	readonly roomId: string;
	readonly sharedRoomId?: string;
	readonly operatorMxid: string;
	readonly operatorDeviceId?: string;
	readonly trustedLocalSfu?: TrustedLocalSfuPolicy;
	readonly trustedSenders: readonly string[];
	readonly botMxid: string;
	readonly provisioningBotMxid?: string;
	readonly audioEcho?: boolean;
	readonly conversation?: boolean;
}

interface CallerBinding {
	readonly roomId: string;
	readonly senderMxid: string;
	readonly ringEventId: string;
	readonly membershipEventId: string;
	readonly slotId: "m.call#ROOM";
	readonly mediaPeer: string;
}

interface AdmittedCaller extends CallerBinding { readonly deviceId: string; }

interface RingGrant<Join extends VoiceJoin | TrustedLocalVoiceJoin = VoiceJoin> {
	readonly join: Join;
	readonly revoked: AbortSignal;
	leave(leadLeft?: boolean): void | Promise<void>;
}

export interface EncryptedRingBroker {
	attestDevice(ring: MatrixEvent, membership: CallMembership, signal: AbortSignal): Promise<boolean>;
	issueGrant(caller: AdmittedCaller, signal: AbortSignal): Promise<RingGrant | undefined>;
}

interface LocalReceipt extends CallerBinding {
	readonly authenticatedDeviceId?: string;
	readonly accountDeviceId?: string;
	readonly sessionId: string;
	readonly sfuRoom: string;
	readonly verifiedAt: number;
	readonly expiresAt: number;
}

export interface TrustedLocalRingBroker {
	issueTrustedLocalGrant(binding: CallerBinding, signal: AbortSignal): Promise<
		(TrustedLocalRingGrant & { receipt: { authenticatedDeviceId: string } }) | undefined>;
}

export interface EchoRingBroker {
	issueTrustedLocalGrant(binding: CallerBinding, signal: AbortSignal): Promise<
		(TrustedLocalRingGrant & { receipt: { accountDeviceId: string } }) | undefined>;
}

type TrustedLocalRingGrant = RingGrant<TrustedLocalVoiceJoin> & {
	readonly receipt: LocalReceipt;
	readonly liveUntil?: number;
	readonly canJoin?: () => boolean;
	readonly target?: {
		readonly sessionId: string; readonly sfuUrl: string; readonly sfuRoom: string;
		readonly mediaPeer: string; readonly leadMemberId: string; readonly leadMediaPeer: string;
	};
};
export type RingBroker = EncryptedRingBroker | TrustedLocalRingBroker;
export type RingStage = "none" | "timeline_filtered" | "member_filtered" | "directed_filtered"
	| "target_requested" | "target_absent" | "lease_denied" | "receipt_filtered" | "lead_join_failed"
	| "open" | "media_ready" | "media_failed" | "retired" | "fenced";

const RING_WINDOW_MS = 30_000;
const MAX_REPLAY_KEYS = 256;
const MAX_BATCH_CANDIDATES = 8;
const SLOT = { application: "m.call", id: "ROOM" };
const SESSION_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;

declare global {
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

/** MSC4195 participant mapping: canonical JSON of `[sender, memberId]`, unpadded base64 SHA-256. */
export function msc4195MediaPeer(sender: string, memberId: string): string | undefined {
	const tuple = [sender, memberId];
	if (tuple.some((v) => !v || v.length > 255 || Buffer.from(v, "utf8").toString("utf8") !== v)) return;
	return createHash("sha256").update(JSON.stringify(tuple), "utf8").digest("base64").replace(/=+$/, "");
}

function directed(content: ReturnType<typeof parseCallNotificationContent>, botMxid: string): boolean {
	const mentions = content["m.mentions"];
	if (!mentions) return false;
	const ids = mentions.user_ids ?? [];
	return Array.isArray(ids) && (ids.length === 0 || (ids.length === 1 && ids[0] === botMxid))
		&& (mentions.room === true || ids.length === 1);
}

type EventSource = readonly [{ on(event: never, fn: () => void): unknown; off(event: never, fn: () => void): unknown }, unknown];

/** Event-driven condition waiter: evaluates immediately and on each listed SDK event until deadline or abort. */
function waitForCondition(
	sources: readonly EventSource[],
	deadlineMs: number,
	check: () => Promise<boolean>,
	signal?: AbortSignal,
	shouldAbort?: () => boolean,
): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		let running = false;
		let queued = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			for (const [emitter, event] of sources) emitter.off(event as never, poke);
			resolve(ok);
		};
		const onAbort = () => finish(false);
		const evaluate = async () => {
			if (settled) return;
			if (signal?.aborted || shouldAbort?.() || Date.now() >= deadlineMs) return finish(false);
			if (running) { queued = true; return; }
			running = true;
			queued = false;
			try {
				if (await check()) return finish(true);
			} catch { return finish(false); }
			running = false;
			if (settled) return;
			if (signal?.aborted || shouldAbort?.() || Date.now() >= deadlineMs) return finish(false);
			if (queued) void evaluate();
		};
		const poke = () => { void evaluate(); };
		const remaining = deadlineMs - Date.now();
		if (remaining <= 0 || signal?.aborted || shouldAbort?.()) { resolve(false); return; }
		const timer = setTimeout(() => finish(false), remaining).unref();
		signal?.addEventListener("abort", onAbort, { once: true });
		for (const [emitter, event] of sources) emitter.on(event as never, poke);
		void evaluate();
	});
}

function validateLocalReceipt(
	grant: RingGrant | TrustedLocalRingGrant,
	binding: CallerBinding,
	caller: AdmittedCaller,
	ts: number,
	trustedLocalSfu: TrustedLocalSfuPolicy | undefined,
	leadMemberId: string,
	leadMediaPeer: string | undefined,
	accountEcho: boolean,
	conversation: boolean,
): boolean {
	if (!trustedLocalSfu) return !("policy" in grant.join);
	if (!("receipt" in grant) || !("policy" in grant.join) || grant.join.policy !== "trusted-local-sfu"
		|| !matchesTrustedLocalSfu(grant.join.url, trustedLocalSfu)) return false;
	const { receipt, target, liveUntil } = grant;
	const now = Date.now();
	if (trustedLocalSfu.sfuRoom === undefined && (!target || trustedLocalSfu.peerIdentity !== "msc4195"
		|| typeof liveUntil !== "number" || !Number.isSafeInteger(liveUntil) || liveUntil <= now || liveUntil - now > (conversation ? 670_000 : 300_000)
		|| !target.sfuRoom || !leadMediaPeer || target.leadMediaPeer !== leadMediaPeer || target.leadMemberId !== leadMemberId
		|| target.sessionId !== receipt?.sessionId || target.mediaPeer !== caller.mediaPeer
		|| !matchesTrustedLocalSfu(target.sfuUrl, { ...trustedLocalSfu, sfuRoom: target.sfuRoom }))) return false;
	const sfuRoom = trustedLocalSfu.sfuRoom ?? target?.sfuRoom;
	return receipt?.roomId === binding.roomId && receipt.senderMxid === binding.senderMxid
		&& receipt.ringEventId === binding.ringEventId && receipt.membershipEventId === binding.membershipEventId
		&& receipt.mediaPeer === binding.mediaPeer && receipt.slotId === binding.slotId
		&& (accountEcho ? receipt.accountDeviceId === caller.deviceId : receipt.authenticatedDeviceId === caller.deviceId)
		&& typeof receipt.sessionId === "string"
		&& SESSION_ID_RE.test(receipt.sessionId) && receipt.sfuRoom === sfuRoom && grant.join.sfuRoom === sfuRoom
		&& Number.isSafeInteger(receipt.verifiedAt) && Number.isSafeInteger(receipt.expiresAt)
		&& receipt.verifiedAt >= ts && receipt.verifiedAt <= now && now < receipt.expiresAt
		&& receipt.expiresAt - receipt.verifiedAt <= RING_WINDOW_MS;
}

/** @public Attach MatrixRTC ring admission to a synced SDK client and single Pi voice host. */
export function attachMatrixRtcRingAdmission(
	client: MatrixClient,
	policy: RingPolicy,
	broker: RingBroker | EchoRingBroker,
	voice: Pick<ReturnType<typeof bindPiMatrixVoice>, "accept">,
	onStage?: (stage: RingStage) => void,
): { close(): void; drained(): Promise<void>; isReady(): boolean; canForward(): boolean } | undefined {
	const stage = (value: RingStage) => { try { onStage?.(value); } catch { /* diagnostics never alter admission */ } };
	const { enabled, roomId, sharedRoomId, operatorMxid, operatorDeviceId, botMxid, provisioningBotMxid } = policy;
	const trustedLocalSfu = policy.trustedLocalSfu && { ...policy.trustedLocalSfu };
	if (trustedLocalSfu?.peerIdentity !== undefined && trustedLocalSfu.peerIdentity !== "msc4195") return;
	const localBroker = trustedLocalSfu && "issueTrustedLocalGrant" in broker ? broker : undefined;
	const encryptedBroker = !trustedLocalSfu && "issueGrant" in broker ? broker : undefined;
	if (trustedLocalSfu ? !localBroker || !matchesTrustedLocalSfu(trustedLocalSfu.sfuUrl, trustedLocalSfu) : !encryptedBroker || !operatorDeviceId) return;

	if (policy.conversation && !policy.audioEcho) return;
	if (policy.audioEcho && (provisioningBotMxid || trustedLocalSfu?.peerIdentity !== "msc4195" || trustedLocalSfu.sfuRoom !== undefined)) return;
	const roster = new Set([operatorMxid, botMxid]);
	if (provisioningBotMxid !== undefined) {
		if (!isMxid(provisioningBotMxid) || roster.has(provisioningBotMxid)) return;
		roster.add(provisioningBotMxid);
	}
	const botDeviceId = client.getDeviceId();
	if (enabled !== true || isMatrixSuppressed() || !roomId || roomId === sharedRoomId
		|| !policy.trustedSenders.includes(operatorMxid) || operatorMxid === botMxid || !botDeviceId || client.getUserId() !== botMxid) return;
	const synced = () => client.getSyncState() === SyncState.Syncing && client.getSyncStateData()?.catchingUp === false;
	const targetRoom = client.getRoom(roomId);
	if (!targetRoom || !synced()) return;

	const room = targetRoom;
	const session = client.matrixRTC.getRoomSession(room);
	const leadMemberId = `${botMxid}:${botDeviceId}`;
	const leadMediaPeer = msc4195MediaPeer(botMxid, leadMemberId);
	let armedAt = Date.now();
	let wasSynced = true;
	let gap = false;
	let batchOpen = false;
	let expectedToken: string | undefined;
	let errored = false;
	let closed = false;
	let processing = false;
	let retiring = false;
	let released = Promise.resolve();
	let processingBatch = Promise.resolve();
	const queued: { event: MatrixEvent; observedAt: number }[] = [];
	const seen = new Map<string, number>();
	type Seat = { id: string; created: number; until: number };
	let active: { liveUntil?: number; seats?: Map<string, Seat>; expiry?: NodeJS.Timeout; caller: AdmittedCaller; abort: AbortController; granted?: boolean; lead?: CallMembership; liveTimer?: NodeJS.Timeout; handle?: { hangup(): void } } | undefined;

	const pinnedTransport = (t: ReturnType<CallMembership["getTransport"]>): boolean =>
		Boolean(trustedLocalSfu && t && (t.type === "m.livekit" || t.type === "livekit")
			&& !("livekit_service_url" in t) && "url" in t && typeof t.url === "string"
			&& matchesTrustedLocalSfu(t.url, trustedLocalSfu));

	const leadMembership = (memberships: CallMembership[]): CallMembership | undefined => {
		const own = memberships.find((m) => m.userId === botMxid);
		const first = memberships[0];
		return own?.deviceId === botDeviceId && own.memberId === leadMemberId && !own.isExpired() && own.eventId
			&& first && Number.isFinite(own.getAbsoluteExpiry()) && own.transports.length > 0
			&& own.transports.every(pinnedTransport) && pinnedTransport(own.getTransport(first)) ? own : undefined;
	};

	const tokenOk = (): boolean =>
		!errored && typeof expectedToken === "string" && expectedToken.length > 0 && client.store.getSyncToken() === expectedToken;

	const privateRoom = (): boolean => {
		if (closed || policy.enabled !== true || isMatrixSuppressed() || !policy.trustedSenders.includes(operatorMxid)
			|| !synced() || client.getRoom(roomId) !== room || room.getMyMembership() !== KnownMembership.Join) return false;
		if (policy.audioEcho && room.getMembersWithMembership(KnownMembership.Invite).length) return false;
		if (trustedLocalSfu ? room.hasEncryptionStateEvent() : !room.hasEncryptionStateEvent() || !client.getCrypto()) return false;
		if (!room.membersLoaded() || room.getJoinedMemberCount() !== roster.size
			|| !room.currentState.getStateEvents(EventType.RoomJoinRules, "") || room.getJoinRule() !== JoinRule.Invite
			|| room.getHistoryVisibility() === HistoryVisibility.WorldReadable) return false;
		const joined = room.getJoinedMembers();
		return joined.length === roster.size && joined.every((m) => roster.has(m.userId));
	};

	const memberForCall = (memberships = session.memberships): { member: CallMembership; mediaPeer: string } | undefined => {
		const remote = memberships.filter((m) => m.userId !== botMxid);
		const own = memberships.filter((m) => m.userId === botMxid);
		if (remote.length !== 1 || own.length > 1 || own.some((m) => m.deviceId !== botDeviceId || m.isExpired())) return;
		const member = remote[0];
		if (member?.userId !== operatorMxid || !member.deviceId.trim() || (operatorDeviceId && member.deviceId !== operatorDeviceId)
			|| member.isExpired() || member.slotId !== "m.call#ROOM") return;
		if (policy.audioEcho) {
			const state = room.currentState.getStateEvents(EventType.GroupCallMemberPrefix).find(e => e.getId() === member.eventId);
			if (!state || state.isRedacted() || state.getSender() !== operatorMxid || member.callIntent !== "audio"
				|| member.memberId !== `${operatorMxid}:${member.deviceId}` || state.getContent().membershipID !== member.memberId) return;
		}
		if (trustedLocalSfu?.peerIdentity === "msc4195") {
			if (!member.transports?.length || !member.transports.every(pinnedTransport)) return;
			try { if (!pinnedTransport(member.getTransport(memberships[0] ?? member))) return; } catch { return; }
			const mediaPeer = msc4195MediaPeer(operatorMxid, member.memberId);
			return mediaPeer ? { member, mediaPeer } : undefined;
		}
		return member.rtcBackendIdentity ? { member, mediaPeer: member.rtcBackendIdentity } : undefined;
	};

	const revoke = () => {
		const call = active;
		active = undefined;
		clearTimeout(call?.liveTimer);
		clearTimeout(call?.expiry);
		call?.abort.abort();
		call?.handle?.hangup();
	};

	const stillAdmitted = (caller: AdmittedCaller, memberships?: CallMembership[]): boolean => {
		const current = memberForCall(memberships);
		return privateRoom() && current?.member.eventId === caller.membershipEventId
			&& current.member.deviceId === caller.deviceId && current.mediaPeer === caller.mediaPeer;
	};

	// The SDK refreshes a classic membership by replacing only expires and carrying created_ts.
	// Room state is updated before the asynchronous session membership list catches up.
	function checkSeats() {
		if (!active?.seats) return;
		const until = Math.min(...Array.from(active.seats.values(), seat => seat.until));
		if (until <= Date.now() || !privateRoom()) return revoke();
		const events = room.currentState.getStateEvents(EventType.GroupCallMemberPrefix);
		for (const [sender, seat] of active.seats) {
			if (!events.some(e => e.getId() === seat.id && e.getSender() === sender && !e.isRedacted())) return revoke();
		}
		clearTimeout(active.expiry);
		active.expiry = setTimeout(revoke, Math.min(until - Date.now(), 670000)).unref();
	}

	function refresh(event: MatrixEvent, previous?: MatrixEvent | null) {
		if (!active?.seats || !previous || event.isRedacted() || previous.isRedacted()) return false;
		const sender = event.getSender();
		const seat = sender && active.seats.get(sender);
		const id = event.getId();
		if (!seat || !id || seat.id === id || seat.id !== previous.getId() || previous.getSender() !== sender ||
			event.getStateKey() !== previous.getStateKey() || event.getRoomId() !== roomId ||
			(event.getUnsigned().replaces_state !== undefined && event.getUnsigned().replaces_state !== seat.id) ||
			seat.until <= Date.now()) return false;
		const { created_ts, expires, ...rest } = event.getContent();
		const { created_ts: _created, expires: _expires, ...prior } = previous.getContent();
		if (created_ts !== seat.created || !Number.isSafeInteger(expires) || expires <= 0 ||
			!Number.isSafeInteger(seat.created + expires) || seat.created + expires <= seat.until ||
			!isDeepStrictEqual(rest, prior)) return false;
		seat.id = id;
		seat.until = seat.created + expires;
		checkSeats();
		return true;
	}

	const recheck = () => {
		try {
			if (!active) return;
			if (active.seats) {
				const members = session.memberships;
				if (members.length !== 2 || members.filter(m => m.userId === botMxid).length !== 1 ||
					members.some(m => m.callIntent !== "audio" || m.slotId !== "m.call#ROOM" || m.isExpired() ||
						!m.transports.length || !m.transports.every(pinnedTransport) || m.memberId !== `${m.userId}:${m.deviceId}` ||
						active?.seats?.get(m.userId)?.created !== m.createdTs() ||
						m.deviceId !== (m.userId === botMxid ? botDeviceId : active?.caller.deviceId))) return revoke();
				return checkSeats();
			}
			if (!stillAdmitted(active.caller)) return revoke();
			if (active.lead) {
				const own = leadMembership(session.memberships);
				if (!own || own.createdTs() !== active.lead.createdTs()) return revoke();
				active.lead = own;
			}
		} catch { revoke(); }
	};

	const roomSources: readonly EventSource[] = [
		[room.currentState, RoomStateEvent.Events],
		[client, RoomStateEvent.Events],
		[client, ClientEvent.Sync],
		[room, RoomStickyEventsEvent.Update],
		[session, MatrixRTCSessionEvent.MembershipsChanged],
	];

	async function leaveLead(): Promise<void> {
		const until = Date.now() + 10_000;
		const beforeLeave = client.store.getSyncToken();
		let completed: string | undefined;
		let failed = false;
		const observe = (_next: SyncState, _prev: SyncState | null, data?: { nextSyncToken?: string }) => {
			const token = data?.nextSyncToken;
			completed = !failed && synced() && token && token !== beforeLeave && client.store.getSyncToken() === token ? token : undefined;
		};
		const invalid = () => { failed = true; completed = undefined; };
		client.on(ClientEvent.Sync, observe);
		client.on(ClientEvent.SyncUnexpectedError, invalid);
		try {
			if (await session.leaveRoomSession(8_000) !== true) throw new Error("Voice membership leave was not acknowledged");
			const ok = await waitForCondition(
				[...roomSources, [client, ClientEvent.SyncUnexpectedError]],
				until,
				async () => {
					const token = completed;
					if (!token || client.store.getSyncToken() !== token) return false;
					const latest = await MatrixRTCSession.sessionMembershipsForSlot(room, SLOT);
					return completed === token && client.store.getSyncToken() === token && synced()
						&& client.getRoom(roomId) === room && room.getMyMembership() === KnownMembership.Join
						&& !latest.some((m) => m.userId === botMxid);
				},
				undefined,
				() => failed,
			);
			if (!ok) throw new Error("Voice membership leave was not observed");
		} finally {
			client.off(ClientEvent.Sync, observe);
			client.off(ClientEvent.SyncUnexpectedError, invalid);
		}
	}

	async function processRing(event: MatrixEvent, observedAt: number): Promise<void> {
		let call: typeof active;
		let deadline: NodeJS.Timeout | undefined;
		try {
			const ts = event.getTs();
			if (batchOpen || !tokenOk() || !privateRoom() || ts <= armedAt || Date.now() - ts >= RING_WINDOW_MS) return stage("timeline_filtered");
			if (!trustedLocalSfu) await client.decryptEventIfNeeded(event);
			if (batchOpen || !privateRoom() || event.getType() !== EventType.RTCNotification || event.isRedacted() || event.isDecryptionFailure()) return stage("timeline_filtered");
			const ringEventId = event.getId();
			const relation = event.getRelation();
			const current = memberForCall(await MatrixRTCSession.sessionMembershipsForSlot(room, SLOT));
			if (batchOpen || ts <= armedAt || !privateRoom() || !ringEventId || ringEventId.length > 255 || !current || current.member.eventId.length > 255
				|| relation?.rel_type !== RelationType.Reference || relation.event_id !== current.member.eventId) return stage("member_filtered");

			const { member, mediaPeer } = current;
			const content = event.getContent();
			if (policy.audioEcho && (content["m.call.intent"] !== "audio" || (content.slot_id !== undefined && content.slot_id !== "m.call#ROOM"))) return stage("directed_filtered");
			const ring = parseCallNotificationContent(content);
			if (ring.notification_type !== "ring" || !directed(ring, botMxid) || !Number.isFinite(ring.sender_ts)
				|| !Number.isFinite(ring.lifetime) || ring.lifetime <= 0 || !Number.isFinite(member.createdTs())
				|| member.createdTs() > ts || ts - member.createdTs() >= RING_WINDOW_MS) return stage("directed_filtered");

			const expires = Math.min(member.createdTs() + RING_WINDOW_MS, Math.min(ts, ring.sender_ts) + Math.min(ring.lifetime, RING_WINDOW_MS));
			const now = Date.now();
			if (now >= expires || ring.sender_ts > observedAt + RING_WINDOW_MS) return stage("timeline_filtered");
			for (const [id, expiry] of seen) if (now >= expiry) seen.delete(id);
			if (seen.has(ringEventId) || seen.has(member.eventId) || seen.size + 2 > MAX_REPLAY_KEYS) return stage("timeline_filtered");
			seen.set(ringEventId, ts + RING_WINDOW_MS);

			const binding: CallerBinding = Object.freeze({
				roomId, senderMxid: operatorMxid, ringEventId, membershipEventId: member.eventId, slotId: "m.call#ROOM", mediaPeer,
			});
			const caller: AdmittedCaller = Object.freeze({ ...binding, deviceId: member.deviceId });
			call = { caller, abort: new AbortController() };
			active = call;
			deadline = setTimeout(revoke, expires - now).unref();
			const { signal } = call.abort;
			const valid = () => !signal.aborted && !batchOpen && ts > armedAt && Date.now() < expires && !event.isRedacted() && privateRoom() && tokenOk();

			let grant: RingGrant | TrustedLocalRingGrant | undefined;
			if (localBroker) {
				if (!valid()) return stage("timeline_filtered");
				stage("target_requested");
				grant = await localBroker.issueTrustedLocalGrant(binding, signal);
			} else if (encryptedBroker) {
				const shield = await client.getCrypto()?.getEncryptionInfoForEvent(event);
				if (shield?.shieldColour !== EventShieldColour.NONE || shield.shieldReason !== null || !valid()) return stage("timeline_filtered");
				if (await encryptedBroker.attestDevice(event, member, signal) !== true || !valid()) return stage("lease_denied");
				seen.set(member.eventId, member.createdTs() + RING_WINDOW_MS);
				stage("target_requested");
				grant = await encryptedBroker.issueGrant(caller, signal);
			}
			if (!grant) return stage("lease_denied");

			const proof = grant.revoked instanceof AbortSignal ? grant.revoked : undefined;
			const invalidate = () => { if (active === call) revoke(); };
			let joinedLead = false;
			const leave = () => {
				proof?.removeEventListener("abort", invalidate);
				retiring = true;
				released = (async () => {
					let leadLeft = !joinedLead;
					try { if (joinedLead) { await leaveLead(); leadLeft = true; } }
					finally { await grant.leave(leadLeft); }
				})().then(() => {
					retiring = false;
					if (policy.audioEcho && joinedLead) stage("retired");
				}, () => {
					// Unknown membership or native cleanup state stays fenced.
					if (policy.audioEcho) stage("fenced");
				});
			};
			if (signal.aborted) { leave(); return; }
			signal.addEventListener("abort", leave, { once: true });
			if (!proof || proof.aborted || typeof grant.leave !== "function" || grant.join?.peer !== caller.mediaPeer || !valid()) return;

			const checkReceipt = () => validateLocalReceipt(grant, binding, caller, ts, trustedLocalSfu, leadMemberId, leadMediaPeer, policy.audioEcho === true, policy.conversation === true);
			if (!checkReceipt()) return stage("receipt_filtered");
			seen.set(member.eventId, member.createdTs() + RING_WINDOW_MS);
			proof.addEventListener("abort", invalidate, { once: true });
			call.granted = true;

			const latest = await MatrixRTCSession.sessionMembershipsForSlot(room, SLOT);
			if (!valid() || !checkReceipt() || !stillAdmitted(caller, latest)) return stage("receipt_filtered");
			if (trustedLocalSfu && "receipt" in grant && !rememberLocalReceipt(grant.receipt)) return stage("receipt_filtered");

			const readyBy = trustedLocalSfu && "receipt" in grant ? grant.receipt.expiresAt : undefined;
			const target = trustedLocalSfu && trustedLocalSfu.sfuRoom === undefined && "receipt" in grant ? grant.target : undefined;
			if (target && trustedLocalSfu) {
				if (session.isJoined() || latest.some((m) => m.userId === botMxid)) return stage("receipt_filtered");
				if ("receipt" in grant && grant.canJoin && grant.canJoin() !== true) return stage("receipt_filtered");
				const beforeJoin = client.store.getSyncToken();
				const joinedAt = Date.now();
				joinedLead = true;
				session.joinRoomSession([], { type: "m.livekit", url: trustedLocalSfu.sfuUrl }, {
					manageMediaKeys: false, membershipEventExpiryMs: policy.audioEcho ? 90_000 : 350_000,
					...(policy.audioEcho ? { callIntent: "audio" } : {}),
				});
				const activeCall = call;
				await waitForCondition(
					roomSources,
					Math.min(expires, readyBy ?? 0),
					async () => {
						const committed = await MatrixRTCSession.sessionMembershipsForSlot(room, SLOT);
						const own = leadMembership(committed);
						if (policy.audioEcho && (expectedToken === beforeJoin || !own || own.callIntent !== "audio" ||
							!session.memberships.some(m => m.eventId === own.eventId))) return false;
						if (own && own.createdTs() >= joinedAt && valid() && checkReceipt() && stillAdmitted(caller, committed)) {
							activeCall.lead = own;
							return true;
						}
						return false;
					},
					signal,
				);
				if (!call.lead || !valid() || !checkReceipt() || !("receipt" in grant) || grant.liveUntil === undefined) return stage("lead_join_failed");
				if (policy.conversation) {
					const seats = new Map<string, Seat>();
					for (const seat of [member, call.lead]) {
						const until = seat.getAbsoluteExpiry();
						if (!until || !Number.isSafeInteger(until) || until <= Date.now()) return;
						seats.set(seat.userId, { id: seat.eventId, created: seat.createdTs(), until });
					}
					call.seats = seats;
					call.liveUntil = grant.liveUntil;
					recheck();
					if (active !== call) return;
				}
				call.liveTimer = setTimeout(invalidate, grant.liveUntil - Date.now()).unref();
			}
			const handle = voice.accept(caller, grant.join, invalidate, readyBy, target?.sfuRoom);
			if (active !== call) handle?.hangup();
			else { call.handle = handle; if (handle) stage("open"); }
		} catch { /* Never surface untrusted SDK payloads or broker errors. */ } finally {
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
		const wire = event.getWireType();
		const callSignal = event.getRoomId() === roomId
			&& (wire === EventType.RTCNotification || wire === EventType.CallNotify || (!trustedLocalSfu && wire === EventType.RoomMessageEncrypted));
		if (gap || processing || active || retiring || queued.length >= MAX_BATCH_CANDIDATES || !privateRoom()
			|| event.getRoomId() !== roomId || event.getSender() !== operatorMxid
			|| wire !== (trustedLocalSfu ? EventType.RTCNotification : EventType.RoomMessageEncrypted)) {
			if (callSignal) stage("timeline_filtered");
			return;
		}
		const now = Date.now();
		const ts = event.getTs();
		if (!Number.isFinite(ts) || ts <= armedAt || ts > now || now - ts >= RING_WINDOW_MS) return stage("timeline_filtered");
		queued.push({ event, observedAt: now });
	};
	const remoteMembershipEvent = (e: MatrixEvent) =>
		e.getSender() !== botMxid && (e.getType() === EventType.RTCMembership || e.getType() === EventType.GroupCallMemberPrefix);
	const stateChanged = (e: MatrixEvent, state: { roomId: string }, previous?: MatrixEvent | null) => {
		if (state.roomId !== roomId) return;
		batchOpen = true;
		if (active?.seats && e.getType() === EventType.GroupCallMemberPrefix) {
			try { if (!refresh(e, previous)) revoke(); } catch { revoke(); }
			return;
		}
		if (active?.seats && e.getType() === EventType.RTCMembership) return revoke();
		if (remoteMembershipEvent(e)) revoke(); else recheck();
	};
	const stickyChanged = (added: StickyMatrixEvent[], updated: { current: StickyMatrixEvent; previous: StickyMatrixEvent }[], removed: StickyMatrixEvent[]) => {
		const changes = [...added, ...removed, ...updated.map((e) => e.current)];
		if (changes.some((e) => e.getType() === EventType.RTCMembership)) batchOpen = true;
		if (changes.some(remoteMembershipEvent) || (active?.seats && changes.some(e => e.getType() === EventType.RTCMembership))) revoke();
	};
	const redacted = (e: MatrixEvent) => {
		if (active && (e.getId() === active.caller.ringEventId || e.getId() === active.caller.membershipEventId || e.getId() === active.lead?.eventId ||
			Array.from(active.seats?.values() ?? []).some(seat => seat.id === e.getId()))) revoke();
	};
	const timelineReset = (source: Room | undefined) => {
		if (source !== room) return;
		gap = true; batchOpen = true; armedAt = Date.now(); queued.length = 0; revoke();
	};
	const syncChanged = (_state: SyncState, _prev: SyncState | null, data?: { nextSyncToken?: string }) => {
		const live = synced();
		const token = data?.nextSyncToken;
		const clean = live && !errored && typeof token === "string" && token.length > 0 && client.store.getSyncToken() === token;
		const eligible = clean && wasSynced && !gap;
		if (!eligible) armedAt = Date.now();
		if (!clean) revoke();
		expectedToken = clean ? token : undefined;
		errored = false; wasSynced = live; gap = false; batchOpen = false;
		recheck();
		const batch = queued.splice(0);
		if (eligible && !processing && !active && !retiring && batch.length) processingBatch = drain(batch);
	};
	const unexpectedError = () => { errored = true; expectedToken = undefined; armedAt = Date.now(); queued.length = 0; revoke(); };
	const keyChanged = () => { if (active?.granted) revoke(); };
	const membershipFailed = () => { if (trustedLocalSfu && trustedLocalSfu.sfuRoom === undefined) revoke(); };

	const subs: ReadonlyArray<readonly [{ on(e: never, fn: never): unknown; off(e: never, fn: never): unknown }, unknown, unknown]> = [
		[client, RoomEvent.Timeline, timeline],
		[client, RoomEvent.TimelineReset, timelineReset],
		[client, RoomStateEvent.Events, stateChanged],
		[client, RoomStateEvent.Members, stateChanged],
		[client, ClientEvent.Sync, syncChanged],
		[client, ClientEvent.SyncUnexpectedError, unexpectedError],
		[session, MatrixRTCSessionEvent.MembershipsChanged, recheck],
		[session, MatrixRTCSessionEvent.EncryptionKeyChanged, keyChanged],
		[session, MatrixRTCSessionEvent.MembershipManagerError, membershipFailed],
		[room, RoomEvent.MyMembership, recheck],
		[room, RoomStickyEventsEvent.Update, stickyChanged],
		[room, MatrixEventEvent.BeforeRedaction, redacted],
	];
	for (const [emitter, ev, fn] of subs) emitter.on(ev as never, fn as never);

	return {
		async drained() { await processingBatch; await released; },
		canForward() {
			const now = Date.now();
			return !!active?.seats && !!active.liveUntil && now < active.liveUntil && !active.abort.signal.aborted &&
				Array.from(active.seats.values()).every(seat => now < seat.until) && privateRoom();
		},
		isReady: () => !batchOpen && !processing && !retiring && !active && tokenOk() && privateRoom()
			&& !session.isJoined() && !session.memberships.some((m) => m.userId === botMxid),
		close() {
			closed = true;
			revoke();
			for (const [emitter, ev, fn] of subs) emitter.off(ev as never, fn as never);
			queued.length = 0;
			seen.clear();
		},
	};
}
