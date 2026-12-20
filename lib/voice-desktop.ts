import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { Socket } from "node:net";
import { MIC_BYTES, SPEAKER_BYTES } from "./voice-activity.ts";
import { MAX_INPUT_BYTES, MAX_OUTPUT_BYTES } from "./voice.ts";

const fail = () => new Error("Desktop audio link unavailable");

// Wrap already-open Linux FIFOs in libuv streams. No listen(), network or SSH credentials here.
function pipe(path: string, read: boolean) {
	const fd = openSync(path, (read ? constants.O_RDONLY : constants.O_WRONLY) | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const st = fstatSync(fd);
		if (!st.isFIFO() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o600 || st.nlink !== 1) throw fail();
		return new Socket({ fd, readable: read, writable: !read });
	} catch { closeSync(fd); throw fail(); }
}

/** Attach once to the directory just printed by the operator's desktop command. */
export function connectDesktop(dir: string, disconnected: () => void, onReady?: () => void) {
	if (process.platform !== "linux" || !/^\/tmp\/pi-voice-[a-z0-9_]{8}$/.test(dir)) throw fail();
	const st = lstatSync(dir);
	if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o700) throw fail();
	mkdirSync(`${dir}/claimed`, { mode: 0o700 });
	const rx = pipe(`${dir}/rx`, true);
	let tx: Socket;
	try { tx = pipe(`${dir}/tx`, false); } catch { rx.destroy(); throw fail(); }
	let closed = false;
	let ready = false;
	let nextId = 0;
	let mic: { id: number; frame(pcm: Buffer, at: number): void; end(): void } | undefined;
	let output: { id: number; progress(index: unknown, at: number): void; finish(): void; pump(): void } | undefined;
	let paused = false;
	let reference: ((pcm: Buffer) => void) | undefined;
	let turnEnd: number | undefined;
	let onset = 0;
	let interrupted = 0;
	const timings: { firstAudioMs?: number; pauseMs?: number; flushMs?: number } = {};
	const handshake = setTimeout(close, 10_000).unref();
	function close() {
		if (closed) return;
		closed = true;
		clearTimeout(handshake);
		rx.destroy();
		tx.destroy();
		mic?.end();
		output?.finish();
		disconnected();
	}
	function send(frame: object) {
		if (closed) return;
		try {
			if (!tx.write(`${JSON.stringify(frame)}\n`)) close();
		} catch { close(); }
	}
	function receive(line: string) {
		const frame = JSON.parse(line);
		if (!ready) {
			if (frame.type !== "ready" || frame.version !== 1) return close();
			clearTimeout(handshake);
			ready = true;
			onReady?.();
			return;
		}
		if (!Number.isSafeInteger(frame.at) || frame.at < 0) return close();
		if (!Number.isSafeInteger(frame.id) || frame.id < 1 || frame.id > nextId) return close();
		if (frame.id === mic?.id && mic) {
			if (frame.type === "end") return mic.end();
			if (frame.type !== "mic" || typeof frame.pcm !== "string") return close();
			const pcm = Buffer.from(frame.pcm, "base64");
			if (pcm.length !== MIC_BYTES || pcm.toString("base64") !== frame.pcm) return close();
			mic.frame(pcm, frame.at);
		} else if (frame.id === output?.id && output) {
			if (frame.type === "progress") output.progress(frame.index, frame.at);
			else if (frame.type === "paused" && onset) timings.pauseMs = frame.at - onset;
			else if (frame.type === "flushed" && flushing) {
				timings.flushMs = Math.round(performance.now() - interrupted);
				output.finish();
			}
			else close();
		}
	}
	let partial = "";
	let flushing = false;
	for (const stream of [rx, tx]) {
		stream.on("error", close);
		stream.on("close", close);
	}
	rx.on("end", close);
	rx.on("data", (bytes: Buffer) => {
		const lines = (partial + bytes.toString("latin1")).split("\n");
		partial = lines.pop() ?? "";
		if (partial.length > 1200) return close();
		try {
			for (const line of lines) {
				if (closed || line.length > 1200) return close();
				receive(line);
			}
		} catch { close(); }
	});
	send({ type: "hello", version: 1 });

	function listen(frame: (pcm: Buffer, at: number) => void, end: () => void, continuous = false) {
		if (!ready || closed || mic) throw fail();
		const id = ++nextId;
		mic = { id, frame, end() { mic = undefined; end(); } };
		send({ type: "record", id, continuous });
		return () => { if (mic?.id === id) send({ type: "finish", id }); };
	}

	function record(signal: AbortSignal, finish?: AbortSignal) {
		return new Promise<Buffer>((resolve, reject) => {
			signal.throwIfAborted();
			const chunks: Buffer[] = [];
			const stop = () => finishInput();
			let finishInput = () => {};
			const deadline = setTimeout(close, 20_000).unref();
			const end = () => {
				clearTimeout(deadline);
				signal.removeEventListener("abort", close);
				finish?.removeEventListener("abort", stop);
				if (closed || signal.aborted || !chunks.length) reject(fail());
				else resolve(Buffer.concat(chunks));
			};
			signal.addEventListener("abort", close, { once: true });
			finish?.addEventListener("abort", stop, { once: true });
			try {
				finishInput = listen(pcm => {
					if (chunks.length * MIC_BYTES >= MAX_INPUT_BYTES) return close();
					chunks.push(pcm);
				}, end);
			} catch { end(); }
		});
	}

	function play(pcm: Buffer, signal: AbortSignal) {
		return new Promise<void>((resolve, reject) => {
			signal.throwIfAborted();
			if (closed || !ready || output || !pcm.length || pcm.length % 2 || pcm.length > MAX_OUTPUT_BYTES) throw fail();
			const id = ++nextId;
			const count = Math.ceil(pcm.length / SPEAKER_BYTES); // 40 ms of mono 22.05 kHz.
			let sent = 0;
			let rendered = 0;
			flushing = paused = false;
			let deadline = setTimeout(close, 70_000).unref();
			const pump = () => {
				while (!paused && !flushing && !closed && sent < count && sent - rendered < 4) {
					const index = sent++;
					const chunk = pcm.subarray(index * SPEAKER_BYTES, sent * SPEAKER_BYTES);
					reference?.(chunk);
					send({ type: "play", id, index, last: sent === count, pcm: chunk.toString("base64") });
				}
			};
			const abort = () => {
				flushing = true;
				interrupted = performance.now();
				clearTimeout(deadline);
				deadline = setTimeout(close, 1500).unref();
				send({ type: "flush", id });
			};
			output = { id, pump, progress(index, at) {
				if (flushing) return;
				if (index !== rendered || rendered >= sent) return close();
				if (!rendered && turnEnd !== undefined) timings.firstAudioMs = at - turnEnd;
				if (++rendered === count) output?.finish();
				else pump();
			}, finish() {
				clearTimeout(deadline);
				signal.removeEventListener("abort", abort);
				output = undefined;
				if (closed || signal.aborted) reject(fail());
				else resolve();
			} };
			signal.addEventListener("abort", abort, { once: true });
			pump();
		});
	}
	return {
		record, play, close, isReady: () => ready && !closed, timings,
		playing: () => !!output && !flushing,
		turnEnded(at: number) { turnEnd = at; },
		pause(at: number) {
			if (output && !flushing && !paused) {
				paused = true;
				onset = at;
				send({ type: "pause", id: output.id });
			}
		},
		resume() {
			if (output && !flushing && paused) {
				paused = false;
				send({ type: "resume", id: output.id });
				output.pump();
			}
		},
		stream(detector: { frame(pcm: Buffer, at: number): void; reference(pcm: Buffer): void }, end: () => void) {
			reference = detector.reference;
			return listen(detector.frame, () => { reference = undefined; end(); }, true);
		},
	};
}
