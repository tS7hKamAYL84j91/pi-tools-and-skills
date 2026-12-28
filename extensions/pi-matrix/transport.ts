/** MatrixTransport — bounded, rate-limited in-memory MessageTransport backed by MatrixBridgeClient. */

import type { AgentRecord } from "../../lib/agent-registry.js";
import type { DeliveryResult, InboundMessage, MessageTransport } from "../../lib/message-transport.js";
import { mxidLocalpart } from "./bridge.js";
import type { MatrixBridgeClient, InboundMessage as MatrixInboundMessage } from "./client.js";
import { DEFAULT_INGRESS, type MatrixIngressConfig } from "./types.js";

interface IngressCounters {
	accepted: number;
	droppedGlobal: number;
	droppedSender: number;
	overflowed: number;
	totalDropped: number;
}

export class MatrixTransport implements MessageTransport {
	readonly skipDuringShutdown = true;
	private readonly client: MatrixBridgeClient;
	private readonly channelLabel: string;
	private readonly policy: Required<MatrixIngressConfig>;
	private readonly onDiagnostic?: (message: string) => void;
	private readonly onDrain?: () => void;
	private readonly buffer: Array<{ roomId: string; message: InboundMessage }> = [];
	// null: overlapping room reads leave no safe implicit reply destination.
	private pendingReplyTo?: { roomId: string; eventId: string } | null;
	private accepted = 0;
	private droppedGlobal = 0;
	private droppedSender = 0;
	private overflowed = 0;
	private globalWindow: number[] = [];
	private senderWindows = new Map<string, number[]>();
	private pendingDiagnostic: string | null = null;

	constructor(
		client: MatrixBridgeClient,
		channelLabel = "matrix",
		ingress: MatrixIngressConfig = {},
		onDiagnostic?: (message: string) => void,
		onDrain?: () => void,
	) {
		this.client = client;
		this.channelLabel = channelLabel;
		this.policy = {
			maxBuffer: ingress.maxBuffer ?? DEFAULT_INGRESS.maxBuffer,
			globalBurstLimit: ingress.globalBurstLimit ?? DEFAULT_INGRESS.globalBurstLimit,
			perSenderBurstLimit: ingress.perSenderBurstLimit ?? DEFAULT_INGRESS.perSenderBurstLimit,
			rateWindowMs: ingress.rateWindowMs ?? DEFAULT_INGRESS.rateWindowMs,
			overflowPolicy: ingress.overflowPolicy ?? DEFAULT_INGRESS.overflowPolicy,
		};
		this.onDiagnostic = onDiagnostic;
		this.onDrain = onDrain;
	}

	pushInbound(msg: MatrixInboundMessage): void {
		const cutoff = msg.timestampMs - this.policy.rateWindowMs;
		this.globalWindow = this.globalWindow.filter((ts) => ts > cutoff);
		for (const [k, win] of this.senderWindows) {
			const kept = win.filter((ts) => ts > cutoff);
			if (kept.length) this.senderWindows.set(k, kept); else this.senderWindows.delete(k);
		}
		if (this.globalWindow.length >= this.policy.globalBurstLimit) {
			this.droppedGlobal++;
			this.recordDrop("global rate limit exceeded");
			return;
		}
		const win = this.senderWindows.get(msg.senderMxid) ?? [];
		if (win.length >= this.policy.perSenderBurstLimit) {
			this.droppedSender++;
			this.recordDrop("per-sender rate limit exceeded");
			return;
		}
		this.globalWindow.push(msg.timestampMs);
		win.push(msg.timestampMs);
		this.senderWindows.set(msg.senderMxid, win);
		this.accepted++;

		if (this.buffer.length >= this.policy.maxBuffer) {
			this.overflowed++;
			this.recordDrop(`buffer overflow (${this.policy.overflowPolicy})`);
			if (this.policy.overflowPolicy === "drop-newest") return;
			this.buffer.shift();
		}
		this.buffer.push({
			roomId: msg.roomId,
			message: {
				id: msg.eventId,
				from: `${this.channelLabel}:${mxidLocalpart(msg.senderMxid)}`
					+ (this.client.boundGroup ? (msg.roomId === this.client.replyRoomId() ? " (matrix-private)" : " (matrix-group)") : ""),
				text: msg.body,
				ts: msg.timestampMs,
				attachments: msg.attachments,
			},
		});
	}

	async send(_peer: AgentRecord, _from: string, message: string): Promise<DeliveryResult> {
		try {
			const replyTo = this.pendingReplyTo;
			this.pendingReplyTo = undefined;
			if (replyTo === null) throw new Error("Matrix reply refused: multiple rooms read. Request a fresh mention; do not retry.");
			const { eventId } = replyTo
				? await this.client.reply(message, replyTo.roomId, replyTo.eventId)
				: await this.client.send(message);
			return { accepted: true, immediate: true, reference: eventId };
		} catch (err) {
			return { accepted: false, immediate: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	async sendAttachment(message: string, name: string, signal?: AbortSignal): Promise<DeliveryResult> {
		try {
			const { eventId } = await this.client.sendAttachment(message, name, signal);
			return { accepted: true, immediate: true, reference: eventId };
		} catch {
			return { accepted: false, immediate: false, error: "Matrix attachment not confirmed. Check the private outbox and Matrix room; do not retry blindly." };
		}
	}

	receive(_agentId: string): InboundMessage[] {
		if (this.pendingDiagnostic) {
			const diag = this.pendingDiagnostic;
			this.pendingDiagnostic = null;
			this.onDiagnostic?.(diag);
		}
		// Never make a private message part of a batch whose reply could go to the group.
		const boundary = this.client.boundGroup ? this.buffer.findIndex(item => item.roomId !== this.buffer[0]?.roomId) : -1;
		const buffered = this.buffer.splice(0, boundary < 0 ? this.buffer.length : boundary);
		const latest = buffered.at(-1);
		if (latest) {
			this.pendingReplyTo = this.client.boundGroup && this.pendingReplyTo !== undefined && this.pendingReplyTo?.roomId !== latest.roomId
				? null : { roomId: latest.roomId, eventId: latest.message.id };
			this.client.noteInboundConsumed?.(latest.roomId, buffered.map(({ message }) => message.id));
			this.onDrain?.();
		}
		return buffered.map(({ message }) => message);
	}

	ack(_agentId: string, _messageId: string): void {}
	prune(_agentId: string): void {}
	init(_agentId: string): void {}
	pendingCount(_agentId: string): number { return this.buffer.length; }
	cleanup(_agentId: string): void {}

	limiterCounters(): IngressCounters {
		return {
			accepted: this.accepted,
			droppedGlobal: this.droppedGlobal,
			droppedSender: this.droppedSender,
			overflowed: this.overflowed,
			totalDropped: this.droppedGlobal + this.droppedSender + this.overflowed,
		};
	}

	private recordDrop(reason: string): void {
		const c = this.limiterCounters();
		const msg = `matrix ingress: dropped 1 message (${reason}); accepted ${c.accepted}, total dropped ${c.totalDropped}`;
		if (this.pendingDiagnostic === null) this.onDiagnostic?.(msg);
		this.pendingDiagnostic = msg;
	}
}
