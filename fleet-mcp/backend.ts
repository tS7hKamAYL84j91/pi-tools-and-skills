import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRecord } from "../lib/agent-registry.js";
import type { InboundMessage, MessageMetadata } from "../lib/message-transport.js";
import { assertPrivateFileForRead } from "../lib/private-local-mode.js";
import { createMaildirTransport, inboxPaths, isMaildirReference, readPendingMessage } from "../lib/transports/maildir.js";
import {
	listExternalAgents,
	registerExternalAgent,
	unregisterExternalAgent,
} from "../extensions/pi-agent-hub/registry/external-registrar.js";
import type { FleetConfig } from "./config.js";
import { nativeInboxAvailable, visibleNativePeers, workspaceNativePeers } from "./native-peers.js";

/** Whether an operator-configured native grant can be resolved right now. */
export type NativeAvailability = "unconfigured" | "available" | "unavailable";

export interface FleetBackend {
	register(displayName: string): Promise<AgentRecord>;
	unregister(agentId: string): Promise<void>;
	agents(): Promise<AgentRecord[]>;
	send(sender: AgentRecord, recipient: AgentRecord, text: string, meta: MessageMetadata, reference: string): Promise<{ accepted: boolean; reference?: string }>;
	findDelivery(recipient: AgentRecord, reference: string): boolean;
	inbox(owner: AgentRecord, limit?: number): InboundMessage[];
	hasPending(owner: AgentRecord, messageId: string): boolean;
	ack(owner: AgentRecord, messageId: string): void;
	pending(owner: AgentRecord): number;
	nativeAvailability(): Promise<NativeAvailability>;
}

/** Same-host Agent Hub registration and direct Maildir messaging. */
export class DirectMaildirBackend implements FleetBackend {
	private readonly transport = createMaildirTransport();
	private readonly registrarConfig: { workspaceRoot: string; mailboxRoot: string };

	constructor(private readonly config: FleetConfig) {
		this.registrarConfig = { workspaceRoot: config.workspaceRoot, mailboxRoot: config.mailboxRoot };
	}

	async register(displayName: string): Promise<AgentRecord> {
		return registerExternalAgent(this.registrarConfig, { name: displayName }, await this.nativePeersOrNone());
	}

	unregister(agentId: string): Promise<void> {
		return unregisterExternalAgent(this.registrarConfig, agentId);
	}

	async agents(): Promise<AgentRecord[]> {
		if (this.config.boundExternalId && await realpath(this.config.workspaceRoot) !== this.config.workspaceRoot) {
			throw new Error("Bound Fleet workspace path changed");
		}
		return [...await listExternalAgents(this.registrarConfig), ...await this.nativePeersOrNone()];
	}

	async nativeAvailability(): Promise<NativeAvailability> {
		if (!this.config.nativeAgentId && !this.config.nativeSession && !this.config.nativeWorkspaceScope) return "unconfigured";
		return (await this.resolveNativePeers()).available ? "available" : "unavailable";
	}

	/**
	 * A configured but unusable native grant (stale process, reloaded session,
	 * revoked authority) denies *native* access. It must not take the external
	 * mailbox service down with it: the external agents this process serves stay
	 * reachable, and `fleet_status` reports the grant as unavailable. Identity is
	 * never re-bound to a name, so no authority transfers to a new process.
	 */
	private async nativePeersOrNone(): Promise<AgentRecord[]> {
		return (await this.resolveNativePeers()).peers;
	}

	private async resolveNativePeers(): Promise<{ peers: AgentRecord[]; available: boolean }> {
		try {
			const scope = this.config.nativeWorkspaceScope;
			if (scope && this.config.transport !== "stdio") return { peers: [], available: false };
			const peers = scope
				? await workspaceNativePeers(this.config.workspaceRoot, scope)
				: await visibleNativePeers(this.config.nativeAgentId, this.config.nativeSession);
			return { peers, available: true };
		} catch {
			return { peers: [], available: false };
		}
	}

	async send(
		sender: AgentRecord,
		recipient: AgentRecord,
		text: string,
		meta: MessageMetadata,
		reference: string,
	): Promise<{ accepted: boolean; reference?: string }> {
		if (recipient.kind !== "external" && !nativeInboxAvailable(recipient)) return { accepted: false };
		const delivery = await this.transport.send(recipient, sender.name, text, sender.id, meta, reference);
		return { accepted: delivery.accepted, ...(delivery.reference ? { reference: delivery.reference } : {}) };
	}

	findDelivery(recipient: AgentRecord, reference: string): boolean {
		if (!isMaildirReference(reference)) return false;
		const mailboxPath = recipient.kind === "external" ? recipient.mailboxPath : undefined;
		if (recipient.kind === "external" ? !mailboxPath : !nativeInboxAvailable(recipient)) return false;
		const paths = inboxPaths(recipient.id, mailboxPath);
		return [paths.new, paths.cur].some((dir) => {
			try { assertPrivateFileForRead(join(dir, reference)); return true; }
			catch { return false; }
		});
	}

	inbox(owner: AgentRecord, limit?: number): InboundMessage[] {
		return this.transport.receive(owner.id, owner.mailboxPath, limit);
	}

	hasPending(owner: AgentRecord, messageId: string): boolean {
		return readPendingMessage(owner.id, messageId, owner.mailboxPath) !== undefined;
	}

	ack(owner: AgentRecord, messageId: string): void {
		this.transport.ack(owner.id, messageId, owner.mailboxPath);
		if (existsSync(join(inboxPaths(owner.id, owner.mailboxPath).new, messageId))) throw new Error("Inbox acknowledgement was not persisted");
	}

	pending(owner: AgentRecord): number {
		return this.transport.pendingCount(owner.id, owner.mailboxPath);
	}
}
