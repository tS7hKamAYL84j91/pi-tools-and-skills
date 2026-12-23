/**
 * Confined private-outbox attachment reader for Matrix outbound media.
 * Enforces Linux POSIX ownership/permissions, O_NOFOLLOW, magic bytes, and 8 MiB bound.
 */

import { constants, type FileHandle, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

interface MatrixOutboxAttachment {
	bytes: Buffer;
	mime: string;
	msgtype: "m.image" | "m.audio" | "m.video" | "m.file";
}

const MAX_BYTES = 8 * 1024 * 1024;
const FLAT_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

const E_NAME = "matrix outbox: unsupported attachment name";
const E_DIR = "matrix outbox: outbox directory is not a private, non-symlink absolute directory";
const E_FILE = "matrix outbox: attachment is not a private regular file";
const E_SIZE = "matrix outbox: attachment exceeds the size limit";
const E_MIME = "matrix outbox: attachment type is not allowed";

const ALLOWED_TYPES: ReadonlyArray<{
	mime: string;
	msgtype: MatrixOutboxAttachment["msgtype"];
	suffix: RegExp;
	match: (head: Buffer) => boolean;
}> = [
	{ mime: "image/png", msgtype: "m.image", suffix: /\.png$/i, match: (h) => hasPrefix(h, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
	{ mime: "image/jpeg", msgtype: "m.image", suffix: /\.jpe?g$/i, match: (h) => hasPrefix(h, [0xff, 0xd8, 0xff]) },
	{ mime: "application/pdf", msgtype: "m.file", suffix: /\.pdf$/i, match: (h) => hasPrefix(h, [0x25, 0x50, 0x44, 0x46, 0x2d]) },
	{ mime: "audio/ogg", msgtype: "m.audio", suffix: /\.(?:ogg|oga|opus)$/i, match: (h) => hasPrefix(h, [0x4f, 0x67, 0x67, 0x53]) },
	{ mime: "video/webm", msgtype: "m.video", suffix: /\.webm$/i, match: (h) => hasPrefix(h, [0x1a, 0x45, 0xdf, 0xa3]) && h.includes("webm") },
];

function euid(): number {
	const uid = process.geteuid?.() ?? process.getuid?.();
	if (uid === undefined) throw new Error(E_DIR);
	return uid;
}

function hasPrefix(buf: Buffer, sig: readonly number[]): boolean {
	if (buf.length < sig.length) return false;
	for (let i = 0; i < sig.length; i++) if (buf[i] !== sig[i]) return false;
	return true;
}

async function openOutbox(directory: string): Promise<{ anchor: FileHandle; fdPath: string }> {
	if (process.platform !== "linux" || !isAbsolute(directory)) throw new Error(E_DIR);
	let anchor: FileHandle | undefined;
	try {
		anchor = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		const info = await anchor.stat();
		const fdPath = `/proc/self/fd/${anchor.fd}`;
		if (
			info.uid !== euid()
			|| (info.mode & 0o7777) !== 0o700
			|| (await realpath(directory)) !== directory
			|| (await realpath(fdPath)) !== directory
		) throw new Error(E_DIR);
		return { anchor, fdPath };
	} catch {
		await anchor?.close().catch(() => {});
		throw new Error(E_DIR);
	}
}

async function openAttachment(directory: string, name: string): Promise<{ handle: FileHandle; size: number }> {
	let handle: FileHandle;
	try {
		handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch {
		throw new Error(E_FILE);
	}
	try {
		const file = await handle.stat();
		if (!file.isFile() || file.nlink !== 1 || file.uid !== euid() || (file.mode & 0o7777) !== 0o600) {
			throw new Error(E_FILE);
		}
		return { handle, size: file.size };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

async function readBounded(handle: FileHandle, size: number): Promise<Buffer> {
	if (!size || size > MAX_BYTES) throw new Error(E_SIZE);
	const bytes = Buffer.allocUnsafe(size + 1);
	let total = 0;
	while (total <= size) {
		const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
		if (!bytesRead) break;
		total += bytesRead;
	}
	if (total !== size) throw new Error(E_SIZE);
	return bytes.subarray(0, size);
}

/** Read one allowlisted attachment by flat basename from the configured private outbox. */
export async function readMatrixOutbox(directory: string, name: string): Promise<MatrixOutboxAttachment> {
	if (typeof name !== "string" || !FLAT_BASENAME.test(name)) throw new Error(E_NAME);

	const { anchor, fdPath } = await openOutbox(directory);
	let bytes: Buffer;
	try {
		const { handle, size } = await openAttachment(fdPath, name);
		try { bytes = await readBounded(handle, size); } finally { await handle.close(); }
	} finally { await anchor.close(); }

	const head = bytes.subarray(0, Math.min(bytes.length, 64));
	const detected = ALLOWED_TYPES.find((t) => t.match(head));
	if (!detected?.suffix.test(name)) throw new Error(E_MIME);
	return { bytes, mime: detected.mime, msgtype: detected.msgtype };
}
