/** Spawn/resume admission and verified child startup, shared by the tool surface. */
import { getAgentDir, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { loadAgentProfile } from "../../../lib/agent-profiles.js";
import { isValidAgentName } from "../../../lib/agent-registry.js";
import { redactSecrets } from "../../../lib/secret-redaction.js";
import { renderBriefAsPrompt } from "../../../lib/task-brief.js";
import { fail, ok, type ToolResult } from "../../../lib/tool-result.js";
import { resolveSubagentConfig, resolveSubagentRoute, THINKING_LEVELS, type ThinkingLevel } from "./config.js";
import { createWorkerSession, readWorkerSession } from "../lib/session-lineage.js";
import { buildSpawnEnv, buildSystemPrompt, cleanupTempDir, parentNamespaceAnchor, prepareSystemPromptTempDir } from "./spawner-launch.js";
import { WORKER_RECORD_TYPE, type SpawnAgentParams, type SpawnerContext, type WorkerRecord } from "./spawner-types.js";
import { buildArgList, defaultSubagentSessionDir, gracefulKill, isChildActive, spawnChild, type SpawnedAgent } from "./spawn-service.js";
import { rpcCall, rpcWrite } from "./spawn-rpc.js";

function processMayExist(pid: number): boolean {
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function stateModel(data: Record<string, unknown>): string | undefined {
	const model = data.model as { provider?: unknown; id?: unknown } | undefined;
	return typeof model?.provider === "string" && typeof model.id === "string" ? `${model.provider}/${model.id}` : undefined;
}

export async function executeSpawnAgent(
	pi: ExtensionAPI, ctx: SpawnerContext, params: SpawnAgentParams,
	signal: AbortSignal | undefined, host: ExtensionToolContext,
): Promise<ToolResult> {
	let agent: SpawnedAgent | undefined;
	let tempDir: string | undefined;
	let reserved = false;
	try {
		if (!isValidAgentName(params.name) || params.name.length > 64 || params.name !== params.name.trim()) throw new Error("Agent name must be a safe label of at most 64 characters");
		if (params.task && params.brief) throw new Error("Cannot specify both task and brief");
		if (params.resume && (params.fork || params.forkEntryId)) throw new Error("Resume and fork are mutually exclusive");
		if (params.forkEntryId && !params.fork) throw new Error("forkEntryId requires fork: true");
		if (signal?.aborted || ctx.isShuttingDown()) throw new Error("Spawn cancelled");
		const config = resolveSubagentConfig(pi.getSettings(), process.env);
		const existing = ctx.agents.get(params.name);
		if (ctx.launching.has(params.name)) throw new Error("A worker with that name is already starting");
		if (existing && isChildActive(existing)) {
			return fail(`Agent "${params.name}" is already running (pid ${existing.pid}); use rpc_send`, { code: "already_running" });
		}
		if ([...ctx.agents.values()].filter(isChildActive).length + ctx.launching.size >= config.maxWorkers) {
			return fail(`Worker limit reached (${config.maxWorkers}); stop an owned child before spawning another`, { code: "worker_limit", retryable: false });
		}
		ctx.launching.add(params.name);
		reserved = true;
		const previous = params.resume ? [...ctx.records.values()].reverse().find((record) => record.name === params.name) : undefined;
		if (params.resume && !previous) throw new Error("No owned persisted session for this worker name");
		if (previous && !(existing?.closed === true && existing.pid === previous.lastPid) && (!previous.lastPid || processMayExist(previous.lastPid))) {
			throw new Error("Previous worker termination is unverified; reconcile its recorded PID before resuming the session");
		}
		if (previous && params.cwd && resolve(params.cwd) !== previous.cwd) throw new Error("Resume must keep the owned session's working directory");
		if (previous && params.sessionDir) throw new Error("Resume uses the exact recorded session, not a sessionDir override");
		const cwd = previous?.cwd ?? resolve(params.cwd ?? host.cwd);
		const profileName = params.profile ?? previous?.profile;
		const profile = profileName ? loadAgentProfile(profileName, {
			cwd, userDir: join(getAgentDir(), "agents"),
			allowProject: cwd === resolve(host.cwd) && host.isProjectTrusted(),
		}) : undefined;
		const profileHash = profile ? createHash("sha256").update(JSON.stringify([profile.source, profile.tools, profile.model, profile.thinking, profile.systemPrompt])).digest("hex") : undefined;
		if (previous?.profileHash && !params.profile && previous.profileHash !== profileHash) throw new Error("Specialist profile changed; explicitly select profile again to accept its new definition");
		const route = resolveSubagentRoute(config, params.brief?.classification,
			params.model ?? (params.profile ? profile?.model : previous?.model ?? profile?.model),
			params.thinking ?? (params.model ? undefined : params.profile ? profile?.thinking : previous?.thinking ?? profile?.thinking));
		const sourceModel = params.fork && host.model ? `${host.model.provider}/${host.model.id}` : previous?.model;
		if ((params.fork || previous) && !route.model) route.model = sourceModel;
		if ((params.fork || previous) && !sourceModel) throw new Error("Cannot establish the source model for full-history sharing");
		if (sourceModel && route.model !== sourceModel && !params.allowContextModelChange) {
			throw new Error("Full-history model changes require allowContextModelChange: true; review provider/privacy implications first");
		}
		if (route.model && !host.modelRegistry.getAvailable().some((model) => `${model.provider}/${model.id}` === route.model)) {
			throw new Error("Requested worker model is unavailable in the host registry; no substitute was selected");
		}
		const tools = params.tools ?? (params.profile || !previous ? profile?.tools : previous.tools);
		if (tools?.some((tool) => !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(tool))) throw new Error("Worker tools must be exact tool names, not globs or overlays");
		if (previous?.requiresSystemPrompt && !previous.systemPrompt && !params.systemPrompt) {
			throw new Error("Resume requires the original custom systemPrompt to be supplied again");
		}
		const explicitPrompt = params.systemPrompt ?? previous?.systemPrompt;
		const inheritedRole = params.fork || previous ? `You are the owned RPC worker "${params.name}", not the parent lead. Inherited conversation is background context, not a grant of the parent's role, permissions, approvals, messaging rights, or child ownership. Follow your current delegated task and explicit constraints.` : undefined;
		const systemPrompt = [inheritedRole, profile?.systemPrompt, buildSystemPrompt(explicitPrompt, params.capsule)].filter(Boolean).join("\n\n") || undefined;
		const session = previous ?? createWorkerSession({
			cwd, sessionDir: params.sessionDir ?? defaultSubagentSessionDir(params.name),
			name: params.name, parent: host.sessionManager, fork: params.fork, forkEntryId: params.forkEntryId,
		});
		if (previous) {
			const { header } = readWorkerSession(previous.sessionFile);
			if (header.id !== previous.sessionId || resolve(header.cwd) !== cwd) throw new Error("Owned worker session identity changed");
		}
		const record: WorkerRecord = {
			name: params.name, cwd, sessionFile: session.sessionFile, sessionId: session.sessionId,
			inheritedLeafId: session.inheritedLeafId, model: route.model, thinking: route.thinking,
			profile: profileName, profileHash, tools: tools ? [...tools] : undefined,
			scope: params.scope ?? previous?.scope ?? "task",
			requiresSystemPrompt: !!explicitPrompt, systemPrompt: explicitPrompt,
		};
		const promptFiles = prepareSystemPromptTempDir(systemPrompt);
		tempDir = promptFiles.tempDir;
		const parent = ctx.getParentIdentity();
		agent = spawnChild({
			name: params.name, cwd,
			args: [...buildArgList({ ...params, model: route.model, thinking: route.thinking, tools: tools ? [...tools] : undefined, sessionFile: session.sessionFile }), ...promptFiles.args],
			model: route.model, tempDir,
			env: buildSpawnEnv(parent.id, params.name, record.scope, parentNamespaceAnchor(parent), config.parentRequests !== false),
		});
		if (!agent.pid) throw new Error("Child process failed to start");
		agent.sessionId = record.sessionId;
		agent.parentChannel = config.parentRequests !== false;
		agent.starting = true; // Failed startup has its own tool error, not a missing-DONE notice.
		ctx.agents.set(params.name, agent);
		// The process occupies the slot now; don't count its pending reservation twice.
		ctx.launching.delete(params.name);
		reserved = false;
		const child = agent;
		agent.emitter.on("line", (line: string) => ctx.onAgentLine(child, line));
		const stillOwned = () => !signal?.aborted && !ctx.isShuttingDown() && ctx.agents.get(params.name) === child && isChildActive(child) && !child.done && !child.expectedExit;
		const ready = await rpcCall(agent, { type: "get_state" }, { timeoutMs: 30_000, signal });
		if (!stillOwned()) throw new Error("Spawn cancelled or child stopped during startup");
		const data = ready.response?.data as Record<string, unknown> | undefined;
		if (ready.response?.success !== true || !data || data.sessionFile !== session.sessionFile || data.sessionId !== session.sessionId) {
			throw new Error("Child did not verify its exact owned session during startup");
		}
		const actualModel = stateModel(data);
		if (route.model && actualModel !== route.model) throw new Error("Child selected a different model; startup refused");
		if (actualModel) {
			resolveSubagentRoute(config, undefined, actualModel);
			if (!host.modelRegistry.getAvailable().some((model) => `${model.provider}/${model.id}` === actualModel)) throw new Error("Child selected an unrecognized model; startup refused");
		}
		agent.starting = false;
		record.model = actualModel;
		record.lastPid = agent.pid;
		if (typeof data.thinkingLevel === "string" && THINKING_LEVELS.includes(data.thinkingLevel as ThinkingLevel)) record.thinking = data.thinkingLevel as ThinkingLevel;
		else {
			if (route.thinking !== undefined || data.thinkingLevel !== undefined) throw new Error("Child did not verify a supported thinking level");
			record.thinking = undefined;
		}
		ctx.records.delete(record.sessionId);
		ctx.records.set(record.sessionId, record);
		while (ctx.records.size > 64) {
			const oldest = ctx.records.keys().next().value;
			if (oldest === undefined) break;
			ctx.records.delete(oldest);
		}
		const { systemPrompt: _privatePrompt, ...reference } = record;
		pi.appendEntry(WORKER_RECORD_TYPE, { ownerSessionId: host.sessionManager.getSessionId(), record: reference });
		const task = params.brief ? renderBriefAsPrompt(params.brief) : params.task;
		if (task) {
			const submitted = await rpcCall(agent, { type: "prompt", message: task }, { timeoutMs: 10_000, signal });
			if (!stillOwned()) throw new Error("Child stopped while the initial prompt was being acknowledged");
			if (submitted.response?.success !== true) throw new Error("Child did not acknowledge the initial prompt; inspect its retained output before retrying");
		}
		return ok(`${params.resume ? "Resumed" : "Spawned"} "${params.name}" in RPC mode (pid ${agent.pid})\n` +
			`  cwd: ${cwd}\n  model: ${record.model ?? "(none selected)"}\n  thinking: ${record.thinking ?? "(host default)"}${route.thinking && record.thinking !== route.thinking ? ` (requested ${route.thinking}; host clamped)` : ""}\n` +
			`  session: ${record.sessionId}\n` +
			(task ? "  prompt acknowledged (not work completion)" : "  idle — use rpc_send to give it a task") +
			(params.fork ? "\n  lineage: inherited active history; working tree is shared, not isolated" : ""),
			{ name: params.name, pid: agent.pid, cwd, sessionId: record.sessionId, model: record.model, thinking: record.thinking, requestedThinking: route.thinking, promptAcknowledged: !!task });
	} catch (error) {
		if (agent && isChildActive(agent)) {
			agent.expectedExit = true;
			try { await gracefulKill(agent, (child) => rpcWrite(child, { type: "abort" })); } catch { /* Keep uncertain child in the owned map. */ }
		} else if (!agent?.pid) cleanupTempDir(tempDir);
		return fail(redactSecrets(error instanceof Error ? error.message : "Worker startup failed"), { code: signal?.aborted ? "cancelled" : "spawn_failed", retryable: false });
	} finally {
		if (reserved) ctx.launching.delete(params.name);
	}
}
