import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { consultTurn } from "../consult-turn.js";
import type { ConsultationResult } from "../live-consult.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const answer = { kind: "answer", text: "Friday morning." } as const;
const question = "Which train?";
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}
function fixture() {
	const life = new AbortController(), state = { admitted: true, current: true };
	const inference = deferred<ConsultationResult>(), delivery = deferred<boolean>();
	const ask = vi.fn((_text: string, _signal: AbortSignal) => inference.promise);
	const queue = vi.fn((_answer: { kind: string; text: string }, _signal: AbortSignal, _current: () => boolean) => delivery.promise);
	const status = vi.fn(), send = vi.fn(), observeFinal = vi.fn(), request = vi.fn();
	const turn = consultTurn({
		valid: () => state.current, offer() {}, update: () => undefined,
		open: () => ({ current: () => state.current, awaiting: () => false, begin() {}, reset() {}, ask }),
		work: () => ({ pending: () => false, reset() {}, observeFinal, request }),
	}, life.signal, send, status, () => { throw Error("send failed"); }, "generation", () => state.admitted, queue, true, true);
	const content = (c: Record<string, unknown>) => {
		turn.serverContent(c);
		if (c.interrupted) turn.interrupt();
		expect(turn.content(c)).toBe(true);
	};
	const mic = (n = 8) => { for (let i = 0; i < n + 15; i++) turn.mic(new Int16Array(320).fill(i < n ? 1200 : 0)); };
	const asr = (text: string) => content({ inputTranscription: { text, finished: true } });
	const tool = (id: string, name = "consult") => turn.tool({ toolCall: { functionCalls: [{ id, name, args: name === "consult" ? { question } : {} }] } });
	async function start(id = "one") {
		mic(); asr(question); tool(id);
		await tick(350);
	}
	return { start, content, mic, asr, tool, turn, life, state, ask, queue, inference, delivery, status, observeFinal, request };
}

it("keeps one lookup through interruption, noise, repeated boundaries and ordinary speech", async () => {
	const f = fixture();
	await f.start();
	f.mic(1);
	f.content({ interrupted: true, turnComplete: true });
	f.content({ turnComplete: true });
	f.mic(); f.asr("No worries");
	f.content({ turnComplete: true });
	f.mic(); f.asr("Where is the bus stop?");
	f.content({ turnComplete: true });
	await tick(14999);
	f.inference.resolve(answer);
	await tick();
	expect(f.status).toHaveBeenCalledWith("consult_resolved");
	expect(f.queue).toHaveBeenCalledOnce();
	f.content({ interrupted: true }); f.mic(1);
	await tick(14999);
	expect(f.queue.mock.calls[0]?.[2]()).toBe(true);
	f.delivery.resolve(true);
	await tick();
	expect(f.status).toHaveBeenCalledWith("consult_text_sent");
	expect(f.ask).toHaveBeenCalledOnce();
	expect(f.observeFinal).toHaveBeenCalledTimes(1);
});

it.each(["rejected", "backend", "timeout"])("queues a safe failure notice once: %s", async mode => {
	const f = fixture();
	await f.start();
	if (mode === "rejected") f.inference.reject(Error("internal"));
	if (mode === "backend") f.inference.resolve({ reason: "consult_backend" });
	if (mode === "timeout") {
		await tick(21000);
		expect(f.ask.mock.calls[0]?.[1].aborted).toBe(true);
		expect(f.status).toHaveBeenCalledWith("consult_reasoning_timeout");
		f.inference.resolve(answer);
	}
	await tick();
	expect(f.queue).toHaveBeenCalledOnce();
	expect(f.queue.mock.calls[0]?.[0].text).toBe("I couldn’t verify that from our conversation.");
	f.delivery.resolve(true);
	await tick();
	expect(f.status).not.toHaveBeenCalledWith("consult_text_sent");
});

it.each(["timeout", "failed", "sent"])("allows a fresh spoken question after a settled handoff: %s", async mode => {
	const f = fixture();
	await f.start(); f.inference.resolve(answer); await tick();
	if (mode === "timeout") {
		await tick(15000);
		expect(f.queue.mock.calls[0]?.[1].aborted).toBe(true);
		expect(f.status).toHaveBeenCalledWith("consult_queue_timeout");
	} else f.delivery.resolve(mode === "sent");
	await tick(1);
	await f.start("another");
	expect(f.ask).toHaveBeenCalledTimes(2);
	f.life.abort();
});

it("does not replay delayed ASR after cancellation without new speech", async () => {
	const f = fixture();
	await f.start(); f.tool("cancel", "cancel_consult");
	f.inference.resolve(answer); await tick(1);
	f.asr(question); f.tool("again"); await tick(4500);
	expect(f.ask).toHaveBeenCalledOnce();
});

it("honors cancellation before reasoning and after a queued aside", async () => {
	const f = fixture();
	f.mic(); f.asr(question); f.tool("one"); f.asr("Cancel that"); f.tool("withdraw", "cancel_consult");
	await tick(400);
	expect(f.ask).not.toHaveBeenCalled();
	await f.start("another"); f.inference.resolve(answer); await tick();
	f.asr("Thanks"); f.content({ turnComplete: true }); f.asr("Stop"); f.tool("withdraw2", "cancel_consult");
	expect(f.queue.mock.calls[0]?.[1].aborted).toBe(true);
});

it.each(["owner", "stop", "tool", "correction", "work", "revoked", "hangup"])("fences a pending answer: %s", async mode => {
	const f = fixture();
	await f.start();
	if (mode === "owner") f.turn.ownerChanged();
	if (mode === "stop") { f.asr("Cancel that"); f.tool("withdraw", "cancel_consult"); }
	if (mode === "tool") f.tool("stop", "cancel_consult");
	if (mode === "correction") { f.asr("Actu"); f.asr("ally, next week"); f.tool("correct", "cancel_consult"); }
	if (mode === "work") { f.asr("Confirm voice task"); f.tool("work", "request_work"); }
	if (mode === "revoked") f.state.admitted = false;
	if (mode === "hangup") f.life.abort();
	f.inference.resolve(answer); await tick();
	expect(f.queue).not.toHaveBeenCalled();
	expect(f.request).not.toHaveBeenCalled();
	expect(f.observeFinal).toHaveBeenCalledTimes(1);
});
