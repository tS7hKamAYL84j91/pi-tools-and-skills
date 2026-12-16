import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileExclusive } from "../../lib/file-persistence.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentRecord } from "../../lib/agent-registry.js";
import type {
	DeliveryResult,
	InboundAttachment,
	InboundMessage,
	MessageTransport,
} from "../../lib/message-transport.js";
import { redactSecrets } from "../../lib/secret-redaction.js";

const API = "https://api.agentmail.to/v0/inboxes/";
const WINDOW = 20;
const MAX_PENDING = 5;
const MAX_JSON_BYTES = 512 * 1024;
const MAX_OUTBOUND_BYTES = 12_000;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 20;
const EXCLUDED = ["spam", "blocked", "unauthenticated", "trash"];
const ADDRESS = /^[a-z0-9_+.%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
// Extraction is heuristic; visible quote/forward markers are still ambiguous.
const QUOTED_TEXT = /^[ \t]*(?:>|On\b.*\bwrote:|From:|(?:-+[ \t]*)?(?:Begin )?(?:Forwarded|Original) message\b)/im;

interface Config {
	inboxId: string;
	allowedSender: string;
	allowSend: boolean;
	instructionSender?: string;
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
				!["apiKeyEnv", "inboxId", "allowedSender", "allowSend", "allowInstructions"].includes(key),
		) ||
		(config.allowSend !== undefined && typeof config.allowSend !== "boolean") ||
		(config.allowInstructions !== undefined && typeof config.allowInstructions !== "boolean")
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
		instructionSender: config.allowInstructions === true ? allowedSender : undefined,
	};
}

function mailbox(from: string): string {
	const trimmed = from.trim();
	return /^(?:[^<>\r\n]*<([^<>\s]+)>)$/.exec(trimmed)?.[1] ?? trimmed;
}

function verifiedOperator(detail: Record<string, unknown>, config: Config): boolean {
	const sender = config.instructionSender;
	const inbox = config.inboxId.toLowerCase();
	if (
		!sender || typeof detail.from !== "string" || !Array.isArray(detail.to) ||
		!detail.to.some((to: unknown) => typeof to === "string" && mailbox(to).toLowerCase() === inbox)
	) return false;
	const address = mailbox(detail.from);
	const display = detail.from.slice(0, Math.max(0, detail.from.lastIndexOf("<")));
	if (/[@,;]/.test(display)) return false;
	const at = sender.lastIndexOf("@");
	const domain = sender.slice(at + 1).toLowerCase();
	const auth = object(detail.authentication_results);
	// Provider-computed verdicts only; absence of the unauthenticated label is not proof.
	return (
		address.slice(0, at) === sender.slice(0, at) &&
		address.slice(at).toLowerCase() === `@${domain}` &&
		auth?.dkim === "pass" && auth.dmarc === "pass" &&
		auth.arc_sealer === undefined &&
		typeof auth.dmarc_domain === "string" && auth.dmarc_domain.toLowerCase() === domain &&
		// AgentMail can omit the signing domain on multi-signed first-party mail.
		(typeof auth.dkim_domain === "string" ? auth.dkim_domain.toLowerCase() === domain :
			domain === "agentmail.to" && auth.dkim_domain === undefined && auth.spf === "pass" &&
			auth.spf_domain === "mail.agentmail.to")
	);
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
	const labels: unknown = row.labels;
	return (
		mailbox(row.from).toLowerCase() === config.allowedSender &&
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
	private downloads = new Map<string, { message: string; attachment: string; size: number }>();
	private downloading = false;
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
		parent = this.shutdown,
	) {
		const signal = AbortSignal.any([parent, AbortSignal.timeout(8_000)]);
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

	private attachment(value: unknown, message: string, eventId: string): InboundAttachment {
		const row = object(value);
		const filename = this.clean(row?.filename, 160).replace(/[\r\n/\\]/g, "_") || "attachment";
		const result: InboundAttachment = { kind: "file", filename, eventId };
		const mime = this.clean(row?.content_type, 120);
		if (mime) result.mimeType = mime;
		const size = row?.size;
		if (!validId(row?.attachment_id) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
			return { ...result, error: "Invalid attachment metadata; check AgentMail." };
		result.sizeBytes = size;
		if (size > MAX_ATTACHMENT_BYTES) return { ...result, error: "Over 10 MiB; check AgentMail." };
		const downloadId = randomUUID();
		this.downloads.set(downloadId, { message, attachment: row.attachment_id, size });
		if (this.downloads.size > MAX_PENDING * MAX_ATTACHMENTS) {
			const oldest = this.downloads.keys().next().value;
			if (oldest) this.downloads.delete(oldest);
		}
		return { ...result, downloadId };
	}

	async download(downloadId: string, cancel?: AbortSignal) {
		const item = this.downloads.get(downloadId);
		if (!item || this.downloading || this.shutdown.aborted) return;
		this.downloading = true;
		const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(30_000), ...(cancel ? [cancel] : [])]);
		try {
			signal.throwIfAborted();
			const url = `${this.endpoint}/${encodeURIComponent(item.message)}/attachments/${encodeURIComponent(item.attachment)}`;
			const meta = await this.request(url, undefined, signal);
			if (meta?.attachment_id !== item.attachment || meta.size !== item.size || typeof meta.download_url !== "string") return;
			const cdn = new URL(meta.download_url);
			if (cdn.origin !== "https://cdn.agentmail.to" || cdn.username || cdn.password) return;
			// Never send the API bearer to the CDN or expose its signed URL in tool results.
			const response = await fetch(cdn, { redirect: "error", credentials: "omit", signal });
			const reader = response.body?.getReader();
			if (!reader) return;
			const bytes = Buffer.alloc(item.size);
			let offset = 0;
			try {
				if (response.status !== 200) return;
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					if (offset + value.length > item.size) return;
					bytes.set(value, offset);
					offset += value.length;
				}
			} finally {
				void reader.cancel().catch(() => {});
				reader.releaseLock();
			}
			if (offset !== item.size || signal.aborted) return;
			const dir = await mkdtemp(join(tmpdir(), "pi-agentmail-"));
			const localPath = join(dir, "attachment");
			try {
				signal.throwIfAborted();
				if (!await writeFileExclusive(localPath, bytes)) throw Error("File already exists");
				signal.throwIfAborted();
			} catch {
				await rm(dir, { recursive: true, force: true });
				return;
			}
			this.downloads.delete(downloadId);
			return { localPath, sizeBytes: offset };
		} catch {
			return;
		} finally {
			this.downloading = false;
		}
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
					const extracted = this.clean(detail.extracted_text, 12_000);
					const operator = verifiedOperator(detail, this.config);
					const operatorInstruction = operator && extracted && !extracted.endsWith("\n[truncated]") &&
						!QUOTED_TEXT.test(extracted) ? extracted : undefined;
					const body = this.clean(detail.text, 12_000) || extracted ||
						"[No plain-text body; inspect the original in AgentMail.]";
					const localId = createHash("sha256").update(id).digest("hex");
					const files: unknown[] = Array.isArray(detail.attachments) ? detail.attachments : [];
					const attachments = operator ? files.slice(0, MAX_ATTACHMENTS).map((file) => this.attachment(file, id, localId)) : [];
					this.remoteMessages.set(localId, {
						id,
						threadId: validId(detail.thread_id) ? detail.thread_id : undefined,
					});
					this.pending.push({
						id: localId,
						from: this.config.allowedSender,
						...(operatorInstruction ? { operatorInstruction } : {}),
						attachments,
						text: `Subject: ${subject || "(none)"}\n${body}${files.length > attachments.length ? "\n[Additional attachments unavailable; check AgentMail.]" : ""}`,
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
