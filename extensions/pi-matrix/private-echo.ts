import { randomUUID } from "node:crypto";
import { ClientEvent, EventType, SyncState, type MatrixClient } from "matrix-js-sdk";
import { echoParticipant, type EchoSdk } from "./echo-participant.js";
import { pinnedFetch, readResponse, verifyBoundRoom } from "./private-binding.js";
import { isPlainObject } from "./primitives.js";
import type { MatrixConfig } from "./types.js";
import { attachMatrixRtcRingAdmission, msc4195MediaPeer, type EchoRingBroker } from "./voice-ring.js";
import { matchesTrustedLocalSfu } from "./voice-stdio.js";

type Caller = Parameters<EchoRingBroker["issueTrustedLocalGrant"]>[0];
export interface EchoOptions {
	readonly sessionId: string;
	readonly roomId: string;
	readonly bot: string;
	readonly operator: string;
	readonly phone?: string;
	readonly sfuUrl: string;
	readonly serverName: string;
	readonly endpoint: "v1" | "unstable";
	readonly signal: AbortSignal;
	readonly sdk: EchoSdk;
	readonly dtlsConnected: number;
	readonly trust: "private-synapse-account";
	readonly status?: (stage: string) => void;
}

function requireEcho(ok: unknown): asserts ok {
	if (!ok) throw new Error("Private audio echo not admitted");
}

// A saved /sync token alone is not a hydrated Matrix room.
async function verifiedRoom(client: MatrixClient, config: MatrixConfig, id: string, caller?: Caller) {
	const room = client.getRoom(id);
	const token = client.store.getSyncToken();
	const settled = () => token && client.store.getSyncToken() === token && client.getRoom(id) === room &&
		client.getSyncState() === SyncState.Syncing && client.getSyncStateData()?.catchingUp === false;
	requireEcho(room && settled() && room.membersLoaded() && !room.hasEncryptionStateEvent());
	const state = await verifyBoundRoom(config, id);
	requireEcho(Array.isArray(state) && settled());
	const required = new Set<string>([EventType.RoomCreate, EventType.RoomJoinRules, EventType.RoomHistoryVisibility]);
	let memberDevice: string | undefined;
	for (const item of state) {
		requireEcho(isPlainObject(item) && typeof item.type === "string" && typeof item.state_key === "string" &&
			typeof item.event_id === "string" && item.event_id.length > 0);
		const current = room.currentState.getStateEvents(item.type, item.state_key);
		requireEcho(current && !current.isRedacted() && current.getId() === item.event_id);
		if (!item.state_key) required.delete(item.type);
		if (caller && item.type === EventType.GroupCallMemberPrefix && item.sender === caller.senderMxid &&
			item.event_id === caller.membershipEventId) {
			const content = current.getContent();
			requireEcho(typeof content.device_id === "string" && content.device_id.trim() &&
				content.membershipID === `${caller.senderMxid}:${content.device_id}` &&
				msc4195MediaPeer(caller.senderMxid, content.membershipID) === caller.mediaPeer);
			memberDevice = content.device_id;
		}
	}
	requireEcho((!caller || memberDevice) && !required.size && room.getJoinedMemberCount() === 2 && room.getMyMembership() === "join");
	return memberDevice;
}

async function stockToken(config: MatrixConfig, options: EchoOptions, memberId: string, signal: AbortSignal, retry: boolean): Promise<string> {
	const path = options.endpoint === "v1" ? "v1" : "unstable/io.element.msc4195";
	const response = await pinnedFetch(config, config.homeserver + "/_matrix/client/" + path + "/rtc/livekit/get_token", {
		method: "POST", signal, cache: "no-store",
		headers: { Authorization: `Bearer ${config.accessToken}`, "Content-Type": "application/json" },
		body: JSON.stringify({ room_id: options.roomId, slot_id: "m.call#ROOM", member_id: memberId,
			url: options.sfuUrl, server_name: options.serverName }),
	});
	if (retry && response.status === 429 && !response.redirected) {
		const limit = await readResponse(new Response(response.body));
		requireEcho(isPlainObject(limit) && typeof limit.retry_after_ms === "number" &&
			Number.isSafeInteger(limit.retry_after_ms) && limit.retry_after_ms > 0 && limit.retry_after_ms <= 5000);
		await new Promise<void>((resolve, reject) => {
			signal.throwIfAborted();
			const timer = setTimeout(resolve, limit.retry_after_ms as number);
			signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Echo cancelled")); }, { once: true });
		});
		return stockToken(config, options, memberId, signal, false);
	}
	const body = await readResponse(response);
	requireEcho(response.status === 200 && isPlainObject(body) && typeof body.jwt === "string" &&
		body.jwt.length <= 6144 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(body.jwt));
	return body.jwt;
}

/** Only the prepared, whoami-verified adapter calls this. No second login, sync, or cursor. */
export function attachPrivateEcho(client: MatrixClient, config: MatrixConfig, options: EchoOptions) {
	const { bot, operator, phone, roomId, sfuUrl, signal } = options;
	const device = config.privateBinding?.deviceId;
	const leadMemberId = `${bot}:${device}`;
	const lead = msc4195MediaPeer(bot, leadMemberId);
	requireEcho(!signal.aborted && device && client.getDeviceId() === device && client.getUserId() === bot && config.userId === bot &&
		config.roomId === roomId && roomId !== config.sharedRoomId && !config.allowAnySender && config.trustedSenders.length === 1 &&
		config.trustedSenders[0] === operator && operator !== bot && (phone === undefined || phone.trim()) && lead && options.sessionId &&
		(options.endpoint === "v1" || options.endpoint === "unstable") && matchesTrustedLocalSfu(sfuUrl, { sfuUrl }) &&
		options.serverName === new URL(config.homeserver).hostname && options.serverName === new URL(sfuUrl).hostname && options.trust === "private-synapse-account");
	const report = (stage: string) => { try { options.status?.(stage); } catch { /* No impact on sync. */ } };
	let rings: ReturnType<typeof attachMatrixRtcRingAdmission>;
	let checking = false, closed = false, fenced = false;
	let media: Promise<boolean> | undefined;
	let retired: Promise<void> | undefined;

	const broker: EchoRingBroker = {
		async issueTrustedLocalGrant(caller, cancelled) {
			if (closed || fenced || signal.aborted || media) return;
			const pending = AbortSignal.any([signal, cancelled, AbortSignal.timeout(10000)]);
			const currentPhone = await verifiedRoom(client, config, roomId, caller);
			requireEcho(currentPhone && (!phone || currentPhone === phone));
			pending.throwIfAborted();
			const token = await stockToken(config, options, leadMemberId, pending, true);
			// Only the direct bound TLS response is authoritative. No token input from callers or discovery.
			const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
			requireEcho(isPlainObject(claims) && claims.sub === lead && isPlainObject(claims.video) &&
				claims.video.roomJoin === true && claims.video.canSubscribe !== false && claims.video.canPublish !== false &&
				typeof claims.video.room === "string" && claims.video.room.length > 0 && claims.video.room.length <= 255 &&
				!/[\s\p{Cc}]/u.test(claims.video.room) && typeof claims.exp === "number" && Number.isSafeInteger(claims.exp));
			await verifiedRoom(client, config, roomId, caller);
			pending.throwIfAborted();
			const verifiedAt = Date.now();
			const liveUntil = Math.min(claims.exp * 1000, verifiedAt + 85000);
			requireEcho(liveUntil > verifiedAt && (claims.nbf === undefined ||
				(typeof claims.nbf === "number" && claims.nbf * 1000 <= verifiedAt)));
			const sfuRoom = claims.video.room;
			const sessionId = randomUUID();
			return {
				receipt: { ...caller, sessionId, sfuRoom, verifiedAt, expiresAt: Math.min(liveUntil, verifiedAt + 15000),
					accountDeviceId: currentPhone },
				target: { sfuRoom, sfuUrl, leadMemberId, leadMediaPeer: lead, sessionId, mediaPeer: caller.mediaPeer },
				liveUntil, revoked: signal,
				join: { policy: "trusted-local-sfu", sfuRoom, url: sfuUrl, peer: caller.mediaPeer, token },
				canJoin: () => !closed && !cancelled.aborted && !signal.aborted,
				async leave(left) {
					try { await media; } catch { fenced = true; }
					media = undefined;
					if (!left) fenced = true;
					requireEcho(!fenced);
				},
			};
		},
	};

	const arm = async () => {
		if (closed || rings || checking || client.getSyncState() !== SyncState.Syncing) return;
		checking = true;
		try {
			await verifiedRoom(client, config, roomId);
			if (closed) return;
			rings = attachMatrixRtcRingAdmission(client, {
				enabled: true, audioEcho: true, roomId, sharedRoomId: config.sharedRoomId, botMxid: bot,
				operatorMxid: operator, operatorDeviceId: phone, trustedSenders: [operator],
				trustedLocalSfu: { sfuUrl, peerIdentity: "msc4195" },
			}, broker, {
				accept(_caller, join, disconnect, readyBy) {
					if (!("policy" in join) || !readyBy || closed || media || fenced) return;
					const stop = new AbortController();
					let timedOut = false;
					media = echoParticipant({ ...join, lead, generation: randomUUID() }, options.sdk, options.dtlsConnected,
						AbortSignal.any([signal, stop.signal]), readyBy, () => report("media_ready"),
						phase => { timedOut = true; report(phase); }, report);
					void media.then(ok => { if (!ok) report("media_failed"); disconnect?.(); }, () => {
						fenced = true;
						if (timedOut) report("media_failed");
						disconnect?.();
					});
					return { hangup: () => stop.abort() };
				},
			}, report);
			if (rings) report("armed");
		} catch { /* Echo admission must not fail messaging. */ }
		finally { checking = false; if (rings) client.off(ClientEvent.Sync, arm); }
	};
	const close = () => {
		closed = true;
		client.off(ClientEvent.Sync, arm);
		signal.removeEventListener("abort", close);
		rings?.close();
		retired ??= rings?.drained() ?? Promise.resolve();
		return retired;
	};
	client.on(ClientEvent.Sync, arm);
	signal.addEventListener("abort", close, { once: true });
	void arm();
	return close;
}
