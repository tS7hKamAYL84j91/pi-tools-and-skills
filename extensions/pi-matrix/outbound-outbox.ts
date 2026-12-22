/**
 * Reusable Matrix outbound local outbox reader.
 *
 * Reads a bounded attachment with an allowlisted MIME signature from a
 * confined private directory with strict POSIX ownership and permissions.
 * No local path, filename or size is echoed in failures.
 */

import { constants, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** A validated outbox attachment ready for Matrix egress. */
export interface MatrixOutboxAttachment {
	bytes: Buffer;
	mime: string;
	msgtype: "m.image" | "m.audio" | "m.video" | "m.file";
}

/** Largest attachment we will read (8 MiB). */
const MAX_BYTES = 8 * 1024 * 1024;

/** Flat ASCII basename: no separators, traversal, dots-only, or leading dash. */
const FLAT_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

// Fixed, redacted error messages (never interpolate attacker-controlled values).
const E_NAME = "matrix outbox: unsupported attachment name";
const E_DIR = "matrix outbox: outbox directory is not a private, non-symlink absolute directory";
const E_FILE = "matrix outbox: attachment is not a private regular file";
const E_SIZE = "matrix outbox: attachment exceeds the size limit";
const E_MIME = "matrix outbox: attachment type is not allowed";

function euid(): number {
	const uid = process.geteuid?.() ?? process.getuid?.();
	if (uid === undefined) throw new Error(E_DIR);
	return uid;
}

async function openOutbox(directory: string) {
	if (process.platform !== "linux" || !isAbsolute(directory)) throw new Error(E_DIR);
	let anchor;
	try {
		anchor = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		const info = await anchor.stat();
		const fdPath = `/proc/self/fd/${anchor.fd}`;
		if (info.uid !== euid() || (info.mode & 0o7777) !== 0o700 ||
			await realpath(directory) !== directory || await realpath(fdPath) !== directory) throw new Error(E_DIR);
		return { anchor, fdPath };
	} catch {
		await anchor?.close().catch(() => {});
		throw new Error(E_DIR);
	}
}

/** Open the attachment file refusing symlinks; verify regular, single-link, 0600, ours. */
async function openAttachment(directory: string, name: string): Promise<{ handle: Awaited<ReturnType<typeof open>>; size: number }> {
	let handle;
	try {
		handle = await open(
			join(directory, name),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch {
		throw new Error(E_FILE);
	}
	try {
		const file = await handle.stat();
		if (!file.isFile()) throw new Error(E_FILE);
		if (file.nlink !== 1) throw new Error(E_FILE);
		if (file.uid !== euid()) throw new Error(E_FILE);
		if ((file.mode & 0o777) !== 0o600 || (file.mode & 0o7000) !== 0) {
			throw new Error(E_FILE);
		}
		return { handle, size: file.size };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

async function readBounded(handle: Awaited<ReturnType<typeof open>>, size: number): Promise<Buffer> {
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

function hasPrefix(buf: Buffer, sig: readonly number[] | Buffer): boolean {
	if (buf.length < sig.length) return false;
	for (let i = 0; i < sig.length; i++) {
		if (buf[i] !== sig[i]) return false;
	}
	return true;
}

/** Allowlisted MIME magic → Matrix msgtype. No SVG, text, or executables. */
function sniff(bytes: Buffer): { mime: string; msgtype: MatrixOutboxAttachment["msgtype"] } | null {
	const head = bytes.subarray(0, Math.min(bytes.length, 64));
	if (hasPrefix(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return { mime: "image/png", msgtype: "m.image" };
	}
	if (hasPrefix(head, [0xff, 0xd8, 0xff])) {
		return { mime: "image/jpeg", msgtype: "m.image" };
	}
	if (hasPrefix(head, Buffer.from("%PDF-"))) {
		return { mime: "application/pdf", msgtype: "m.file" };
	}
	if (hasPrefix(head, Buffer.from("OggS"))) {
		return { mime: "audio/ogg", msgtype: "m.audio" };
	}
	if (hasPrefix(head, [0x1a, 0x45, 0xdf, 0xa3]) && head.includes("webm")) {
		return { mime: "video/webm", msgtype: "m.video" };
	}
	return null;
}

/** Read one file by flat basename from the configured private outbox. */
export async function readMatrixOutbox(
	directory: string,
	name: string,
): Promise<MatrixOutboxAttachment> {
	if (typeof name !== "string" || !FLAT_BASENAME.test(name)) throw new Error(E_NAME);

	const { anchor, fdPath } = await openOutbox(directory);
	let bytes: Buffer;
	try {
		const { handle, size } = await openAttachment(fdPath, name);
		try { bytes = await readBounded(handle, size); }
		finally { await handle.close(); }
	} finally { await anchor.close(); }

	const detected = sniff(bytes);
	const extensions = { "image/png": /\.png$/i, "image/jpeg": /\.jpe?g$/i, "application/pdf": /\.pdf$/i,
		"audio/ogg": /\.(?:ogg|oga|opus)$/i, "video/webm": /\.webm$/i };
	const suffix = detected && extensions[detected.mime as keyof typeof extensions];
	if (!detected || !suffix?.test(name)) throw new Error(E_MIME);

	return { bytes, ...detected };
}
