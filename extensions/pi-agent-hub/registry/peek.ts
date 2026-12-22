/**
 * agent_peek tool for pi-agent-hub extension.
 *
 * Lists all agents or reads the activity log of a specific agent.
 * No lifecycle management — just the tool definition and execution.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readSessionLog, formatSessionLog } from "../../../lib/session-log.js";
import { ok } from "../types.js";
import type { Registry } from "../types.js";
import type { AgentListModeStore } from "../ui/list-mode.js";
import { formatAge, STATUS_SYMBOL } from "./record-utils.js";
import {
	agentDisplayName,
	findAgentByDisplayName,
} from "../../../lib/agent-names.js";
import { filterAgentList, visibleRecords } from "./visibility.js";
import { formatFederatedPeers, inspectFederatedPeer } from "./peers.js";
import type { GetFederatedPeers } from "./federated-peers.js";

// ── Setup ───────────────────────────────────────────────────────

export function setupPeek(
	pi: ExtensionAPI,
	registry: Registry,
	listMode: AgentListModeStore,
	getFederation?: GetFederatedPeers,
): void {
	pi.registerTool({
		name: "agent_peek",
		label: "Agent Peek",
		description:
			"List visible local agents and all configured federated addresses for this session. " +
			"With a local target: read recent session activity, not inbox replies. " +
			"With an exact federated address: report route availability only; no remote session activity is exposed.",
		promptSnippet: "Discover agents or read a specific agent's activity log",
		parameters: Type.Object({
			target: Type.Optional(
				Type.String({
					description: "Agent name to inspect. Omit to list all agents.",
				}),
			),
			lines: Type.Optional(
				Type.Number({
					description: "Number of recent JSONL entries to inspect within the 256 KiB tail (default 50)",
					default: 50,
				}),
			),
		}),

		async execute(_toolCallId, params, _signal) {
			const self = registry.getRecord();
			const all = registry.readAllPeers();
			const federation = getFederation?.();
			if (params.target) {
				const route = federation?.inspect(params.target, all);
				if (route) return inspectFederatedPeer(route);
			}
			const visible = visibleRecords(self, all);
			const records = params.target
				? visible
				: filterAgentList(self, visible, listMode.get(self));
			const selfId = registry.selfId;

			if (!params.target) {
				const federated = federation?.list(all) ?? [];
				const remote = federated.length ? formatFederatedPeers(federated) : "";
				if (records.length === 0)
					return ok(`No agents registered.${remote}`, { agents: [], ...(federated.length ? { federated } : {}) });

				const listing = records.map(
					(r) =>
						`  ${STATUS_SYMBOL[r.status]} ${agentDisplayName(r, records).padEnd(20)} ${r.status.padEnd(10)} ${r.model || "?"} up=${formatAge(r.startedAt)}${
							(r.pendingMessages ?? 0) > 0 ? ` msg:${r.pendingMessages}` : ""
						}${r.id === selfId ? " (you)" : ""}${
							r.task ? `  "${r.task.slice(0, 50)}"` : ""
						}`,
				);

				return ok(
					`${records.length} registered agent(s):\n${listing.join("\n")}${remote}\n\nUse agent_peek with a local agent name to read their activity.\nUse agent_send to message a peer.`,
					{
						agents: records.map((r) => ({
							name: agentDisplayName(r, records),
							registryName: r.name,
							id: r.id,
							pid: r.pid,
							cwd: r.cwd,
							status: r.status,
							model: r.model,
							task: r.task,
							isSelf: r.id === selfId,
							pendingMessages: r.pendingMessages,
							parentId: r.parentId,
							visibility: r.visibility ?? "global",
						})),
						...(federated.length ? { federated } : {}),
					},
				);
			}

			// Resolve target by display label, or by raw name when unique.
			const peerRecords = records.filter((r) => r.id !== selfId);
			const peer = findAgentByDisplayName(peerRecords, params.target);
			if (!peer) {
				const names = peerRecords.map((r) => agentDisplayName(r, peerRecords));
				return ok(
					`No agent named "${params.target}". Known peers: ${
						names.length ? names.join(", ") : "(none)"
					}`,
				);
			}

			// Use session JSONL
			if (!peer.sessionFile) {
				return ok(`Agent "${params.target}" has no session log yet.`, {
					target: peer.name,
					hasSessionFile: false,
				});
			}

			const sessionEvents = readSessionLog(
				peer.sessionFile,
				params.lines ?? 50,
			);
			return ok(
				`Agent "${agentDisplayName(peer, peerRecords)}" activity (last ${sessionEvents.length} events):\n\n${formatSessionLog(sessionEvents)}`,
				{
					target: agentDisplayName(peer, peerRecords),
					registryName: peer.name,
					transport: "session",
					events: sessionEvents.length,
				},
			);
		},
	});
}
