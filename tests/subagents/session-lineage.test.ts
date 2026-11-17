import { SessionManager } from "@earendil-works/pi-coding-agent";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { required } from "../agent-hub/helpers.js";
import { createWorkerSession, readWorkerSession, workerSessionSummary, type ParentSession } from "../../extensions/pi-subagents/lib/session-lineage.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "subagents-lineage-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
function create(parent?: ParentSession, forkEntryId?: string) {
	return createWorkerSession({ cwd: root, sessionDir: join(root, "workers"), name: "worker", parent, fork: !!parent, forkEntryId });
}
function user(text: string) { return { role: "user" as const, content: text, timestamp: Date.now() }; }

describe("native worker session lineage", () => {
	it("allocates a private exact session file for a new idle worker", () => {
		const worker = create();
		const native = SessionManager.open(worker.sessionFile);
		expect(native.getSessionId()).toBe(worker.sessionId);
		expect(native.getSessionName()).toBe("worker");
		expect(native.getCwd()).toBe(root);
		expect(native.buildSessionContext().messages).toEqual([]);
		expect(statSync(worker.sessionFile).mode & 0o777).toBe(0o600);
		expect(statSync(join(root, "workers")).mode & 0o777).toBe(0o700);
	});

	it("clones the active native context without moving or rewriting the parent", () => {
		const parent = SessionManager.create(root, root);
		parent.appendMessage({ role: "system", content: "", sections: { preamble: "parent prompt" }, timestamp: Date.now() });
		parent.appendMessage(user("old context"));
		const edited = parent.appendMessage(user("replace me"));
		parent.appendContextEdit(edited, { content: "replacement context" });
		parent.appendCustomEntry("private-approval", { token: "fixture-approval-not-inheritable" });
		parent.appendSessionInfo("lead");
		const leaf = parent.getLeafId();
		const bytes = readFileSync(required(parent.getSessionFile()));
		const worker = create(parent);
		const native = SessionManager.open(worker.sessionFile);
		expect(native.buildSessionContext().messages).toEqual(parent.buildSessionContext().messages);
		expect(native.getHeader()?.parentSession).toBe(parent.getSessionFile());
		expect(native.getSessionName()).toBe("worker");
		expect(native.getEntries().filter((e) => e.type === "custom")).toEqual([
			expect.objectContaining({ customType: "pi-subagents:inherited-state" }),
		]);
		expect(readFileSync(worker.sessionFile, "utf8")).not.toContain("fixture-approval-not-inheritable");
		expect(parent.getLeafId()).toBe(leaf);
		expect(readFileSync(required(parent.getSessionFile()))).toEqual(bytes);
	});

	it("preserves visible custom-message history but never carries private extension metadata", () => {
		const parent = SessionManager.create(root, root);
		parent.appendMessage(user("context"));
		parent.appendCustomMessageEntry("private-approval", "Visible inherited context", true, { approvalToken: "fixture-private-approval" });
		parent.appendMessage({ role: "custom", customType: "another-approval", content: "Another visible message", display: true, timestamp: Date.now(), details: { token: "fixture-private-state" } });
		const worker = create(parent);
		const native = SessionManager.open(worker.sessionFile);
		const text = readFileSync(worker.sessionFile, "utf8");
		expect(text).not.toContain("fixture-private-approval");
		expect(text).not.toContain("fixture-private-state");
		expect(text).not.toContain("private-approval");
		expect(native.buildSessionContext().messages.map((message) => "content" in message ? message.content : undefined)).toEqual(parent.buildSessionContext().messages.map((message) => "content" in message ? message.content : undefined));
	});

	it("forks at a chosen active entry, never includes future or abandoned branches", () => {
		const parent = SessionManager.create(root, root);
		const first = parent.appendMessage(user("first"));
		const abandoned = parent.appendMessage(user("abandoned"));
		parent.branch(first);
		parent.appendMessage(user("active future"));
		const worker = create(parent, first);
		expect(SessionManager.open(worker.sessionFile).buildSessionContext().messages).toEqual([user("first")].map((m) => ({ ...m, timestamp: expect.any(Number) })));
		expect(() => create(parent, abandoned)).toThrow("active branch");
	});

	it("preserves compaction projection and labels through native branch extraction", () => {
		const parent = SessionManager.create(root, root);
		parent.appendMessage(user("summarized away"));
		const kept = parent.appendMessage(user("kept"));
		parent.appendCompaction("summary", kept, 100);
		parent.appendLabelChange(kept, "bookmark");
		parent.appendMessage(user("after"));
		const worker = create(parent);
		const native = SessionManager.open(worker.sessionFile);
		expect(native.buildSessionContext().messages).toEqual(parent.buildSessionContext().messages);
		expect(native.getLabel(kept)).toBe("bookmark");
	});

	it("keeps an in-flight assistant prefix but marks missing tool results as unobserved", () => {
		const parent = SessionManager.create(root, root);
		parent.appendMessage(user("delegate"));
		parent.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "in-flight", name: "spawn_agent", arguments: { name: "child" } }],
			api: "openai-completions", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
		const worker = create(parent);
		const messages = SessionManager.open(worker.sessionFile).buildSessionContext().messages;
		expect(messages.slice(0, 2)).toEqual(parent.buildSessionContext().messages);
		expect(messages[2]).toMatchObject({ role: "toolResult", toolCallId: "in-flight", isError: true, content: [{ type: "text", text: expect.stringContaining("not an execution receipt") }] });
	});

	it("derives bounded metadata without charging inherited prefix usage to the child", () => {
		const parent = SessionManager.create(root, root);
		parent.appendMessage(user("parent"));
		parent.appendUsage("fixture", "fixture", "fixture", { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } });
		const worker = create(parent);
		const child = SessionManager.open(worker.sessionFile);
		child.appendMessage(user("child"));
		child.appendUsage("fixture", "fixture", "fixture", { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0.2, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.2 } });
		expect(workerSessionSummary(worker)).toEqual({ messages: 1, tokens: 2, cost: 0.2 });
		expect(() => workerSessionSummary({ ...worker, sessionId: "wrong" })).toThrow("identity changed");
	});

	it("bounds history metadata at 2 MiB while native fork/resume reads support 16 MiB", () => {
		const worker = create();
		const text = readFileSync(worker.sessionFile, "utf8").padEnd(2 * 1024 * 1024 + 1, " ");
		writeFileSync(worker.sessionFile, text);
		expect(readWorkerSession(worker.sessionFile).header.id).toBe(worker.sessionId);
		expect(() => workerSessionSummary(worker)).toThrow("2 MiB");
	});

	it("refuses unsafe session paths without repairing or deleting history", () => {
		const worker = create();
		const link = join(root, "linked.jsonl");
		symlinkSync(worker.sessionFile, link);
		expect(() => readWorkerSession(link)).toThrow();
		chmodSync(worker.sessionFile, 0o644);
		expect(() => readWorkerSession(worker.sessionFile)).toThrow();
		expect(statSync(worker.sessionFile).mode & 0o777).toBe(0o644);
	});

	it("rejects malformed and oversized files rather than reinitializing them", () => {
		const path = join(root, "bad.jsonl");
		writeFileSync(path, "not a session", { mode: 0o600 });
		expect(() => readWorkerSession(path)).toThrow(/header|malformed/);
		writeFileSync(path, " ".repeat(16 * 1024 * 1024 + 1));
		expect(() => readWorkerSession(path)).toThrow("16 MiB");
	});
});
