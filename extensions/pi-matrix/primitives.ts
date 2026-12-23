/** Shared validation, base64, bounded-framing, and isolated child helpers for pi-matrix. */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { isAbsolute, normalize } from "node:path";
import type { Readable, Writable } from "node:stream";

const MXID_RE = /^@[^:\s]+:[^\s]+$/;
const ROOM_ID_RE = /^![^\s]+$/;

export const isMxid = (v: unknown): v is string => typeof v === "string" && MXID_RE.test(v);
export const isRoomId = (v: unknown): v is string => typeof v === "string" && ROOM_ID_RE.test(v);
export const bounded = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && Boolean(v.trim());
export const isCleanAbsolutePath = (v: unknown): v is string => typeof v === "string" && isAbsolute(v) && normalize(v) === v && !v.includes("\0");
export const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseStrictHttpsOrigin(value: string): URL | undefined {
	try {
		const u = new URL(value);
		return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash ? u : undefined;
	} catch { return undefined; }
}

export function decodeCanonicalBase64(value: unknown): Buffer | undefined {
	if (typeof value !== "string") return undefined;
	const bytes = Buffer.from(value, "base64");
	return bytes.toString("base64") === value ? bytes : undefined;
}

/** Spawn an isolated Python child with empty HOME, single-threaded BLAS, and piped stdin/stdout. */
export function spawnIsolatedPython(
	python: string,
	args: readonly string[],
	extraEnv?: Readonly<Record<string, string>>,
): ChildProcessByStdio<Writable, Readable, null> {
	return spawn(python, args, {
		cwd: "/",
		env: { HOME: "/nonexistent", OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", CUDA_VISIBLE_DEVICES: "", ...extraEnv },
		stdio: ["pipe", "pipe", "ignore"],
	});
}

/** Byte-bounded newline-delimited frame reader shared across child stdio and Unix NDJSON streams. */
export function attachBoundedLineReader(
	stream: Readable,
	maxBytes: number,
	onLine: (line: Buffer) => void,
	onOverflow: () => void,
	options?: { zeroOnClose?: boolean },
): () => void {
	const buf = Buffer.alloc(maxBytes);
	let used = 0;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		stream.off("data", onData);
		used = 0;
		if (options?.zeroOnClose) buf.fill(0);
	};
	const onData = (chunk: Buffer | string) => {
		const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		for (let offset = 0; !closed && offset < bytes.length;) {
			const nl = bytes.indexOf(10, offset);
			const end = nl < 0 ? bytes.length : nl;
			if (used + end - offset > maxBytes) { close(); onOverflow(); return; }
			used += bytes.copy(buf, used, offset, end);
			if (nl < 0) return;
			const len = used;
			used = 0;
			onLine(buf.subarray(0, len));
			offset = nl + 1;
		}
	};
	stream.on("data", onData);
	return close;
}
