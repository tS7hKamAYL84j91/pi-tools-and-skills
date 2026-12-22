/**
 * Shared types for the pi-agent-hub extension.
 *
 * Leaf-level module — no imports from sibling modules.
 */

export type { AgentRecord, AgentStatus } from "../../lib/agent-registry.js";
export { ok, fail, type ToolResult } from "../../lib/tool-result.js";

/** Truncate text with an ellipsis when it exceeds max characters. */
export function truncate(value: string, max = 40): string {
	return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

import type { AgentRecord, AgentStatus } from "../../lib/agent-registry.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { InboundMessage } from "../../lib/message-transport.js";

export interface ChannelMessage extends InboundMessage {
	channel: string;
	acknowledgementUnconfirmed?: true;
}

// ── Registry interface ──────────────────────────────────────────

/** Single owner of the agent's AgentRecord. All mutations go through here. */
export interface Registry {
	/** The current agent's id. */
	readonly selfId: string;
	/** Get a read-only view of the current record (undefined before register). */
	getRecord(): Readonly<AgentRecord> | undefined;
	/** Register this agent. Creates the record and starts heartbeat. */
	register(ctx: ExtensionContext): void;
	/** Unregister. Stops heartbeat and removes the record file. */
	unregister(): void;
	/** Update status and flush. */
	setStatus(status: AgentStatus): void;
	/** Update model string and flush. */
	updateModel(model: string): void;
	/** Update task string and flush. */
	setTask(task: string): void;
	/** Update agent name and flush. Returns false (no mutation) when another live agent holds the name. */
	setName(name: string, source?: AgentRecord["name_source"]): boolean;
	/** Return true when no different live agent holds this name and no other lead reserved it. */
	canClaimName(name: string): boolean;
	/** Wait for the latest durable ownership write (tests/shutdown). */
	awaitOwnershipWrite(): Promise<void>;
	/** Update pending message count and flush. */
	updatePendingMessages(count: number): void;

	/** Return true if this agent has no parent (manual/root session). */
	isRootSession(): boolean;
	/** Replace the workspace-scoped external peer snapshot and operator routes together. */
	setExternalPeers(records: AgentRecord[], routes?: ReadonlyMap<string, string>): void;
	getExternalPeerId?(selector: string): string | undefined;

	/** Read all live agent records (reaps dead ones). */
	readAllPeers(): AgentRecord[];
	/** Flush the in-memory record to disk. */
	flush(): void;
}
