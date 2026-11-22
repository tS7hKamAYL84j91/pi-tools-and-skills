import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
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
const EXCLUDED = ["spam", "blocked", "unauthenticated", "trash"];
const ADDRESS = /^[a-z0-9_+.%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

interface Config {
	inboxId: string;
	allowedSender: string;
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
		Object.keys(config).length !== 3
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
	return { inboxId, allowedSender: allowedSender.toLowerCase() };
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
	private remoteIds = new Map<string, string>();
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

	private async request(url: string, body?: string) {
		const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(8_000)]);
		const response = await fetch(url, {
			method: body === undefined ? "GET" : "PATCH",
			redirect: "error",
			signal,
			body,
			headers: {
				authorization: `Bearer ${this.key}`,
				accept: "application/json",
				...(body === undefined ? {} : { "content-type": "application/json" }),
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
				if (
					!accepted(row, this.config) ||
					typeof id !== "string" ||
					!/^[!-~]{1,512}$/.test(id) ||
					id === "." ||
					id === ".." ||
					this.seen.has(id)
				)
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
					this.remoteIds.set(localId, id);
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

	async send(): Promise<DeliveryResult> {
		return {
			accepted: false,
			immediate: false,
			error: "AgentMail is receive-only",
		};
	}
	pendingCount() {
		return this.pending.length;
	}
	receive() {
		return this.pending.splice(0);
	}
	async ack(_agentId: string, messageId: string): Promise<void> {
		const id = this.remoteIds.get(messageId);
		if (!id) throw new InboxError("No AgentMail message to acknowledge");
		this.remoteIds.delete(messageId);
		const receipt = await this.request(
			`${this.endpoint}/${encodeURIComponent(id)}`,
			JSON.stringify({ add_labels: ["read"], remove_labels: ["unread"] }),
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
