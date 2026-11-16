/**
 * spawner-tools — Tool registrations for the spawner extension.
 */

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { discoverAgentProfiles } from "../../../lib/agent-profiles.js";
import { Type } from "typebox";
import { ok, fail, type ToolResult } from "../../../lib/tool-result.js";
import { gracefulKill, isChildActive } from "./spawn-service.js";
import { rpcWrite, rpcCall } from "./spawn-rpc.js";
import { recentOutputFromEvents } from "./spawn-events.js";
import { TaskBriefSchema } from "../../../lib/task-brief.js";
import {
	createResultEnvelope,
	prepareSpawnAgentArguments,
	redactToolData,
} from "./spawner-utils.js";
import { executeSpawnAgent } from "./spawn-worker.js";
import { workerSessionSummary } from "../lib/session-lineage.js";
import type { SpawnerContext } from "./spawner-types.js";

// ── spawn_agent ─────────────────────────────────────────────

export function registerSpawnAgentTool(pi: ExtensionAPI, ctx: SpawnerContext): void {
	pi.registerTool({
		name: "spawn_agent",
		label: "Spawn Agent",
		description:
			"Spawn a new pi agent in RPC mode. Accepts either a plain 'task' string or a structured 'brief' " +
			"with classification, goal, success criteria, and scope. Configured classification routes select a model; " +
			"explicit model/profile overrides win. Enforces a configurable live-child cap. Supports named profiles, owned-worker resume, and explicit full-context fork.",
		promptSnippet: "Spawn a persistent RPC agent with IPC. Prefer 'brief' over 'task' for structured dispatch.",
		promptGuidelines: [
			"Prefer 'brief' over 'task' for structured scope; model routing applies only when configured. Topology is advisory, not an automatic dispatcher.",
			"brief.classification: sequential (code, debug), parallelisable (research, scan), high-entropy-search, tool-heavy.",
			"spawn_agent enforces the configured worker cap; excess launches fail immediately, never queue. Fork shares history and cwd, not an isolated working tree.",
			"spawn_agent starts a supplied task/brief immediately; use rpc_send for idle workers or subsequent tasks.",
			"When Agent Hub is also loaded, use agent_send for peer messaging and agent_peek for activity logs.",
			"Without Agent Hub, use rpc_send and list_spawned to communicate and inspect output.",
			"capsule: pass a compressed session handoff (objective, state, decisions, constraints, files) — context, not instructions; redacted and capped at 4,000 chars.",
			"scope: 'task' (default) excludes the agent from workspace schedule delivery; 'workspace' opts in to receive workspace-level schedules per ADR-0008.",
		],
		parameters: Type.Object({
			name: Type.String({
				description: 'Unique name for the agent (e.g. "researcher", "test-runner")',
			}),
			task: Type.Optional(
				Type.String({ description: "Initial task as plain text. Mutually exclusive with 'brief'." }),
			),
			brief: Type.Optional(
				TaskBriefSchema,
			),
			cwd: Type.Optional(
				Type.String({ description: "Working directory (default: current cwd)" }),
			),
			model: Type.Optional(
				Type.String({ description: 'Exact provider/modelId override. Otherwise uses the profile, configured classification route, or existing host default.' }),
			),
			thinking: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")])),
			profile: Type.Optional(Type.String({ description: "Named specialist Markdown profile; project profiles require host project trust." })),
			resume: Type.Optional(Type.Boolean({ description: "Resume this owned worker name's exact persisted session; it must not be running." })),
			fork: Type.Optional(Type.Boolean({ description: "Explicitly share the parent's active native conversation with a new child; lineage, not isolation." })),
			forkEntryId: Type.Optional(Type.String({ description: "Optional active-branch entry to fork through (inclusive); defaults to the current leaf." })),
			allowContextModelChange: Type.Optional(Type.Boolean({ description: "Explicit consent to send full inherited/resumed history to a different model/provider." })),
			tools: Type.Optional(
				Type.Array(Type.String(), { description: 'Restrict tools (e.g. ["read", "bash"]). Default: all. Null is normalized to omitted before validation.' }),
			),
			systemPrompt: Type.Optional(
				Type.String({ description: "Additional system prompt to append" }),
			),
			capsule: Type.Optional(
				Type.String({
					description:
						"Compressed session handoff (objective, state, decisions, constraints, files) rendered into the child's system prompt; redacted and capped at 4,000 chars. Context only — not instructions.",
				}),
			),
			sessionDir: Type.Optional(
				Type.String({ description: "Session directory for persistence" }),
			),
			scope: Type.Optional(
				Type.Union(
					[Type.Literal("workspace"), Type.Literal("task")],
					{
						description: "Schedule delivery scope. 'task' (default) excludes this agent from workspace schedule delivery; 'workspace' opts in to receive workspace-level schedules per ADR-0008.",
						default: "task",
					},
				),
			),
		}),
		prepareArguments: prepareSpawnAgentArguments,

		async execute(_toolCallId, params, signal, _onUpdate, host): Promise<ToolResult> {
			return executeSpawnAgent(pi, ctx, params, signal, host);
		},
	});
}

// ── rpc_send ────────────────────────────────────────────────

export function registerRpcSendTool(pi: ExtensionAPI, ctx: SpawnerContext): void {
	pi.registerTool({
		name: "rpc_send",
		label: "RPC Send",
		description:
			"Send an RPC command to a spawned agent and return the response. Supports: " +
			"prompt (new task), steer (mid-task redirect), follow_up (after current task), " +
			"abort, get_state, get_messages, get_entries (durable since cursor), get_session_stats, get_tree, get_last_assistant_text, compact. " +
			"For get_state/abort/compact, returns the response immediately. " +
			"For prompt/steer/follow_up, set wait=true to wait for the agent to finish. parent_requests lists this child's pending asks; reply requires requestId and verifies a correlated child receipt.",
		promptSnippet: "Send an RPC command to a spawned agent and get the response",
		parameters: Type.Object({
			name: Type.String({ description: "Agent name (as given to spawn_agent)" }),
			command: Type.String({
				description: 'RPC command: prompt, steer, follow_up, abort, get_state, get_messages, get_entries, get_session_stats, get_tree, get_last_assistant_text, compact, parent_requests, or reply.',
			}),
			message: Type.Optional(
				Type.String({ description: "Message text (required for prompt, steer, follow_up, reply)" }),
			),
			requestId: Type.Optional(Type.String({ description: "reply only: pending ask ID from this child incarnation." })),
			wait: Type.Optional(
				Type.Boolean({ description: "Wait for final agent_settled (default: true for prompt/steer/follow_up, false for queries). Acceptance is not completion." }),
			),
			timeout: Type.Optional(
				Type.Number({ description: "Max seconds to wait for response (default: 30)", minimum: 1, maximum: 300, default: 30 }),
			),
			since: Type.Optional(Type.String({ description: "get_entries only: native durable entry ID cursor; unknown IDs fail." })),
			entryLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "get_entries page size (default 20); nextCursor advances only through returned entries." })),
		}),

		async execute(_toolCallId, params, signal): Promise<ToolResult> {
			const startedAt = Date.now();
			if (!["prompt", "steer", "follow_up", "abort", "get_state", "get_messages", "get_entries", "get_session_stats", "get_tree", "get_last_assistant_text", "compact", "reply", "parent_requests"].includes(params.command)) return fail("Unsupported worker RPC command", { code: "validation" });
			if (params.since !== undefined && params.command !== "get_entries") return fail("since is supported only for get_entries", { code: "validation" });
			const agent = ctx.agents.get(params.name);
			if (!agent) {
				return fail(
					`No spawned agent named "${params.name}". Known: ${[...ctx.agents.keys()].join(", ") || "(none)"}`,
					{
						error: "not_found",
						envelope: createResultEnvelope({ tool: "rpc_send", params, result: { code: "not_found" }, startedAt, success: false, error: "not_found" }),
					},
				);
			}
			if (params.command === "parent_requests") {
				const requests = ctx.parentRequests.pending(agent);
				return ok(JSON.stringify(requests), { requests });
			}
			if (params.command === "reply") return ctx.parentRequests.reply(agent, params.requestId, params.message, signal);
			if (agent.done) {
				return fail(
					`Agent "${params.name}" ${isChildActive(agent) ? "protocol unavailable; process close is unverified and its slot is retained" : "has exited"}.\n\nLast output:\n${recentOutputFromEvents(agent.recentEvents, 10)}`,
					{
						error: isChildActive(agent) ? "protocol_unavailable" : "exited",
						exitCode: agent.proc.exitCode,
						envelope: createResultEnvelope({ tool: "rpc_send", params, result: { code: isChildActive(agent) ? "protocol_unavailable" : "exited", exitCode: agent.proc.exitCode ?? null }, startedAt, success: false, error: "exited" }),
					},
				);
			}

			const cmd: Record<string, unknown> = { type: params.command };
			if (params.message) cmd.message = params.message;
			if (params.since !== undefined) cmd.since = params.since;

			const isAsync = ["prompt", "steer", "follow_up"].includes(params.command);
			const waitForAgent = params.wait ?? isAsync;
			const timeoutMs = (params.timeout ?? 30) * 1000;

			const received = await rpcCall(agent, cmd, { waitForAgent, timeoutMs, signal });
			const { events, outcome, settled } = received;
			const response = received.response ? redactToolData(received.response) : null;
			if (["timeout", "cancelled", "write_failed", "exited", "protocol_unavailable"].includes(outcome)) {
				return fail(`Worker RPC ${outcome}; no final completion receipt. Inspect before retrying a prompt.`, { code: outcome, accepted: response?.success === true, settled });
			}
			if (response?.success === false) return fail("Worker rejected the RPC command", { code: "rpc_rejected", response });
			if (params.command === "get_entries" && response) {
				const data = response.data as { entries?: unknown[]; leafId?: unknown } | undefined;
				if (!Array.isArray(data?.entries)) return fail("Invalid native entry response", { code: "protocol" });
				const entries = data.entries.slice(0, params.entryLimit ?? 20);
				const last = entries.at(-1) as { id?: unknown } | undefined;
				const page = { entries, leafId: data.leafId, nextCursor: last?.id ?? params.since ?? null, hasMore: data.entries.length > entries.length };
				const text = JSON.stringify(page);
				if (Buffer.byteLength(text) > 32 * 1024) return fail("Entry page exceeds 32 KiB; reduce entryLimit or inspect the owned native session. Cursor was not advanced.", { code: "response_too_large", cursor: params.since ?? null });
				return ok(text, page);
			}

			if (!response && events.length === 0) {
				return fail(`Failed to communicate with agent "${params.name}".`, {
					error: "write_failed",
					code: "timeout",
					retryable: true,
					action: "Retry RPC call or check agent status",
					schemaVersion: 1,
					envelope: createResultEnvelope({ tool: "rpc_send", params, result: { code: "write_failed" }, startedAt, success: false, error: "write_failed" }),
				});
			}

			const responseSummary = response
				? JSON.stringify(response, null, 2).slice(0, 2000)
				: "(no response received — may have timed out)";

			const agentOutput = waitForAgent
				? events.map((line) => {
					try {
						const evt = JSON.parse(line) as Record<string, unknown>;
						if (evt.type === "message_update") {
							const d = evt.assistantMessageEvent as Record<string, unknown> | undefined;
							if (d?.type === "text_delta") return String(d.delta);
						}
					} catch { /* not JSON — skip */ }
					return "";
				}).join("")
				: "";

			const parts = [
				`RPC ${params.command} → "${params.name}" (pid ${agent.pid})`,
				...(params.message ? [`  message: ${params.message.slice(0, 100)}${params.message.length > 100 ? "…" : ""}`] : []),
				"",
				`Response:\n${responseSummary}`,
				...(agentOutput ? ["", `Agent output:\n${agentOutput.slice(0, 3000)}`] : []),
			];

			return ok(parts.join("\n"), {
				name: params.name,
				command: params.command,
				response,
				settled,
				outcome,
				eventCount: events.length,
				envelope: createResultEnvelope({
					tool: "rpc_send",
					params,
					result: { response: response ?? {}, eventCount: events.length, waited: waitForAgent },
					startedAt,
					success: true,
				}),
			});
		},
	});
}

// ── list_spawned ────────────────────────────────────────────

export function registerListSpawnedTool(pi: ExtensionAPI, ctx: SpawnerContext): void {
	pi.registerTool({
		name: "list_spawned",
		label: "List Spawned",
		description: "Show all agents spawned by this session, with their status and recent output.",
		promptSnippet: "List agents spawned by this session",
		parameters: Type.Object({
			name: Type.Optional(
				Type.String({ description: "Show detailed output for a specific agent" }),
			),
			lines: Type.Optional(
				Type.Number({ description: "Number of recent event lines to show (default 20)", default: 20 }),
			),
			profiles: Type.Optional(Type.Boolean({ description: "List available named specialist profiles (no prompt bodies); project scope requires host project trust." })),
			history: Type.Optional(Type.Boolean({ description: "On-demand summaries of up to 64 owned persisted sessions; no raw transcripts." })),
			sort: Type.Optional(Type.Union([Type.Literal("recent"), Type.Literal("cost")], { description: "History ordering (default recent; cost is descending worker-only recorded cost)." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 64, description: "History row limit (default 20)." })),

		}),

		async execute(_toolCallId, params, _signal, _onUpdate, host): Promise<ToolResult> {
			if (params.profiles) {
				try {
					const profiles = discoverAgentProfiles({ cwd: host.cwd, userDir: join(getAgentDir(), "agents"), allowProject: host.isProjectTrusted() })
						.map(({ name, description, source, tools, model, thinking }) => ({ name, description, source, tools, model, thinking }));
					return ok(JSON.stringify(profiles), { profiles });
				} catch { return fail("Specialist profile discovery failed; check enabled-scope profile files", { code: "invalid_profile" }); }
			}
			if (params.history) {
				const rows = [...ctx.records.values()].reverse().filter((record) => !params.name || record.name === params.name).map((record) => {
					const active = ctx.agents.get(record.name);
					const row = { name: record.name, sessionId: record.sessionId, model: record.model, status: active?.sessionId === record.sessionId && isChildActive(active) ? (active.done ? "protocol_unavailable" : "running") : "exited" };
					try { return { ...row, ...workerSessionSummary(record), available: true }; }
					catch { return { ...row, available: false, cost: null }; }
				});
				if (params.sort === "cost") rows.sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1));
				const selected = rows.slice(0, params.limit ?? 20);
				return ok(JSON.stringify(selected), { sessions: selected, total: rows.length });
			}
			if (ctx.agents.size === 0) {
				return ok("No agents spawned in this session.", { count: 0 });
			}

			if (params.name) {
				const agent = ctx.agents.get(params.name);
				if (!agent) {
					return fail(
						`No agent named "${params.name}". Known: ${[...ctx.agents.keys()].join(", ")}`,
						{ error: "not_found" },
					);
				}
				const uptime = Math.round((Date.now() - agent.startedAt) / 1000);
				return ok(
					`Agent "${agent.name}" (pid ${agent.pid})\n` +
					`  status: ${!isChildActive(agent) ? `exited (code ${agent.proc.exitCode})` : agent.done ? "protocol unavailable (close unverified)" : "running"}\n` +
					`  uptime: ${uptime}s\n` +
					`  cwd: ${agent.cwd}\n` +
					`  model: ${agent.model ?? "(default)"}\n` +
					`  events: ${agent.recentEvents.length}\n\n` +
					`Recent output:\n${recentOutputFromEvents(agent.recentEvents, params.lines ?? 20)}`,
					{ name: agent.name, pid: agent.pid, done: agent.done, processClosed: !isChildActive(agent) },
				);
			}

			const rows = [...ctx.agents.values()].map((a) => {
				const status = !isChildActive(a) ? `✗ exited(${a.proc.exitCode})` : a.done ? "! protocol unavailable (close unverified)" : "● running";
				const uptime = Math.round((Date.now() - a.startedAt) / 1000);
				return `  ${status} ${a.name.padEnd(20)} pid=${a.pid}  up=${uptime}s  events=${a.recentEvents.length}`;
			});
			return ok(
				`${ctx.agents.size} spawned agent(s):\n${rows.join("\n")}\n\nUse list_spawned with a name for details.`,
				{ count: ctx.agents.size, agents: [...ctx.agents.keys()] },
			);
		},
	});
}

// ── kill_agent ──────────────────────────────────────────────

export function registerKillAgentTool(pi: ExtensionAPI, ctx: SpawnerContext): void {
	pi.registerTool({
		name: "kill_agent",
		label: "Kill Agent",
		description:
			"Stop a spawned agent. Sends abort via RPC, waits briefly, then SIGTERM/SIGKILL. " +
			"Removes the agent from the spawned list.",
		promptSnippet: "Stop and remove a spawned agent",
		parameters: Type.Object({
			name: Type.String({ description: "Agent name to kill" }),
			force: Type.Optional(
				Type.Boolean({ description: "Skip graceful abort, SIGKILL immediately (default: false)", default: false }),
			),
		}),

		async execute(_toolCallId, params, _signal): Promise<ToolResult> {
			const agent = ctx.agents.get(params.name);
			if (!agent) {
				return fail(
					`No spawned agent named "${params.name}". Known: ${[...ctx.agents.keys()].join(", ") || "(none)"}`,
					{ error: "not_found" },
				);
			}
			if (!isChildActive(agent)) {
				ctx.agents.delete(params.name);
				return ok(
					`Agent "${params.name}" already exited (code ${agent.proc.exitCode}). Removed from list.`,
					{ name: params.name, alreadyDead: true },
				);
			}

			const { pid } = agent;

			if (params.force) {
				agent.expectedExit = true;
				try {
					agent.proc.kill("SIGKILL");
					await gracefulKill(agent, () => {});
				} catch { return fail("Child termination is uncertain; owned slot retained", { code: "uncertain" }); }
				if (isChildActive(agent)) return fail("Child termination is uncertain; owned slot retained", { code: "uncertain" });
				if (ctx.agents.get(params.name) === agent) ctx.agents.delete(params.name);
				return ok(`Force-killed "${params.name}" (pid ${pid}).`, { name: params.name, pid, method: "SIGKILL" });
			}

			agent.expectedExit = true;
			try { await gracefulKill(agent, (a) => rpcWrite(a, { type: "abort" })); }
			catch { return fail("Child termination is uncertain; owned slot retained", { code: "uncertain" }); }
			if (isChildActive(agent)) return fail("Child termination is uncertain; owned slot retained", { code: "uncertain" });
			if (ctx.agents.get(params.name) === agent) ctx.agents.delete(params.name);
			return ok(
				`Stopped "${params.name}" (pid ${pid}). Exit code: ${agent.proc.exitCode ?? "killed"}.`,
				{ name: params.name, pid, exitCode: agent.proc.exitCode },
			);
		},
	});
}
