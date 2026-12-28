/** Safe Matrix attachment ingestion: MIME/size gates, bounded streaming MXC download, and private cache. */

import { pinnedFetch } from "./private-binding.js";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import type { InboundAttachment } from "../../lib/message-transport.js";
import { AttachmentDownloadResources } from "./resource-bounds.js";
import type { MatrixConfig } from "./types.js";

const DOWNLOAD_CONCURRENCY = 4;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_PENDING_DOWNLOADS = 32;
const DEFAULT_RESOURCES = new WeakMap<MatrixConfig, AttachmentDownloadResources>();
const MEDIA_KIND = { "m.image": "image", "m.file": "file", "m.audio": "audio", "m.video": "video" } as const;
type MatrixMediaMsgtype = keyof typeof MEDIA_KIND;

interface MatrixMessageContent {
	body?: string;
	msgtype?: string;
	url?: string;
	file?: { url: string; [key: string]: unknown };
	info?: { size?: number; mimetype?: string };
}
interface MatrixRoomMessageEvent {
	sender?: string;
	event_id?: string;
	origin_server_ts?: number;
	content?: MatrixMessageContent;
}
export interface MatrixDownloadClient {
	crypto?: { decryptMedia(file: { url: string; [key: string]: unknown }): Promise<Buffer> } | null;
}
interface ExtractOptions {
	config: MatrixConfig;
	client: MatrixDownloadClient;
	roomId: string;
	event: MatrixRoomMessageEvent;
	downloadResources?: AttachmentDownloadResources;
	lifecycleSignal?: AbortSignal;
	timeoutMs?: number;
}

export const isMatrixMediaMsgtype = (msgtype: string): msgtype is MatrixMediaMsgtype => Object.hasOwn(MEDIA_KIND, msgtype);

export const createAttachmentDownloadResources = (config: MatrixConfig): AttachmentDownloadResources =>
	new AttachmentDownloadResources(DOWNLOAD_CONCURRENCY, config.maxAttachmentBytes * DOWNLOAD_CONCURRENCY, MAX_PENDING_DOWNLOADS);

function resourcesFor(config: MatrixConfig): AttachmentDownloadResources {
	let r = DEFAULT_RESOURCES.get(config);
	if (!r) { r = createAttachmentDownloadResources(config); DEFAULT_RESOURCES.set(config, r); }
	return r;
}

function isAllowedMime(mime: string | undefined, allowed: string[]): boolean {
	if (!allowed.length) return true;
	if (!mime) return false;
	const norm = mime.split(";")[0]?.trim().toLowerCase() ?? "";
	return allowed.some((p) => { const low = p.toLowerCase(); return low.endsWith("/") ? norm.startsWith(low) : norm === low; });
}

const stripCtrl = (s: string) => [...s].filter((ch) => { const c = ch.charCodeAt(0); return c >= 32 && c !== 127; }).join("");
const sanitizeFilename = (raw: string | undefined, fallback: string) =>
	(basename(stripCtrl(raw ?? "").trim()).replace(/[^\w .@()+,=-]/g, "_").replace(/^\.+$/, "") || fallback).slice(0, 160);
const sanitizeSegment = (raw: string) =>
	stripCtrl(raw).replace(/[^\w.@+=-]/g, "_").replace(/^\.+$/, "").slice(0, 120) || "unknown";

function formatBytes(bytes: number | undefined): string {
	if (bytes === undefined) return "unknown size";
	if (bytes < 1024) return `${bytes} B`;
	const kib = bytes / 1024;
	return kib < 1024 ? `${kib.toFixed(1)} KiB` : `${(kib / 1024).toFixed(1)} MiB`;
}

const skip = (att: InboundAttachment, reason: string, nextAction: string): InboundAttachment => ({
	...att,
	error: `Attachment "${att.filename}" (${att.mimeType ?? "unknown type"}, ${formatBytes(att.sizeBytes)}) was skipped: ${reason}. Next action: ${nextAction}`,
});

function checkLimits(att: InboundAttachment, mime: string | undefined, size: number | undefined, config: MatrixConfig): InboundAttachment | null {
	if (size !== undefined && size > config.maxAttachmentBytes) {
		return skip(att, `size exceeds maxAttachmentBytes (${size} > ${config.maxAttachmentBytes})`,
			`ask the sender to resend below ${formatBytes(config.maxAttachmentBytes)} or raise pi-matrix.maxAttachmentBytes`);
	}
	if (!isAllowedMime(mime, config.allowedMimePrefixes)) {
		return skip(att, `MIME type not allowed (${mime ?? "missing"})`, "update pi-matrix.allowedMimePrefixes or ask for an allowed file type");
	}
	return null;
}

function mxcDownloadUrl(homeserver: string, mxcUrl: string): string {
	if (!mxcUrl.toLowerCase().startsWith("mxc://")) throw new Error("Matrix media URL must start with mxc://.");
	const rest = mxcUrl.slice(6);
	const sep = rest.indexOf("/");
	const mediaId = sep > 0 ? rest.slice(sep + 1).split("/")[0] : "";
	if (sep <= 0 || sep === rest.length - 1 || !mediaId) throw new Error("Matrix media URL must include a server name and media id.");
	return `${homeserver.replace(/\/+$/, "")}/_matrix/client/v1/media/download/${encodeURIComponent(rest.slice(0, sep))}/${encodeURIComponent(mediaId)}?allow_remote=true`;
}

async function downloadMedia(config: MatrixConfig, mxcUrl: string, signal: AbortSignal) {
	const res = await pinnedFetch(config, mxcDownloadUrl(config.homeserver, mxcUrl), {
		headers: { Authorization: `Bearer ${config.accessToken}` }, signal,
	});
	if (!res.body) throw new Error(!res.ok ? `Matrix media download failed: HTTP ${res.status}` : "Matrix media download response did not include a body.");
	const reader = res.body.getReader();
	const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
	signal.addEventListener("abort", onAbort, { once: true });
	let doneOk = false;
	try {
		if (!res.ok) throw new Error(`Matrix media download failed: HTTP ${res.status}`);
		const declared = Number(res.headers.get("content-length"));
		if (Number.isFinite(declared) && declared > config.maxAttachmentBytes) {
			throw new Error(`Attachment exceeds maxAttachmentBytes (${declared} > ${config.maxAttachmentBytes}).`);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > config.maxAttachmentBytes) throw new Error(`Attachment exceeds maxAttachmentBytes (${total} > ${config.maxAttachmentBytes}).`);
			chunks.push(Buffer.from(value));
		}
		signal.throwIfAborted();
		doneOk = true;
		return { buffer: Buffer.concat(chunks, total), contentType: res.headers.get("content-type") ?? undefined };
	} finally {
		signal.removeEventListener("abort", onAbort);
		if (!doneOk) await reader.cancel(signal.reason).catch(() => {});
		reader.releaseLock();
	}
}

export function extractMatrixAttachment(options: ExtractOptions): Promise<InboundAttachment | null>;
export function extractMatrixAttachment(config: MatrixConfig, client: MatrixDownloadClient, roomId: string, event: MatrixRoomMessageEvent): Promise<InboundAttachment | null>;
export async function extractMatrixAttachment(
	arg: ExtractOptions | MatrixConfig, client?: MatrixDownloadClient, roomId?: string, event?: MatrixRoomMessageEvent,
): Promise<InboundAttachment | null> {
	const opts: ExtractOptions = "config" in arg
		? arg
		: client !== undefined && roomId !== undefined && event !== undefined
			? { config: arg, client, roomId, event }
			: (() => { throw new Error("Matrix attachment extraction requires a client, room ID, and event."); })();

	const { config, client: dlClient, lifecycleSignal, timeoutMs = DOWNLOAD_TIMEOUT_MS } = opts;
	const content = opts.event.content;
	const msgtype = content?.msgtype;
	if (!content || !msgtype || !isMatrixMediaMsgtype(msgtype)) return null;

	const kind = MEDIA_KIND[msgtype];
	const eventId = opts.event.event_id ?? `${opts.roomId}-${Date.now()}`;
	const att: InboundAttachment = {
		kind,
		filename: sanitizeFilename(content.body, `${kind}-${sanitizeSegment(eventId)}`),
		mimeType: content.info?.mimetype,
		sizeBytes: content.info?.size,
		mxcUrl: content.file?.url ?? content.url,
		eventId,
		roomId: opts.roomId,
		senderMxid: opts.event.sender,
		timestampMs: opts.event.origin_server_ts ?? Date.now(),
		encrypted: content.file !== undefined,
	};

	if (!att.mxcUrl) return skip(att, "the Matrix event did not include an mxc:// URL", "ask the sender to resend the file");
	const preError = checkLimits(att, att.mimeType, att.sizeBytes, config);
	if (preError) return preError;
	if (att.encrypted) {
		const status = dlClient.crypto?.decryptMedia ? "SDK crypto is available, but" : "SDK crypto is unavailable and";
		return skip(att, `Encrypted Matrix media download is deferred because ${status} matrix-js-sdk decryptMedia does not expose a bounded download path`,
			"use an unencrypted room/file or download the attachment outside pi");
	}

	const timeoutCtrl = new AbortController();
	const deadline = setTimeout(() => timeoutCtrl.abort(new Error(`Matrix attachment download timed out after ${timeoutMs}ms.`)), timeoutMs).unref();
	const signal = lifecycleSignal ? AbortSignal.any([lifecycleSignal, timeoutCtrl.signal]) : timeoutCtrl.signal;
	try {
		return await (opts.downloadResources ?? resourcesFor(config)).run(config.maxAttachmentBytes, signal, async () => {
			const data = await downloadMedia(config, att.mxcUrl as string, signal);
			const updated: InboundAttachment = { ...att, mimeType: att.mimeType ?? data.contentType, sizeBytes: data.buffer.length };
			const postError = checkLimits(updated, data.contentType, data.buffer.length, config);
			if (postError) return postError;
			const eventDir = join(config.attachmentCachePath, sanitizeSegment(att.roomId ?? "unknown-room"), sanitizeSegment(att.eventId));
			await mkdir(eventDir, { recursive: true, mode: 0o700 });
			const localPath = join(eventDir, sanitizeFilename(att.filename, "attachment"));
			await writeFileAtomic(localPath, data.buffer);
			return { ...updated, localPath };
		});
	} catch (err) {
		return skip(att, err instanceof Error ? err.message : String(err), "verify homeserver media access or ask the sender to resend");
	} finally { clearTimeout(deadline); }
}
