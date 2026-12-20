import { MAX_INPUT_BYTES } from "../../lib/voice.js";
import { run } from "../../lib/voice-local.js";

export { hasSpeechEnergy, localSpeech, piper, run } from "../../lib/voice-local.js";

export const desktopAudio = {
	record: (signal: AbortSignal, finish?: AbortSignal) => run("/usr/bin/arecord", ["-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", "16000", "-d", "15"],
		Buffer.alloc(0), MAX_INPUT_BYTES, signal, finish),
	async play(pcm: Buffer, signal: AbortSignal) {
		await run("/usr/bin/aplay", ["-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", "22050"], pcm, 0, signal);
	},
};
