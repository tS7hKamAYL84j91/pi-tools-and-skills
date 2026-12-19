import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { bindPiVoice, createPiVoiceAnswer, type VoiceCallInput } from "../../lib/voice.js";

function fixture() {
	const model = { id: "voice-test", provider: "fixture", api: "openai-completions" };
	const result = vi.fn().mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text: " spoken answer " }] });
	const streamSimple = vi.fn(() => ({ result }));
	const host = { model, modelRegistry: { streamSimple } };
	return { host, context: host as unknown as ExtensionContext, streamSimple, result };
}

it("uses the current Pi model registry without tools or normal Pi history, retaining two bounded exchanges per call", async () => {
	const { host, context, streamSimple } = fixture();
	const { answer, close } = createPiVoiceAnswer(context, "You are Gravitas, Jim’s thinking partner.");
	const { signal } = new AbortController();
	const long = "a".repeat(501);
	for (const question of [long, "two", "three", "four"]) await expect(answer(question, signal)).resolves.toBe("spoken answer");
	close();
	await expect(answer("old call", signal)).resolves.toBe("");
	await createPiVoiceAnswer(context, "You are Gravitas, Jim’s thinking partner.").answer("new call", signal);
	const inputs = streamSimple.mock.calls as unknown as [unknown, { messages: [{ content: string }]; tools: unknown[]; systemPrompt: string }, unknown][];
	expect(inputs.map(([, request]) => JSON.parse(request.messages[0].content))).toEqual([
		{ transcript: long, previousExchanges: [] },
		{ transcript: "two", previousExchanges: [{ transcript: long.slice(0, 500), reply: "spoken answer" }] },
		{ transcript: "three", previousExchanges: [long.slice(0, 500), "two"].map((transcript) => ({ transcript, reply: "spoken answer" })) },
		{ transcript: "four", previousExchanges: ["two", "three"].map((transcript) => ({ transcript, reply: "spoken answer" })) },
		{ transcript: "new call", previousExchanges: [] },
	]);
	for (const [model, request, opts] of inputs) {
		expect(model).toBe(host.model);
		expect(request.tools).toEqual([]);
		expect(request.systemPrompt).toContain("Gravitas, Jim’s thinking partner");
		expect(opts).toMatchObject({ toolChoice: "none", disableContinuation: true, cacheRetention: "none", maxTokens: 240 });
	}
});

it("hangs up acquired media if Pi replaces the session during synchronous launch", () => {
	const on = vi.fn();
	const core = bindPiVoice({ on } as never, { enabled: true });
	const startSession = () => on.mock.calls.find(([event]) => event === "session_start")?.[1]({}, {
		isProjectTrusted: () => true, model: {},
	});
	startSession();
	let input: VoiceCallInput | undefined;
	const media = { hangup: vi.fn(), reply: vi.fn() };
	expect(core.open((hooks) => {
		input = hooks;
		startSession();
		return media;
	})).toBeUndefined();
	expect(media.hangup).toHaveBeenCalledOnce();
	expect(input?.start(1)).toBe(false);
	const next = vi.fn(() => ({ hangup: vi.fn(), reply: vi.fn() }));
	expect(core.open(next)).toBeUndefined();
	expect(next).not.toHaveBeenCalled();
	input?.released();
	expect(core.open(next)).toBeDefined();
	core.close();
});

it("suppresses aborted and tool-call results, and does not switch providers within a call", async () => {
	const { host, context, result, streamSimple } = fixture();
	const { answer } = createPiVoiceAnswer(context);
	const controller = new AbortController();
	result.mockImplementationOnce(() => {
		controller.abort();
		return Promise.resolve({ stopReason: "stop", content: [{ type: "text", text: "late" }] });
	});
	await expect(answer("cancel me", controller.signal)).resolves.toBe("");
	const next = new AbortController().signal;
	result.mockResolvedValueOnce({ stopReason: "stop", content: [{ type: "toolCall" }, { type: "text", text: "not spoken" }] });
	await expect(answer("attempt tools", next)).resolves.toBe("");
	host.model = { ...host.model, provider: "other" };
	await expect(answer("provider changed", next)).resolves.toBe("");
	host.model = { ...host.model, api: "pi-virtual" };
	await expect(createPiVoiceAnswer(context).answer("routing not approved", next)).resolves.toBe("");
	expect(streamSimple).toHaveBeenCalledTimes(2);
});
