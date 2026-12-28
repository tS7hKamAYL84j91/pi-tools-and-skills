import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

export const phases = ["before", "video", "audio", "after"] as const;
export const kinds = ["text", "image", "voice"] as const;
type Binding = { roomId: string; self: string; peer: string; eventId: string; phase?: typeof phases[number] };
function claimInfo(directory: string, binding: Binding, kind: "text" | "image" | "voice") {
	const dir = lstatSync(directory);
	assert(dir.isDirectory() && dir.uid === process.getuid!() && !(dir.mode & 0o077));
	const fields = [binding.roomId, binding.self, binding.peer, binding.eventId];
	let name = kind === "text" ? "pi-check.claim" : `pi-${kind}.claim`;
	if (binding.phase) {
		// Same event cannot be admitted again under a different phase or kind.
		name = `event-${createHash("sha256").update(binding.eventId).digest("hex")}.claim`;
		fields.push(binding.phase, kind);
	}
	const path = join(directory, name);
	const digest = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
	return { path, digest, uid: dir.uid };
}

export function verifyClaim(directory: string, binding: Binding, kind: "text" | "image" | "voice") {
	const { path, digest, uid } = claimInfo(directory, binding, kind);
	const old = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(old);
		assert(stat.isFile() && stat.nlink === 1 && stat.uid === uid && !(stat.mode & 0o077) && stat.size === 64);
		assert(readFileSync(old, "utf8") === digest);
	} finally { closeSync(old); }
}

/** Reserve before Pi; an uncertain handoff is never retried. */
export function claim(directory: string, binding: Binding, kind: "text" | "image" | "voice" = "text"): boolean {
	const { path, digest } = claimInfo(directory, binding, kind);
	let fd: number;
	try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
	catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		verifyClaim(directory, binding, kind);
		return false;
	}
	try { writeFileSync(fd, digest); fsyncSync(fd); } finally { closeSync(fd); }
	const parent = openSync(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
	try { fsyncSync(parent); } finally { closeSync(parent); }
	return true;
}
