/** Native session snapshots for owned children; never navigate the parent. */
import { SessionManager, parseSessionEntries, type ExtensionContext, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertPrivateFileForRead, assertPrivateFileTarget, auditPrivateDirectory, writeNewPrivateFileSync } from "../../../lib/private-local-mode.ts";

const MAX_SESSION_BYTES = 16 * 1024 * 1024;
export type ParentSession = ExtensionContext["sessionManager"];

export interface WorkerSession {
	sessionFile: string;
	sessionId: string;
	/** Last inherited entry; worker usage excludes this prefix. */
	inheritedLeafId?: string;
}

/** Validate without migrating or rewriting the source session. */
export function readWorkerSession(path: string, maxBytes = MAX_SESSION_BYTES): { header: SessionHeader; entries: SessionEntry[] } {
	const limit = Math.min(maxBytes, MAX_SESSION_BYTES);
	if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid session read limit");
	assertPrivateFileForRead(path);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > limit) {
			throw new Error(`Worker session must be a private regular file of at most ${limit / 1024 / 1024} MiB`);
		}
		const bytes = Buffer.alloc(limit + 1);
		let length = 0;
		while (length < bytes.length) {
			const count = readSync(fd, bytes, length, bytes.length - length, null);
			if (!count) break;
			length += count;
		}
		if (length > limit) throw new Error("Worker session exceeds its read limit");
		const text = bytes.subarray(0, length).toString("utf8");
		const parsed = parseSessionEntries(text);
		if (parsed.length !== text.split("\n").filter((line) => line.trim()).length) throw new Error("Worker session contains malformed records");
		const header = parsed[0];
		if (header?.type !== "session" || header.version !== 3 || typeof header.id !== "string" || typeof header.cwd !== "string") {
			throw new Error("Worker session has no supported native header");
		}
		const ids = new Set<string>();
		for (const entry of parsed.slice(1)) {
			if (entry.type === "session" || typeof entry.id !== "string" || ids.has(entry.id) || (entry.parentId !== null && !ids.has(entry.parentId))) {
				throw new Error("Worker session contains an invalid native entry chain");
			}
			ids.add(entry.id);
		}
		return { header, entries: parsed.slice(1) as SessionEntry[] };
	} finally { closeSync(fd); }
}

export function createWorkerSession(options: {
	cwd: string;
	sessionDir: string;
	name: string;
	parent?: ParentSession;
	fork?: boolean;
	forkEntryId?: string;
}): WorkerSession {
	const { parent } = options;
	const dir = resolve(options.sessionDir);
	assertPrivateFileTarget(join(dir, "new-session.jsonl"));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!auditPrivateDirectory(dir).ok) throw new Error("Worker session directory must be private (0700); it was not modified");
	let entries: SessionEntry[] = [];
	let inheritedLeafId: string | undefined;
	if (options.fork) {
		const sourceHeader = parent?.getHeader();
		if (!parent || !sourceHeader) throw new Error("Fork requires an active parent session");
		const branch = parent.getBranch();
		const leaf = options.forkEntryId ?? parent.getLeafId();
		if (!leaf || !branch.some((entry) => entry.id === leaf)) throw new Error("Fork entry must belong to the parent's active branch");
		// Work on a detached in-memory manager. Native branch extraction preserves
		// labels, compaction checkpoints, context edits, tool IDs and prompt prefix.
		// Private extension state is not context and must not confer parent authority.
		const snapshot = branch.map((entry): SessionEntry => {
			if (entry.type === "custom") return { ...entry, customType: "pi-subagents:inherited-state", data: undefined };
			if (entry.type === "custom_message") return { ...entry, customType: "pi-subagents:inherited-message", details: undefined };
			if (entry.type === "compaction" || entry.type === "branch_summary") return { ...entry, details: undefined };
			if (entry.type === "message" && entry.message.role === "custom") return { ...entry, message: { ...entry.message, customType: "pi-subagents:inherited-message", details: undefined } };
			if (entry.type === "message" && entry.message.role === "toolResult") return { ...entry, message: { ...entry.message, details: undefined } };
			return entry;
		});
		const detached = SessionManager.inMemory(parent.getCwd(), {}, [sourceHeader, ...snapshot]);
		detached.createBranchedSession(leaf);
		entries = detached.getEntries();
		inheritedLeafId = entries.at(-1)?.id;
	}
	const child = SessionManager.create(resolve(options.cwd), dir, {
		parentSession: options.fork ? parent?.getSessionFile() : undefined,
	});
	const header = child.getHeader();
	const sessionFile = child.getSessionFile();
	if (!header || !sessionFile) throw new Error("Could not allocate a native worker session");
	// Child identity must not inherit the lead's persisted display name.
	const view = SessionManager.inMemory(resolve(options.cwd), {}, [header, ...entries]);
	if (options.fork) {
		// A tool can fork while its own parent assistant call is still in flight.
		// Close inherited dangling tool calls explicitly as *unobserved*, not as
		// successful actions, so the next model request is a valid native transcript.
		const pending = new Map<string, string>();
		for (const message of view.buildSessionContext().messages) {
			if (message.role === "assistant") for (const block of message.content) {
				if (block.type === "toolCall") pending.set(block.id, block.name);
			}
			if (message.role === "toolResult") pending.delete(message.toolCallId);
		}
		for (const [toolCallId, toolName] of pending) view.appendMessage({
			role: "toolResult", toolCallId, toolName, isError: true, timestamp: Date.now(),
			content: [{ type: "text", text: "Context fork: this parent tool call was in progress. Its result was not inherited; this is not an execution receipt." }],
		});
		inheritedLeafId = view.getLeafId() ?? undefined;
	}
	view.appendSessionInfo(options.name);
	const text = `${[header, ...view.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
	if (Buffer.byteLength(text) > MAX_SESSION_BYTES) throw new Error("Forked session exceeds 16 MiB; use a capsule instead");
	writeNewPrivateFileSync(sessionFile, text);
	return { sessionFile, sessionId: header.id, inheritedLeafId };
}

/** Metadata only, derived on demand from the original owned session. */
export function workerSessionSummary(session: WorkerSession): { messages: number; tokens: number; cost: number } {
	const { header, entries } = readWorkerSession(session.sessionFile, 2 * 1024 * 1024);
	if (header.id !== session.sessionId) throw new Error("Owned worker session identity changed");
	const offset = session.inheritedLeafId ? entries.findIndex((entry) => entry.id === session.inheritedLeafId) : -1;
	if (session.inheritedLeafId && offset < 0) throw new Error("Inherited session cursor is missing");
	let messages = 0, tokens = 0, cost = 0;
	for (const entry of entries.slice(offset + 1)) {
		if (entry.type === "message") messages++;
		const message = entry.type === "message" ? entry.message : undefined;
		const usage = message?.role === "assistant" || message?.role === "toolResult" ? message.usage
			: entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary" ? entry.usage : undefined;
		if (usage) {
			if (Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) tokens += usage.totalTokens;
			if (Number.isFinite(usage.cost.total) && usage.cost.total >= 0) cost += usage.cost.total;
		}
	}
	if (!Number.isFinite(tokens) || !Number.isFinite(cost)) throw new Error("Worker usage totals overflowed");
	return { messages, tokens, cost };
}
