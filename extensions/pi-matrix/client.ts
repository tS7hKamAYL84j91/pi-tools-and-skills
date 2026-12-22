/**
 * Matrix extension — Matrix bridge client.
 *
 * Orchestrates a MatrixClientAdapter implementation for headless bot use:
 *   - Accepts room invites from trusted senders
 *   - Filters own messages to prevent send/receive loops
 *   - Surfaces text and media m.room.message events to a user-supplied handler
 *
 * The underlying SDK is selected by constructing the desired adapter; this
 * file depends only on the adapter interface.
 */

import type { InboundAttachment } from "../../lib/message-transport.js";
import type {
	MatrixClientAdapter,
	MatrixInboundEvent,
	MatrixMembershipEvent,
} from "./adapter.js";
import { extractMatrixAttachment, isMatrixMediaMsgtype } from "./attachments.js";
import type { MatrixRoomMessageEvent } from "./attachments.js";
import { createAttachmentDownloadResources } from "./attachment-download.js";
import { markdownToMatrixContent } from "./markdown.js";
import { addressesOwnUserIds, mentionedUserIds, mentionsAgent } from "./mention.js";
import { sendMatrixAttachment } from "./outbound.js";
import { BoundedRecentSet } from "./resource-bounds.js";
import type { AttachmentDownloadResources } from "./resource-bounds.js";
import type { MatrixConfig } from "./types.js";

const MAX_SEEN_EVENT_IDS = 10_000;

// ── Public types ────────────────────────────────────────────────

export interface InboundMessage {
	roomId: string;
	senderMxid: string;
	body: string;
	eventId: string;
	timestampMs: number;
	attachments?: InboundAttachment[];
}

type InboundHandler = (msg: InboundMessage) => void | Promise<void>;
type NotifyFn = (msg: string, level: "info" | "warning" | "error") => void;

export function isTrustedMatrixSender(config: MatrixConfig, sender?: string): sender is string {
	if (!sender) return false;
	if (sender === config.userId) return false;
	if (config.allowAnySender) return true;
	return config.trustedSenders.includes(sender);
}

/**
 * Rooms this agent is allowed to receive from.
 *
 * A configured `roomId` is the agent's single delivery room: traffic from any
 * other room is dropped, because several agents may share one Matrix account.
 * Without a configured room (interactive DM bootstrap) any trusted sender room
 * is accepted.
 */
function configuredRooms(config: MatrixConfig): string[] {
	return [config.roomId, config.sharedRoomId].filter(
		(room): room is string => typeof room === "string" && room.length > 0,
	);
}

export function isConfiguredRoom(config: MatrixConfig, roomId: string): boolean {
	const rooms = configuredRooms(config);
	return rooms.length === 0 || rooms.includes(roomId);
}

/** True when this message is in the shared room and mentions this agent. */
function isAddressedToAgent(
	config: MatrixConfig,
	roomId: string,
	body: string,
): boolean {
	if (!config.sharedRoomId || roomId !== config.sharedRoomId) return true;
	return mentionsAgent(body, config.mentionNames ?? [], {
		all: config.mentionAll !== false,
	});
}

export function shouldJoinMatrixInvite(config: MatrixConfig, roomId: string, sender?: string): boolean {
	if (!isTrustedMatrixSender(config, sender)) return false;
	if (config.roomId) return roomId === config.roomId;
	return true;
}

// ── Client wrapper ──────────────────────────────────────────────

export class MatrixBridgeClient {
	private connected = false;
	private onInbound?: InboundHandler;
	private notifyFn?: NotifyFn;
	private readonly seenEventIds = new BoundedRecentSet(MAX_SEEN_EVENT_IDS);
	private readonly downloadResources: AttachmentDownloadResources;
	private lastReadRoomId: string | null = null;
	private lifecycleController = new AbortController();
	private sendingAttachment = false;

	constructor(
		private config: MatrixConfig,
		private adapter: MatrixClientAdapter,
	) {
		this.downloadResources = createAttachmentDownloadResources(config);
	}

	/**
	 * Start the adapter and begin processing inbound events.
	 * Throws if the access token is rejected or the homeserver is unreachable.
	 */
	async start(onInbound: InboundHandler, notify?: NotifyFn): Promise<void> {
		if (this.lifecycleController.signal.aborted) this.lifecycleController = new AbortController();
		this.onInbound = onInbound;
		this.notifyFn = notify;

		await this.adapter.start(this.config, {
			onMembership: (event) => this.handleMembership(event),
			onMessage: (event) => this.handleMessage(event),
			onLog: (message, level) => this.notifyFn?.(message, level),
			onConnectionChange: (connected) => {
				this.connected = connected;
			},
		});
		this.connected = this.adapter.isConnected();

		// Ensure we've joined every configured room. Surface a failure: an agent
		// bound to a room it has not joined receives nothing there.
		for (const roomId of configuredRooms(this.config)) {
			try {
				await this.adapter.joinRoom(roomId);
			} catch (err) {
				this.notifyFn?.(
					`not joined to configured room ${roomId}: ${err instanceof Error ? err.message : String(err)}`,
					"warning",
				);
			}
		}
	}

	private async handleMembership(event: MatrixMembershipEvent): Promise<void> {
		if (event.membership !== "invite") return;
		const roomId = event.roomId;
		const sender = event.sender;
		const bound = configuredRooms(this.config).length > 0;

		// One Matrix account can back several room-bound agents, and this client's
		// leave/join are ACCOUNT-GLOBAL. A foreign invite belongs to another
		// agent's conversation: ignore it entirely — never join it, and never
		// leave/decline it, which would withdraw the invite or kick the owning
		// agent out of the room it is accepting.
		if (bound && !isConfiguredRoom(this.config, roomId)) return;

		if (isTrustedMatrixSender(this.config, sender)) {
			this.notifyFn?.(`joining invite from ${sender ?? "unknown sender"} (room ${roomId})`, "info");
			try {
				await this.adapter.joinRoom(roomId);
			} catch {
				/* non-fatal — the invite can be accepted later */
			}
			return;
		}
		// Only the unbound bootstrap client declines untrusted invites. Bound
		// clients must not disturb the shared account's membership.
		if (bound) return;
		try {
			await this.adapter.leaveRoom(roomId);
		} catch {
			/* non-fatal */
		}
	}

	private async handleMessage(event: MatrixInboundEvent): Promise<void> {
		if (event.isHistorical || event.isLocalEcho) return;
		if (this.seenEventIds.has(event.eventId)) return;
		this.seenEventIds.add(event.eventId);

		const msg = await this.buildInboundMessage(event);
		if (!msg) return;
		try {
			await this.onInbound?.(msg);
		} catch {
			/* non-fatal */
		}
	}

	private async buildInboundMessage(event: MatrixInboundEvent): Promise<InboundMessage | null> {
		const sender = event.sender;
		if (!isTrustedMatrixSender(this.config, sender)) return null;
		// Delivery is bound to the configured rooms; other traffic on the shared
		// account belongs to another agent's conversation.
		if (!isConfiguredRoom(this.config, event.roomId)) return null;

		const content = event.content;
		const msgtype = content?.msgtype;
		if (!content || typeof msgtype !== "string") return null;

		const isTextLike = msgtype === "m.text" || msgtype === "m.notice" || msgtype === "m.emote";
		const rawEvent: MatrixRoomMessageEvent = {
			sender,
			event_id: event.eventId,
			origin_server_ts: event.timestampMs,
			content,
		};
		const attachments = isMatrixMediaMsgtype(msgtype)
			? [await extractMatrixAttachment({
					config: this.config,
					client: this.adapter,
					roomId: event.roomId,
					event: rawEvent,
					downloadResources: this.downloadResources,
					lifecycleSignal: this.lifecycleController.signal,
				})]
					.filter((attachment): attachment is InboundAttachment => attachment !== null)
			: [];
		if (!isTextLike && attachments.length === 0) return null;

		const body = typeof content.body === "string" && content.body.length > 0
			? content.body
			: attachments.length > 0
				? `[${msgtype} attachment]`
				: "";
		if (!body && attachments.length === 0) return null;

		// The shared room is mention-gated: an unmentioned message is dropped BEFORE
		// it reaches the transport, so it cannot notify, queue or wake this agent.
		// Native pills address only this lead's explicitly configured own identity.
		if (
			!isAddressedToAgent(this.config, event.roomId, body) &&
			!addressesOwnUserIds(mentionedUserIds(event.content), this.config.mentionUserIds ?? [])
		) {
			return null;
		}

		return {
			roomId: event.roomId,
			senderMxid: sender,
			body,
			eventId: event.eventId,
			timestampMs: event.timestampMs,
			attachments: attachments.length > 0 ? attachments : undefined,
		};
	}

	/** Send a text message correlated to a specific inbound event. */
	async reply(text: string, roomId: string, inReplyTo: string): Promise<{ eventId: string }> {
		return this.adapter.sendMessage(roomId, markdownToMatrixContent(text, { inReplyTo }));
	}

	/** Unthreaded sends prefer the configured private room. */
	replyRoomId(): string | null {
		return this.config.roomId ?? (this.config.sharedRoomId ? null : this.lastReadRoomId);
	}

	/**
	 * The unread buffer was consumed (message_read). Let the adapter advance the
	 * durable sync cursor it was holding back while messages were only in memory.
	 */
	noteInboundConsumed(roomId: string, eventIds?: readonly string[]): void {
		this.lastReadRoomId = roomId;
		void this.adapter.flushCursor?.(eventIds);
	}

	/** Send a text message to the configured/bound room. */
	async send(text: string): Promise<{ eventId: string }> {
		const roomId = this.replyRoomId();
		if (!roomId) {
			throw new Error(this.config.sharedRoomId
				? "A private Matrix room is required for unthreaded sends."
				: "Matrix room is not configured yet; send the bot a DM first.");
		}
		return this.sendTo(roomId, text);
	}

	/** Direct private-room attachment; never operates on the incoming reply cursor. */
	async sendAttachment(message: string, name: string, signal?: AbortSignal): Promise<{ eventId: string }> {
		if (this.sendingAttachment || !this.connected) throw new Error("Matrix attachment unavailable");
		const lifetime = this.lifecycleController.signal;
		this.sendingAttachment = true;
		try {
			return await sendMatrixAttachment(this.config, message, name, signal ? AbortSignal.any([signal, lifetime]) : lifetime);
		} finally { this.sendingAttachment = false; }
	}

	/** Send a text message to an explicit Matrix room. */
	async sendTo(roomId: string, text: string): Promise<{ eventId: string }> {
		return this.adapter.sendMessage(roomId, markdownToMatrixContent(text));
	}

	async stop(): Promise<void> {
		this.lifecycleController.abort(new Error("Matrix client stopped during attachment download."));
		await this.adapter.stop();
		this.connected = false;
	}

	isConnected(): boolean {
		return this.connected;
	}
}
