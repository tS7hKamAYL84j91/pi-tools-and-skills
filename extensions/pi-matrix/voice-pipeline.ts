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

export interface MatrixOutput {
	capture(turn: number, pcm: Buffer, signal: AbortSignal): Promise<void>;
	drain(turn: number, signal: AbortSignal): Promise<void>;
	clear(turn: number): Promise<void>;
	failureCue?(): Promise<void>;
}

export interface MatrixVoiceMedia extends MatrixOutput {
	snapshot(): { connected: boolean; dtlsSrtp: boolean; name: string; localIdentity: string; remote: readonly Seat[] };
	listen(changed: () => void, sample: (frame: Sample) => void): void;
	readyCue?(): void;
	setHeld?(held: boolean): Promise<void>;
	close(): Promise<void>;
}

/** Separate experimental composition; not registered by the Matrix or voice extension. */
export function attachMatrixPipeline(client: MatrixClient, policy: RingPolicy, broker: TrustedLocalRingBroker, deps: {
	owner: Pick<VoiceOwner, "open">;
	connect(join: TrustedLocalVoiceJoin, generation: string, signal: AbortSignal, lead: string): Promise<MatrixVoiceMedia>;
	open(route: { id: string; signal: AbortSignal; authenticated(): boolean; revoke(): void;
		caller: Readonly<{ roomId: string; operatorMxid: string; deviceId: string; membershipEventId: string }> }, output: MatrixOutput): {
		initialized: Promise<boolean>;
		suspend?(): Promise<void>;
		resume?(): void;
		input(pcm: Buffer): boolean;
		close(): Promise<void>;
	};
	onStage?(stage: RingStage): void;
}) {
	if (policy.trustedLocalSfu?.peerIdentity !== "msc4195" || policy.trustedLocalSfu.sfuRoom !== undefined) return;
	const stage = (value: RingStage) => { try { deps.onStage?.(value); } catch { /* diagnostics never alter lifecycle */ } };
	const grants = new WeakMap<object, { grant: Grant; signal: AbortSignal; setHeld?: Grant["setHeld"] }>();

	return attachMatrixRtcRingAdmission(client, policy, {
		async issueTrustedLocalGrant(binding, signal) {
			const grant = await broker.issueTrustedLocalGrant(binding, signal);
			if (!grant) return;
			const entry = { grant, signal, setHeld: undefined as Grant["setHeld"] };
			grants.set(grant.join, entry);
			if (!grant.onRefresh) return grant;
			return { ...grant, async setHeld(held: boolean) {
				if (!entry.setHeld) throw new Error("No verified media to hold");
				await entry.setHeld(held);
			} };
		},
	}, {
		accept(peer, join, invalidate, readyBy, assignedRoom) {
			const entry = grants.get(join);
			grants.delete(join);
			if (!entry || !("policy" in join) || !readyBy || !invalidate) return;
			const { grant } = entry;
			const { target, receipt, liveUntil } = grant;
			if (!target || !liveUntil || !assignedRoom || assignedRoom !== target.sfuRoom
				|| peer.roomId !== receipt.roomId || peer.senderMxid !== receipt.senderMxid || join.peer !== target.mediaPeer
				|| target.leadMediaPeer === target.mediaPeer || entry.signal.aborted || grant.revoked.aborted) return;

			const caller = target.mediaPeer, lead = target.leadMediaPeer;
			const identity = Object.freeze({ roomId: receipt.roomId, operatorMxid: receipt.senderMxid, deviceId: receipt.authenticatedDeviceId, membershipEventId: receipt.membershipEventId });
			return deps.owner.open((hooks) => {
				const owner = new AbortController();
				const signal = AbortSignal.any([owner.signal, entry.signal, grant.revoked]);
				const id = randomUUID();
				let media: MatrixVoiceMedia | undefined;
				let pipe: ReturnType<typeof deps.open> | undefined;
				let sequence = 0, held = false;
				const timeout = setTimeout(() => owner.abort(), Math.max(0, readyBy - Date.now())).unref();

				const launch = async () => {
					media = await deps.connect(join, id, signal, lead);
					if (signal.aborted || Date.now() >= readyBy) throw new Error();
					const seat = media.snapshot().remote[0];
					const pub = seat?.tracks[0];
					const sid = seat?.sid, trackSid = pub?.sid, track = pub?.track;
					if (!sid || !trackSid || !track || typeof track !== "object") throw new Error();
					const authenticated = () => {
						if (signal.aborted || Date.now() >= (grant.currentDeadline?.() ?? liveUntil)) return false;
						try {
							const now = media?.snapshot();
							const remote = now?.remote[0];
							const mic = remote?.tracks[0];
							return now?.connected === true && now.dtlsSrtp === true && now.name === assignedRoom && now.localIdentity === lead
								&& now.remote.length === 1 && remote?.identity === caller && remote.sid === sid && remote.tracks.length === 1
								&& mic?.kind === "audio" && mic.source === "microphone" && mic.sid === trackSid && mic.track === track;
						} catch { return false; }
					};
					if (!authenticated()) throw new Error();
					pipe = deps.open({ id, signal, caller: identity, authenticated: () => !held && authenticated(), revoke: () => owner.abort() }, {
						capture: media.capture.bind(media), drain: media.drain.bind(media), clear: media.clear.bind(media), failureCue: media.failureCue?.bind(media),
					});
					if (!await pipe.initialized || !authenticated() || Date.now() >= readyBy || (grant.mediaReady && !grant.mediaReady())) throw new Error();
					media.listen(() => { if (!authenticated()) owner.abort(); }, (frame) => {
						if (!authenticated() || !frame || frame.generation !== id || frame.sequence !== ++sequence
							|| frame.participantSid !== sid || frame.publicationSid !== trackSid || frame.track !== track
							|| frame.source !== "microphone" || frame.mixed !== false || frame.rate !== 16000 || frame.channels !== 1
							|| !Buffer.isBuffer(frame.pcm) || frame.pcm.length !== 640) return owner.abort();
						if (held) return;
						try { if (!pipe?.input(Buffer.from(frame.pcm))) owner.abort(); } catch { owner.abort(); }
					});
					if (!authenticated()) throw new Error();
					media.readyCue?.();
					entry.setHeld = async next => {
						if (!authenticated() || !media?.setHeld || !pipe?.suspend || !pipe.resume || next === held) throw new Error("Invalid media hold");
						if (next) {
							const drained = pipe.suspend();
							held = true;
							// Never wait behind playout. A participant busy with a write fails closed via EOF.
							await Promise.all([media.setHeld(true), drained]);
						} else await media.setHeld(false);
						if (!authenticated()) throw new Error("Lost media authority");
						if (!next) { held = false; pipe.resume(); }
					};
					clearTimeout(timeout);
					stage("media_ready");
				};

				const launching = launch().catch(() => { owner.abort(); stage("media_failed"); });
				const stop = () => {
					clearTimeout(timeout);
					hooks.disconnected();
					invalidate();
					void launching.then(async () => {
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
