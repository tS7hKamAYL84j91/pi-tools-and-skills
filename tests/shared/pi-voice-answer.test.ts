import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { bindPiVoice, createPiVoiceAnswer } from "../../extensions/pi-voice/lib/session.js";
import { matchesVoiceModelPin, normalizeVoiceModelPin, type VoiceCallInput, type VoiceModelPin } from "../../lib/voice.js";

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

function pin(p: Partial<VoiceModelPin> = {}): VoiceModelPin {
	return {
		provider: "openai-codex",
		api: "openai-codex-responses",
		id: "codex-pin",
		baseUrl: "https://api.openai.com/codex",
		requestUrl: "https://api.openai.com/codex/responses",
		...p,
	};
}

type CapturedStreamOptions = { transport: string; onPayload: (payload: unknown, effective: VoiceModelPin) => unknown; fetch: typeof globalThis.fetch };

function pinnedFixture(modelPin: VoiceModelPin) {
	const model = { id: modelPin.id, provider: modelPin.provider, api: modelPin.api, baseUrl: modelPin.baseUrl };
	const result = vi.fn().mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text: " ok " }] });
	let opts: CapturedStreamOptions | undefined;
	const streamSimple = vi.fn((_m, _c, o) => { opts = o; return { result }; });
	const host = { model, modelRegistry: { streamSimple } };
	const { answer } = createPiVoiceAnswer(host as unknown as ExtensionContext, undefined, modelPin);
	return { answer, opts: () => { if (!opts) throw new Error("stream options not captured"); return opts; } };
}

it("normalizeVoiceModelPin accepts canonical HTTPS pinned pairs and rejects invalid pins", () => {
	expect(normalizeVoiceModelPin(pin())).toEqual({
		provider: "openai-codex", api: "openai-codex-responses", id: "codex-pin",
		baseUrl: "https://api.openai.com/codex", requestUrl: "https://api.openai.com/codex/responses",
	});
	expect(normalizeVoiceModelPin(pin({ provider: "openai", api: "openai-responses",
		baseUrl: "https://api.openai.com/v1", requestUrl: "https://api.openai.com/v1/responses" }))).toBeDefined();
	expect(normalizeVoiceModelPin(pin({ provider: "openai", api: "openai-completions" }))).toBeUndefined();
	expect(normalizeVoiceModelPin(pin({ baseUrl: "http://api.openai.com/codex" }))).toBeUndefined();
	expect(normalizeVoiceModelPin(pin({ baseUrl: "https://user@api.openai.com/codex" }))).toBeUndefined();
	expect(normalizeVoiceModelPin(pin({ baseUrl: "https://api.openai.com/codex?k=v" }))).toBeUndefined();
	expect(normalizeVoiceModelPin(pin({ requestUrl: "https://api.openai.com/codex/responses#frag" }))).toBeUndefined();
	expect(normalizeVoiceModelPin(pin({ requestUrl: "https://other.example/codex/responses" }))).toBeUndefined();
	expect(normalizeVoiceModelPin(pin({ id: "" }))).toBeUndefined();
});

it("matchesVoiceModelPin compares provider, api, id and canonical base", () => {
	const p = pin();
	const model = { id: p.id, provider: p.provider, api: p.api, baseUrl: p.baseUrl };
	expect(matchesVoiceModelPin(model, p)).toBe(true);
	expect(matchesVoiceModelPin({ ...model, baseUrl: "https://api.openai.com/other" }, p)).toBe(false);
	expect(matchesVoiceModelPin({ ...model, provider: "openai" }, p)).toBe(false);
	expect(matchesVoiceModelPin({ ...model, api: "openai-responses" }, p)).toBe(false);
	expect(matchesVoiceModelPin({ ...model, id: "other" }, p)).toBe(false);
	expect(matchesVoiceModelPin(undefined, p)).toBe(false);
	expect(matchesVoiceModelPin(model, undefined)).toBe(true);
});

it("pins guarded stream options: forces SSE, checks effective request model, and blocks unauthorized fetch", async () => {
	const modelPin = pin();
	const { answer, opts } = pinnedFixture(modelPin);
	await expect(answer("hi", new AbortController().signal)).resolves.toBe("ok");
	const o = opts();
	expect(o.transport).toBe("sse");
	expect(typeof o.onPayload).toBe("function");
	expect(typeof o.fetch).toBe("function");
	expect(o.onPayload({ get model() { throw new Error("must not inspect payload"); } }, modelPin)).toBeUndefined();
	expect(() => o.onPayload({}, { ...modelPin, baseUrl: "https://other.example/codex" })).toThrow("Voice request route denied");
	const nativeFetch = vi.fn().mockResolvedValue(new Response("{}"));
	vi.stubGlobal("fetch", nativeFetch);
	try {
		expect(() => o.fetch("https://other.example/chat", { method: "POST" })).toThrow("Voice request route denied");
		expect(() => o.fetch(`${modelPin.requestUrl}/`, { method: "POST" })).toThrow("Voice request route denied");
		expect(() => o.fetch(modelPin.requestUrl, { method: "GET" })).toThrow("Voice request route denied");
		expect(nativeFetch).not.toHaveBeenCalled();
	} finally { vi.unstubAllGlobals(); }
});

it("correctly pinned fetch forwards to native fetch with redirect:error without adding auth fields", async () => {
	const modelPin = pin();
	const { answer, opts } = pinnedFixture(modelPin);
	await expect(answer("hi", new AbortController().signal)).resolves.toBe("ok");
	const nativeFetch = vi.fn().mockResolvedValue(new Response("{}"));
	vi.stubGlobal("fetch", nativeFetch);
	try {
		await opts().fetch(modelPin.requestUrl, { method: "POST", headers: { Authorization: "Bearer secret" }, body: "{}" });
	} finally { vi.unstubAllGlobals(); }
	expect(nativeFetch).toHaveBeenCalledTimes(1);
	const call = nativeFetch.mock.calls[0];
	expect(call).toBeDefined();
	const init = call?.[1];
	expect(init).toMatchObject({ redirect: "error", method: "POST", headers: { Authorization: "Bearer secret" } });
	expect(init?.credentials).toBeUndefined();
});

it("bindPiVoice with a pin fails closed at open on mismatch or invalid pin, and opens when matched", () => {
	const makeCore = (modelPin?: VoiceModelPin) => {
		const on = vi.fn();
		const core = bindPiVoice({ on } as never, { enabled: true, modelPin });
		const start = (model: { provider?: string; api?: string; id?: string; baseUrl?: string }) =>
			on.mock.calls.find(([e]) => e === "session_start")?.[1]({}, {
				isProjectTrusted: () => true, model,
			});
		return { core, start };
	};
	const media = () => ({ hangup: vi.fn(), reply: vi.fn() });
	const matched = pin();

	const okCore = makeCore(matched);
	okCore.start({ id: matched.id, provider: matched.provider, api: matched.api, baseUrl: matched.baseUrl });
	expect(okCore.core.open(media)).toBeDefined();

	const driftCore = makeCore(matched);
	driftCore.start({ id: matched.id, provider: matched.provider, api: matched.api, baseUrl: "https://api.openai.com/other" });
	expect(driftCore.core.open(media)).toBeUndefined();

	const apiCore = makeCore(matched);
	apiCore.start({ id: matched.id, provider: matched.provider, api: "openai-responses", baseUrl: matched.baseUrl });
	expect(apiCore.core.open(media)).toBeUndefined();

	const badCore = makeCore(pin({ baseUrl: "http://api.openai.com/codex" }));
	badCore.start({ id: matched.id, provider: matched.provider, api: matched.api, baseUrl: matched.baseUrl });
	expect(badCore.core.open(media)).toBeUndefined();
});
