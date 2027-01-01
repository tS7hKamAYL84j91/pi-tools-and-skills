import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Consultation, ConsultationResult, VoiceUpdate } from "../live-consult.js";
import { openConversation } from "../live-conversation.js";
import { sessionConsult } from "../session-consult.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const answer = { kind: "answer", text: "Use the later train." } as const;
const turn = { turnComplete: true };
const audio = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAAAA==" } }] } };
function hold<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

async function call(withWork = true) {
	const stop = new AbortController(), route = sessionConsult(withWork);
	const state = { current: true, admitted: true };
	const ask = vi.fn(async (_q: string, _signal: AbortSignal): Promise<ConsultationResult> => answer);
	const request = vi.fn(async (): Promise<ConsultationResult> => ({ kind: "answer", text: "Use Matrix." }));
	const observeFinal = vi.fn(), drainAudio = vi.fn(async () => {}), status = vi.fn();
	let ready: VoiceUpdate | undefined;
	const binding: Consultation = {
		valid: () => state.current,
		offer(update) { ready = update; },
		update: () => () => state.current,
		open: () => ({ begin() {}, reset() {}, awaiting: () => false, current: () => state.current, ask }),
		work: () => ({ observeFinal, request, pending: () => false, reset() {} }),
	};
	route.replace(binding);
	const messages: string[] = [];
	let socket!: Wire;
	class Wire extends EventEmitter {
		constructor() { super(); socket = this; }
		bufferedAmount = 0;
		send(s: string) { messages.push(s); }
		terminate() { this.emit("close"); }
	}
	const live = openConversation({ authorize: async () => ({ apiKey: "offline", expiresAt: Date.now() + 700000 }),
		WebSocket: Wire, status, admitted: () => state.admitted, consult: route.binding, backgroundConsult: "coexist" }, "generation", {
		signal: stop.signal, verify() {}, ready() {}, capture: async () => {}, clear() {}, drainAudio, failed: vi.fn(),
	});
	const receive = (data: object) => socket.emit("message", Buffer.from(JSON.stringify(data)));
	const content = (serverContent: object) => receive({ serverContent });
	const tool = (name: string, id: string, args = {}) => receive({ toolCall: { functionCalls: [{ name, id, args }] } });
	const speech = (text: string, finished?: boolean) => {
		for (let i = 0; i < 23; i++) live.input(new Int16Array(320).fill(i < 8 ? 1200 : 0));
		content({ inputTranscription: { text, finished } });
	};
	const lookup = () => {
		speech("Which train?");
		tool("consult", "one", { question: "Which train?" });
		content(turn);
	};
	await tick();
	socket.emit("open");
	receive({ setupComplete: {} });
	await tick(750);
	if (!ready) throw Error("missing readiness capability");
	const update = ready;
	return { state, ask, request, observeFinal, drainAudio, status, stop, route, lookup, content, tool, speech,
		ready: () => update("Ready.", stop.signal), setup: JSON.parse(messages[0] ?? "{}").setup,
		results: () => messages.map(m => JSON.parse(m).realtimeInput?.text).filter(Boolean).map(s => JSON.parse(s)),
		replies: () => messages.flatMap(m => JSON.parse(m).toolResponse?.functionResponses ?? []),
	};
}

it.each([false, true])("advertises work only with the trusted binder: %s", async work => {
	const f = await call(work);
	const names = f.setup.tools[0].functionDeclarations.map((t: { name: string }) => t.name);
	expect(names.sort()).toEqual(work ? ["cancel_consult", "consult", "request_work"] : ["cancel_consult", "consult"]);
	expect(f.setup.systemInstruction.parts[0].text.includes("request_work")).toBe(work);
	expect(await f.ready()).toBe(true);
	expect(f.results()).toEqual([{ type: "owner_status_update", text: "Ready." }]);
	f.stop.abort();
});

it.each(["Confirm voice task", "Request voice task check readiness"])("does not accept interrupted speech as work: %s", async text => {
	const f = await call();
	f.content(audio);
	f.content({ interrupted: true });
	f.content(turn);
	f.speech(text, true);
	f.tool("request_work", "work");
	await tick();
	expect(f.request).not.toHaveBeenCalled();
	expect(f.observeFinal).not.toHaveBeenCalled();
	expect(f.ask).not.toHaveBeenCalled();
	expect(f.replies()[0].response.status).toBe("unavailable");
	f.stop.abort();
});

it("keeps strict work synchronous and requires a finished transcript", async () => {
	const f = await call();
	f.speech("Request voice task check readiness");
	f.tool("request_work", "work");
	expect(f.request).not.toHaveBeenCalled();
	expect(f.replies()).toEqual([]);
	f.content({ inputTranscription: { finished: true } });
	await tick();
	expect(f.request).toHaveBeenCalledOnce();
	expect(f.observeFinal).toHaveBeenCalledOnce();
	expect(f.replies()[0].response.status).toBe("answer");
	expect(f.ask).not.toHaveBeenCalled();
	expect(f.results()).toEqual([]);
	f.stop.abort();
});

it("preempts a draining readiness update and blocks another during a job", async () => {
	const f = await call(), drain = hold<void>();
	f.drainAudio.mockReturnValueOnce(drain.promise);
	const readiness = f.ready();
	f.lookup();
	await tick(800);
	expect(await f.ready()).toBe(false);
	drain.resolve();
	expect(await readiness).toBe(false);
	await tick(5);
	expect(f.results()).toEqual([{ type: "consult_result", ...answer }]);
	f.stop.abort();
});

it("does not drain an audio-free pending acknowledgement", async () => {
	const f = await call();
	f.drainAudio.mockClear();
	f.lookup();
	await tick(749);
	expect(f.drainAudio).not.toHaveBeenCalled();
	await tick(1);
	expect(f.drainAudio).toHaveBeenCalledOnce();
	expect(f.results()).toEqual([{ type: "consult_result", ...answer }]);
	f.stop.abort();
});

it("never retries an expired result drain even when activity changed", async () => {
	const f = await call(), drain = hold<void>();
	f.drainAudio.mockClear().mockReturnValueOnce(drain.promise);
	f.lookup();
	await tick(750);
	f.speech("Good morning");
	f.content({ ...audio, ...turn });
	await tick(2500);
	drain.resolve();
	await tick(16000);
	expect(f.drainAudio).toHaveBeenCalledOnce();
	expect(f.results()).toEqual([]);
	f.stop.abort();
});

it("waits for an intervening direct turn even if the job finishes mid-speech", async () => {
	const f = await call(), held = hold<ConsultationResult>();
	f.ask.mockReturnValueOnce(held.promise);
	f.lookup();
	await tick(800);
	expect(await f.ready()).toBe(false);
	f.speech("Good morning", true);
	held.resolve(answer);
	await tick(1000);
	expect(f.results()).toEqual([]);
	f.content({ ...audio, ...turn });
	await tick(750);
	expect(f.results()).toEqual([{ type: "consult_result", ...answer }]);
	expect(f.ask.mock.calls[0]?.[0]).toBe("Which train?");
	expect(f.observeFinal).not.toHaveBeenCalled();
	f.stop.abort();
});

it("never lets a work request or confirmation reuse an outstanding lookup", async () => {
	const f = await call();
	f.lookup();
	await tick();
	f.speech("Confirm voice task", true);
	f.tool("request_work", "work");
	f.content(turn);
	await tick(16000);
	expect(f.observeFinal).not.toHaveBeenCalled();
	expect(f.request).not.toHaveBeenCalled();
	expect(f.replies().map(r => r.response.status)).toEqual(["pending", "unavailable"]);
	expect(f.results()).toEqual([]);
	f.stop.abort();
});

it.each(["before", "during", "after"])("submits once at the next quiet boundary when speech races drain: %s", async order => {
	const f = await call(), drain = hold<void>();
	f.lookup();
	await tick();
	f.drainAudio.mockReturnValueOnce(drain.promise);
	await tick(750);
	f.speech("Good morning", true);
	if (order === "before") { drain.resolve(); await tick(); }
	f.content(audio);
	if (order === "during") { drain.resolve(); await tick(); }
	await tick(800);
	expect(f.results()).toEqual([]);
	f.content(turn);
	if (order === "after") drain.resolve();
	await tick(749);
	expect(f.results()).toEqual([]);
	await tick(1);
	expect(f.results()).toEqual([{ type: "consult_result", ...answer }]);
	expect(f.ask).toHaveBeenCalledOnce();
	expect(f.observeFinal).not.toHaveBeenCalled();
	expect(f.request).not.toHaveBeenCalled();
	expect(f.replies()).toHaveLength(1);
	f.stop.abort();
});

it.each(["cancel", "owner", "stale", "hangup", "correct", "admission"])("never retries a revoked result: %s", async reason => {
	const f = await call(), drain = hold<void>();
	f.lookup();
	await tick();
	f.drainAudio.mockReturnValueOnce(drain.promise);
	await tick(750);
	f.speech(reason === "correct" ? "Actually, stop" : "Hello");
	if (reason === "cancel") f.tool("cancel_consult", "stop");
	if (reason === "owner") f.route.replace();
	if (reason === "stale") f.state.current = false;
	if (reason === "hangup") f.stop.abort();
	if (reason === "admission") f.state.admitted = false;
	f.content({ ...audio, ...turn });
	drain.resolve();
	await tick(16000);
	expect(f.results()).toEqual([]);
	expect(f.request).not.toHaveBeenCalled();
	f.stop.abort();
});
