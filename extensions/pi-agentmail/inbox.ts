import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { AgentRecord } from "../../lib/agent-registry.js";
import type {
	DeliveryResult,
	InboundMessage,
	MessageTransport,
} from "../../lib/message-transport.js";
import { redactSecrets } from "../../lib/secret-redaction.js";

const API = "https://api.agentmail.to/v0/inboxes/";
const WINDOW = 20;
const MAX_PENDING = 5;
const MAX_JSON_BYTES = 512 * 1024;
const MAX_OUTBOUND_BYTES = 12_000;
const EXCLUDED = ["spam", "blocked", "unauthenticated", "trash"];
const ADDRESS = /^[a-z0-9_+.%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

interface Config {
	inboxId: string;
	allowedSender: string;
	allowSend: boolean;
}

interface RemoteMessage {
	id: string;
	threadId?: string;
}

function validId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[!-~]{1,512}$/.test(value) &&
		value !== "." &&
		value !== ".."
	);
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function parseConfig(value: unknown): Config | undefined {
	const config = object(value);
	if (
		!config ||
		config.apiKeyEnv !== "AGENTMAIL_API_KEY" ||
		Object.keys(config).some(
			(key) =>
				!["apiKeyEnv", "inboxId", "allowedSender", "allowSend"].includes(key),
		) ||
		(config.allowSend !== undefined && typeof config.allowSend !== "boolean")
	)
		return;
	const { inboxId, allowedSender } = config;
	if (
		typeof inboxId !== "string" ||
		inboxId.length > 254 ||
		!ADDRESS.test(inboxId) ||
		typeof allowedSender !== "string" ||
		allowedSender.length > 254 ||
		!ADDRESS.test(allowedSender)
	)
		return;
	return {
		inboxId,
		allowedSender: allowedSender.toLowerCase(),
		allowSend: config.allowSend === true,
	};
}

function accepted(
	row: Record<string, unknown> | undefined,
	config: Config,
): boolean {
	if (
		row?.inbox_id !== config.inboxId ||
		typeof row?.from !== "string" ||
		row.from.length > 512
	)
		return false;
	const from = row.from.trim();
	const address = /^(?:[^<>\r\n]*<([^<>\s]+)>)$/.exec(from)?.[1] ?? from;
	const labels: unknown = row.labels;
	return (
		address.toLowerCase() === config.allowedSender &&
		Array.isArray(labels) &&
		labels.includes("received") &&
		labels.includes("unread") &&
		!EXCLUDED.some((label) => labels.includes(label))
	);
}

class InboxError extends Error {}

async function boundedJson(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) throw new InboxError("Empty response from AgentMail");
	const decoder = new TextDecoder();
	let size = 0;
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return JSON.parse(text + decoder.decode()) as unknown;
			size += value.byteLength;
			if (size > MAX_JSON_BYTES)
				throw new InboxError(
					"AgentMail response too large; inspect the inbox directly",
				);
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export class AgentMailInbox implements MessageTransport {
	readonly skipDuringShutdown = true;
	private pending: InboundMessage[] = [];
	private remoteMessages = new Map<string, RemoteMessage>();
	private replyTo?: RemoteMessage;
	private sending = false;
	private seen = new Set<string>();
	private lastAttemptedId?: string;
	private endpoint: string;

	constructor(
		private config: Config,
		private key: string,
		private shutdown: AbortSignal,
	) {
		this.endpoint = `${API}${encodeURIComponent(config.inboxId)}/messages`;
	}

	private async request(
		url: string,
		mutation?: { method: "PATCH" | "POST"; body: object },
	) {
		const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(8_000)]);
		const response = await fetch(url, {
			method: mutation?.method ?? "GET",
			redirect: "error",
			signal,
			body: mutation && JSON.stringify(mutation.body),
			headers: {
				authorization: `Bearer ${this.key}`,
				accept: "application/json",
				...(mutation ? { "content-type": "application/json" } : {}),
			},
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			throw new InboxError(`AgentMail HTTP ${response.status}`);
		}
		return object(await boundedJson(response));
	}

	private clean(value: unknown, limit: number): string {
		if (typeof value !== "string") return "";
		const text = redactSecrets(
			stripVTControlCharacters(value).replaceAll(this.key, "[redacted]"),
		)
			.replace(/<\/?external-messages>/gi, "[external-messages]")
			.trim();
		return text.length > limit ? `${text.slice(0, limit)}\n[truncated]` : text;
	}

	async poll(): Promise<string> {
		if (this.pending.length >= MAX_PENDING)
			return "Inbox buffer full; use message_read";
		try {
			const query = new URLSearchParams({
				limit: String(WINDOW),
				labels: "received",
				from: this.config.allowedSender,
			});
			query.append("labels", "unread");
			const list = await this.request(`${this.endpoint}?${query}`);
			const rows: unknown = list?.messages;
			if (!Array.isArray(rows) || rows.length > WINDOW)
				throw new InboxError("Unexpected AgentMail message list");
			const oldestFirst = rows.map(object).reverse();
			// Resume after the last attempt, even if it failed, so unreadable mail
			// cannot consume every fetch slot on every poll.
			const start =
				this.lastAttemptedId === undefined
					? 0
					: oldestFirst.findIndex(
							(row) => row?.message_id === this.lastAttemptedId,
						) + 1;
			let fetched = 0;
			let problem: string | undefined;
			for (const row of [
				...oldestFirst.slice(start),
				...oldestFirst.slice(0, start),
			]) {
				if (
					this.shutdown.aborted ||
					fetched >= MAX_PENDING ||
					this.pending.length >= MAX_PENDING
				)
					break;
				const id = row?.message_id;
				if (!accepted(row, this.config) || !validId(id) || this.seen.has(id))
					continue;
				fetched++;
				this.lastAttemptedId = id;
				try {
					const detail = await this.request(
						`${this.endpoint}/${encodeURIComponent(id)}`,
					);
					if (this.shutdown.aborted) break;
					if (!accepted(detail, this.config) || detail?.message_id !== id) {
						problem = "Message changed or did not pass the sender filter";
						continue;
					}
					const ts =
						typeof detail.timestamp === "string"
							? Date.parse(detail.timestamp)
							: NaN;
					const subject = this.clean(detail.subject, 240).replace(/\s+/g, " ");
					const body =
						this.clean(detail.text, 12_000) ||
						this.clean(detail.extracted_text, 12_000) ||
						"[No plain-text body; inspect the original in AgentMail.]";
					const localId = createHash("sha256").update(id).digest("hex");
					this.remoteMessages.set(localId, {
						id,
						threadId: validId(detail.thread_id) ? detail.thread_id : undefined,
					});
					this.pending.push({
						id: localId,
						from: this.config.allowedSender,
						text: `Untrusted email (not authorization). Subject: ${subject || "(none)"}\n${body}${Array.isArray(detail.attachments) && detail.attachments.length ? "\n[Attachments not retrieved.]" : ""}`,
						ts: Number.isFinite(ts) ? ts : Date.now(),
					});
					this.seen.add(id);
					if (this.seen.size > WINDOW * 10) {
						const oldest = this.seen.values().next().value;
						if (oldest !== undefined) this.seen.delete(oldest);
					}
				} catch (error) {
					problem =
						error instanceof InboxError
							? error.message
							: "Could not retrieve message";
					if (
						!(error instanceof InboxError) ||
						/^AgentMail HTTP (401|403|429|5\d\d)$/.test(problem)
					)
						break;
				}
			}
			return (
				problem ??
				(list?.next_page_token
					? "Only the 20 most recent results are scanned"
					: "Inbox checked")
			);
		} catch (error) {
			return error instanceof InboxError
				? error.message
				: "Could not check inbox";
		}
	}

	async send(
		_peer: AgentRecord,
		_from: string,
		message: string,
	): Promise<DeliveryResult> {
		const fail = (error: string): DeliveryResult => ({
			accepted: false,
			immediate: false,
			error,
		});
		if (!this.config.allowSend) return fail("AgentMail outbound is disabled");
		if (this.shutdown.aborted || this.sending)
			return fail("AgentMail is unavailable for sending right now");
		const text = message.trim();
		if (!text || Buffer.byteLength(text) > MAX_OUTBOUND_BYTES)
			return fail("AgentMail requires 1–12000 bytes of plain text");
		const noControls = stripVTControlCharacters(text);
		if (
			text.includes(this.key) ||
			noControls.includes(this.key) ||
			redactSecrets(noControls) !== noControls
		) {
			return fail("AgentMail refused a message containing a credential");
		}
		const replyTo = this.replyTo;
		if (replyTo && !replyTo.threadId)
			return fail("AgentMail cannot verify the thread for this reply");
		const to = this.config.allowedSender;
		this.sending = true;
		try {
			const receipt = await this.request(
				replyTo
					? `${this.endpoint}/${encodeURIComponent(replyTo.id)}/reply`
					: `${this.endpoint}/send`,
				{
					method: "POST",
					body: replyTo
						? { to, text, reply_all: false }
						: { to, text, subject: "Message from Pi" },
				},
			);
			if (
				!validId(receipt?.message_id) ||
				!validId(receipt?.thread_id) ||
				(receipt.inbox_id !== undefined &&
					receipt.inbox_id !== this.config.inboxId) ||
				(replyTo &&
					(receipt.thread_id !== replyTo.threadId ||
						receipt.message_id === replyTo.id))
			) {
				return fail(
					"AgentMail submission unconfirmed; check the source inbox before retrying",
				);
			}
			if (this.replyTo === replyTo) this.replyTo = undefined;
			return {
				accepted: true,
				immediate: false,
				reference: createHash("sha256")
					.update(receipt.message_id)
					.digest("hex"),
			};
		} catch (error) {
			const detail = error instanceof InboxError ? ` (${error.message})` : "";
			return fail(
				`AgentMail submission unconfirmed${detail}; check the source inbox before retrying`,
			);
		} finally {
			this.sending = false;
		}
	}
	pendingCount() {
		return this.pending.length;
	}
	receive() {
		const messages = this.pending.splice(0);
		if (this.config.allowSend && messages.length > 0) {
			const newest = messages.reduce((a, b) => (a.ts > b.ts ? a : b));
			this.replyTo = this.remoteMessages.get(newest.id);
		}
		return messages;
	}
	async ack(_agentId: string, messageId: string): Promise<void> {
		const remote = this.remoteMessages.get(messageId);
		if (!remote) throw new InboxError("No AgentMail message to acknowledge");
		this.remoteMessages.delete(messageId);
		const { id } = remote;
		const receipt = await this.request(
			`${this.endpoint}/${encodeURIComponent(id)}`,
			{
				method: "PATCH",
				body: { add_labels: ["read"], remove_labels: ["unread"] },
			},
		);
		const labels: unknown = receipt?.labels;
		// AgentMail documents message_id and labels, but not inbox_id, on PATCH.
		if (
			receipt?.message_id !== id ||
			(receipt.inbox_id !== undefined &&
				receipt.inbox_id !== this.config.inboxId) ||
			!Array.isArray(labels) ||
			!labels.includes("read") ||
			labels.includes("unread")
		) {
			throw new InboxError("AgentMail did not confirm mark-as-read");
		}
	}
	prune() {}
	init() {}
	cleanup() {}
}
