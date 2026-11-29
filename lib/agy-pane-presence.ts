import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	readlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { readAgyPaneDescriptor } from "./agy-pane-descriptor.ts";
import { assertPrivateFileForRead } from "./private-local-mode.ts";

const processRef = z.strictObject({
	pid: z.number().int().positive(),
	start: z.string().regex(/^\d+$/),
});
const presence = z.strictObject({
	version: z.literal(1),
	externalId: z.string(),
	scope: z.string(),
	name: z.string(),
	role: z.enum(["lead", "sidekick"]),
	wrapper: processRef,
	agy: processRef,
	executable: z.string(),
	mailboxRoot: z.string(),
	sessionName: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,127}$/),
	paneId: z.number().int().nonnegative(),
	startedAt: z.number().int().nonnegative(),
});
type Presence = z.infer<typeof presence>;

/** Linux process generation and controlling terminal, not just PID existence. */
export function agyProcess(pid: number) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat
			.slice(stat.lastIndexOf(")") + 2)
			.trim()
			.split(/\s+/);
		const start = fields[19];
		if (
			!start ||
			!/^\d+$/.test(start) ||
			["Z", "X", "x"].includes(fields[0] ?? "")
		)
			return undefined;
		return { pid, start, parent: Number(fields[1]), tty: Number(fields[4]) };
	} catch {
		return undefined;
	}
}

export function agyPresencePath(descriptor: string): string {
	return join(dirname(descriptor), "running.json");
}

export function readAgyPanePresence(path: string) {
	try {
		const binding = readAgyPaneDescriptor(path);
		const file = agyPresencePath(path);
		assertPrivateFileForRead(file);
		const fd = openSync(
			file,
			constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
		);
		let record: Presence;
		try {
			const stat = fstatSync(fd);
			if (
				!stat.isFile() ||
				stat.uid !== process.getuid?.() ||
				stat.nlink !== 1 ||
				(stat.mode & 0o7777) !== 0o600 ||
				stat.size > 4096
			)
				return undefined;
			const bytes = Buffer.alloc(4097);
			const size = readSync(fd, bytes);
			if (size > 4096) return undefined;
			record = presence.parse(
				JSON.parse(bytes.subarray(0, size).toString("utf8")),
			);
		} finally {
			closeSync(fd);
		}
		const wrapper = agyProcess(record.wrapper.pid);
		const child = agyProcess(record.agy.pid);
		if (
			record.externalId !== binding.externalId ||
			record.scope !== binding.scope ||
			record.name !== binding.name ||
			record.role !== binding.role ||
			!wrapper ||
			!child ||
			wrapper.start !== record.wrapper.start ||
			child.start !== record.agy.start ||
			child.parent !== wrapper.pid ||
			!wrapper.tty ||
			child.tty !== wrapper.tty ||
			readlinkSync(`/proc/${child.pid}/exe`) !== record.executable ||
			readlinkSync(`/proc/${wrapper.pid}/cwd`) !== binding.workspaceRoot ||
			readlinkSync(`/proc/${child.pid}/cwd`) !== binding.workspaceRoot
		)
			return undefined;
		return { ...record, binding };
	} catch {
		return undefined;
	}
}

export function descendsFromAgy(pid: number, owner: Presence): boolean {
	for (let depth = 0; depth < 64; depth++) {
		const proc = agyProcess(pid);
		if (!proc || proc.parent === pid) return false;
		if (proc.pid === owner.agy.pid) return proc.start === owner.agy.start;
		pid = proc.parent;
	}
	return false;
}
