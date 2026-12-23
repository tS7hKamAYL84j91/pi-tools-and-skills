import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { externalMailboxPath } from "../extensions/pi-agent-hub/registry/external-mailbox.js";
import type { AgentRecord } from "../lib/agent-registry.js";
import type { MessageMetadata, MessageType } from "../lib/message-transport.js";
import { normalizeMessageMetadata } from "../lib/message-transport.js";
import { auditPrivateDirectory } from "../lib/private-local-mode.js";
import { inboxPaths } from "../lib/transports/maildir.js";
import { DirectMaildirBackend, type FleetBackend } from "./backend.js";
import type { FleetConfig } from "./config.js";
import { FleetStateStore, type FleetState, type Registration, type SendReceipt, type BroadcastSnapshot } from "./state-store.js";

export class FleetError extends Error {
	constructor(
		readonly code: string,
		readonly retryable = false,
	) {
		super(code);
	}
}

function registrationKey(principal: string, agentId: string, idempotencyKey: string): string {
	return JSON.stringify([principal, agentId, idempotencyKey]);
}

function requireExternalOwner(agents: AgentRecord[], id: string, config: FleetConfig): AgentRecord {
	const matches = agents.filter((agent) => agent.id === id && agent.kind === "external");
	const [owner] = matches;
	if (!owner || matches.length !== 1) throw new FleetError("FORBIDDEN");
	if (config.boundExternalId) {
		const path = externalMailboxPath(id, config.mailboxRoot);
		if (agents.some((agent) => agent.id !== id && agent.kind === "external" && agent.mailboxPath === path)) {
			throw new FleetError("FORBIDDEN");
		}
		try {
			if (owner.mailboxPath === path && Object.values(inboxPaths(id, path))
				.every((dir) => auditPrivateDirectory(dir).ok && realpathSync(dir) === dir)) return owner;
		} catch { /* a missing or changed inbox is not an operator binding */ }
		throw new FleetError("FORBIDDEN");
	}
	return owner;
}

/**
 * True only when two fingerprints differ solely in the correlation slot and the
 * difference is legacy empty string vs absent (null). Used on replay only.
 */
function legacyEmptyCorrelation(prior: string, current: string): boolean {
	let a: unknown;
	let b: unknown;
	try {
		a = JSON.parse(prior);
		b = JSON.parse(current);
	} catch {
		return false;
	}
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	const priorParts: unknown[] = a;
	const currentParts: unknown[] = b;
	if (priorParts.length < 3) return false;
	return priorParts.every((part, index) => {
		const other = currentParts[index];
		if (index === 2) {
			return (part === "" && other === null) || (part === null && other === "");
		}
		return part === other;
	});
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return { text, truncated: false };
	let end = maxBytes;
	// If the cut lands inside a code point, omit that entire character.
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

/** Authorization, ownership and durable protocol semantics independent of MCP transports. */
export class FleetGateway {
	private readonly backend: FleetBackend;
	private readonly state: FleetStateStore;

	constructor(
		private readonly config: FleetConfig,
		dependencies: { backend?: FleetBackend; state?: FleetStateStore } = {},
	) {
		this.backend = dependencies.backend ?? new DirectMaildirBackend(config);
		this.state = dependencies.state ?? new FleetStateStore(config.stateDir);
	}

	/** Called only with an operator-authenticated identity, never a tool argument. */
	forPrincipal(principal: string): FleetGateway {
		if (this.config.boundExternalId && principal !== this.config.principal) throw new FleetError("FORBIDDEN");
		return new FleetGateway({ ...this.config, principal }, { backend: this.backend, state: this.state });
	}

	async init(): Promise<void> {
		try {
			await this.state.init();
		} catch {
			throw new FleetError("INTERNAL");
		}
		if (this.config.boundExternalId) await this.ownAgent();
	}

	private checkWorkspace(alias: string): void {
		if (alias !== this.config.workspaceAlias) throw new FleetError("FORBIDDEN");
	}

	private ownerId(registrations: ReadonlyMap<string, Registration>): string {
		const existing = registrations.get(this.config.principal)?.agentId;
		const bound = this.config.boundExternalId;
		if (bound) {
			if (existing && existing !== bound) throw new FleetError("CONFLICT");
			return bound;
		}
		if (!existing) throw new FleetError("UNAUTHENTICATED");
		return existing;
	}

	private async backendAgents(): Promise<AgentRecord[]> {
		try {
			return await this.backend.agents();
		} catch {
			throw new FleetError("BACKEND_UNAVAILABLE", true);
		}
	}

	private async ownAgent(): Promise<AgentRecord> {
		const id = await this.state.read((state) => this.ownerId(state.registrations));
		return requireExternalOwner(await this.backendAgents(), id, this.config);
	}

	async register(workspace: string, displayName: string): Promise<{ agent_id: string }> {
		this.checkWorkspace(workspace);
		if (this.config.boundExternalId) throw new FleetError("FORBIDDEN");
		return this.state.update(async (state) => {
			const existing = state.registrations.get(this.config.principal);
			if (existing) {
				if (!(await this.backendAgents()).some((agent) => agent.id === existing.agentId && agent.kind === "external")) throw new FleetError("BACKEND_UNAVAILABLE", true);
				if (existing.displayName && existing.displayName !== displayName) throw new FleetError("CONFLICT");
				if (!existing.displayName) state.registrations.set(this.config.principal, { ...existing, displayName });
				return { agent_id: existing.agentId };
			}
			let record: AgentRecord;
			try {
				record = await this.backend.register(displayName);
			} catch (error) {
				if (error instanceof Error && error.message.includes("already registered")) {
					throw new FleetError("CONFLICT");
				}
				throw new FleetError("BACKEND_UNAVAILABLE", true);
			}
			state.registrations.set(this.config.principal, { agentId: record.id, displayName });
			state.unregistered.delete(this.config.principal);
			return { agent_id: record.id };
		});
	}

	async agents(workspace: string): Promise<unknown[]> {
		this.checkWorkspace(workspace);
		const id = this.config.boundExternalId && await this.state.read((state) => this.ownerId(state.registrations));
		const agents = await this.backendAgents();
		if (id) requireExternalOwner(agents, id, this.config);
		return agents.map((agent) => ({
			agent_id: agent.id,
			name: agent.name,
			kind: agent.kind,
			status: agent.status,
			observed_at: Date.now(),
			liveness_confidence: "registry-observed",
		}));
	}

	async send(
		workspace: string,
		recipientId: string,
		text: string,
		idempotencyKey: string,
		metaOrCorrelation?: MessageMetadata | string,
		type?: MessageType,
		inReplyTo?: string,
	): Promise<SendReceipt> {
		this.checkWorkspace(workspace);
		if (Buffer.byteLength(text, "utf8") > this.config.limits.maxTextBytes) {
			throw new FleetError("INVALID_ARGUMENT");
		}
		if (!idempotencyKey || idempotencyKey.length > 256) throw new FleetError("INVALID_ARGUMENT");

		return this.state.update(async (state, checkpoint) => {
			const ownerId = this.ownerId(state.registrations);
			const key = registrationKey(this.config.principal, ownerId, idempotencyKey);
			const meta = typeof metaOrCorrelation === "string" || metaOrCorrelation === undefined
				? normalizeMessageMetadata({ correlationId: metaOrCorrelation, type, inReplyTo })
				: normalizeMessageMetadata(metaOrCorrelation);
			// Legacy fingerprints are [recipient, text, correlation]. Append metadata
			// only when it is semantically non-default, so an explicit type "message"
			// matches an omitted type and pre-upgrade receipts keep matching.
			const metaFingerprint = [meta.type ?? null, meta.inReplyTo ?? null];
			const defaultMeta = (meta.type === undefined || meta.type === "message") && meta.inReplyTo === undefined;
			// Fingerprint the raw caller-supplied correlation, not the trimmed stored
			// value: receipts written by the previous release used the raw string, so
			// trimming here would turn a pre-upgrade replay into a spurious CONFLICT.
			const rawCorrelation = typeof metaOrCorrelation === "string"
				? metaOrCorrelation
				: metaOrCorrelation?.correlationId;
			// Raw when it carries content (so a padded pre-upgrade receipt replays),
			// null when blank (blank and absent stay the same request).
			const fingerprintCorrelation =
				typeof rawCorrelation === "string" && rawCorrelation.trim().length > 0
					? rawCorrelation
					: null;
			const fingerprint = JSON.stringify([
				recipientId,
				text,
				fingerprintCorrelation,
				...(defaultMeta ? [] : metaFingerprint),
			]);
			const prior = state.idempotency.get(key);
			if (prior) {
				// Replay only: a receipt written by the previous release could store
				// [r, t, ""] for an absent correlation (its schema allowed ""). An
				// empty correlation and an absent one are the same request, so accept
				// that legacy shape without weakening any other mismatch.
				if (prior.fingerprint !== fingerprint && !legacyEmptyCorrelation(prior.fingerprint, fingerprint)) {
					throw new FleetError("CONFLICT");
				}
				requireExternalOwner(await this.backendAgents(), ownerId, this.config);
				return prior.receipt;
			}

			const receipt = await this.deliver(state.pendingDeliveries, checkpoint, { key, fingerprint, ownerId, recipientId, text, meta });
			state.idempotency.set(key, { fingerprint, receipt });
			return receipt;
		});
	}

	private async deliver(
		pending: FleetState["pendingDeliveries"],
		checkpoint: () => Promise<void>,
		{ key, fingerprint, ownerId, recipientId, text, meta = {} }: {
			key: string; fingerprint: string; ownerId: string; recipientId: string; text: string; meta?: MessageMetadata;
		},
	): Promise<SendReceipt> {
		const intent = pending.get(key);
		if (intent && intent.fingerprint !== fingerprint) throw new FleetError("CONFLICT");
		const agents = await this.backendAgents();
		const owner = requireExternalOwner(agents, ownerId, this.config);
		const recipient = agents.find((agent) => agent.id === recipientId);
		const reference = intent?.reference ?? `${Date.now()}-${randomUUID()}.json`;
		if (intent) {
			// Absence is not proof of no send: a reader may already have pruned it.
			if (!recipient || !this.backend.findDelivery(recipient, reference)) throw new FleetError("DELIVERY_UNCERTAIN");
		} else {
			if (!recipient) throw new FleetError("NOT_FOUND");
			pending.set(key, { fingerprint, reference });
			try { await checkpoint(); }
			catch (error) { pending.delete(key); throw error; }
			let delivery: { accepted: boolean; reference?: string };
			try { delivery = await this.backend.send(owner, recipient, text, meta, reference); }
			catch { throw new FleetError("DELIVERY_UNCERTAIN"); }
			if (!delivery.accepted) {
				pending.delete(key);
				await checkpoint();
				throw new FleetError("BACKEND_UNAVAILABLE", true);
			}
			if (delivery.reference !== reference) throw new FleetError("DELIVERY_UNCERTAIN");
		}
		pending.delete(key);
		return { message_id: reference, accepted_at: Date.now(), state: "accepted", ...(meta.correlationId ? { correlation_id: meta.correlationId } : {}) };
	}

	async broadcast(workspace: string, text: string, idempotencyKey: string, filter?: string) {
		this.checkWorkspace(workspace);
		if (!idempotencyKey || idempotencyKey.length > 256 || Buffer.byteLength(text, "utf8") > this.config.limits.maxTextBytes) throw new FleetError("INVALID_ARGUMENT");
		const fingerprint = JSON.stringify([text, filter ?? null]);
		const initial = await this.state.update(async (state) => {
			const ownerId = this.ownerId(state.registrations);
			const key = registrationKey(this.config.principal, ownerId, idempotencyKey);
			let snapshot = state.broadcasts.get(key);
			if (snapshot && snapshot.fingerprint !== fingerprint) throw new FleetError("CONFLICT");
			const agents = await this.backendAgents();
			requireExternalOwner(agents, ownerId, this.config);
			if (!snapshot) {
				const targets = [...new Set(agents.filter((agent) => agent.id !== ownerId && (!filter || agent.name.toLowerCase().includes(filter.toLowerCase()))).map((agent) => agent.id))].sort();
				if (targets.length > 100) throw new FleetError("INVALID_ARGUMENT");
				snapshot = { fingerprint, targets, results: [] };
				state.broadcasts.set(key, snapshot);
			}
			return { key, ownerId, snapshot };
		});
		let snapshot = initial.snapshot;
		for (const recipientId of snapshot.targets) {
			snapshot = await this.state.update(async (state, checkpoint) => {
				if (this.ownerId(state.registrations) !== initial.ownerId) throw new FleetError("UNAUTHENTICATED");
				const current = state.broadcasts.get(initial.key);
				if (!current) throw new FleetError("INTERNAL");
				if (current.results.some((result) => result.recipient_id === recipientId && result.receipt)) return current;
				let result: BroadcastSnapshot["results"][number];
				try {
					const key = JSON.stringify([initial.key, recipientId]);
					const receipt = await this.deliver(state.pendingDeliveries, checkpoint, { key, fingerprint, ownerId: initial.ownerId, recipientId, text });
					result = { recipient_id: recipientId, receipt };
				}
				catch (error) {
					const failure = error instanceof FleetError ? error : new FleetError("INTERNAL");
					result = { recipient_id: recipientId, error: { code: failure.code, retryable: failure.retryable } };
				}
				const updated = { ...current, results: [...current.results.filter((entry) => entry.recipient_id !== recipientId), result] };
				state.broadcasts.set(initial.key, updated);
				return updated;
			});
		}
		const results = snapshot.targets.map((id) => snapshot.results.find((result) => result.recipient_id === id));
		return { state: results.every((result) => result?.receipt) ? "complete" : "partial", targets: snapshot.targets, results };
	}

	async inbox(workspace: string): Promise<unknown[]> {
		this.checkWorkspace(workspace);
		const owner = await this.ownAgent();
		return this.backend
			.inbox(owner, this.config.limits.pageSize)
			.map((message) => {
				const bounded = truncateUtf8(message.text, this.config.limits.maxTextBytes);
				return {
					message_id: message.id,
					sender_id: message.senderId ?? (/^ext-[A-Za-z0-9._-]+$/.test(message.from) ? message.from : null),
					sender_label: message.from,
					type: message.type ?? "message",
					in_reply_to: message.inReplyTo ?? null,
					correlation_id: message.correlationId ?? null,
					text: bounded.text,
					truncated: bounded.truncated,
					timestamp: message.ts,
					provenance: "maildir",
					authentication_confidence: "unknown",
				};
			});
	}

	async ack(workspace: string, messageIds: string[]): Promise<Array<{ message_id: string; acknowledged: boolean }>> {
		this.checkWorkspace(workspace);
		if (messageIds.length > this.config.limits.maxAckIds) throw new FleetError("INVALID_ARGUMENT");
		if (messageIds.some((id) => !/^[A-Za-z0-9._-]+\.json$/.test(id))) throw new FleetError("INVALID_ARGUMENT");

		return this.state.update(async (state) => {
			const ownerId = this.ownerId(state.registrations);
			const owner = requireExternalOwner(await this.backendAgents(), ownerId, this.config);
			const ownerKey = JSON.stringify([this.config.principal, ownerId]);
			const acknowledged = state.acknowledged.get(ownerKey) ?? new Set<string>();
			const results = messageIds.map((messageId) => {
				if (acknowledged.has(messageId)) return { message_id: messageId, acknowledged: true };
				// Targeted check: does this exact message exist in the pending inbox,
				// without parsing the whole mailbox?
				if (!this.backend.hasPending(owner, messageId)) return { message_id: messageId, acknowledged: false };
				try { this.backend.ack(owner, messageId); }
				catch { throw new FleetError("BACKEND_UNAVAILABLE", true); }
				acknowledged.add(messageId);
				return { message_id: messageId, acknowledged: true };
			});
			state.acknowledged.set(ownerKey, acknowledged);
			return results;
		});
	}

	async unregister(workspace: string, agentId: string): Promise<void> {
		this.checkWorkspace(workspace);
		if (this.config.boundExternalId) throw new FleetError("FORBIDDEN");
		await this.state.update(async (state) => {
			const existing = state.registrations.get(this.config.principal);
			if (!existing) {
				if (state.unregistered.get(this.config.principal) === agentId) return;
				throw new FleetError("FORBIDDEN");
			}
			if (existing.agentId !== agentId) throw new FleetError("FORBIDDEN");
			try {
				await this.backend.unregister(agentId);
			} catch {
				throw new FleetError("BACKEND_UNAVAILABLE", true);
			}
			state.registrations.delete(this.config.principal);
			state.unregistered.set(this.config.principal, agentId);
		});
	}

	async status(workspace: string): Promise<unknown> {
		this.checkWorkspace(workspace);
		const owner = await this.ownAgent();
		return {
			backend: "maildir",
			connected: true,
			// An unusable native grant denies native access but keeps the external
			// mailbox service reporting healthy, so operators see the cause here.
			native: await this.backend.nativeAvailability(),
			own_identity: owner.id,
			pending: this.backend.pending(owner),
			observed_at: Date.now(),
		};
	}

	async ready(): Promise<boolean> {
		try {
			if (this.config.boundExternalId) await this.ownAgent();
			else await this.backend.agents();
			return true;
		} catch {
			return false;
		}
	}
}
