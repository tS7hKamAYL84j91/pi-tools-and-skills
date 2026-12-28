/** One audio-only Gemini Live socket per admitted Matrix call. No reconnect, transcript or tool channel. */
import { isPlainObject } from "./primitives.js";

const URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MODEL = "gemini-3.1-flash-live-preview";
const TALK_MS = 630_000;
const MAX_QUEUE = 48000 * 10; // ten seconds of 24 kHz mono PCM

interface Socket {
	readonly bufferedAmount: number;
	on(event: "open" | "close" | "error", handler: () => void): void;
	on(event: "message", handler: (bytes: Buffer) => void): void;
	send(message: string): void;
	terminate(): void;
}
export type AuthorizeLive = (request: {
	generation: string; signal: AbortSignal; model: string; maxSeconds: number;
}) => Promise<{ apiKey: string; expiresAt: number } | undefined>;
export interface Conversation {
	authorize: AuthorizeLive;
	WebSocket: new (url: string, options: object) => Socket;
	status?: (stage: string) => void;
	admitted?: () => boolean;
}
interface Port {
	signal: AbortSignal;
	verify(): void;
	capture(samples: Int16Array): Promise<void>;
	clear(): void;
	drainAudio(): Promise<void>;
	ready(): void;
	failed(): void;
}

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("Live session unavailable");
}

export function openConversation(live: Conversation, generation: string, port: Port) {
	let wire: Socket | undefined;
	let expiresAt = Date.now() + 10_000;
	let stopped = false, established = false, listening = false;
	let epoch = 0, queued = 0;
	let tail = Buffer.alloc(0);
	let playback = Promise.resolve();
	let socketClosed = Promise.resolve();
	let cueing = Promise.resolve();
	const chunks: { bytes: Buffer; complete: boolean }[] = [];
	let playing = false;
	const life = new AbortController();
	const status = (stage: string) => { try { live.status?.(stage); } catch { /* diagnostics only */ } };
	let timer = setTimeout(fail, 10000);
	const current = () => {
		check(!stopped && !port.signal.aborted && Date.now() < expiresAt);
		check(live.admitted?.() !== false);
		port.verify();
	};
	function flush() {
		epoch++;
		chunks.length = 0;
		queued = 0;
		tail = Buffer.alloc(0);
		port.clear();
	}
	function stop() {
		if (stopped) return;
		stopped = true;
		clearTimeout(timer);
		life.abort();
		try { wire?.terminate(); } catch { /* unconfirmed close fences retirement via drain */ }
		try { flush(); } catch { /* media cleanup also clears the source */ }
		port.signal.removeEventListener("abort", stop);
	}
	async function cue(frequency: number) {
		for (let n = 0; n < 6; n++) {
			if (port.signal.aborted || (frequency === 880 && stopped)) return;
			check(live.admitted?.() !== false);
			port.verify();
			const frame = new Int16Array(960);
			for (let i = 0; i < 960; i++) frame[i] = 3500 * Math.sin(2 * Math.PI * frequency * (960 * n + i) / 48000);
			await port.capture(frame);
		}
		if (!port.signal.aborted) await port.drainAudio();
	}
	function fail() {
		if (stopped) return;
		stop();
		status("live_failed");
		const deadline = setTimeout(port.failed, 750);
		cueing = Promise.all([cueing, playback]).then(() => cue(330)).catch(() => {}).finally(() => {
			clearTimeout(deadline);
			if (!port.signal.aborted) port.failed();
		});
	}
	function send(value: object) {
		current();
		check(wire && wire.bufferedAmount <= 64000);
		wire.send(JSON.stringify(value));
	}
	async function play() {
		playing = true;
		try {
			while (!stopped && chunks.length) {
				const next = chunks.shift();
				if (!next) return;
				const owner = epoch;
				queued -= next.bytes.length;
				const data = Buffer.concat([tail, next.bytes]);
				let offset = 0;
				while (offset + 960 <= data.length || (next.complete && offset < data.length)) {
					if (stopped || owner !== epoch) break;
					current();
					const samples = new Int16Array(960);
					for (let i = 0; i < 960 && offset < data.length; i += 2, offset += 2) {
						samples[i] = samples[i + 1] = data.readInt16LE(offset);
					}
					await port.capture(samples);
				}
				if (owner === epoch) tail = data.subarray(offset);
			}
		} finally { playing = false; }
	}
	function enqueue(bytes: Buffer, complete: boolean) {
		queued += bytes.length;
		check(queued <= MAX_QUEUE && chunks.length < 1024);
		chunks.push({ bytes, complete });
		if (!playing) playback = play().catch(fail);
	}
	function receive(bytes: Buffer) {
		if (stopped) return;
		try {
			current();
			check(Buffer.isBuffer(bytes) && bytes.length <= 1024 * 1024);
			const message: unknown = JSON.parse(bytes.toString("utf8"));
			check(isPlainObject(message) && !("error" in message || "toolCall" in message || "toolCallCancellation" in message || "goAway" in message));
			if (!established) {
				check(isPlainObject(message.setupComplete) && !("serverContent" in message));
				established = true;
				cueing = cue(880).then(() => {
					current();
					listening = true;
					clearTimeout(timer);
					expiresAt = Math.min(expiresAt, Date.now() + TALK_MS);
					timer = setTimeout(fail, expiresAt - Date.now());
					port.ready();
					status("live_ready");
				}).catch(fail);
				return;
			}
			check(!("setupComplete" in message));
			if (!("serverContent" in message)) return;
			const content = message.serverContent;
			check(isPlainObject(content) && listening);
			if (content.interrupted === true) {
				flush();
				status("live_interrupted");
				return;
			}
			if (content.modelTurn !== undefined) {
				check(isPlainObject(content.modelTurn) && Array.isArray(content.modelTurn.parts));
				for (const part of content.modelTurn.parts) {
					check(isPlainObject(part) && isPlainObject(part.inlineData));
					const { mimeType, data } = part.inlineData;
					check(mimeType === "audio/pcm;rate=24000" && typeof data === "string" && data.length <= 64000);
					const pcm = Buffer.from(data, "base64");
					check(pcm.length > 0 && pcm.length % 2 === 0 && pcm.toString("base64") === data);
					enqueue(pcm, false);
				}
			}
			if (content.turnComplete === true) enqueue(Buffer.alloc(0), true);
		} catch { fail(); }
	}
	async function connect() {
		current();
		const grant = await live.authorize({ generation, signal: life.signal, model: MODEL, maxSeconds: 640 });
		current();
		check(grant && typeof grant.apiKey === "string" && /^[!-~]{1,256}$/.test(grant.apiKey) &&
			Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now());
		const setupDeadline = expiresAt;
		expiresAt = Math.min(grant.expiresAt, setupDeadline + TALK_MS);
		if (grant.expiresAt < setupDeadline + TALK_MS) status("live_cap_short");
		clearTimeout(timer);
		timer = setTimeout(fail, Math.min(setupDeadline, expiresAt) - Date.now());
		wire = new live.WebSocket(URL, { headers: { "x-goog-api-key": grant.apiKey }, followRedirects: false,
			perMessageDeflate: false, maxPayload: 1024 * 1024, handshakeTimeout: 5000 });
		wire.on("error", fail);
		const connected = wire;
		socketClosed = new Promise<void>(resolve => connected.on("close", () => { resolve(); fail(); }));
		wire.on("message", receive);
		wire.on("open", () => {
			try {
				send({ setup: {
					model: "models/" + MODEL,
					generationConfig: { responseModalities: ["AUDIO"] },
					realtimeInputConfig: { automaticActivityDetection: { disabled: false }, activityHandling: "START_OF_ACTIVITY_INTERRUPTS" },
					systemInstruction: { parts: [{ text: "You are Gravitas, Jim's thinking partner, speaking with Jim. Conversation only. You cannot use tools or take actions. Never claim to have acted." }] },
				} });
			} catch { fail(); }
		});
	}
	port.signal.addEventListener("abort", stop, { once: true });
	if (port.signal.aborted) stop();
	else void connect().catch(fail);
	return {
		input(samples: Int16Array) {
			if (stopped || !listening) return;
			try {
				check(samples.length === 320);
				const pcm = Buffer.alloc(640);
				for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(samples[i] ?? 0, i * 2);
				send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm.toString("base64") } } });
			} catch { fail(); }
		},
		stop,
		drain: () => Promise.all([playback, socketClosed, cueing]),
	};
}
