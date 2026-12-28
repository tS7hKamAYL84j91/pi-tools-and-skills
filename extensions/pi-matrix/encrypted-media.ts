import { Attachment, EncryptedAttachment } from "@matrix-org/matrix-sdk-crypto-wasm";
import type { EncryptedFile } from "matrix-js-sdk/lib/@types/media.js";

export type EncryptedMedia = {
	msgtype: "m.image" | "m.audio" | "m.video" | "m.file";
	body: string;
	info: { size: number; mimetype: string };
	file: EncryptedFile;
};

function checkMime(type: unknown, mime: unknown) {
	if (typeof mime !== "string" || !/^(?:image\/(?:jpeg|png)|audio\/ogg(?:; *codecs=opus)?|video\/(?:mp4|webm)|application\/pdf)$/i.test(mime) ||
		(type !== "m.file" && !["image", "audio", "video"].some(kind => type === `m.${kind}` && mime.toLowerCase().startsWith(`${kind}/`)))) {
		throw Error("MIME type not allowed");
	}
}
function checkSize(size: unknown, max: number): asserts size is number {
	if (!Number.isSafeInteger(max) || max <= 0 || max > 32 * 1024 * 1024 || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > max) {
		throw Error("Invalid or over-cap size");
	}
}
function parseMxc(url: unknown) {
	const m = typeof url === "string" && /^mxc:\/\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,252}(?::\d{1,5})?)\/([A-Za-z0-9_~-][A-Za-z0-9._~-]{0,254})$/.exec(url);
	if (!m || m[1]!.includes("..")) throw Error("Invalid MXC URL (expected mxc://)");
	return { server: m[1]!, id: m[2]! };
}

export async function encryptMedia(bytes: Uint8Array, msgtype: EncryptedMedia["msgtype"], body: string, mime: string, max: number,
	upload: (cipher: Uint8Array) => Promise<string>): Promise<EncryptedMedia> {
	checkSize(bytes.byteLength, max);
	checkMime(msgtype, mime);
	if (!body || body.length > 1024) throw Error("Invalid filename");
	const encrypted = Attachment.encrypt(bytes);
	try {
		const info = JSON.parse(encrypted.mediaEncryptionInfo!);
		const url = await upload(encrypted.encryptedData);
		parseMxc(url);
		return { msgtype, body, info: { size: bytes.byteLength, mimetype: mime }, file: { ...info, url } };
	} finally { encrypted.free(); }
}

export async function decryptMedia(content: unknown, max: number,
	download: (server: string, mediaId: string, signal: AbortSignal) => Promise<Response>, signal: AbortSignal) {
	signal.throwIfAborted();
	if (!content || typeof content !== "object" || "url" in content || !("file" in content)) throw Error("Missing file or plaintext fallback");
	const { file, info, msgtype } = content as EncryptedMedia;
	const { server, id } = parseMxc(file?.url);
	const size = info?.size;
	checkSize(size, max);
	checkMime(msgtype, info?.mimetype);
	if (file.v !== "v2" || typeof file.iv !== "string" || !/^[A-Za-z0-9+/]{22}$/.test(file.iv) ||
		file.key?.alg !== "A256CTR" || file.key.kty !== "oct" || file.key.ext !== true || !Array.isArray(file.key.key_ops) ||
		!file.key.key_ops.includes("decrypt") || !file.key.key_ops.includes("encrypt") ||
		typeof file.key.k !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(file.key.k) ||
		typeof file.hashes?.sha256 !== "string" || !/^[A-Za-z0-9+/]{43}$/.test(file.hashes.sha256)) throw Error("Malformed encryption metadata");
	const metadata = JSON.stringify({ v: file.v, key: file.key, iv: file.iv, hashes: file.hashes });
	if (metadata.length > 2048) throw Error("Malformed encryption metadata");
	const response = await download(server, id, signal);
	if (!response.body) throw Error("Download failed");
	const reader = response.body.getReader();
	const cancel = () => { void reader.cancel().catch(() => {}); };
	signal.addEventListener("abort", cancel, { once: true });
	try {
		signal.throwIfAborted();
		if (response.status !== 200 || response.redirected) throw Error("Download failed");
		const length = response.headers.get("content-length");
		if (length !== null && length !== String(size)) throw Error("content-length mismatch");
		// Matrix v2 has no padding: reject any extra byte before copying it.
		const cipher = new Uint8Array(size);
		let written = 0;
		for (;;) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			if (value.byteLength > size - written) throw Error("Download overrun");
			cipher.set(value, written);
			written += value.byteLength;
		}
		if (written !== size) throw Error("Short read");
		const encrypted = new EncryptedAttachment(cipher, metadata);
		try {
			const bytes = Attachment.decrypt(encrypted);
			if (bytes.byteLength !== size) throw Error();
			return bytes;
		} catch { throw Error("Hash or encrypted media validation failed"); }
		finally { encrypted.free(); }
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}
