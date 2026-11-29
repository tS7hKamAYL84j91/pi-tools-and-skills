/** Refresh the validated external manifest before native peer tools resolve targets. */
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../../../lib/agent-registry.js";
import { auditPrivateDirectory } from "../../../lib/private-local-mode.js";
import { inboxPaths } from "../../../lib/transports/maildir.js";
import type { Registry } from "../types.js";
import { externalMailboxPath } from "./external-mailbox.js";
import { loadExternalAgents } from "./external-registrar.js";
import { loadNamespaceOwners } from "./namespace-ownership.js";

const PEER_TOOLS = new Set(["agent_peek", "agent_status", "agent_send", "agent_broadcast"]);

export function externalPeerConfig(cwd: string) {
	const mailboxRoot = process.env.PI_PANOPTICON_EXTERNAL_MAILBOX_ROOT;
	return {
		workspaceRoot: process.env.PI_PANOPTICON_EXTERNAL_WORKSPACE_ROOT ?? cwd,
		...(mailboxRoot !== undefined ? { mailboxRoot } : {}),
	};
}

async function projectOperatorRoutes(records: AgentRecord[], config: ReturnType<typeof externalPeerConfig>, declaration: string) {
	const paths: unknown = JSON.parse(declaration);
	if (!Array.isArray(paths) || paths.length > 32) throw new Error("Invalid operator descriptor list");
	const { readAgyPaneDescriptor } = await import("../../../lib/agy-pane-descriptor.js");
	const routes = new Map<string, string>();
	const selected = new Map<string, ReturnType<typeof readAgyPaneDescriptor>>();
	const mailboxes = new Set<string>();
	const workspace = resolve(config.workspaceRoot);
	const owners = loadNamespaceOwners({ strict: true });
	for (const path of paths as unknown[]) {
		if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096) throw new Error("Invalid operator descriptor path");
		const fromWorkspace = relative(workspace, path);
		if (!isAbsolute(fromWorkspace) && fromWorkspace !== ".." && !fromWorkspace.startsWith(`..${sep}`)) throw new Error("Operator descriptor must be outside the managed workspace");
		const binding = readAgyPaneDescriptor(path);
		const alias = binding.role === "lead" ? binding.scope : `${binding.scope}/${binding.name}`;
		if (binding.workspaceRoot !== workspace || routes.has(alias) || selected.has(binding.externalId) ||
			owners.some((owner) => owner.name.toLowerCase() === binding.scope && owner.cwd !== workspace)) {
			throw new Error("Conflicting operator external route");
		}
		routes.set(alias, binding.externalId);
		selected.set(binding.externalId, binding);
		mailboxes.add(externalMailboxPath(binding.externalId, config.mailboxRoot));
	}
	const projected = records.flatMap((record) => {
		const binding = selected.get(record.id);
		if (!binding) {
			return routes.has(record.name.toLowerCase()) || (record.mailboxPath && mailboxes.has(record.mailboxPath)) ? [] : [record];
		}
		const mailbox = externalMailboxPath(record.id, config.mailboxRoot);
		if (record.mailboxPath !== mailbox || records.filter((peer) => peer.id === record.id || peer.mailboxPath === mailbox).length !== 1) return [];
		try {
			if (!Object.values(inboxPaths(record.id, mailbox)).every((dir) => auditPrivateDirectory(dir).ok && realpathSync(dir) === dir)) return [];
		} catch { return []; }
		return [{ ...record, name: binding.name, ...(binding.role === "sidekick" ? { namespace: binding.scope } : {}) }];
	});
	return { projected, routes };
}

export function setupExternalPeerSource(pi: ExtensionAPI, registry: Registry) {
	async function refresh(cwd: string): Promise<void> {
		// Only operator environment configuration can select a shared authority.
		// Clear stale registrations before validation; corrupt sources fail closed.
		registry.setExternalPeers([]);
		const config = externalPeerConfig(cwd);
		const records = await loadExternalAgents(config);
		const declaration = process.env.PI_PANOPTICON_EXTERNAL_DESCRIPTOR_FILES;
		if (declaration === undefined) {
			registry.setExternalPeers(records);
			return;
		}
		try {
			const { projected, routes } = await projectOperatorRoutes(records, config, declaration);
			registry.setExternalPeers(projected, routes);
		} catch {
			throw new Error("Invalid operator external descriptor configuration");
		}
	}
	pi.on("tool_call", async (event, ctx) => {
		if (PEER_TOOLS.has(event.toolName)) await refresh(ctx.cwd);
	});
	return { refresh };
}
