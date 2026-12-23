import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { startVoiceApp } from "./index.ts";

/** Real endpoint and relay, synthetic microphone/speaker, no SSH or model. */
export async function demo(start: typeof startVoiceApp) {
	const child = spawn("python3", ["-I", "-B", "tests/voice_desktop_fixture.py", "talk"], {
		cwd: new URL("../", import.meta.url), env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "ignore"],
	});
	const exit = once(child, "close");
	const deadline = setTimeout(() => child.kill(), 12_000);
	let app: ReturnType<typeof start> | undefined;
	let recognized = 0;
	let closed = 0;
	const answers: string[] = [];
	const played: number[] = [];
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			if (line.startsWith("played ")) played.push(Number(line.slice(7)));
			if (app) continue;
			const directory = line.match(/\/tmp\/pi-voice-[a-z0-9_]{8}$/)?.[0];
			if (!directory) throw new Error("Missing synthetic endpoint");
			app = start(directory, {
				current: () => !closed,
				speech: {
					async transcribe(pcm) {
						assert(pcm.includes(Buffer.from([0, 8])));
						return ++recognized === 1 ? "remember amber" : "what colour?";
					},
					async synthesize(text) {
						answers.push(text);
						return Buffer.alloc(answers.length === 1 ? 70560 : 17640, Buffer.from([1, 2]));
					},
				},
				reasoning: {
					async answer(text, signal, deliver) {
						await deliver(text === "remember amber" ? "noted" : answers[0] === "noted" ? "amber" : "unknown");
						if (!signal.aborted && recognized === 2) app?.stop();
					},
					close() { closed++; },
				},
			});
		}
		assert.equal((await exit)[0], 0);
		assert(app);
		assert(app.isIdle());
		assert.equal(closed, 1);
		assert.equal(recognized, 2);
		assert.deepEqual(answers, ["noted", "amber"]);
		const [paused = 0, interrupted = 0, complete] = played;
		assert(played.length === 3 && paused > 0 && paused < interrupted && interrupted < 70560 && complete === 17640);
		assert(app.timings.pauseMs !== undefined && app.timings.flushMs !== undefined);
		console.log("Offline: 2 turns, pause/resume, interrupted playback flushed, second reply complete, shutdown clean.");
	} finally {
		clearTimeout(deadline);
		app?.stop();
		if (child.exitCode === null && child.signalCode === null) child.kill();
	}
}
