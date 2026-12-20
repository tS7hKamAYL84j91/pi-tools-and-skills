import { MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, MAX_VOICE_REPLY, MAX_VOICE_TRANSCRIPT } from "../../lib/voice.js";
import type { Speech } from "./lib/session.js";
import { hasSpeechEnergy } from "./local.js";

type Route = Readonly<{ endpoint: string; model: string }>;
type Stage<Input, Output> = {
	readonly approved: Route & { readonly allowRemote?: true };
	readonly request: (route: Route, input: Input, signal: AbortSignal) => Promise<Output>;
};

function denied(): never {
	throw new Error("Speech stage unavailable or not approved");
}

function pin<Input, Output>(stage: Stage<Input, Output> | undefined) {
	if (stage === undefined) return;
	if (!stage?.approved || typeof stage.request !== "function") denied();
	const { endpoint, model, allowRemote } = stage.approved;
	if (typeof endpoint !== "string" || typeof model !== "string" || !/^[\w][\w.:/-]{0,127}$/.test(model)) denied();
	let url: URL;
	try { url = new URL(endpoint); } catch { return denied(); }
	const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	if (url.href !== endpoint || url.username || url.password || /[?#]/.test(endpoint) ||
		(url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
		(!loopback && allowRemote !== true)) denied();
	const route = Object.freeze({ endpoint, model });
	const request = stage.request;
	return {
		location: loopback ? "loopback API" : `remote API (${url.origin})`,
		current: () => stage.request === request && stage.approved?.endpoint === endpoint &&
			stage.approved.model === model && stage.approved.allowRemote === allowRemote,
		run: (input: Input, signal: AbortSignal) => request(route, input, signal),
	};
}

/** @public Trusted in-process composition only. No provider discovery, credentials or network defaults. */
export function selectSpeech(options: {
	readonly local?: Speech;
	readonly stt?: Stage<Buffer, string>;
	readonly tts?: Stage<string, Buffer>;
}): Speech {
	const { local, stt, tts } = options;
	const recognition = pin(stt);
	const synthesis = pin(tts);
	const transcribe = local?.transcribe;
	const synthesize = local?.synthesize;
	// A configured API must not be nested as a supposedly local default.
	if (local?.selection || (!recognition && typeof transcribe !== "function") || (!synthesis && typeof synthesize !== "function")) denied();
	const current = () => options.stt === stt && options.tts === tts && options.local === local &&
		local?.transcribe === transcribe && local?.synthesize === synthesize &&
		(!recognition || recognition.current()) && (!synthesis || synthesis.current());
	const check = (signal: AbortSignal) => { if (signal.aborted || !current()) denied(); };
	const selection = Object.freeze({ current,
		notice: `Microphone audio → ${recognition?.location ?? "local STT"}; reply text → ${synthesis?.location ?? "local TTS"}.`,
	});
	return Object.freeze<Speech>({
		selection,
		async transcribe(pcm, signal) {
			check(signal);
			if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > MAX_INPUT_BYTES) denied();
			if (recognition && !hasSpeechEnergy(pcm)) return "";
			let text: string | undefined;
			try { text = await (recognition ? recognition.run(pcm, signal) : transcribe?.call(local, pcm, signal)); }
			catch { return denied(); }
			check(signal);
			if (typeof text !== "string" || text.length > MAX_VOICE_TRANSCRIPT) denied();
			return text;
		},
		async synthesize(text, signal) {
			check(signal);
			if (typeof text !== "string" || !text.trim() || text.length > MAX_VOICE_REPLY) denied();
			let pcm: Buffer | undefined;
			try { pcm = await (synthesis ? synthesis.run(text, signal) : synthesize?.call(local, text, signal)); }
			catch { return denied(); }
			check(signal);
			if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > MAX_OUTPUT_BYTES) denied();
			return pcm;
		},
	});
}
