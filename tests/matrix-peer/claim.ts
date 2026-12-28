import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

/** One challenge per disposable room. Reserve before Pi; an uncertain handoff is never retried. */
export function claim(directory: string, binding: { roomId: string; self: string; peer: string; eventId: string }, kind: "text" | "image" | "voice" = "text"): boolean {
	const dir = lstatSync(directory);
	assert(dir.isDirectory() && dir.uid === process.getuid!() && !(dir.mode & 0o077));
	const path = join(directory, kind === "text" ? "pi-check.claim" : `pi-${kind}.claim`);
	const digest = createHash("sha256").update(JSON.stringify([binding.roomId, binding.self, binding.peer, binding.eventId])).digest("hex");
	let fd: number;
	try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
	catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		const old = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(old);
			assert(stat.isFile() && stat.nlink === 1 && stat.uid === dir.uid && !(stat.mode & 0o077) && stat.size === 64);
			assert(readFileSync(old, "utf8") === digest);
		} finally { closeSync(old); }
		return false;
	}
	try { writeFileSync(fd, digest); fsyncSync(fd); } finally { closeSync(fd); }
	const parent = openSync(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
	try { fsyncSync(parent); } finally { closeSync(parent); }
	return true;
}
