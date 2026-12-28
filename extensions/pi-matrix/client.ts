/** Matrix bridge client: room/sender policy, invite handling, dedup, mentions, and attachments. */

import { verifyBoundRoom } from "./private-binding.js";
import type { InboundAttachment } from "../../lib/message-transport.js";
import type { MatrixClientAdapter, MatrixInboundEvent, MatrixMembershipEvent } from "./adapter.js";
import { createAttachmentDownloadResources, extractMatrixAttachment, isMatrixMediaMsgtype } from "./attachments.js";
import { markdownToMatrixContent } from "./markdown.js";
import { addressesOwnUserIds, mentionedUserIds, mentionsAgent } from "./mention.js";
import { sendMatrixAttachment } from "./outbound.js";
import { type AttachmentDownloadResources, BoundedRecentSet } from "./resource-bounds.js";
import type { MatrixConfig } from "./types.js";

const TEXT_MSGTYPES = new Set(["m.text", "m.notice", "m.emote"]);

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
	return Boolean(sender && sender !== config.userId && (config.allowAnySender || config.trustedSenders.includes(sender)));
}

const configuredRooms = (config: MatrixConfig): string[] =>
	[config.roomId, config.sharedRoomId].filter((r): r is string => Boolean(r));

export function isConfiguredRoom(config: MatrixConfig, roomId: string): boolean {
	const rooms = configuredRooms(config);
	return rooms.length === 0 || rooms.includes(roomId);
}

export const shouldJoinMatrixInvite = (config: MatrixConfig, roomId: string, sender?: string): boolean =>
	isTrustedMatrixSender(config, sender) && isConfiguredRoom(config, roomId);

export class MatrixBridgeClient {
	private readonly config: MatrixConfig;
	private readonly adapter: MatrixClientAdapter;
	private readonly seenEventIds = new BoundedRecentSet(10_000);
	private readonly downloadResources: AttachmentDownloadResources;
	private connected = false;
	private onInbound?: InboundHandler;
	private notifyFn?: NotifyFn;
	get boundGroup(): boolean { return !!this.config.privateBinding?.sharedMembers; }
	private lastReadEventId?: string;
	private lastReadRoomId: string | null = null;
	private lifecycleController = new AbortController();
	private sendingAttachment = false;

	constructor(config: MatrixConfig, adapter: MatrixClientAdapter) {
		this.config = config;
		this.adapter = adapter;
		this.downloadResources = createAttachmentDownloadResources(config);
	}

	async start(
		onInbound: InboundHandler,
		notify?: NotifyFn,
		onConnectionChange?: (connected: boolean) => void,
	): Promise<void> {
		if (this.lifecycleController.signal.aborted) this.lifecycleController = new AbortController();
		this.onInbound = onInbound;
		this.notifyFn = notify;

		// Keep bound admission and delivery in sync order. A failed check blocks the chain until restart.
		let ordered = Promise.resolve();
		await this.adapter.start(this.config, {
			onMembership: (event) => this.handleMembership(event),
			onMessage: (event) => {
				if (!this.config.privateBinding) return this.handleMessage(event);
				ordered = ordered.then(() => this.handleMessage(event));
				return ordered;
			},
			onLog: (message, level) => this.notifyFn?.(message, level),
			onConnectionChange: (connected) => {
				this.connected = connected;
				onConnectionChange?.(connected);
			},
		});
		this.connected = this.adapter.isConnected();

		if (this.config.privateBinding) return; // Strict bindings must already be joined.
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
		if (this.config.privateBinding || event.membership !== "invite") return;
		const bound = configuredRooms(this.config).length > 0;
		if (bound && !isConfiguredRoom(this.config, event.roomId)) return;

		if (isTrustedMatrixSender(this.config, event.sender)) {
			this.notifyFn?.(`joining invite from ${event.sender} (room ${event.roomId})`, "info");
			await this.adapter.joinRoom(event.roomId).catch(() => {});
			return;
		}
		if (!bound) await this.adapter.leaveRoom(event.roomId).catch(() => {});
	}

	private async handleMessage(event: MatrixInboundEvent): Promise<void> {
		if (event.isHistorical || event.isLocalEcho) return;
		if (!isTrustedMatrixSender(this.config, event.sender) || !isConfiguredRoom(this.config, event.roomId)) return;
		if (this.seenEventIds.has(event.eventId)) return;
		this.seenEventIds.add(event.eventId);

		const msg = await this.buildInboundMessage(event);
		if (msg?.attachments && this.config.privateBinding) await verifyBoundRoom(this.config, event.roomId);
		if (msg) await Promise.resolve(this.onInbound?.(msg)).catch(() => {});
	}

	private async buildInboundMessage(event: MatrixInboundEvent): Promise<InboundMessage | null> {
		if (!isTrustedMatrixSender(this.config, event.sender) || !isConfiguredRoom(this.config, event.roomId)) return null;
		const { content } = event;
		const msgtype = content?.msgtype;
		if (!content || typeof msgtype !== "string") return null;
		const isText = TEXT_MSGTYPES.has(msgtype);
		const isMedia = isMatrixMediaMsgtype(msgtype);
		if (!isText && !isMedia) return null;

		const rawBody = typeof content.body === "string" ? content.body : "";
		if (!rawBody && !isMedia) return null;
		// Quoted reply fallbacks and foreign MXIDs are not logical EO mentions.
		const mentionBody = this.boundGroup ? rawBody.replace(/^[ \t]*>.*$/gm, "").replace(/@[^\s@:]+:[^\s]+/g, "") : rawBody;
		// Shared-room mention gate runs BEFORE any attachment download or cache write.
		if (
			this.config.sharedRoomId === event.roomId
			&& !mentionsAgent(mentionBody, this.config.mentionNames ?? [], { all: this.config.mentionAll !== false })
			&& !addressesOwnUserIds(mentionedUserIds(content), this.config.mentionUserIds ?? [])
		) {
			return null;
		}

		if (this.config.privateBinding) await verifyBoundRoom(this.config, event.roomId);
		const attachment = isMedia
			? await extractMatrixAttachment({
				config: this.config,
				client: this.adapter,
				roomId: event.roomId,
				event: { sender: event.sender, event_id: event.eventId, origin_server_ts: event.timestampMs, content },
				downloadResources: this.downloadResources,
				lifecycleSignal: this.lifecycleController.signal,
			})
			: null;
		const attachments = attachment ? [attachment] : [];
		if (!isText && !attachments.length) return null;

		const body = rawBody || (attachments.length ? `[${msgtype} attachment]` : "");

		return {
			roomId: event.roomId,
			senderMxid: event.sender,
			body,
			eventId: event.eventId,
			timestampMs: event.timestampMs,
			attachments: attachments.length ? attachments : undefined,
		};
	}

	replyRoomId(): string | null {
		return this.config.roomId ?? (this.config.sharedRoomId ? null : this.lastReadRoomId);
	}

	noteInboundConsumed(roomId: string, eventIds?: readonly string[]): void {
		this.lastReadRoomId = roomId;
		this.lastReadEventId = eventIds?.at(-1);
		void this.adapter.flushCursor?.(eventIds);
	}

	async send(text: string, replyTo?: string): Promise<{ eventId: string }> {
		const eventId = this.lastReadEventId;
		this.lastReadEventId = undefined;
		if (replyTo !== undefined && (!replyTo || replyTo !== eventId)) {
			throw new Error("Matrix reply does not match the last read event");
		}
		const roomId = replyTo !== undefined ? this.lastReadRoomId : this.replyRoomId();
		if (!roomId) {
			throw new Error(this.config.sharedRoomId
				? "A private Matrix room is required for unthreaded sends."
				: "Matrix room is not configured yet; send the bot a DM first.");
		}
		if (eventId && roomId === this.lastReadRoomId && isConfiguredRoom(this.config, roomId)) {
			return this.adapter.sendMessage(roomId, markdownToMatrixContent(text, { inReplyTo: eventId }));
		}
		if (replyTo !== undefined) throw new Error("Matrix reply destination refused");
		return this.sendTo(roomId, text);
	}

	/** Private attachments consume, but never follow, the incoming reply target. */
	async sendAttachment(message: string, name: string, signal?: AbortSignal): Promise<{ eventId: string }> {
		this.lastReadEventId = undefined;
		if (this.sendingAttachment || !this.connected) throw new Error("Matrix attachment unavailable");
		const lifetime = this.lifecycleController.signal;
		this.sendingAttachment = true;
		try {
			return await sendMatrixAttachment(this.config, message, name, signal ? AbortSignal.any([signal, lifetime]) : lifetime);
		} finally {
			this.sendingAttachment = false;
		}
	}

	sendTo(roomId: string, text: string): Promise<{ eventId: string }> {
		if (roomId === this.config.sharedRoomId || (this.config.privateBinding && roomId !== this.config.roomId)) throw new Error("Matrix direct sends require the private room");
		return this.adapter.sendMessage(roomId, markdownToMatrixContent(text));
	}

	async stop(): Promise<void> {
		this.lifecycleController.abort(new Error("Matrix client stopped during attachment download."));
		try {
			await this.adapter.stop();
		} finally {
			this.connected = false;
		}
	}

	isConnected(): boolean { return this.connected; }
}
