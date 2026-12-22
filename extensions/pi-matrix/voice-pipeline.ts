import { randomUUID } from "node:crypto";
import type { MatrixClient } from "matrix-js-sdk";
import type { VoiceOwner } from "../../lib/voice.ts";
import { attachMatrixRtcRingAdmission, type RingPolicy, type RingStage, type TrustedLocalRingBroker } from "./voice-ring.ts";
import type { TrustedLocalVoiceJoin } from "./voice-stdio.ts";

type Grant = NonNullable<Awaited<ReturnType<TrustedLocalRingBroker["issueTrustedLocalGrant"]>>>;
type Seat = { identity: string; sid: string; tracks: readonly { sid: string; kind: string; source: string; track: object }[] };
type Sample = {
	generation: string; participantSid: string; publicationSid: string; track: object; sequence: number;
	source: "microphone"; mixed: false; rate: 16000; channels: 1; pcm: Buffer;
};

/** Only the trusted SDK reader supplies observations. Media packets never assert their own trust. */
export interface MatrixOutput {
	capture(turn: number, pcm: Buffer, signal: AbortSignal): Promise<void>;
	drain(turn: number, signal: AbortSignal): Promise<void>;
	clear(turn: number): Promise<void>;
}

export interface MatrixVoiceMedia extends MatrixOutput {
	snapshot(): { connected: boolean; dtlsSrtp: boolean; name: string; localIdentity: string; remote: readonly Seat[] };
	listen(changed: () => void, sample: (frame: Sample) => void): void;
	/** Optional bounded Matrix-only ready chime; absent on media that has no such cue. */
	readyCue?(): void;
	close(): Promise<void>;
}

/** Separate experimental composition; not registered by the Matrix or voice extension. */
export function attachMatrixPipeline(client: MatrixClient, policy: RingPolicy, broker: TrustedLocalRingBroker, deps: {
	owner: Pick<VoiceOwner, "open">;
	connect(join: TrustedLocalVoiceJoin, generation: string, signal: AbortSignal, lead: string): Promise<MatrixVoiceMedia>;
	open(route: { id: string; signal: AbortSignal; authenticated(): boolean; revoke(): void;
		caller: Readonly<{ roomId: string; operatorMxid: string; deviceId: string }> }, output: MatrixOutput): {
		initialized: Promise<boolean>;
		input(pcm: Buffer): boolean;
		close(): Promise<void>;
	};
	onStage?(stage: RingStage): void;
}) {
	// Only the dynamic, independently preassigned target has a verified lead seat and live deadline.
	if (policy.trustedLocalSfu?.peerIdentity !== "msc4195" || policy.trustedLocalSfu.sfuRoom !== undefined) return;
	const stage = (value: RingStage) => { try { deps.onStage?.(value); } catch { /* diagnostics never alter call lifecycle */ } };
	const grants = new WeakMap<object, { grant: Grant; signal: AbortSignal }>();
	return attachMatrixRtcRingAdmission(client, policy, {
		async issueTrustedLocalGrant(binding, signal) {
			const grant = await broker.issueTrustedLocalGrant(binding, signal);
			if (grant) grants.set(grant.join, { grant, signal });
			return grant;
		},
	}, {
		accept(peer, join, invalidate, readyBy, assignedRoom) {
			const entry = grants.get(join);
			grants.delete(join);
			if (!entry || !("policy" in join) || !readyBy || !invalidate) return;
			const { grant } = entry;
			const { target, receipt, liveUntil } = grant;
			if (!target || !liveUntil || !assignedRoom || assignedRoom !== target.sfuRoom ||
				peer.roomId !== receipt.roomId || peer.senderMxid !== receipt.senderMxid || join.peer !== target.mediaPeer ||
				target.leadMediaPeer === target.mediaPeer || entry.signal.aborted || grant.revoked.aborted) return;
			const caller = target.mediaPeer, lead = target.leadMediaPeer;
			const identity = Object.freeze({ roomId: receipt.roomId, operatorMxid: receipt.senderMxid, deviceId: receipt.authenticatedDeviceId });
			return deps.owner.open(hooks => {
				const owner = new AbortController();
				const signal = AbortSignal.any([owner.signal, entry.signal, grant.revoked]);
				const id = randomUUID(); // opaque per-call generation, never the join token or lease ID
				let media: MatrixVoiceMedia | undefined;
				let pipe: ReturnType<typeof deps.open> | undefined;
				let sequence = 0;
				const timeout = setTimeout(() => owner.abort(), Math.max(0, readyBy - Date.now())).unref();
				const launch = async () => {
					media = await deps.connect(join, id, signal, lead);
					if (signal.aborted || Date.now() >= readyBy) throw new Error();
					const snapshot = media.snapshot();
					const seat = snapshot.remote[0];
					const publication = seat?.tracks[0];
					const sid = seat?.sid, trackSid = publication?.sid, track = publication?.track;
					if (!sid || !trackSid || !track || typeof track !== "object") throw new Error();
					const authenticated = () => {
						if (signal.aborted || Date.now() >= liveUntil) return false;
						try {
							const now = media?.snapshot();
							const remote = now?.remote[0];
							const mic = remote?.tracks[0];
							return now?.connected === true && now.dtlsSrtp === true && now.name === assignedRoom && now.localIdentity === lead &&
								now.remote.length === 1 && remote?.identity === caller && remote.sid === sid && remote.tracks.length === 1 &&
								mic?.kind === "audio" && mic.source === "microphone" && mic.sid === trackSid && mic.track === track;
						} catch { return false; }
					};
					if (!authenticated()) throw new Error();
					pipe = deps.open({ id, signal, caller: identity, authenticated, revoke: () => owner.abort() }, {
						capture: media.capture.bind(media), drain: media.drain.bind(media), clear: media.clear.bind(media),
					});
					if (!await pipe.initialized || !authenticated() || Date.now() >= readyBy) throw new Error();
					media.listen(() => { if (!authenticated()) owner.abort(); }, frame => {
						if (!authenticated() || !frame || frame.generation !== id || frame.sequence !== ++sequence ||
							frame.participantSid !== sid || frame.publicationSid !== trackSid || frame.track !== track ||
							frame.source !== "microphone" || frame.mixed !== false || frame.rate !== 16000 || frame.channels !== 1 ||
							!Buffer.isBuffer(frame.pcm) || frame.pcm.length !== 640) return owner.abort();
						try { if (!pipe?.input(Buffer.from(frame.pcm))) owner.abort(); } catch { owner.abort(); }
					});
					if (!authenticated()) throw new Error();
					media.readyCue?.(); // bounded chime after Pipecat init + listen admission + authentication
					clearTimeout(timeout);
					stage("media_ready");
				};
				const launching = launch().catch(() => { owner.abort(); stage("media_failed"); });
				const stop = () => {
					clearTimeout(timeout);
					hooks.disconnected();
					invalidate();
					void launching.then(async () => {
						// A rejected join may have consumed its grant before returning a close handle.
						if (!media) return;
						await Promise.all([media.close(), pipe?.close()]);
						hooks.released();
					}).catch(() => { /* keep lease on unconfirmed media teardown */ });
				};
				signal.addEventListener("abort", stop, { once: true });
				if (signal.aborted) stop();
				return { reply() { throw new Error("No text output on the media lease"); }, hangup: () => owner.abort() };
			});
		},
	}, stage);
}
