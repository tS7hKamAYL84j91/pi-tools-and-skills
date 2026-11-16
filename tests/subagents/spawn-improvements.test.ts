import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import subagents from "../../extensions/pi-subagents/index.js";
import { readWorkerSession } from "../../extensions/pi-subagents/lib/session-lineage.js";
import { gracefulKill, spawnChild, type SpawnedAgent } from "../../extensions/pi-subagents/spawner/spawn-service.js";
import { setupParentChannel, PARENT_CHANNEL_ENV, PARENT_FRAME_PREFIX, type ParentFrame } from "../../extensions/pi-subagents/parent-channel.js";
import { WORKER_RECORD_TYPE } from "../../extensions/pi-subagents/spawner/spawner-types.js";
import { asExtensionApi, makeMockExtensionApi, required, toolText } from "../agent-hub/helpers.js";
import type { ToolResult } from "../../lib/tool-result.js";

const paths = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...await importOriginal<typeof import("@earendil-works/pi-coding-agent")>(),
	getAgentDir: () => paths.agentDir,
}));
vi.mock("../../lib/agent-identity.js", () => ({ findCurrentAgentIdentity: () => null }));
vi.mock("../../extensions/pi-subagents/spawner/spawn-service.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../../extensions/pi-subagents/spawner/spawn-service.js")>(),
	spawnChild: vi.fn(),
	gracefulKill: vi.fn(async (agent: SpawnedAgent) => { agent.done = true; agent.closed = true; }),
}));

let root: string;
let api: ReturnType<typeof makeMockExtensionApi>;
let parent: SessionManager;
let children: SpawnedAgent[];
let requests: Array<{ agent: SpawnedAgent; request: Record<string, unknown> }>;
let intercept: ((agent: SpawnedAgent, request: Record<string, unknown>) => boolean) | undefined;
let trusted: boolean;
const modelA = { provider: "fixture", id: "model-a" };
const modelB = { provider: "fixture", id: "model-b" };
function host() { return { cwd: root, sessionManager: parent, model: modelA, modelRegistry: { getAvailable: () => [modelA, modelB] }, isProjectTrusted: () => trusted }; }
async function tool(name: string, params: Record<string, unknown>, signal = new AbortController().signal): Promise<ToolResult> {
	const registered = api.registeredTools.get(name);
	if (!registered) throw new Error("Missing tool");
	return await registered.execute("call", params, signal, undefined, host()) as ToolResult;
}
function spawn(name: string, params: Record<string, unknown> = {}) {
	return tool("spawn_agent", { name, sessionDir: join(root, "workers", name), ...params });
}
function reply(agent: SpawnedAgent, request: Record<string, unknown>, data: unknown, success = true) {
	agent.emitter.emit("line", JSON.stringify({ type: "response", id: request.id, command: request.type, success, data }));
}
function ready(agent: SpawnedAgent, request: Record<string, unknown>, thinking: unknown = "off") {
	const options = vi.mocked(spawnChild).mock.calls.find((_call, i) => vi.mocked(spawnChild).mock.results[i]?.value === agent)?.[0];
	if (!options) throw new Error("Missing launch fixture options");
	const path = required(options.args[options.args.indexOf("--session") + 1]);
	const { header } = readWorkerSession(path);
	const qualified = options?.model ?? "fixture/model-a";
	const slash = qualified.indexOf("/");
	reply(agent, request, { sessionFile: path, sessionId: header.id, model: { provider: qualified.slice(0, slash), id: qualified.slice(slash + 1) }, thinkingLevel: thinking });
}
async function fireStart() {
	for (const handler of api.eventHandlers.get("session_start") ?? []) await (handler as (event: unknown, host: unknown) => Promise<void>)({}, host());
}

beforeEach(() => {
	vi.clearAllMocks();
	root = mkdtempSync(join(tmpdir(), "subagents-features-"));
	paths.agentDir = join(root, "agent");
	parent = SessionManager.create(root, join(root, "parent"));
	parent.appendMessage({ role: "user", content: "parent context", timestamp: Date.now() });
	children = []; requests = []; intercept = undefined; trusted = false;
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (signal !== 0) throw new Error("Only fixture liveness checks are allowed");
		if (children.some((child) => child.pid === pid && !child.closed)) return true;
		throw Object.assign(new Error("Fixture process exited"), { code: "ESRCH" });
	});
	api = makeMockExtensionApi();
	api.appendEntry.mockImplementation((type, data) => { parent.appendCustomEntry(type, data); });
	vi.mocked(spawnChild).mockImplementation((options) => {
		const emitter = new EventEmitter();
		const agent: SpawnedAgent = { name: options.name, pid: 100 + children.length, startedAt: Date.now(), cwd: options.cwd,
			model: options.model, recentEvents: [], emitter, done: false, closed: false,
			proc: { exitCode: null, stdin: { writable: true, write(line: string) {
				const request = JSON.parse(line) as Record<string, unknown>;
				requests.push({ agent, request });
				if (intercept?.(agent, request)) return true;
				if (request.type === "get_state") ready(agent, request);
				else reply(agent, request, { disposition: "started" });
				return true;
			} } } as unknown as ChildProcess,
		};
		children.push(agent);
		return agent;
	});
	subagents(asExtensionApi(api));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const [options] of vi.mocked(spawnChild).mock.calls) if (options.tempDir) rmSync(options.tempDir, { recursive: true, force: true });
	rmSync(root, { recursive: true, force: true });
});

describe("configured admission and exact routing", () => {
	it("routes by classification, uses explicit overrides, and preserves unconfigured defaults", async () => {
		api.getSettings.mockReturnValue({ subagents: { modelRoutes: { sequential: { model: "fixture/model-b", thinking: "high" } } } });
		const brief = { classification: "sequential", goal: "inspect", successCriteria: ["evidence"], scope: { include: ["src"] } };
		expect((await spawn("routed", { brief })).isError).toBeUndefined();
		expect(vi.mocked(spawnChild).mock.calls[0]?.[0]).toMatchObject({ model: "fixture/model-b", args: expect.arrayContaining(["--provider", "fixture", "--model", "model-b", "--thinking", "high"]) });
		await spawn("explicit", { brief, model: "fixture/model-a" });
		expect(vi.mocked(spawnChild).mock.calls[1]?.[0].args).not.toContain("--thinking");
		await spawn("default");
		expect(vi.mocked(spawnChild).mock.calls[2]?.[0].args).not.toContain("--model");
	});

	it("does not report requested effort as verified when the child sends an invalid effort receipt", async () => {
		intercept = (agent, request) => { if (request.type !== "get_state") return false; ready(agent, request, "unsupported-effort"); return true; };
		expect((await spawn("effort", { thinking: "high" })).isError).toBe(true);
		expect(gracefulKill).toHaveBeenCalledOnce();
	});

	it("rejects unavailable routes before any launch rather than substituting", async () => {
		const result = await spawn("missing", { model: "fixture/unavailable" });
		expect(result.isError).toBe(true);
		expect(toolText(result)).toContain("unavailable");
		expect(spawnChild).not.toHaveBeenCalled();
	});

	it("settings beat the environment; startup holds the slot and duplicate names cannot race", async () => {
		vi.stubEnv("PI_SUBAGENTS_MAX_WORKERS", "3");
		api.getSettings.mockReturnValue({ subagents: { maxWorkers: 1 } });
		intercept = (_agent, request) => request.type === "get_state";
		const pending = spawn("first");
		expect((await spawn("second")).details.code).toBe("worker_limit");
		expect((await spawn("first")).details.code).toBe("already_running");
		expect(spawnChild).toHaveBeenCalledOnce();
		ready(required(requests[0]).agent, required(requests[0]).request);
		expect((await pending).isError).toBeUndefined();
	});

	it("rejects a different startup session receipt and frees a closed failed launch", async () => {
		api.getSettings.mockReturnValue({ subagents: { maxWorkers: 1 } });
		intercept = (agent, request) => { if (request.type !== "get_state") return false; reply(agent, request, { sessionFile: "/wrong", sessionId: "wrong" }); return true; };
		expect((await spawn("bad")).isError).toBe(true);
		expect(gracefulKill).toHaveBeenCalledOnce();
		intercept = undefined;
		expect((await spawn("good")).isError).toBeUndefined();
	});

	it("does not free a protocol-failed slot until process close is observed", async () => {
		api.getSettings.mockReturnValue({ subagents: { maxWorkers: 1 } });
		await spawn("first");
		required(children[0]).done = true;
		expect((await spawn("second")).details.code).toBe("worker_limit");
		required(children[0]).closed = true;
		expect((await spawn("second")).isError).toBeUndefined();
	});

	it.each(["get_state", "prompt"])("never reports successful startup when kill races the %s receipt", async (stage) => {
		intercept = (_agent, request) => request.type === stage;
		const launching = spawn("racing", { task: "fixture task" });
		await Promise.resolve();
		let release: (() => void) | undefined;
		vi.mocked(gracefulKill).mockImplementationOnce(async () => { await new Promise<void>((resolve) => { release = resolve; }); });
		const stopping = tool("kill_agent", { name: "racing" });
		const pending = requests.find(({ request }) => request.type === stage);
		if (!pending) throw new Error("Missing pending fixture request");
		if (stage === "get_state") ready(pending.agent, pending.request);
		else reply(pending.agent, pending.request, { disposition: "started" });
		expect((await launching).isError).toBe(true);
		if (!release) throw new Error("Missing fixture stop waiter");
		release(); await stopping;
		if (stage === "get_state") expect(requests.some(({ request }) => request.type === "prompt")).toBe(false);
	});

	it("cancelled startup is not a delivered worker and releases listeners", async () => {
		intercept = (_agent, request) => request.type === "get_state";
		const controller = new AbortController();
		const pending = tool("spawn_agent", { name: "cancelled", sessionDir: join(root, "cancelled") }, controller.signal);
		controller.abort();
		expect((await pending).details.code).toBe("cancelled");
		expect(gracefulKill).toHaveBeenCalledOnce();
		expect(required(children[0]).emitter.listenerCount("line")).toBe(1); // lifecycle only
	});
});

describe("profiles, native fork and owned resume", () => {
	it("loads a specialist's prompt/tools/model without globs or implicit project trust", async () => {
		mkdirSync(join(paths.agentDir, "agents"), { recursive: true });
		writeFileSync(join(paths.agentDir, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: inspect\ntools: read, grep\nmodel: fixture/model-b\n---\nReview only.");
		expect((await spawn("review", { profile: "reviewer" })).isError).toBeUndefined();
		const options = required(vi.mocked(spawnChild).mock.calls[0])[0];
		expect(options.args).toEqual(expect.arrayContaining(["--tools", "read,grep", "--model", "model-b"]));
		const prompt = required(options.args[options.args.indexOf("--append-system-prompt") + 1]);
		expect(readFileSync(prompt, "utf8")).toContain("Review only.");
	});

	it("forks the current active native branch and pins the parent model unless explicitly consented", async () => {
		const leaf = parent.getLeafId();
		const original = readFileSync(required(parent.getSessionFile()));
		expect((await spawn("denied", { fork: true, model: "fixture/model-b" })).isError).toBe(true);
		expect(spawnChild).not.toHaveBeenCalled();
		const result = await spawn("forked", { fork: true });
		expect(result.isError).toBeUndefined();
		expect(toolText(result)).toContain("not isolated");
		const options = required(vi.mocked(spawnChild).mock.calls[0])[0];
		const path = required(options.args[options.args.indexOf("--session") + 1]);
		expect(SessionManager.open(path).buildSessionContext().messages).toEqual([{ role: "user", content: "parent context", timestamp: expect.any(Number) }]);
		expect(parent.getLeafId()).not.toBe(leaf); // only the new owned-reference receipt was appended
		expect(readFileSync(required(parent.getSessionFile())).subarray(0, original.length)).toEqual(original);
		expect((await spawn("consented", { fork: true, model: "fixture/model-b", allowContextModelChange: true })).isError).toBeUndefined();
	});

	it("resumes the exact owned session after removal with fresh child completion state", async () => {
		await spawn("worker");
		const old = required(children[0]);
		old.emitter.emit("line", JSON.stringify({ type: "tool_execution_start", toolName: "agent_send", args: { message: "DONE T-001 — previous incarnation" } }));
		old.done = true; old.closed = true;
		old.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		await tool("kill_agent", { name: "worker" });
		const result = await tool("spawn_agent", { name: "worker", resume: true });
		expect(toolText(result)).toContain('Resumed "worker"');
		const firstArgs = required(vi.mocked(spawnChild).mock.calls[0])[0].args;
		expect(vi.mocked(spawnChild).mock.calls[1]?.[0].args).toEqual(expect.arrayContaining(["--session", firstArgs[firstArgs.indexOf("--session") + 1]]));
		const replacement = required(children[1]);
		replacement.done = true; replacement.closed = true;
		replacement.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		expect(api.sendUserMessage).toHaveBeenCalledOnce();
	});

	it("restores references only for their exact parent session, not a clone", async () => {
		await spawn("remembered");
		const receipts = parent.getEntries().filter((entry) => entry.type === "custom" && entry.customType === WORKER_RECORD_TYPE);
		api = makeMockExtensionApi();
		subagents(asExtensionApi(api));
		await fireStart();
		expect(toolText(await tool("spawn_agent", { name: "remembered", resume: true }))).toContain("termination is unverified");
		required(children[0]).closed = true; required(children[0]).done = true;
		expect((await tool("spawn_agent", { name: "remembered", resume: true })).isError).toBeUndefined();
		parent = SessionManager.inMemory(root, {}, [required(parent.getHeader()), ...receipts]);
		// A genuinely new clone has a new header/session ID, even though receipts are copied.
		parent.newSession();
		for (const receipt of receipts) if (receipt.type === "custom") parent.appendCustomEntry(receipt.customType, receipt.data);
		api = makeMockExtensionApi();
		subagents(asExtensionApi(api));
		await fireStart();
		expect((await tool("spawn_agent", { name: "remembered", resume: true })).isError).toBe(true);
	});

	it("does not silently accept a changed profile or broaden restored tool restrictions", async () => {
		mkdirSync(join(paths.agentDir, "agents"), { recursive: true });
		const file = join(paths.agentDir, "agents", "reviewer.md");
		writeFileSync(file, "---\nname: reviewer\ndescription: inspect\ntools: read\n---\nRead only.");
		await spawn("review", { profile: "reviewer" });
		await tool("kill_agent", { name: "review" });
		writeFileSync(file, "---\nname: reviewer\ndescription: inspect\ntools: read, write\n---\nRead and write.");
		expect(toolText(await tool("spawn_agent", { name: "review", resume: true }))).toContain("profile changed");
		expect((await tool("spawn_agent", { name: "review", resume: true, profile: "reviewer" })).isError).toBeUndefined();
	});

	it("does not let an old kill completion remove a same-name replacement", async () => {
		await spawn("worker");
		const old = required(children[0]);
		let finish: (() => void) | undefined;
		vi.mocked(gracefulKill).mockImplementationOnce(async (agent) => {
			agent.done = true; agent.closed = true;
			await new Promise<void>((resolve) => { finish = resolve; });
		});
		const stopped = tool("kill_agent", { name: "worker" });
		expect((await spawn("worker")).isError).toBeUndefined();
		required(finish)();
		await stopped;
		expect(toolText(await tool("list_spawned", { name: "worker" }))).toContain(`pid ${required(children[1]).pid}`);
		old.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		expect(api.sendUserMessage).not.toHaveBeenCalled();
	});

	it("retains uncertain termination in the live-child cap", async () => {
		api.getSettings.mockReturnValue({ subagents: { maxWorkers: 1 } });
		await spawn("worker");
		vi.mocked(gracefulKill).mockRejectedValueOnce(new Error("fixture uncertainty"));
		expect((await tool("kill_agent", { name: "worker" })).details.code).toBe("uncertain");
		expect((await spawn("other")).details.code).toBe("worker_limit");
	});

	it("keeps custom prompts out of persisted reference receipts and requires re-supply after restart", async () => {
		await spawn("custom", { systemPrompt: "Only inspect the permitted fixture." });
		required(children[0]).closed = true; required(children[0]).done = true;
		expect(JSON.stringify(api.appendEntry.mock.calls)).not.toContain("Only inspect");
		api = makeMockExtensionApi(); subagents(asExtensionApi(api)); await fireStart();
		expect(toolText(await tool("spawn_agent", { name: "custom", resume: true }))).toContain("supplied again");
	});
});

describe("owned parent request/reply pipe", () => {
	it("resolves a real registered child ask only after a correlated reply receipt", async () => {
		await spawn("worker");
		const agent = children[0];
		if (!agent) throw new Error("Missing child");
		vi.stubEnv(PARENT_CHANNEL_ENV, "1");
		const childApi = makeMockExtensionApi();
		setupParentChannel(asExtensionApi(childApi), { emit: (frame: ParentFrame) => { agent.emitter.emit("line", JSON.stringify({ type: "extension_ui_request", method: "notify", message: PARENT_FRAME_PREFIX + JSON.stringify(frame) })); } });
		const askTool = childApi.registeredTools.get("subagent_ask_parent");
		if (!askTool) throw new Error("Missing child channel tool");
		let answer: ((value: string) => void) | undefined;
		const childContext = { mode: "rpc", ui: { input: (title: string) => new Promise<string>((resolve) => {
			answer = resolve;
			agent.emitter.emit("line", JSON.stringify({ type: "extension_ui_request", method: "input", id: "native-input", title }));
		}) } };
		const waiting = askTool.execute("ask", { message: "Which fixture should I inspect?" }, new AbortController().signal, undefined, childContext);
		await Promise.resolve(); await Promise.resolve();
		const pending = await tool("rpc_send", { name: "worker", command: "parent_requests" });
		const request = (pending.details.requests as Array<{ requestId: string }>)[0];
		if (!request) throw new Error("Missing pending parent ask");
		intercept = (_child, nativeRequest) => {
			if (nativeRequest.type !== "extension_ui_response") return false;
			expect(nativeRequest.id).toBe("native-input");
			required(answer)(String(nativeRequest.value));
			return true;
		};
		const result = await tool("rpc_send", { name: "worker", command: "reply", requestId: request.requestId, message: "Inspect fixture A; this is coordination, not human approval." });
		expect(result.details.acknowledged).toBe(true);
		expect(toolText(await waiting)).toContain("Inspect fixture A");
		expect((await tool("rpc_send", { name: "worker", command: "reply", requestId: request.requestId, message: "duplicate" })).isError).toBe(true);
	});

	it("never falls through to a model prompt when a native input has disappeared", async () => {
		await spawn("worker");
		const requestId = "00000000-0000-4000-8000-000000000001";
		children[0]?.emitter.emit("line", JSON.stringify({ type: "extension_ui_request", method: "input", id: "missing-input", title: PARENT_FRAME_PREFIX + JSON.stringify({ type: "subagent_parent_request", requestId, message: "fixture question", expectReply: true, deadline: Date.now() + 60000 }) }));
		intercept = (_agent, request) => request.type === "extension_ui_response";
		const controller = new AbortController();
		const pending = tool("rpc_send", { name: "worker", command: "reply", requestId, message: "answer" }, controller.signal);
		controller.abort();
		expect((await pending).details.code).toBe("unverified_reply");
		expect(requests.at(-1)?.request.type).toBe("extension_ui_response");
		expect(requests.some(({ request }) => request.type === "prompt")).toBe(false);
	});
});

describe("bounded observability and native cursor RPC", () => {
	it("ignores child-forged process exits and notifies only once after actual close", async () => {
		await spawn("worker");
		const child = required(children[0]);
		child.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		expect(api.sendUserMessage).not.toHaveBeenCalled();
		child.done = true;
		child.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		expect(api.sendUserMessage).not.toHaveBeenCalled();
		expect(toolText(await tool("list_spawned", { name: "worker" }))).toContain("protocol unavailable (close unverified)");
		expect(toolText(await tool("rpc_send", { name: "worker", command: "get_state" }))).not.toContain("has exited");
		child.closed = true;
		child.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		child.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		expect(api.sendUserMessage).toHaveBeenCalledOnce();
	});

	it("never publishes settlement from a child whose session/model startup is unverified", async () => {
		intercept = (_agent, request) => request.type === "get_state";
		const launching = spawn("worker");
		const child = required(children[0]);
		child.emitter.emit("line", JSON.stringify({ type: "agent_settled" }));
		expect(api.sendMessage).not.toHaveBeenCalled();
		const request = required(requests[0]);
		ready(child, request.request);
		await launching;
		child.emitter.emit("line", JSON.stringify({ type: "agent_settled" }));
		expect(api.sendMessage).toHaveBeenCalledOnce();
	});

	it("emits per-child settlement without triggering a parent model turn or claiming DONE", async () => {
		await spawn("worker");
		required(children[0]).emitter.emit("line", JSON.stringify({ type: "agent_settled" }));
		expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: "pi-subagents:settled", content: expect.stringContaining("not verified task completion") }), { triggerTurn: false });
		expect(api.sendUserMessage).not.toHaveBeenCalled();
	});

	it("passes native since cursors and pages only through returned entries", async () => {
		await spawn("worker");
		intercept = (agent, request) => { if (request.type !== "get_entries") return false;
			expect(request.since).toBe("cursor"); reply(agent, request, { entries: [{ id: "one" }, { id: "two" }], leafId: "two" }); return true; };
		const result = await tool("rpc_send", { name: "worker", command: "get_entries", since: "cursor", entryLimit: 1 });
		expect(result.details).toMatchObject({ entries: [{ id: "one" }], nextCursor: "one", hasMore: true, leafId: "two" });
	});

	it("returns session summaries without duplicating raw transcript text", async () => {
		await spawn("worker", { task: "private fixture task text" });
		const result = await tool("list_spawned", { history: true, sort: "cost" });
		expect(result.details.sessions).toEqual([expect.objectContaining({ name: "worker", available: true, cost: 0 })]);
		expect(toolText(result)).not.toContain("private fixture");
	});
});
