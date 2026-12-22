import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { checkBundle } from "../../lib/voice-local.ts";
import { MAX_VOICE_REPLY, MAX_VOICE_TRANSCRIPT } from "../../lib/voice.ts";
import type { MatrixOutput } from "./voice-pipeline.ts";

const MAX_QUEUED_INPUT_BYTES = 64 * 1024;

type Turn = { callId: string; turnId: number };
export interface MatrixPiPort {
	origin: { callId: string };
	signal: AbortSignal;
	current(): boolean;
	start(turn: Turn): boolean;
	review(turn: Turn, text: string): Promise<(Turn & { approval: "approved"; text: string }) | undefined>;
	delivery(turn: Turn, status: "local-drained" | "discarded"): boolean;
	close(): void;
}

/** The child receives only admitted mic PCM and approved text. No join or TUI authority. */
export function openPipecatChild(launch: { python: string; script: string; bundle: string },
	route: { id: string; signal: AbortSignal; authenticated(): boolean; revoke(): void },
	output: MatrixOutput, port: MatrixPiPort) {
	const { python, script, bundle } = launch;
	const { callId } = port.origin;
	const generation = route.id;
	const signal = AbortSignal.any([route.signal, port.signal]);
	const valid = () => !signal.aborted && route.authenticated() && port.current();
	if (!valid() || !isAbsolute(python) || !isAbsolute(script)) throw new Error("Invalid pipeline launch");
	checkBundle(bundle);
	const child = spawn(python, ["-IB", script, bundle], { cwd: "/", env: {
		HOME: "/nonexistent", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", CUDA_VISIBLE_DEVICES: "", LOGURU_LEVEL: "ERROR",
	}, stdio: ["pipe", "pipe", "ignore"] });
	const fail = () => route.revoke();
	let ready = false, stopping = false, input = 0, request = 0, number = 0;
	let signalReady!: (ok: boolean) => void;
	const initialized = new Promise<boolean>(resolve => { signalReady = resolve; });
	let stage: "listening" | "review" | "reply" | "done" = "done";
	let writer = new AbortController();
	let sending = Promise.resolve();
	const exited = new Promise<boolean>(resolve => child.once("close", code => { resolve(code === 0); fail(); }));
	const startup = setTimeout(fail, 12_000).unref();
	const send = (frame: object) => {
		if (stopping || !valid()) return false;
		const line = `${JSON.stringify(frame)}\n`;
		if (child.stdin.writableLength + Buffer.byteLength(line) > MAX_QUEUED_INPUT_BYTES) return false;
		try {
			// write(false) queued the bytes. Only reject at the bounded queue limit.
			child.stdin.write(line);
			return true;
		} catch { return false; }
	};
	function clear() {
		const old = number;
		writer.abort();
		if (stage === "reply") {
			port.delivery({ callId, turnId: old }, "discarded");
			// On terminal shutdown the participant clears its own source before disconnect.
			sending = sending.then(() => { if (!stopping && !signal.aborted) return output.clear(old); });
			void sending.catch(fail);
		}
		stage = "done";
	}
	function stop() {
		if (stopping) return;
		stopping = true;
		signalReady(false);
		clearTimeout(startup);
		clear();
		port.close();
		child.stdin.end();
		const timeout = setTimeout(() => child.kill("SIGKILL"), 6000).unref();
		void exited.then(() => clearTimeout(timeout));
		fail();
	}
	async function receive(line: string) {
		if (!valid() || stopping) return fail();
		const msg = JSON.parse(line);
		const { kind, turn, seq } = msg;
		if (msg.generation !== generation || !Number.isSafeInteger(turn)) return fail();
		if (!ready) {
			if (kind !== "ready" || turn !== 0) return fail();
			ready = true;
			signalReady(true);
			clearTimeout(startup);
			return;
		}
		const tag = { callId, turnId: turn };
		if (kind === "start") {
			if (turn !== number + 1) return fail();
			clear();
			if (!port.start(tag)) return fail();
			number = turn;
			writer = new AbortController();
			stage = "listening";
			return;
		}
		if (seq !== ++request || turn < 1 || turn > number) return fail();
		const ack = (result: object = {}) => {
			if (!send({ generation, kind: "ack", seq, turn, ...result })) fail();
		};
		// Pipecat's output interruption and the detector's next start travel independently.
		if (kind === "clear" && msg.pcm === "") {
			if (turn === number) {
				if (stage === "reply") clear();
				else if (stage !== "done") return fail();
			}
			await sending;
			return ack();
		}
		if (turn !== number) return fail();
		if (kind === "review") {
			if (stage !== "listening" || typeof msg.transcript !== "string" || !msg.transcript.trim() || msg.transcript.length > MAX_VOICE_TRANSCRIPT) return fail();
			stage = "review";
			const reply = await port.review(tag, msg.transcript);
			if (turn !== number || stopping) return;
			if (!reply) { stage = "done"; return ack({ approval: "withheld" }); }
			if (!valid() || reply.turnId !== turn || reply.callId !== callId || reply.approval !== "approved" ||
				!reply.text.trim() || reply.text.length > MAX_VOICE_REPLY) return fail();
			stage = "reply";
			return ack({ approval: "approved", text: reply.text });
		}
		if (stage !== "reply" || (kind !== "audio" && kind !== "drain")) return fail();
		const pcm = Buffer.from(msg.pcm, "base64");
		if (pcm.toString("base64") !== msg.pcm || pcm.length !== (kind === "audio" ? 1920 : 0)) return fail();
		const current = writer.signal;
		sending = sending.then(async () => {
			if (current.aborted) return;
			if (!valid()) return fail();
			try {
				if (kind === "audio") await output.capture(turn, pcm, current);
				else await output.drain(turn, current);
			} catch (error) { if (!current.aborted) throw error; }
		});
		await sending;
		if (current.aborted) return;
		if (kind === "drain") {
			if (!port.delivery(tag, "local-drained")) return fail();
			stage = "done";
		}
		ack();
	}
	let partial = Buffer.alloc(0);
	child.stdout.on("data", (chunk: Buffer) => {
		if (stopping) return;
		partial = Buffer.concat([partial, chunk]);
		let end: number;
		while ((end = partial.indexOf(10)) >= 0) {
			if (end > 32768) return fail();
			void receive(partial.toString("utf8", 0, end)).catch(fail);
			partial = partial.subarray(end + 1);
		}
		if (partial.length > 32768) fail();
	});
	child.on("error", fail);
	child.stdin.on("error", fail);
	child.stdout.on("error", fail);
	child.stdout.on("end", fail);
	signal.addEventListener("abort", stop, { once: true });
	if (!send({ generation })) stop();
	return {
		initialized,
		isReady: () => ready && valid() && !stopping,
		input: (pcm: Buffer) => ready && pcm.length === 640 && send({ generation, kind: "mic", seq: ++input, pcm: pcm.toString("base64") }),
		async close() {
			stop();
			// Teardown also waits independently for the participant's successful close.
			const [clean] = await Promise.all([exited, sending.catch(() => undefined)]);
			if (!clean) throw new Error("Pipeline teardown unconfirmed");
		},
	};
}
