import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { bindConsult } from "../live-consult.js";
import { GRAVITAS_PILOT_MODEL } from "../voice-gravitas-pilot.js";

const text = (text: string) => ({ type: "text", text });
const reply = { kind: "answer", text: "Try the earlier train." };
function fixture() {
	const state = { leaf: "original", pending: false, current: true, idle: false };
	const lifetime = new AbortController(), request = new AbortController();
	const completed = text("We chose Friday.");
	const messages: unknown[] = [
		{ role: "user", content: "Which day?" },
		{ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "private" }, completed] },
		{ role: "user", content: "pending work" },
		{ role: "assistant", stopReason: "toolUse", content: [text("partial"), { type: "toolCall" }] },
		{ role: "toolResult", content: [text("private output")] },
		{ role: "user", content: "steering" },
	];
	const streamSimple = vi.fn((_model, _input, _options) => ({ result: async () => ({ stopReason: "stop", content: [text(JSON.stringify(reply))] }) }));
	const ctx = {
		mode: "tui", hasUI: true, cwd: "/workspace", isProjectTrusted: () => true,
		model: { ...GRAVITAS_PILOT_MODEL }, modelRegistry: { streamSimple },
		isIdle: () => state.idle, hasPendingMessages: () => state.pending,
		sessionManager: { getSessionId: () => "owner", getLeafId: () => state.leaf, buildSessionProjection: () => ({ messages }) },
	};
	const binding = bindConsult(ctx as unknown as ExtensionContext, ctx.cwd, {
		sessionId: "owner", model: ctx.model, current: () => state.current,
	}, lifetime.signal);
	if (!binding) throw Error("missing fixture binding");
	const exchange = binding.open();
	exchange.begin();
	const ask = () => exchange.ask("How should I travel?", request.signal, true);
	return { binding, state, lifetime, request, completed, messages, streamSimple, exchange, ask };
}

it("answers from detached completed pairs, without enabling work or owner updates", async () => {
	const f = fixture();
	expect(f.exchange.current()).toBe(false);
	const pending = f.ask();
	f.completed.text = "Try the earlier train.";
	expect(await pending).toEqual(reply);
	const [, input, options] = f.streamSimple.mock.calls[0] ?? [];
	expect(input.tools).toEqual([]);
	expect(options).toMatchObject({ toolChoice: "none", disableContinuation: true });
	expect(JSON.parse(JSON.parse(input.messages[0].content).transcript)).toEqual({
		context: [{ role: "user", text: "Which day?" }, { role: "assistant", text: "We chose Friday." }],
		turns: [], question: "How should I travel?",
	});
	expect(f.exchange.current()).toBe(true);
	expect(f.binding.update("A new update")).toBeUndefined();
	f.exchange.begin();
	expect(f.exchange.current()).toBe(false);
});

it("does not revive a busy answer after same-leaf reset and re-entry", async () => {
	const f = fixture();
	const pending = f.ask();
	f.exchange.reset();
	f.exchange.begin();
	expect(await pending).toEqual({ reason: "consult_stale" });
	expect(f.exchange.current()).toBe(false);
});

it("only accepts the newest overlapping question", async () => {
	const f = fixture();
	const first = f.ask(), second = f.ask();
	expect(await first).toEqual({ reason: "consult_stale" });
	expect(await second).toEqual(reply);
});

it.each(["queue", "incomplete", "sensitive", "mixed tool", "mixed user"])("declines before reasoning: %s", async reason => {
	const f = fixture();
	if (reason === "queue") f.state.pending = true;
	if (reason === "incomplete") f.messages.splice(1, 1);
	if (reason === "sensitive") f.completed.text = "API key redacted";
	if (reason === "mixed user") f.messages[0] = { role: "user", content: [text("draft"), { type: "image" }] };
	if (reason === "mixed tool") f.messages[1] = { role: "assistant", stopReason: "stop", content: [text("draft"), { type: "toolCall" }] };
	expect(await f.ask()).toEqual({ reason: "consult_busy" });
	expect(f.streamSimple).not.toHaveBeenCalled();
});

it.each(["queue", "leaf", "owner", "idle", "lifetime", "abort", "reset"])("drops an in-flight busy answer on %s", async reason => {
	const f = fixture();
	const pending = f.ask();
	if (reason === "queue") f.state.pending = true;
	if (reason === "leaf") f.state.leaf = "other";
	if (reason === "owner") f.state.current = false;
	if (reason === "idle") f.state.idle = true;
	if (reason === "lifetime") f.lifetime.abort();
	if (reason === "abort") f.request.abort();
	if (reason === "reset") f.exchange.reset();
	expect(await pending).toEqual({ reason: "consult_stale" });
});
