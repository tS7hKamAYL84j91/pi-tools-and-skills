/**
 * Types and interfaces for agent spawner.
 */

import type { SpawnedAgent } from "./spawn-service.js";
import type { TaskBrief } from "../../../lib/task-brief.js";
import type { AgentIdentity } from "../../../lib/agent-identity.js";
import type { AgentScope } from "./scope.js";
import type { ThinkingLevel } from "./config.js";
import type { createParentRequestBridge } from "./parent-requests.js";
import type { WorkerSession } from "../lib/session-lineage.js";

export interface ResultEnvelope {
	tool: string;
	params: Record<string, unknown>;
	result: Record<string, unknown>;
	durationMs: number;
	success: boolean;
	error?: string;
}

export interface SpawnAgentParams {
	name: string;
	task?: string;
	brief?: TaskBrief;
	cwd?: string;
	model?: string;
	thinking?: ThinkingLevel;
	profile?: string;
	fork?: boolean;
	forkEntryId?: string;
	allowContextModelChange?: boolean;
	resume?: boolean;
	scope?: AgentScope;
	tools?: string[];
	systemPrompt?: string;
	capsule?: string;
	sessionDir?: string;
}

/** References and safe launch metadata, not a second transcript/lifecycle store. */
export interface WorkerRecord extends WorkerSession {
	name: string;
	cwd: string;
	lastPid?: number;
	model?: string;
	thinking?: ThinkingLevel;
	profile?: string;
	profileHash?: string;
	tools?: string[];
	scope: AgentScope;
	requiresSystemPrompt?: boolean;
	/** In-memory only; never included in the persisted reference receipt. */
	systemPrompt?: string;
}

export const WORKER_RECORD_TYPE = "pi-subagents:worker-session";

export interface SpawnerContext {
	agents: Map<string, SpawnedAgent>;
	launching: Set<string>;
	records: Map<string, WorkerRecord>;
	isShuttingDown: () => boolean;
	parentRequests: ReturnType<typeof createParentRequestBridge>;
	getParentIdentity: () => AgentIdentity;
	onAgentExit: (agent: SpawnedAgent) => void;
	onAgentLine: (agent: SpawnedAgent, line: string) => void;
}
