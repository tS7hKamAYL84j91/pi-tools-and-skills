import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession, type ContextEvent, createAgentSession, DefaultResourceLoader,
	ModelRegistry, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import focusExtension from "../extensions/pi-context-focus/index.js";

type Message = ContextEvent["messages"][number];
type Assistant = Extract<Message, { role: "assistant" }>;
type ToolResult = Extract<Message, { role: "toolResult" }>;
type ToolCall = Extract<Assistant["content"][number], { type: "toolCall" }>;
const name = "context_focus";
const content = "Fixture inspection text; even a receipt in this arbitrary prose must remain visible. ".repeat(7);
const toolCall = (id: string, tool = "read", path = "src/example.ts"): ToolCall => ({ type: "toolCall", id, name: tool, arguments: { path } });
const assistant = (timestamp: number, calls: ToolCall[]): Assistant => ({
	role: "assistant", timestamp, content: calls, stopReason: calls.length ? "toolUse" : "stop",
	api: "openai-completions", provider: "openai", model: "fixture-model",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const result = (timestamp: number, id: string, toolName = "read", text = content, isError = false): ToolResult => ({
	role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }], timestamp, isError,
});
const fixture: Parameters<SessionManager["appendMessage"]>[0][] = [
	{ role: "system", content: "Initial policy", timestamp: 1, toolsAdded: [{ name: "read", description: "Read source", parameters: { type: "object" } }] },
	{ role: "user", content: "Do not change approval policy.", timestamp: 2 },
	assistant(3, [toolCall("old-1")]), result(4, "old-1"),
	{ role: "system", content: "Later native system patch", timestamp: 5, sections: { policy: "No release without approval" } },
	assistant(6, [toolCall("old-2")]), result(7, "old-2"),
	assistant(8, [toolCall("unique", "read", "different.ts")]), result(9, "unique"),
	assistant(10, [toolCall("approval", "approval_tool")]), result(11, "approval", "approval_tool", "Review required"),
	assistant(12, [toolCall("error")]), result(13, "error", "read", content, true),
	assistant(14, [toolCall("batch"), toolCall("batch-approval", "approval_tool")]), result(15, "batch"), result(16, "batch-approval", "approval_tool"),
	assistant(17, [toolCall("recent")]), result(18, "recent"),
	assistant(19, [toolCall("visible-copy")]), result(20, "visible-copy"),
];

let root: string;
let manager: SessionManager;
let session: AgentSession;
let sessionFile: string;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "pi-context-focus-"));
	manager = SessionManager.create(root, join(root, "sessions"));
	for (const message of fixture) manager.appendMessage(message);
	const file = manager.getSessionFile();
	if (!file) throw new Error("No fixture session file");
	sessionFile = file;
	const agentDir = join(root, "agent");
	const settingsManager = SettingsManager.inMemory();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "model-cache.json"),
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const model = new ModelRegistry(modelRuntime).getAll()[0];
	if (!model) throw new Error("No offline fixture model");
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir, settingsManager, extensionFactories: [focusExtension],
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await resourceLoader.reload();
	({ session } = await createAgentSession({ cwd: root, agentDir, sessionManager: manager, settingsManager, resourceLoader, modelRuntime, model }));
});

afterEach(() => {
	session?.dispose();
	rmSync(root, { recursive: true, force: true });
});

const request = (messages = manager.buildSessionProjection().messages) => session.extensionRunner.emitContext(messages);
function tool(params: unknown) {
	const runner = session.extensionRunner;
	const definition = runner.getToolDefinition(name);
	if (!definition) throw new Error("No fixture tool");
	return definition.execute("fixture-focus", params, undefined, undefined, runner.createToolContext("fixture-focus", undefined));
}
const resultText = (message: Awaited<ReturnType<typeof tool>>) => message.content.map((block) => block.type === "text" ? block.text : "").join("");
const contentFor = (messages: Message[], id: string) => messages.find((m): m is ToolResult => m.role === "toolResult" && m.toolCallId === id)?.content;

async function enable() {
	session.setActiveToolsByName([...session.getActiveToolNames(), name]);
	await request();
}

describe("Pi context focus through the native extension runner", () => {
	it("leaves default tools, model, prompt patches, and stored bytes untouched when opted out", async () => {
		const tools = session.getActiveToolNames();
		const model = session.model;
		const original = manager.buildSessionProjection().messages;
		const bytes = readFileSync(sessionFile);
		expect(tools).not.toContain(name);
		expect(await request()).toEqual(original);
		expect(await tool({ action: "focus", ids: ["old-1"] })).toMatchObject({ isError: true });
		expect(await request()).toEqual(original);
		expect(session.getActiveToolNames()).toEqual(tools);
		expect(session.model).toBe(model);
		expect(readFileSync(sessionFile)).toEqual(bytes);
	});

	it("changes only selected bodies on a fresh request and restores without session writes", async () => {
		await enable();
		const tools = session.getActiveToolNames();
		const model = session.model;
		const listing = resultText(await tool({ action: "focus" }));
		expect(listing).toContain('"id":"old-1"');
		expect(listing).toContain('"id":"old-2"');
		for (const pinned of ["unique", "approval", "error", "batch", "recent", "visible-copy"]) expect(listing).not.toContain(`"id":"${pinned}"`);
		expect(listing).not.toContain(content);
		expect(await tool({ action: "focus", ids: ["old-1"] })).not.toHaveProperty("isError");
		manager.appendMessage({ role: "user", content: "Fresh request", timestamp: 21 });
		manager.appendMessage(assistant(22, [toolCall("in-flight")]));
		const fresh = manager.buildSessionProjection().messages;
		const bytes = readFileSync(sessionFile);
		const focused = await request(fresh);
		const placeholder = [{ type: "text", text: "[Duplicate inspection output hidden; context_focus restore reveals it.]" }];
		expect(focused).toEqual(fresh.map((m) => m.role === "toolResult" && m.toolCallId === "old-1" ? { ...m, content: placeholder } : m));
		expect(contentFor(focused, "visible-copy")).toEqual([{ type: "text", text: content }]);
		expect(contentFor(fresh, "old-1")).toEqual(contentFor(fresh, "visible-copy"));
		expect(await request()).toEqual(focused);
		expect(await tool({ action: "restore" })).not.toHaveProperty("isError");
		expect(await request()).toEqual(fresh);
		expect(readFileSync(sessionFile)).toEqual(bytes);
		expect(session.getActiveToolNames()).toEqual(tools);
		expect(session.model).toBe(model);
	});

	it("rejects malformed and pinned selections and applies nothing when any selected result is stale", async () => {
		await enable();
		for (const params of [
			{ action: "focus", ids: ["old-1", "old-1"] }, { action: "focus", ids: ["old-1", "missing"] },
			{ action: "focus", ids: ["recent"] }, { action: "focus", ids: [] }, { action: "restore", ids: ["old-1"] },
		]) expect(await tool(params)).toMatchObject({ isError: true });
		const original = manager.buildSessionProjection().messages;
		expect(await request()).toEqual(original);
		expect(await tool({ action: "focus", ids: ["old-1", "old-2"] })).not.toHaveProperty("isError");
		const changed = original.map((m) => m.role === "toolResult" && m.toolCallId === "old-2" ? { ...m, timestamp: m.timestamp + 100 } : m);
		expect(await request(changed)).toEqual(changed);
		expect(await request()).toEqual(original);
	});

	it("clears selection and its offer after native tree navigation", async () => {
		await enable();
		await tool({ action: "focus", ids: ["old-1"] });
		const leaf = manager.getLeafId();
		await session.extensionRunner.emit({ type: "session_tree", newLeafId: leaf, oldLeafId: leaf });
		expect(await tool({ action: "focus", ids: ["old-1"] })).toMatchObject({ isError: true });
		expect(await request()).toEqual(manager.buildSessionProjection().messages);
	});

	it("clears the view on deactivation, and refuses ambiguous IDs or an incomplete anchor", async () => {
		await enable();
		await tool({ action: "focus", ids: ["old-1"] });
		session.setActiveToolsByName(session.getActiveToolNames().filter((toolName) => toolName !== name));
		const original = manager.buildSessionProjection().messages;
		expect(await request()).toEqual(original);
		await enable();
		expect(await request()).toEqual(original);
		await request([...original, assistant(21, [toolCall("old-1")])]);
		expect(await tool({ action: "focus", ids: ["old-1"] })).toMatchObject({ isError: true });
		const withoutAnchor = original.filter((m) => m.role !== "toolResult" || (m.toolCallId !== "visible-copy" && m.toolCallId !== "recent"));
		await request(withoutAnchor);
		expect(await tool({ action: "focus", ids: ["old-2"] })).toMatchObject({ isError: true });
	});
});
