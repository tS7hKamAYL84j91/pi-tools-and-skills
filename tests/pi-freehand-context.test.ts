import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionContext, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import freehand, { meter } from "../extensions/pi-freehand/index.js";
import { EDIT, METER, workingView } from "../extensions/pi-freehand/view.js";

const temp: string[] = [];
function directory() {
	const root = mkdtempSync(join(tmpdir(), "pi-freehand-"));
	temp.push(root);
	return root;
}
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of temp.splice(0)) rmSync(root, { recursive: true, force: true });
});
function context(sm: SessionManager) {
	return { sessionManager: sm, getContextUsage: () => ({ tokens: 25, contextWindow: 1000 }) } as unknown as ExtensionContext;
}
function edit(sm: SessionManager, op: Parameters<ReturnType<typeof workingView>["check"]>[0]) {
	workingView(context(sm)).check(op);
	sm.appendCustomEntry(EDIT, op);
}
function view(sm: SessionManager) {
	const input = sm.buildSessionProjection().messages.filter(m => m.role !== "system");
	return workingView(context(sm), input).messages();
}
function exchange(sm: SessionManager, id: string) {
	const call = sm.appendMessage(fauxAssistantMessage(fauxToolCall("read", {}, { id })));
	const reply = sm.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false,
		content: [{ type: "text", text: id.repeat(5000) }], timestamp: Date.now() });
	return { call, reply };
}

it("replays edits and undo from native JSONL; tool pairs stay together and branches stay isolated", () => {
	const root = directory();
	const sm = SessionManager.create(root, root);
	const user = sm.appendMessage({ role: "user", content: "keep", timestamp: Date.now() });
	const first = exchange(sm, "early");
	const last = exchange(sm, "late");
	const original = view(sm);
	expect(() => edit(sm, {action:"prune", id:user})).toThrow();
	edit(sm, { action: "shorten", id: first.reply, text: "blue" });
	edit(sm, { action: "move", id: last.call, before: first.call });
	expect(view(sm)?.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "early", content: [{text: expect.stringContaining("blue")}] });
	edit(sm, { action: "prune", id: first.call });
	const file = sm.getSessionFile();
	if (!file) throw new Error("no session");
	const resumed = SessionManager.open(file);
	expect(view(resumed)?.map(m => m.role)).toEqual(["user", "assistant", "toolResult"]);
	edit(resumed, { action: "restore", id: first.call });
	expect(view(resumed)).toHaveLength(5);
	for (let i = 0; i < 4; i++) edit(resumed, { action: "undo" });
	expect(view(resumed)).toEqual(original);
	edit(resumed, { action: "prune", id: first.reply });
	resumed.branch(last.reply);
	expect(view(resumed)).toEqual(original);
	edit(resumed, { action: "prune", id: first.reply });
	resumed.appendCompaction("summary", last.call, 123);
	expect(view(resumed)?.map(m => m.role)).toEqual(["compactionSummary", "assistant", "toolResult"]);
	expect(JSON.stringify(view(resumed))).not.toContain("early");
});

it("never splits parallel calls or crosses instructions, and preserves another extension's live tail", () => {
	const sm = SessionManager.inMemory();
	const pair = sm.appendMessage(fauxAssistantMessage([
		fauxToolCall("read", {}, { id: "one" }), fauxToolCall("read", {}, { id: "two" }),
	]));
	for (const toolCallId of ["two", "one"]) {
		sm.appendMessage({ role: "toolResult", toolName: "read", toolCallId, isError: false,
			content: [{ type: "text", text: "done" }], timestamp: Date.now() });
	}
	sm.appendMessage({role: "user", content: "do not cross", timestamp: Date.now()});
	const second = exchange(sm, "second");
	expect(() => edit(sm, { action: "move", id: second.call, before: pair })).toThrow();
	expect(() => edit(sm, { action: "shorten", id: pair, text: "no" })).toThrow();
	edit(sm, { action: "prune", id: pair });
	const input = sm.buildSessionContext().messages;
	const tail = { role: "custom" as const, customType: "other", display: false, timestamp: 1, content: "extra" };
	expect(workingView(context(sm), [...input, tail]).messages()).toEqual([...input.slice(3), tail]);
	expect(workingView(context(sm), [tail, ...input]).messages()).toBeUndefined();
	const incomplete = sm.appendMessage(fauxAssistantMessage(fauxToolCall("read", {}, {id: "pending"})));
	expect(() => edit(sm, { action: "prune", id: incomplete })).toThrow();
});

it("keeps system boundaries and returns only Pi's isolated message copies", () => {
	const sm = SessionManager.inMemory();
	const first = sm.appendMessage(fauxAssistantMessage("original"));
	sm.appendMessage({ role: "system", content: "boundary", timestamp: 1 });
	const last = sm.appendMessage(fauxAssistantMessage("later"));
	expect(() => edit(sm, { action: "move", id: last, before: first })).toThrow();
	const input = structuredClone(sm.buildSessionProjection().messages.filter(m => m.role !== "system"));
	const result = workingView(context(sm), input).messages();
	expect(result).toEqual(input);
	expect(result?.[0]).toBe(input[0]);
	const message = result?.[0];
	if (message?.role !== "assistant") throw new Error("missing assistant");
	message.content.splice(0);
	expect(sm.getEntry(first)).toMatchObject({ message: { content: [{ text: "original" }] } });
});

it("previews only verified messages on the requested page", () => {
	const sm = SessionManager.inMemory();
	for (let i = 0; i < 31; i++) sm.appendMessage(fauxAssistantMessage(`item-${i}`));
	const input = structuredClone(sm.buildSessionContext().messages);
	const verified = workingView(context(sm), input).verified;
	if (!verified) throw new Error("missing verified context");
	const get = vi.spyOn(verified, "get");
	const inspect = (offset: number) => workingView(context(sm)).check({ action: "inspect", offset }, verified);
	expect(inspect(0)).not.toContain("item-30");
	expect(get).toHaveBeenCalledTimes(30);
	expect(inspect(30)).toContain("item-30");
	expect(get).toHaveBeenCalledTimes(31);
	expect(inspect(31)).toBe('{"total":31,"rows":[]}');
	sm.appendMessage(fauxAssistantMessage("unverified"));
	expect(inspect(30)).not.toContain("unverified");
	const mismatch = workingView(context(sm), input.slice(1));
	expect(mismatch.check({ action: "inspect" }, mismatch.verified)).not.toContain("preview");
});

it("switches the whole session to token accounting when any usage lacks pricing", () => {
	vi.stubEnv("PI_FREEHAND_BUDGET_TOKENS", "150");
	vi.stubEnv("PI_FREEHAND_BUDGET_USD", "5");
	const sm = SessionManager.inMemory();
	const msg = structuredClone(fauxAssistantMessage("first"));
	Object.assign(msg.usage, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, totalTokens: 100 });
	msg.usage.cost.total = 1;
	const first = sm.appendMessage(msg);
	expect(meter(context(sm))).toContain("remaining $4.0000");
	const unknown = structuredClone(fauxAssistantMessage("second"));
	Object.assign(unknown.usage, { input: 10, totalTokens: 10 });
	sm.appendMessage(unknown);
	sm.branch(first);
	expect(meter(context(sm))).toContain("in 20 out 20 cache read 30 write 40 total 110 | used 110 tokens; remaining 40 tokens");
	const fresh = SessionManager.inMemory();
	fresh.appendMessage(unknown);
	expect(meter(context(fresh))).toContain("remaining 140 tokens");
	vi.stubEnv("PI_FREEHAND_BUDGET_TOKENS", undefined);
	expect(meter(context(fresh))).toContain("used 10 tokens; remaining unknown");
});

it("uses the live Pi context hook on the next request and switches off and back on across models", async () => {
	const root = directory();
	const faux = fauxProvider({ provider: "fixture", api: "fixture", models: [{id:"a"}, {id:"b"}], tokensPerSecond: 100000 });
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork:false, refreshOnCreate:false });
	runtime.registerNativeProvider(faux.provider);
	const sm = SessionManager.inMemory(root);
	const settings = SettingsManager.inMemory({ retry: {enabled:false}, compaction:{enabled:false}, cacheWarming:"off" });
	const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings, noExtensions:true,
		noSkills:true, noThemes:true, noPromptTemplates:true, noContextFiles:true, systemPrompt:"fixed instruction", extensionFactories:[freehand] });
	await loader.reload();
	loader.getExtensions().runtime.flagValues.set("freehand", true);
	const { session } = await createAgentSession({cwd:root, agentDir:root, sessionManager:sm, modelRuntime:runtime,
		settingsManager:settings, resourceLoader:loader, model:faux.getModel(), thinkingLevel:"off"});
	try {
		await session.bindExtensions({});
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "freehand_context"]));
		const seen: string[] = [];
		faux.setResponses([fauxAssistantMessage("discard this"), () => {
			const id = sm.getBranch().find(e => e.type === "message" && e.message.role === "assistant")?.id;
			if (!id) throw new Error("missing assistant entry");
			return fauxAssistantMessage(fauxToolCall("freehand_context", {request:{action:"prune", id}}), {stopReason:"toolUse"});
		}, ...[1,2,3].map(() => (ctx: unknown) => { seen.push(JSON.stringify(ctx)); return fauxAssistantMessage("ok"); })]);
		await session.prompt("first");
		await session.prompt("second");
		expect(sm.getBranch().some(e => e.type === "custom" && e.customType === EDIT)).toBe(true);
		expect(seen[0]?.includes("discard this")).toBe(false);
		expect(seen[0]?.includes("[Freehand]")).toBe(true);
		await session.prompt("/freehand off");
		expect(session.getActiveToolNames()).toContain("read");
		expect(session.getActiveToolNames()).not.toContain("freehand_context");
		await session.setModel(faux.getModel("b") ?? faux.getModel());
		await session.prompt("third");
		expect(seen[1]?.includes("discard this")).toBe(true);
		expect(seen[1]?.includes("[Freehand]")).toBe(false);
		await session.prompt("/freehand on");
		await session.reload();
		expect(session.getActiveToolNames()).toContain("freehand_context");
		await session.prompt("fourth");
		expect(seen[2]?.includes("discard this")).toBe(false);
		expect(seen.every(s => s.includes("fixed instruction"))).toBe(true);
	} finally { session.dispose(); }
}, 15000);

it("leaves a short no-edit task intact and preserves earlier meter snapshots", () => {
	const sm = SessionManager.inMemory();
	const id = sm.appendMessage(fauxAssistantMessage("short"));
	expect(view(sm)).toEqual(sm.buildSessionContext().messages);
	sm.appendCustomEntry(METER, { after:id, line:"first meter" });
	const prefix = view(sm);
	const next = sm.appendMessage(fauxAssistantMessage("later"));
	sm.appendCustomEntry(METER, { after:next, line:"second meter" });
	expect(view(sm)?.slice(0,2)).toEqual(prefix);
});
