/** Session-owned local RPC children; no peer transport or independent scheduler. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import type { AgentIdentity } from "../../../lib/agent-identity.js";
import { isValidAgentName } from "../../../lib/agent-registry.js";
import { gracefulKill, isChildActive, type SpawnedAgent } from "./spawn-service.js";
import { rpcWrite } from "./spawn-rpc.js";
import { createParentRequestBridge } from "./parent-requests.js";
import { observeCompletionSignal, shouldNotifyMissingDone } from "./spawn-events.js";
import { WORKER_RECORD_TYPE, type SpawnerContext, type WorkerRecord } from "./spawner-types.js";
import { registerSpawnAgentTool, registerRpcSendTool, registerListSpawnedTool, registerKillAgentTool } from "./spawner-tools.js";

type MissingDoneCallback = (agentName: string, pid: number, exitCode: number | null, durationMs: number) => void;
interface SpawnerModule {
	shutdownAll(): Promise<void>;
	onMissingDone(cb: MissingDoneCallback): () => void;
}

function restoredRecord(raw: unknown): WorkerRecord | undefined {
	if (!raw || typeof raw !== "object") return;
	const value = raw as Record<string, unknown>;
	if (typeof value.name !== "string" || !isValidAgentName(value.name) || value.name.length > 64 ||
		typeof value.cwd !== "string" || !isAbsolute(value.cwd) ||
		typeof value.sessionFile !== "string" || !isAbsolute(value.sessionFile) || !value.sessionFile.endsWith(".jsonl") ||
		typeof value.sessionId !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(value.sessionId) ||
		(value.scope !== "task" && value.scope !== "workspace")) return;
	if (value.model !== undefined && (typeof value.model !== "string" || !/^[a-zA-Z0-9._+-]+\/[a-zA-Z0-9._:+@/-]+$/.test(value.model))) return;
	if (value.tools !== undefined && (!Array.isArray(value.tools) || value.tools.some((tool) => typeof tool !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(tool)))) return;
	if (value.profile !== undefined && (typeof value.profile !== "string" || !isValidAgentName(value.profile))) return;
	if (value.inheritedLeafId !== undefined && typeof value.inheritedLeafId !== "string") return;
	if (value.lastPid !== undefined && (!Number.isSafeInteger(value.lastPid) || Number(value.lastPid) <= 0)) return;
	if (value.profileHash !== undefined && (typeof value.profileHash !== "string" || !/^[a-f0-9]{64}$/.test(value.profileHash))) return;
	// Revalidate the native file/session ID on resume; never restore live PIDs or prompts.
	return { ...value, systemPrompt: undefined } as unknown as WorkerRecord;
}

export function setupSpawner(pi: ExtensionAPI, getParentIdentity: () => AgentIdentity): SpawnerModule {
	const agents = new Map<string, SpawnedAgent>();
	const records = new Map<string, WorkerRecord>();
	const parentRequests = createParentRequestBridge(pi, agents);
	const launching = new Set<string>();
	const signalledAgents = new WeakSet<SpawnedAgent>();
	const notifiedExits = new WeakSet<SpawnedAgent>();
	const missingDoneListeners = new Set<MissingDoneCallback>();
	let stopped = false;

	function onAgentExit(agent: SpawnedAgent): void {
		if (agent.closed !== true || notifiedExits.has(agent)) return;
		notifiedExits.add(agent);
		parentRequests.forget(agent);
		if (agent.starting || !shouldNotifyMissingDone(agent, signalledAgents)) return;
		for (const cb of missingDoneListeners) {
			try { cb(agent.name, agent.pid, agent.proc.exitCode ?? null, Date.now() - agent.startedAt); } catch { /* best effort */ }
		}
	}
	const ctx: SpawnerContext = {
		agents, records, launching, getParentIdentity, onAgentExit, parentRequests,
		isShuttingDown: () => stopped,
		onAgentLine(agent, line) {
			observeCompletionSignal(agent, line, signalledAgents);
			try {
				const event = JSON.parse(line) as Record<string, unknown>;
				parentRequests.observe(agent, event);
				if (event.type === "process_exit" && agent.closed === true) onAgentExit(agent);
				if (event.type === "agent_settled" && agents.get(agent.name) === agent && isChildActive(agent) && !agent.starting && !agent.expectedExit && !stopped) {
					const data = { name: agent.name, pid: agent.pid, startedAt: agent.startedAt, aborted: event.aborted === true };
					pi.events.emit("pi-subagents:settled", data);
					const settings = pi.getSettings() as Record<string, unknown>;
					if ((settings.subagents as { notifyOnSettled?: boolean } | undefined)?.notifyOnSettled !== false) {
						pi.sendMessage({ customType: "pi-subagents:settled", content: `Worker "${agent.name}" (pid ${agent.pid}) settled${data.aborted ? " after abort" : ""}; inspect results with rpc_send/list_spawned. Settlement is not verified task completion.`, display: true, details: data }, { triggerTurn: false });
					}
				}
			} catch { /* Untrusted/malformed child events never control lifecycle. */ }
		},
	};
	pi.on("session_start", (_event, host) => {
		const owner = host.sessionManager.getSessionId?.();
		if (!owner) return;
		for (const entry of host.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== WORKER_RECORD_TYPE) continue;
			const data = entry.data as { ownerSessionId?: unknown; record?: unknown } | undefined;
			if (data?.ownerSessionId !== owner) continue;
			const record = restoredRecord(data.record);
			if (record) { records.delete(record.sessionId); records.set(record.sessionId, record); }
			while (records.size > 64) {
				const oldest = records.keys().next().value;
				if (oldest === undefined) break;
				records.delete(oldest);
			}
		}
	});
	registerSpawnAgentTool(pi, ctx);
	registerRpcSendTool(pi, ctx);
	registerListSpawnedTool(pi, ctx);
	registerKillAgentTool(pi, ctx);
	return {
		async shutdownAll() {
			stopped = true;
			await Promise.all([...agents.values()].filter(isChildActive).map((agent) => {
				agent.expectedExit = true;
				return gracefulKill(agent, (child) => rpcWrite(child, { type: "abort" }));
			}));
		},
		onMissingDone(cb) { missingDoneListeners.add(cb); return () => { missingDoneListeners.delete(cb); }; },
	};
}
