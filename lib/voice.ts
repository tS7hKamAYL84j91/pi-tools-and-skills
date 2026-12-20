import { voiceActivity } from "./voice-activity.ts";

/** Mono signed 16-bit little-endian PCM, 16 kHz in and 22.05 kHz out. */
export const MAX_INPUT_BYTES = 16_000 * 2 * 15;
export const MAX_OUTPUT_BYTES = 22_050 * 2 * 60;
export const MAX_VOICE_TRANSCRIPT = 4_000;
export const MAX_VOICE_REPLY = 2_000;
/** @public A fail-closed identity + endpoint pin for trusted voice launches. */
export interface VoiceModelPin {
	provider: string;
	api: string;
	id: string;
	baseUrl: string;
	requestUrl: string;
}

/** Paired built-in HTTP SDK adapters supported by the pin guard. */
const PINNED_ADAPTERS: readonly (readonly [string, string])[] = [
	["openai-codex", "openai-codex-responses"],
	["openai", "openai-responses"],
];

export function canonicalHttpsUrl(value: string): string | undefined {
	if (!/^https:\/\//i.test(value) || /[\s\\?#]/.test(value)) return;
	let url: URL;
	try { url = new URL(value); } catch { return; }
	if (url.protocol !== "https:" || url.username || url.password) return;
	return url.href;
}

/** @public Validate and canonicalize a voice model pin; undefined fails closed. */
export function normalizeVoiceModelPin(pin: VoiceModelPin): VoiceModelPin | undefined {
	if (!pin || typeof pin !== "object") return undefined;
	const { provider, api, id, baseUrl, requestUrl } = pin;
	if (typeof provider !== "string" || typeof api !== "string" || typeof id !== "string" ||
		typeof baseUrl !== "string" || typeof requestUrl !== "string") return undefined;
	if (!PINNED_ADAPTERS.some(([p, a]) => p === provider && a === api)) return undefined;
	if (!id.trim()) return undefined;
	const cb = canonicalHttpsUrl(baseUrl);
	const cr = canonicalHttpsUrl(requestUrl);
	if (cb === undefined || cr === undefined) return undefined;
	if (new URL(cb).origin !== new URL(cr).origin) return undefined;
	return { provider, api, id, baseUrl: cb, requestUrl: cr };
}

/** @public True only when the model matches a canonical pin (provider, api, id, canonical base). */
export function matchesVoiceModelPin(
	model: { provider?: string; api?: string; id?: string; baseUrl?: string } | undefined,
	pin: VoiceModelPin | undefined,
): boolean {
	if (!pin) return true;
	if (!model) return false;
	return model.provider === pin.provider && model.api === pin.api && model.id === pin.id &&
		canonicalHttpsUrl(model.baseUrl ?? "") === pin.baseUrl;
}

export interface VoiceCallInput {
	/** The adapter must stop superseded local playback. False means protocol rejection. */
	start(id: number): boolean;
	/** False means protocol rejection; a valid stale final is ignored. */
	final(id: number, transcript: string): boolean;
	audio?(id: number, pcm: Buffer): boolean;
	/** Transport is no longer usable; abort and suppress responses now. */
	disconnected(): void;
	/** Owned resources are closed; this call no longer holds the transport lease. */
	released(): void;
}

/** Feed endpoint frames into the existing start/final protocol, never a second reasoning loop. */
export function continuousInput(input: VoiceCallInput, output: {
	playing(): boolean;
	pause(at: number): void;
	resume(): void;
	turnEnded(at: number): void;
	close(): void;
}) {
	let id = 0;
	const detector = voiceActivity({
		onset: at => output.pause(at),
		resume: () => output.resume(),
		interrupt() {
			if (!input.start(++id)) output.close();
		},
		ended(pcm, at) {
			output.turnEnded(at);
			if (!input.audio?.(id, pcm)) output.close();
		},
	});
	return { frame: (pcm: Buffer, at: number) => detector.frame(pcm, output.playing(), at), reference: detector.reference };
}

export interface VoiceCallOutput {
	reply(id: number, text: string): void;
	play?(id: number, pcm: Buffer, signal: AbortSignal): Promise<void>;
	hangup(): void;
}

export interface VoiceSpeech {
	transcribe(pcm: Buffer, signal: AbortSignal): Promise<string>;
	synthesize(text: string, signal: AbortSignal): Promise<Buffer>;
}

/** A call-scoped port. Await delivery before committing an answer to history. */
export interface VoiceReasoning {
	answer(transcript: string, signal: AbortSignal, deliver: (reply: string, played?: () => void) => Promise<void>): Promise<unknown>;
	close(): void;
}

type VoiceLease = Pick<VoiceCallOutput, "hangup">;
type VoiceLaunch = (input: VoiceCallInput) => VoiceCallOutput | undefined;

export interface VoiceOwner {
	open(launch: VoiceLaunch): VoiceLease | undefined;
	isIdle(): boolean;
	close(): void;
}

/**
 * One active bearer. A launch returning undefined acquired no resources.
 * Once acquired, disconnect cancels work; release confirms transport teardown.
 * Both release and outstanding turn work must settle before another call.
 */
export function createVoiceManager() {
	let active: VoiceLease | undefined;
	let answering = false;
	return {
		isIdle: () => !active && !answering,
		hangup: () => active?.hangup(),
		open(launch: VoiceLaunch, ports: {
			reasoning: VoiceReasoning;
			speech?: VoiceSpeech;
			current(): boolean;
			singleTurn?: boolean;
		}): VoiceLease | undefined {
			if (active || answering) return;
			const { reasoning, speech, singleTurn } = ports;
			let current: { id: number; abort: AbortController; final: boolean } | undefined;
			let queued: { id: number; input: string | Buffer; signal: AbortSignal } | undefined;
			let running = false;
			let closed = false;
			let stopRequested = false;
			let transport: VoiceCallOutput | undefined;
			const disconnected = () => {
				if (closed) return;
				closed = true;
				queued = undefined;
				current?.abort.abort();
				try { reasoning.close(); } catch { /* Still stop owned media. */ }
			};
			const stopMedia = () => {
				try { transport?.hangup(); } catch { /* retain ownership until released */ }
			};
			const lease = { hangup() {
				if (closed) return;
				stopRequested = true;
				disconnected();
				stopMedia();
			} };
			const released = () => {
				disconnected();
				if (active === lease) active = undefined;
			};
			const allowed = () => {
				try { return !closed && ports.current(); }
				catch { return false; }
			};
			if (!allowed()) return;
			const drain = async () => {
				if (running) return;
				running = true;
				while (queued && !closed) {
					const { id, input, signal } = queued;
					queued = undefined;
					if (!allowed()) { lease.hangup(); break; }
					answering = true;
					let acceptingReply = true;
					try {
						const text = typeof input === "string" ? input : await speech?.transcribe(input, signal);
						if (signal.aborted) continue;
						if (!allowed()) { lease.hangup(); break; }
						if (!text?.trim() || text.length > MAX_VOICE_TRANSCRIPT) continue;
						await reasoning.answer(text.trim(), signal, async (reply, played) => {
							if (!acceptingReply || signal.aborted) return;
							acceptingReply = false;
							if (typeof reply !== "string" || !reply.trim() || reply.length > MAX_VOICE_REPLY) { lease.hangup(); return; }
							if (!allowed()) { lease.hangup(); return; }
							if (typeof input === "string") return transport?.reply(id, reply);
							if (!speech || !transport?.play) { lease.hangup(); return; }
							const pcm = await speech.synthesize(reply, signal);
							if (signal.aborted) return;
							if (!allowed() || !Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > MAX_OUTPUT_BYTES) { lease.hangup(); return; }
							await transport.play(id, pcm, signal);
							// The final ACK may share a pipe read with the next turn's onset.
							played?.();
						});
						if (!allowed()) lease.hangup();
					} catch { if (!signal.aborted) lease.hangup(); }
					finally {
						acceptingReply = false;
						answering = false;
						if (singleTurn) lease.hangup();
					}
				}
				running = false;
			};
			const submit = (id: number, input: string | Buffer) => {
				if (closed || !transport || !current || !Number.isSafeInteger(id) || id <= 0) return false;
				if (id < current.id) return true;
				if (id !== current.id || current.final) return false;
				current.final = true;
				queued = { id, input, signal: current.abort.signal };
				void drain();
				return true;
			};
			active = lease;
			try {
				transport = launch({
					start(id) {
						if (!allowed()) { lease.hangup(); return false; }
						if (closed || !transport || !Number.isSafeInteger(id) || id <= (current?.id ?? 0)) return false;
						const previous = current;
						current = { id, abort: new AbortController(), final: false };
						queued = undefined;
						previous?.abort.abort();
						return true;
					},
					final(id, transcript) {
						return typeof transcript === "string" && transcript.length <= MAX_VOICE_TRANSCRIPT && !!transcript.trim() && submit(id, transcript);
					},
					audio: speech ? (id, pcm) => !!transport?.play && Buffer.isBuffer(pcm) && pcm.length > 0 &&
						pcm.length <= MAX_INPUT_BYTES && pcm.length % 2 === 0 && submit(id, pcm) : undefined,
					disconnected,
					released,
				});
			} catch {
				disconnected(); // A partially started transport must explicitly release its lease.
				return;
			}
			if (!transport) released();
			else if (stopRequested && active === lease) stopMedia(); // Revoked before synchronous launch returned.
			return closed ? undefined : lease;
		},
	};
}
