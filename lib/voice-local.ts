import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, MAX_VOICE_TRANSCRIPT, type VoiceSpeech } from "./voice.ts";

// Keep audio, transcripts and diagnostics out of argv, files and the Pi log.
export function run(file: string, args: string[], input: Buffer, limit: number, signal: AbortSignal, finish?: AbortSignal): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const env: NodeJS.ProcessEnv = { OMP_NUM_THREADS: "2" };
		if (file === "/usr/bin/pw-dump" || file === "/usr/bin/pw-play") {
			if (process.platform !== "linux" || !process.geteuid) throw new Error("PipeWire unavailable");
			env.XDG_RUNTIME_DIR = `/run/user/${process.geteuid()}`;
		}
		const child = spawn(file, args, { cwd: "/", env, stdio: ["pipe", "pipe", "ignore"] });
		const chunks: Buffer[] = [];
		let size = 0;
		let failed = false;
		const stop = () => {
			failed = true;
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		};
		const endCapture = () => { child.kill("SIGINT"); };
		finish?.addEventListener("abort", endCapture, { once: true });
		const timeout = setTimeout(stop, finish ? 20_000 : 65_000).unref();
		signal.addEventListener("abort", stop, { once: true });
		child.on("error", () => { failed = true; });
		child.stdin.on("error", stop);
		child.stdout.on("error", stop);
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) stop();
			else chunks.push(chunk);
		});
		child.on("close", (code, reason) => {
			finish?.removeEventListener("abort", endCapture);
			clearTimeout(timeout);
			signal.removeEventListener("abort", stop);
			if (failed || (code !== 0 && !(finish?.aborted && reason === "SIGINT")) || signal.aborted) reject(new Error("Voice device or speech engine unavailable"));
			else resolve(Buffer.concat(chunks));
		});
		child.stdin.end(input);
	});
}

function wav(pcm: Buffer) {
	const header = Buffer.alloc(44);
	header.write("RIFF");
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(16_000, 24);
	header.writeUInt32LE(32_000, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

/** Reject quiet input before transcription. This energy gate is not turn detection. */
export function hasSpeechEnergy(pcm: Buffer): boolean {
	let voiced = 0;
	for (let i = 0; i < pcm.length; i += 2) {
		if (Math.abs(pcm.readInt16LE(i)) >= 400 && ++voiced >= 320) return true;
	}
	return false;
}

export function piper(executable: string, model: string, text: string, signal: AbortSignal) {
	return run(executable, ["--model", model, "--output_raw"], Buffer.from(`${text}\n`), MAX_OUTPUT_BYTES, signal);
}

// The operator selects the trusted bundle; never search PATH for engines.
export function checkBundle(dir: string) {
	if (!isAbsolute(dir) || /[\p{Cc}\p{Cf}]/u.test(dir)) throw new Error("Invalid engine directory");
	for (const name of ["", "whisper-cli", "model.bin", "piper", "voice.onnx", "voice.onnx.json"]) {
		const path = join(dir, name);
		const info = statSync(path);
		const executable = name === "whisper-cli" || name === "piper";
		if ((info.uid !== process.getuid?.() && info.uid !== 0) || (info.mode & 0o022) ||
			!(name === "" ? info.isDirectory() : info.isFile() || (name === "model.bin" && info.isDirectory()))) {
			throw new Error("Invalid engine bundle");
		}
		accessSync(path, executable ? constants.X_OK : constants.R_OK);
	}
}

export function localSpeech(dir: string): VoiceSpeech {
	if (!isAbsolute(dir)) throw new Error("Voice requires an absolute engine directory");
	return {
		async transcribe(pcm, signal) {
			if (!hasSpeechEnergy(pcm)) return "";
			const text = await run(join(dir, "whisper-cli"), ["-m", join(dir, "model.bin"), "-nt", "-np", "-f", "-"],
				wav(pcm), MAX_VOICE_TRANSCRIPT * 4, signal);
			return text.toString("utf8").trim();
		},
		synthesize: (text, signal) => piper(join(dir, "piper"), join(dir, "voice.onnx"), text, signal),
	};
}
