/** Agent Hub extension entrypoint. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BEFORE_AGENT_CHANNEL_SHUTDOWN, type AgentChannelShutdown } from "../../lib/agent-shutdown.js";
import { resumeAgentApproval } from "../../lib/automations-approval-inbox.js";
import { resolveAutomationsConfig } from "../../lib/automations-config.js";
import type { AutomationsConfig } from "../../lib/automations-types.js";
import {
	registerChannel,
	unregisterChannel,
} from "../../lib/message-transport.js";
import { getMaildirTransport } from "../../lib/transports/maildir.js";
import { createMessaging } from "./messaging/messaging.js";
import { setupExternalPeerSource } from "./registry/external-peer-source.js";
import type { FederatedPeers } from "./registry/federated-peers.js";
import { setupHealth } from "./registry/health.js";
import { setupPeek } from "./registry/peek.js";
import { getSelfName } from "./registry/peers.js";
import { setupReconciler } from "./registry/reconciler.js";
import Registry from "./registry/registry.js";
import { OperationalStateStore } from "./registry/state.js";
import { stopPeerAgent } from "./registry/agent-stop.js";
import type {
	AgentMessageSender,
	AgentStopper,
} from "./ui/agent-overlay-types.js";
import { createAgentListModeStore } from "./ui/list-mode.js";
import { setupUI } from "./ui/ui.js";

export default function setupPanopticon(pi: ExtensionAPI): void {
	const selfId = `${process.pid}-${Date.now().toString(36)}`;
	const registry = new Registry(selfId, () => pi.getSessionName());
	const externalPeers = setupExternalPeerSource(pi, registry);
	const listMode = createAgentListModeStore();
	let federation: FederatedPeers | undefined;
	const getFederation = () => federation;

	// Set up modules — registers tools/commands, returns module handles
	const operationalState = new OperationalStateStore(pi);
	const reconciler = setupReconciler(pi, registry, selfId, operationalState);
	const maildir = getMaildirTransport();
	registerChannel("agent", maildir);
	const sendAgentMessage: AgentMessageSender = async (peer, message) => {
		const result = await maildir.send(peer, getSelfName(registry), message, selfId);
		return {
			accepted: result.accepted,
			...(result.error ? { error: result.error } : {}),
			...(result.reference ? { reference: result.reference } : {}),
		};
	};
	const stopAgent: AgentStopper = async (peer, force) =>
		stopPeerAgent(peer, selfId, force ?? false);
	const resumeApprovedRun = async (
		config: AutomationsConfig,
		requestId: string,
	): Promise<boolean> => resumeAgentApproval(pi, config, requestId);
	const messaging = createMessaging({
		send: maildir,
		broadcast: maildir,
		federation: getFederation,
		refreshExternalPeers: externalPeers.refresh,
		onMessage: (text) => reconciler.handleInboundMessage(text),
	})(pi, registry);
	setupPeek(pi, registry, listMode, getFederation);
	setupHealth(pi, registry, listMode, getFederation);
	const ui = setupUI(pi, {
		selfId,
		registry,
		listMode,
		sendAgentMessage,
		stopAgent,
		getAutomationsConfig: (ctx) => resolveAutomationsConfig(ctx.cwd),
		resumeApprovedRun,
	});

	// ── Lifecycle: start ────────────────────────────────────────

	pi.on("session_start", async (event, ctx) => {
		await externalPeers.refresh(ctx.cwd);
		registry.register(ctx);
		const federationPath = process.env.PI_AGENT_HUB_FEDERATION_CONFIG;
		if (federationPath !== undefined) {
			try {
				const { loadFederatedPeers } = await import("./registry/federated-peers.js");
				const { sshTransport } = await import("../../lib/transports/federation/ssh.js");
				federation = loadFederatedPeers(federationPath, registry, [sshTransport]);
			} catch {
				ctx.ui.notify("Agent Hub federation disabled: invalid PI_AGENT_HUB_FEDERATION_CONFIG.", "warning");
			}
		}
		operationalState.restore(ctx, event);
		messaging.init(ctx);
		reconciler.start(ctx);
		if (ctx.hasUI) {
			ui.start(ctx);
		}
	});

	// ── Lifecycle: agent events ─────────────────────────────────

	pi.on("agent_start", async () => {
		registry.setStatus("running");
	});

	pi.on("agent_end", async () => {
		registry.setStatus("waiting");
		messaging.pokePending();
		reconciler.onAgentEnd();
	});

	// Navigation can move the active leaf without appending to the native file.
	pi.on("session_tree", async () => { registry.flush(); });
	pi.on("session_compact", async () => { registry.flush(); });

	pi.on("model_select", async (event) => {
		registry.updateModel(`${event.model.provider}/${event.model.id}`);
	});

	pi.on("input", async (event, ctx) => {
		operationalState.recordInput(ctx, event);
		if (event.text) {
			const firstLine = event.text.split("\n")[0]?.slice(0, 80);
			if (firstLine && !registry.getRecord()?.task) {
				registry.setTask(firstLine);
			}
		}
		return { action: "continue" as const };
	});

	// ── Lifecycle: shutdown ─────────────────────────────────────

	pi.on("session_shutdown", async () => {
		const pending: Promise<void>[] = [];
		const shutdown: AgentChannelShutdown = { waitUntil: (work) => { pending.push(work); } };
		pi.events.emit(BEFORE_AGENT_CHANNEL_SHUTDOWN, shutdown);
		await Promise.all(pending);
		reconciler.stop();
		await messaging.drainAll();
		messaging.dispose();
		federation = undefined;
		unregisterChannel("agent");
		ui.stop();
		registry.unregister();
	});
}
