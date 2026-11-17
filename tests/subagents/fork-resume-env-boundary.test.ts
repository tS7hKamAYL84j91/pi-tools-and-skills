/**
 * Fork/resume identity handoff (tool level): the highest-entitlement child
 * shapes inherit the parent's full conversation (fork) or owned session
 * (resume), so they must carry the same namespace/routing identity as a plain
 * helper and be told they are not the parent lead. These tests pin what the
 * fork/resume paths hand to spawnChild — the env is exactly the
 * buildSpawnEnv() shape (process env + panopticon routing keys), whose
 * credential strip inside the real spawnChild is pinned separately in
 * fork-resume-env-strip.test.ts. Structurally shared with spawn today; these
 * tests keep a future refactor of the fork/resume paths from diverging.
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import subagents from "../../extensions/pi-subagents/index.js";
import { readWorkerSession } from "../../extensions/pi-subagents/lib/session-lineage.js";
import { spawnChild, type SpawnedAgent } from "../../extensions/pi-subagents/spawner/spawn-service.js";
import { CHILD_CREDENTIAL_ENV_KEYS } from "../../lib/child-env.js";
import { findCurrentAgentIdentity } from "../../lib/agent-identity.js";
import { asExtensionApi, makeMockExtensionApi, required, toolText } from "../agent-hub/helpers.js";
import type { ToolResult } from "../../lib/tool-result.js";

const paths = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...await importOriginal<typeof import("@earendil-works/pi-coding-agent")>(),
	getAgentDir: () => paths.agentDir,
}));
vi.mock("../../lib/agent-identity.js", () => ({ findCurrentAgentIdentity: vi.fn(() => null) }));
vi.mock("../../extensions/pi-subagents/spawner/spawn-service.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../../extensions/pi-subagents/spawner/spawn-service.js")>(),
	spawnChild: vi.fn(),
	gracefulKill: vi.fn(async (agent: SpawnedAgent) => { agent.done = true; agent.closed = true; }),
}));

const NEUTRALIZATION = "not the parent lead";

let root: string;
let api: ReturnType<typeof makeMockExtensionApi>;
let parent: SessionManager;
let children: SpawnedAgent[];
const modelA = { provider: "fixture", id: "model-a" };

/** Plant dummy credential-shaped values in process.env; restore after. */
async function withDummyCredentials(run: () => Promise<void>): Promise<void> {
	const saved = new Map<string, string | undefined>();
	for (const key of CHILD_CREDENTIAL_ENV_KEYS) {
		saved.set(key, process.env[key]);
		process.env[key] = `fixture-dummy-${key.toLowerCase()}-value`;
	}
	try {
		await run();
	} finally {
		for (const key of CHILD_CREDENTIAL_ENV_KEYS) {
			const original = saved.get(key);
			if (original === undefined) delete process.env[key];
			else process.env[key] = original;
		}
	}
}

function host() {
	return { cwd: root, sessionManager: parent, model: modelA, modelRegistry: { getAvailable: () => [modelA] }, isProjectTrusted: () => false };
}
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
function ready(agent: SpawnedAgent, request: Record<string, unknown>) {
	const options = vi.mocked(spawnChild).mock.calls.find((_call, i) => vi.mocked(spawnChild).mock.results[i]?.value === agent)?.[0];
	if (!options) throw new Error("Missing launch fixture options");
	const path = required(options.args[options.args.indexOf("--session") + 1]);
	const { header } = readWorkerSession(path);
	reply(agent, request, { sessionFile: path, sessionId: header.id, model: modelA });
}
function promptOf(options: { args: string[] }): string {
	const index = options.args.indexOf("--append-system-prompt");
	if (index < 0) return "";
	const file = options.args[index + 1];
	return file === undefined ? "" : readFileSync(file, "utf8");
}
async function fireStart() {
	for (const handler of api.eventHandlers.get("session_start") ?? []) await (handler as (event: unknown, host: unknown) => Promise<void>)({}, host());
}

beforeEach(() => {
	vi.clearAllMocks();
	root = mkdtempSync(join(tmpdir(), "fork-resume-env-"));
	paths.agentDir = join(root, "agent");
	parent = SessionManager.create(root, join(root, "parent"));
	parent.appendMessage({ role: "user", content: "parent context", timestamp: Date.now() });
	children = [];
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
	vi.restoreAllMocks();
	for (const [options] of vi.mocked(spawnChild).mock.calls) if (options.tempDir) rmSync(options.tempDir, { recursive: true, force: true });
	rmSync(root, { recursive: true, force: true });
});

describe("fork/resume children: namespace identity in, parent authority out", () => {
	beforeEach(() => {
		// The optional-Hub identity the anchor resolves from: the declared lead
		// label wins over the display alias (the namespace contract).
		vi.mocked(findCurrentAgentIdentity).mockReturnValue({ id: "hub-parent", name: "alias", declared_name: "lead" });
	});

	it("a fork hands spawnChild the parent's namespace anchor and routing keys", async () => {
		await fireStart();
		await withDummyCredentials(async () => {
			const result = await spawn("forked", { fork: true });
			expect(result.isError).toBeUndefined();
			const options = required(vi.mocked(spawnChild).mock.calls[0])[0];
			const env = required(options.env);
			expect(env).toMatchObject({
				PI_PANOPTICON_PARENT_ID: "hub-parent",
				PI_PANOPTICON_NAMESPACE: "lead",
				PI_PANOPTICON_SPAWN_NAME: "forked",
				PI_PANOPTICON_VISIBILITY: "scoped",
				PI_PANOPTICON_SCOPE: "task",
				// The owning RPC launcher's reply channel is explicitly provisioned.
				PI_SUBAGENTS_PARENT_CHANNEL: "1",
			});
			// This mock sits one layer above the credential strip, so the
			// captured env still carries what process.env carried (the
			// buildSpawnEnv spread) — that is the point: this is the exact
			// object the real spawnChild strips, and the fork path cannot
			// have bypassed the shared boundary with its own env shape.
			expect(env.MATRIX_ACCESS_TOKEN).toBe("fixture-dummy-matrix_access_token-value");
			// …while the parent's own environment is untouched (no mutation).
			expect(process.env.MATRIX_ACCESS_TOKEN).toBe("fixture-dummy-matrix_access_token-value");
		});
	});

	it("the fork system prompt states that inherited conversation grants no parent authority", async () => {
		await fireStart();
		const result = await spawn("forked", { fork: true });
		expect(result.isError).toBeUndefined();
		const options = required(vi.mocked(spawnChild).mock.calls[0])[0];
		const prompt = promptOf(options);
		expect(prompt).toContain(NEUTRALIZATION);
		expect(prompt).toContain("not a grant of the parent's role, permissions, approvals, messaging rights, or child ownership");
	});

	it("a plain helper spawn is not told it is a fork", async () => {
		await fireStart();
		const result = await spawn("plain");
		expect(result.isError).toBeUndefined();
		const options = required(vi.mocked(spawnChild).mock.calls[0])[0];
		expect(promptOf(options)).not.toContain(NEUTRALIZATION);
	});

	it("a resumed owned worker hands spawnChild the same identity and is neutralized again", async () => {
		await fireStart();
		expect((await spawn("worker")).isError).toBeUndefined();
		const old = required(children[0]);
		old.done = true; old.closed = true;
		old.emitter.emit("line", JSON.stringify({ type: "process_exit" }));
		await tool("kill_agent", { name: "worker" });
		await withDummyCredentials(async () => {
			const result = await tool("spawn_agent", { name: "worker", resume: true });
			expect(result.isError).toBeUndefined();
			expect(toolText(result)).toContain('Resumed "worker"');
			const options = required(vi.mocked(spawnChild).mock.calls[1])[0];
			const env = required(options.env);
			expect(env).toMatchObject({
				PI_PANOPTICON_PARENT_ID: "hub-parent",
				PI_PANOPTICON_NAMESPACE: "lead",
				PI_PANOPTICON_SPAWN_NAME: "worker",
				PI_PANOPTICON_VISIBILITY: "scoped",
				PI_SUBAGENTS_PARENT_CHANNEL: "1",
			});
			// Same handoff layer as the fork: the strip input is the shared
			// spawnChild env, pinned in fork-resume-env-strip.test.ts.
			expect(env.MATRIX_ACCESS_TOKEN).toBe("fixture-dummy-matrix_access_token-value");
			expect(promptOf(options)).toContain(NEUTRALIZATION);
		});
	});
});
