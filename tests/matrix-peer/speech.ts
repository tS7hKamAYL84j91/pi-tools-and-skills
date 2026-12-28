// Test-only isolated Vosk mount. No filename, caption, candidate words, grammar or network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

export function recognize(pcm: Buffer): string {
	assert(pcm.length >= 3200 && pcm.length <= 320000 && !(pcm.length % 2));
	const ffi = createRequire("/speech/transcribe.ts")("koffi");
	const lib = ffi.load("/speech/libvosk.so");
	lib.func("void vosk_set_log_level(int)")(-1);
	const model = lib.func("void *vosk_model_new(const char*)")("/speech/model");
	assert(model);
	try {
		const recognizer = lib.func("void *vosk_recognizer_new(void*,float)")(model, 16000);
		assert(recognizer);
		try {
			const accept = lib.func("int vosk_recognizer_accept_waveform(void*,const char*,int)");
			const result = lib.func("const char *vosk_recognizer_result(void*)");
			const words: string[] = [];
			for (let i = 0; i < pcm.length; i += 4000) {
				const chunk = pcm.subarray(i, i + 4000);
				const status = accept(recognizer, chunk, chunk.length);
				assert(status >= 0);
				if (status === 1) words.push(JSON.parse(result(recognizer)).text);
			}
			words.push(JSON.parse(lib.func("const char *vosk_recognizer_final_result(void*)")(recognizer)).text);
			return words.join(" ").trim();
		} finally { lib.func("void vosk_recognizer_free(void*)")(recognizer); }
	} finally { lib.func("void vosk_model_free(void*)")(model); pcm.fill(0); }
}
