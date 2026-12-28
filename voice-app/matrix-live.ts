import { plainVoiceText, type PiRequest } from "./matrix-requests.ts";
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
	finalize?(turn: number, pcm: Buffer, signal: AbortSignal): Promise<string | undefined>;
	request?(req: PiRequest, interrupted: AbortSignal, progress: (text: string) => void): Promise<{ status: string; text: string }>;
}, output: MatrixOutput) {
	const valid = () => !route.signal.aborted && route.authenticated();
	if (!valid() || !isAbsolute(launch.node) || !isAbsolute(launch.script) || !launch.script.endsWith(".ts")) throw new Error("Invalid live media binding");
	let apiKey: string;
	try { apiKey = launch.readApiKey(); }
	catch { throw new Error("Live credential unavailable"); }
	if (typeof apiKey !== "string" || !apiKey || /[\s\0]/.test(apiKey) || !valid()) throw new Error("Live credential unavailable");
	const child = spawn(launch.node, route.request ? [launch.script, "--pi"] : [launch.script], {
		cwd: "/", env: { GEMINI_API_KEY: apiKey }, stdio: ["pipe", "pipe", "ignore"],
	});
	let signalReady: (ok: boolean) => void;
	const ready = new Promise<boolean>(resolve => { signalReady = resolve; });
	let initialized = false, stopped = false, turn = 0, queued = 0;
	let cueing = false, listening = false, suspended = false, retiredTurn = 0;
	let sequence = 0, actionTurn = 0, updateTurn = 0, requests = 0, pending = 0;
	let update: string | undefined;
	let utterance: Buffer | undefined;
	function discard() { utterance?.fill(0); utterance = undefined; }
	let stage: "idle" | "mic" | "reply" | "draining" = "idle";
	let writer = new AbortController();
	let playback = new AbortController();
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
		discard();
		clearTimeout(timeout);
		signalReady(false);
		writer.abort();
		playback.abort();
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
		if (!listening && route.onFailure) return; // Stage handles play-only failure before listen.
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
	function send(type: string, pcm?: Buffer, fields?: object) {
		const line = `${JSON.stringify({ type, turn, pcm: pcm?.toString("base64"), ...fields })}\n`;
		if (stopped || !valid() || child.stdin.writableLength + line.length > 65536) return fail();
		child.stdin.write(line);
	}
	function flushUpdate() {
		if (!update || stopped || stage !== "idle" || !valid()) return;
		updateTurn = ++turn;
		writer = new AbortController();
		tail = Buffer.alloc(0);
		previous = undefined;
		stage = "reply";
		timeout = setTimeout(fail, 30000).unref();
		send("update", undefined, { text: update });
		update = undefined;
	}
	function request(msg: PiRequest, missingFinal = false) {
		const { seq, kind, transcript, interpretation } = msg;
		if (!route.request || stage !== "reply" || turn === updateTurn || pending || requests >= 8 || seq !== sequence + 1 ||
			(kind !== "consult" && kind !== "request_action") || (kind === "request_action" && actionTurn === turn) ||
			!plainVoiceText(transcript, 2048) || typeof interpretation !== "string" || interpretation.length > 1024) return fail();
		if (kind === "request_action") actionTurn = turn;
		requests++;
		sequence = pending = seq;
		const interrupted = playback.signal;
		const progress = (text: string) => {
			if (stopped || interrupted.aborted || !valid() || !plainVoiceText(text, 1024)) return;
			update = text;
			flushUpdate();
		};
		const id = turn;
		const dispatch = route.request;
		const decide = async () => {
			let words = transcript;
			if (missingFinal || (kind === "request_action" && route.finalize)) {
				const denied = { status: "unverified", text: "I couldn’t verify the exact wording. Nothing was started. Please send the request in Matrix." };
				if (!utterance || !route.finalize || !valid()) return denied;
				const pcm = utterance;
				utterance = undefined;
				const signal = AbortSignal.any([route.signal, writer.signal, interrupted, AbortSignal.timeout(5000)]);
				let expire!: () => void;
				const expired = new Promise<undefined>(resolve => { expire = () => resolve(undefined); });
				signal.addEventListener("abort", expire, { once: true });
				try {
					const result = await Promise.race([route.finalize(id, pcm, signal), expired]);
					const normalize = (s: string) => s.normalize("NFC").trim().replace(/ +/g, " ").toLowerCase();
					if (signal.aborted || stopped || !valid() || turn !== id || pending !== seq || !plainVoiceText(result, 2048) ||
						normalize(result) !== normalize(transcript)) return denied;
					words = result;
				} catch { return denied; }
				finally { signal.removeEventListener("abort", expire); pcm.fill(0); }
			}
			return dispatch({ turn: id, seq, kind, transcript: words, interpretation, ...(msg.provisional ? { provisional: true } : {}) }, interrupted, progress);
		};
		void decide().then(({ status, text }) => {
			if (stopped || interrupted.aborted || pending !== seq) return;
			if (!valid() || !plainVoiceText(status, 32) || !plainVoiceText(text, 1024)) return fail();
			pending = 0;
			send("result", undefined, { seq, status, text });
		}).catch(() => { if (!interrupted.aborted) fail(); });
	}
	const detector = voiceActivity({
		onset() {}, resume() {},
		rawUtterance: route.finalize ? pcm => { utterance = pcm; } : undefined,
		interrupt() {
			discard();
			pending = requests = 0;
			if (stage !== "idle") {
				const old = turn;
				playback.abort();
				update = undefined;
				writer.abort();
				clearTimeout(timeout);
				send("interrupt");
				// Participant commands are single-flight, including an already issued drain.
				sending = sending.then(async () => { if (!stopped && valid()) await output.clear(old); }).catch(fail);
			}
			turn++;
			playback = new AbortController();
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
				if (!signal.aborted) { stage = "idle"; flushUpdate(); }
			}
		}).catch(() => { if (!signal.aborted) fail(); });
	}
	const closeReader = attachBoundedLineReader(child.stdout, 65536, raw => {
		try {
			if (!suspended && !valid()) return fail();
			const msg = JSON.parse(raw.toString("utf8"));
			if (retiredTurn && msg.turn === retiredTurn && ["audio", "complete", "error"].includes(msg.type)) return;
			if (suspended) return fail();
			const fields = Object.keys(msg).length;
			if (!initialized && msg.type === "ready" && fields === 1) {
				initialized = true;
				clearTimeout(timeout);
				return signalReady(true);
			}
			if (!initialized || !Number.isSafeInteger(msg.turn) || msg.turn < 1 || msg.turn > turn) return fail();
			if (msg.type === "finalize_action" && fields === 6 && msg.turn === turn && msg.kind === "request_action") return request(msg, true);
			if (msg.type === "request" && msg.turn === turn && (msg.provisional === undefined ? fields === 6 :
				fields === 7 && msg.provisional === true && msg.kind === "consult")) return request(msg);
			if (msg.type === "audio" && fields === 3) {
				const pcm = decodeCanonicalBase64(msg.pcm);
				if (!pcm?.length || pcm.length % 2 || pcm.length > 48000) return fail();
				if (msg.turn < turn) return;
				if (stage !== "reply") return fail();
				return enqueue(pcm);
			}
			if (fields !== 2 || (msg.type !== "complete" && msg.type !== "error")) return fail();
			if (msg.turn < turn) return;
			if (stage !== "reply" || pending || msg.type === "error") return fail();
			clearTimeout(timeout);
			discard();
			stage = "draining";
			enqueue();
		} catch { fail(); }
	}, fail, { zeroOnClose: true });
	for (const stream of [child, child.stdin, child.stdout]) stream.on("error", fail);
	child.stdout.on("end", fail);
	route.signal.addEventListener("abort", stop, { once: true });
	return {
		initialized: ready.then(ok => listening = ok && !stopped),
		async suspend() {
			if (!listening || stopped || !valid()) throw new Error("Voice hold unavailable");
			if (stage !== "idle") send("interrupt");
			discard();
			retiredTurn = turn;
			suspended = true;
			playback.abort();
			writer.abort();
			clearTimeout(timeout);
			pending = 0;
			update = undefined;
			stage = "idle";
			detector.reset();
			await sending;
		},
		resume() {
			if (stopped || !valid()) throw new Error("Voice resume unavailable");
			suspended = false;
		},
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
