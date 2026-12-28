import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openConversation, type AuthorizeLive } from "../live-conversation.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

const tick = () => vi.advanceTimersByTimeAsync(0);
const grant = () => ({ apiKey: "fixture-only", expiresAt: Date.now() + 700000 });
function fixture(authorize: AuthorizeLive = async () => grant()) {
	const stop = new AbortController();
	const sent: string[] = [];
	const targets: string[] = [];
	class Wire extends EventEmitter {
		bufferedAmount = 0;
		constructor(url: string, options: object) {
			super();
			targets.push(url);
			expect(options).toMatchObject({ followRedirects: false, perMessageDeflate: false });
			sockets.push(this);
		}
		send(message: string) { sent.push(message); }
		terminate = vi.fn(() => { this.emit("close"); });
		receive(message: object) { this.emit("message", Buffer.from(JSON.stringify(message))); }
	}
	const sockets: Wire[] = [];
	const frames: Int16Array[] = [];
	const port = { signal: stop.signal, verify: vi.fn(), ready: vi.fn(), failed: vi.fn(), clear: vi.fn(),
		drainAudio: vi.fn(async () => {}), capture: vi.fn(async (frame: Int16Array) => { frames.push(frame); }) };
	const status = vi.fn();
	const reserve = vi.fn(authorize);
	const admitted = vi.fn(() => true);
	const live = openConversation({ authorize: reserve, WebSocket: Wire, status, admitted }, "call", port);
	const mic = () => live.input(new Int16Array(320).fill(1234));
	const boot = async () => {
		await tick();
		const wire = sockets[0];
		if (!wire) throw new Error("Missing synthetic connection");
		wire.emit("open");
		mic();
		expect(sent).toHaveLength(1);
		wire.receive({ setupComplete: {} });
		await tick();
		return wire;
	};
	return { stop, live, mic, boot, sockets, targets, sent, port, frames, status, reserve, admitted };
}
function audio(samples: number, value: number) {
	return { serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000",
		data: Buffer.alloc(samples * 2, value).toString("base64") } }] } } };
}

it("keeps one conversation, interrupts queued playback and retains no prior turn tail", async () => {
	const f = fixture();
	const wire = await f.boot();
	expect(f.targets).toEqual(["wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"]);
	expect(f.reserve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ generation: "call", maxSeconds: 640 }));
	const setup = JSON.parse(f.sent[0] ?? "{}").setup;
	expect(Object.keys(setup).sort()).toEqual(["generationConfig","model","realtimeInputConfig","systemInstruction"]);
	expect(setup.model).toBe("models/gemini-3.1-flash-live-preview");
	expect(setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
	expect(f.frames).toHaveLength(6);
	expect(f.frames[0]?.some(x => x !== 0)).toBe(true);
	expect(f.port.ready).toHaveBeenCalledOnce();
	f.mic();
	expect(JSON.parse(f.sent[1] ?? "{}").realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
	let release!: () => void;
	f.port.capture.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
	wire.receive(audio(1600, 1));
	await tick();
	for (let n = 0; n < 10; n++) wire.receive(audio(24000, 2));
	wire.receive({ serverContent: { interrupted: true } });
	expect(f.port.clear).toHaveBeenCalledOnce();
	release();
	f.mic();
	wire.receive(audio(240, 3));
	wire.receive({ serverContent: { turnComplete: true } });
	await tick();
	expect(f.frames).toHaveLength(7);
	expect(f.frames[6]?.[0]).toBe(771);
	expect(f.frames[6]?.[480]).toBe(0);
	expect(f.sockets).toHaveLength(1);
	f.stop.abort();
	expect(wire.terminate).toHaveBeenCalledOnce();
	f.mic();
	wire.receive(audio(480, 4));
	await f.live.drain();
	expect(f.sent).toHaveLength(3);
	expect(f.frames).toHaveLength(7);
	expect(f.port.failed).not.toHaveBeenCalled();
});

it("does not retire or overlap cues when setup playback is still in flight", async () => {
	const f = fixture();
	let release!: () => void;
	f.port.capture.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
	const wire = await f.boot();
	wire.emit("error", new Error("fixture"));
	const drained = vi.fn();
	void f.live.drain().then(drained);
	await tick();
	expect(drained).not.toHaveBeenCalled();
	expect(f.frames).toHaveLength(0);
	release();
	await tick();
	expect(drained).toHaveBeenCalledOnce();
	expect(f.frames).toHaveLength(6);
	expect(f.port.ready).not.toHaveBeenCalled();
});

it("rechecks admission before every send even if the expiry timer has not run", async () => {
	const f = fixture();
	const wire = await f.boot();
	f.admitted.mockReturnValue(false);
	f.mic();
	expect(f.sent).toHaveLength(1);
	expect(wire.terminate).toHaveBeenCalledOnce();
	await tick();
	expect(f.frames).toHaveLength(6);
});

it.each(["absent", "expired", "late", "pending"])("never opens before a usable reservation: %s", async mode => {
	let release!: () => void;
	const f = fixture(async () => {
		if (mode === "late" || mode === "pending") await new Promise<void>(resolve => { release = resolve; });
		if (mode === "absent") return;
		return { ...grant(), expiresAt: Date.now() + (mode === "expired" ? -1 : 640000) };
	});
	if (mode === "late") f.stop.abort();
	if (mode === "pending") await vi.advanceTimersByTimeAsync(10000);
	release?.();
	await tick();
	expect(f.sockets).toHaveLength(0);
	expect(f.port.ready).not.toHaveBeenCalled();
	if (mode !== "late") {
		expect(f.port.failed).toHaveBeenCalledOnce();
		expect(f.frames.some(frame => frame.some(x => x !== 0))).toBe(true);
	}
});

it.each(["tool", "bad audio", "disconnect", "backlog", "guard", "expired"])("stops forwarding immediately on %s and never redials", async reason => {
	const f = fixture(async () => ({ ...grant(), expiresAt: Date.now() + 2000 }));
	const wire = await f.boot();
	if (reason === "tool") wire.receive({ toolCall: { functionCalls: [] } });
	if (reason === "bad audio") wire.receive({ serverContent: { modelTurn: { parts: [{ text: "not PCM" }] } } });
	if (reason === "disconnect") wire.emit("close");
	if (reason === "backlog") { wire.bufferedAmount = 70000; f.mic(); }
	if (reason === "guard") { f.port.verify.mockImplementation(() => { throw new Error(); }); f.mic(); }
	if (reason === "expired") await vi.advanceTimersByTimeAsync(2000);
	expect(wire.terminate).toHaveBeenCalledOnce();
	f.mic();
	await tick();
	expect(f.sent).toHaveLength(1);
	expect(f.port.failed).toHaveBeenCalledOnce();
	expect(f.sockets).toHaveLength(1);
	expect(f.status).toHaveBeenCalledWith("live_failed");
	if (reason !== "guard") expect(f.frames).toHaveLength(12);
});

it("retains the same socket through 600 seconds and enforces the 630 second limit from ready", async () => {
	const f = fixture();
	const wire = await f.boot();
	await vi.advanceTimersByTimeAsync(600000);
	f.mic();
	expect(f.sent).toHaveLength(2);
	expect(wire.terminate).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(30000);
	expect(wire.terminate).toHaveBeenCalledOnce();
	expect(f.port.failed).toHaveBeenCalledOnce();
});
