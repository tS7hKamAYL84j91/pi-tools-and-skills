import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { voiceActivity } from "../lib/voice-activity.ts";
import { attachBoundedLineReader, decodeCanonicalBase64 } from "../extensions/pi-matrix/primitives.ts";
import type { MatrixOutput } from "../extensions/pi-matrix/voice-pipeline.ts";

export interface LiveProvider {
	node: string;
	script: string;
	readApiKey(): string;
}

/** One private provider pipe per admitted call. No Matrix join, Pi text or tools. */
export function openLiveMedia(launch: LiveProvider, route: {
	signal: AbortSignal; authenticated(): boolean; revoke(): void;
	onFailure?(): void;
}, output: MatrixOutput) {
	const valid = () => !route.signal.aborted && route.authenticated();
	if (!valid() || !isAbsolute(launch.node) || !isAbsolute(launch.script) || !launch.script.endsWith(".ts")) throw new Error("Invalid live media binding");
	let apiKey: string;
	try { apiKey = launch.readApiKey(); }
	catch { throw new Error("Live credential unavailable"); }
	if (typeof apiKey !== "string" || !apiKey || /[\s\0]/.test(apiKey) || !valid()) throw new Error("Live credential unavailable");
	const child = spawn(launch.node, [launch.script], {
		cwd: "/", env: { GEMINI_API_KEY: apiKey }, stdio: ["pipe", "pipe", "ignore"],
	});
	let signalReady: (ok: boolean) => void;
	const ready = new Promise<boolean>(resolve => { signalReady = resolve; });
	let initialized = false, stopped = false, turn = 0, queued = 0;
	let cueing = false;
	let stage: "idle" | "mic" | "reply" | "draining" = "idle";
	let writer = new AbortController();
	let sending = Promise.resolve();
	let tail = Buffer.alloc(0), previous: number | undefined;
	let timeout = setTimeout(fail, 12000).unref();
	const exited = new Promise<boolean>(resolve => child.once("close", code => {
		resolve(code === 0);
		if (!stopped) fail();
	}));
	function stop() {
		if (stopped) return;
		stopped = true;
		clearTimeout(timeout);
		signalReady(false);
		writer.abort();
		detector.reset();
		closeReader();
		route.signal.removeEventListener("abort", stop);
		child.stdin.end('{"type":"shutdown"}\n');
		const kill = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
		void exited.then(() => clearTimeout(kill));
	}
	function fail() {
		if (stopped) return;
		stop();
		try { route.onFailure?.(); } catch { /* UI failures cannot block teardown. */ }
		if (!initialized && route.onFailure) return; // Stage handles play-only failure before listen.
		if (!route.onFailure || !valid()) return route.revoke();
		// Mute input immediately; serialize a local descending tone behind any in-flight write.
		cueing = true;
		const deadline = setTimeout(() => { if (!route.signal.aborted) route.revoke(); }, 1200).unref();
		sending = sending.then(async () => {
			if (turn && valid()) await output.clear(turn);
			const id = turn + 1;
			for (let frame = 0; frame < 14; frame++) {
				if (!valid()) return;
				const pcm = Buffer.alloc(1920);
				const hz = frame < 6 ? 700 : frame < 8 ? 0 : 350;
				for (let i = 0; i < 960; i++) pcm.writeInt16LE(Math.round(4000 * Math.sin(2 * Math.PI * hz * i / 48000)), i * 2);
				await output.capture(id, pcm, route.signal);
			}
			if (valid()) await output.drain(id, route.signal);
		}).catch(() => {}).finally(() => {
			clearTimeout(deadline);
			if (!route.signal.aborted) route.revoke();
		});
	}
	function send(type: string, pcm?: Buffer) {
		const line = `${JSON.stringify({ type, turn, pcm: pcm?.toString("base64") })}\n`;
		if (stopped || !valid() || child.stdin.writableLength + line.length > 65536) return fail();
		child.stdin.write(line);
	}
	const detector = voiceActivity({
		onset() {}, resume() {},
		interrupt() {
			if (stage !== "idle") {
				const old = turn;
				writer.abort();
				clearTimeout(timeout);
				send("interrupt");
				// Participant commands are single-flight, including an already issued drain.
				sending = sending.then(async () => { if (!stopped && valid()) await output.clear(old); }).catch(fail);
			}
			turn++;
			writer = new AbortController();
			tail = Buffer.alloc(0);
			previous = undefined;
			stage = "mic";
			send("start");
		},
		stream(pcm) { send("mic", pcm); },
		ended() {
			if (stopped) return;
			stage = "reply";
			timeout = setTimeout(fail, 30000).unref();
			send("end");
		},
	});

	function enqueue(pcm?: Buffer) {
		const id = turn, signal = writer.signal;
		const size = pcm?.length ?? 0;
		queued += size;
		if (queued > 48000 * 10) return fail();
		sending = sending.then(async () => {
			queued -= size;
			if (signal.aborted) return;
			if (!valid()) return fail();
			const bytes = Buffer.concat([tail, pcm ?? Buffer.alloc(0)]);
			let offset = 0;
			while (offset + 960 <= bytes.length || (!pcm && offset < bytes.length)) {
				if (signal.aborted) return;
				if (!valid()) return fail();
				// 24 to 48 kHz, carrying the interpolation edge across provider chunks.
				const frame = Buffer.alloc(1920);
				for (let i = 0; i < 1920 && offset < bytes.length; i += 4, offset += 2) {
					const sample = bytes.readInt16LE(offset);
					frame.writeInt16LE(((previous ?? sample) + sample) >> 1, i);
					frame.writeInt16LE(sample, i + 2);
					previous = sample;
				}
				detector.reference(frame, 48000);
				await output.capture(id, frame, signal);
			}
			if (signal.aborted) return;
			tail = bytes.subarray(offset);
			if (!pcm) {
				if (previous === undefined || !valid()) return fail();
				await output.drain(id, signal);
				if (!signal.aborted) stage = "idle";
			}
		}).catch(() => { if (!signal.aborted) fail(); });
	}
	const closeReader = attachBoundedLineReader(child.stdout, 65536, raw => {
		try {
			if (!valid()) return fail();
			const msg = JSON.parse(raw.toString("utf8"));
			const fields = Object.keys(msg).length;
			if (!initialized && msg.type === "ready" && fields === 1) {
				initialized = true;
				clearTimeout(timeout);
				return signalReady(true);
			}
			if (!initialized || !Number.isSafeInteger(msg.turn) || msg.turn < 1 || msg.turn > turn) return fail();
			if (msg.type === "audio" && fields === 3) {
				const pcm = decodeCanonicalBase64(msg.pcm);
				if (!pcm?.length || pcm.length % 2 || pcm.length > 48000) return fail();
				if (msg.turn < turn) return;
				if (stage !== "reply") return fail();
				return enqueue(pcm);
			}
			if (fields !== 2 || (msg.type !== "complete" && msg.type !== "error")) return fail();
			if (msg.turn < turn) return;
			if (stage !== "reply" || msg.type === "error") return fail();
			clearTimeout(timeout);
			stage = "draining";
			enqueue();
		} catch { fail(); }
	}, fail, { zeroOnClose: true });
	for (const stream of [child, child.stdin, child.stdout]) stream.on("error", fail);
	child.stdout.on("end", fail);
	route.signal.addEventListener("abort", stop, { once: true });
	return {
		initialized: ready,
		input(pcm: Buffer) {
			if (cueing) return valid();
			if (!initialized || stopped || !valid()) return false;
			detector.frame(pcm, stage === "reply" || stage === "draining", Date.now());
			return !stopped || cueing;
		},
		async close() {
			stop();
			if (!await exited) throw new Error("Live media teardown unconfirmed");
			await sending;
		},
	};
}
