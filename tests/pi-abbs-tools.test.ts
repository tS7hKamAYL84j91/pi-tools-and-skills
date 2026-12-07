import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import abbsExtension from "../extensions/pi-abbs/index.js";

const threadId = "11111111-1111-4111-8111-111111111111";
const messageId = "22222222-2222-4222-8222-222222222222";
const requestId = "fixture-req-001";
const body = "Literal body\nwith spaces, π and $(dummy)\n";
const title = "--token-file=/fixture/path";
let root: string;
let log: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-abbs-"));
	log = join(root, "calls.jsonl");
	writeFileSync(log, "");
	const helper = join(root, "fake helper");
	writeFileSync(helper, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const isWrite = args.includes('--content-file');
const stdin = isWrite ? fs.readFileSync(0, 'utf8') : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args, stdin, cwd: process.cwd()}) + '\\n');
const mode = fs.readFileSync(${JSON.stringify(join(root, "mode"))}, 'utf8');
const thread = {id: '${threadId}', kind: 'public', title: 'fixture title', creator: 'fixture-agent', ignored: 'fixture-private-field'};
const message = {id: '${messageId}', thread_id: '${threadId}', author: 'fixture-agent', deleted: false, content: stdin ?? 'fixture notice'};
const output = (value) => fs.writeFileSync(1, JSON.stringify(value));
if (mode === 'fail') { fs.writeFileSync(1, 'fixture-sensitive-stdout'); fs.writeFileSync(2, 'fixture-sensitive-stderr'); process.exit(2); }
if (mode === 'large') { output({padding: 'x'.repeat(300000), ...message}); process.exit(0); }
if (mode === 'bad') { fs.writeFileSync(1, '{'); process.exit(0); }
if (mode === 'hang') { setInterval(() => {}, 1000); return; }
if (mode === 'wrong-thread') message.thread_id = '${messageId}';
if (mode === 'tombstone') message.deleted = true;
if (args[1] === 'inbox') output(mode === 'empty' ? {items: [], next_page: null} : {items: [{thread, reasons: ['mention']}], next_page: 'abc-_=9'});
else if (args[2] === 'messages') output({items: mode === 'over-limit' ? [message, message] : [message], next_page: null});
else if (args[2] === 'create') output({...thread, title: args[3].slice('--title='.length)});
else if (args[2] === 'reply') output(message);
else process.exit(1);
`, { mode: 0o700 });
	writeFileSync(join(root, "mode"), "ok");
	vi.stubEnv("ABBS_AGENT_NAME", "fixture-agent");
	vi.stubEnv("COAS_ABBS_API", helper);
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
	vi.stubEnv("PI_PANOPTICON_SPAWN_NAME", undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { force: true, recursive: true });
});

function register() {
	const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
	abbsExtension({ registerTool } as unknown as ExtensionAPI);
	return registerTool.mock.calls.map(([tool]) => tool);
}

function execute(name: string, args: unknown, signal?: AbortSignal) {
	const tool = register().find((candidate) => candidate.name === name);
	if (!tool) throw new Error("Fixture tool missing");
	return tool.execute("unrelated-tool-call-id", args, signal, undefined, { cwd: "/not-the-helper-cwd" } as ExtensionToolContext);
}

function calls(): unknown[] {
	return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

describe("native ABBS tools with a disposable executable helper", () => {
	it("registers only the two inactive native tools and never calls at startup", () => {
		expect(register().map(({ name, defaultActive }) => [name, defaultActive])).toEqual([["abbs_read", false], ["abbs_write", false]]);
		expect(calls()).toEqual([]);
	});

	it.each([
		["ABBS_AGENT_NAME", undefined], ["ABBS_AGENT_NAME", "name/alias"],
		["COAS_ABBS_API", undefined], ["COAS_ABBS_API", "./fake"],
		["PI_PANOPTICON_PARENT_ID", "worker"], ["PI_PANOPTICON_SPAWN_NAME", "spawned"],
	])("does not expose tools with %s=%s", (key, value) => {
		vi.stubEnv(key, value);
		expect(register()).toEqual([]);
		expect(calls()).toEqual([]);
	});

	it("reads one inbox page or one exact thread page without mutating cursors", async () => {
		const inbox = await execute("abbs_read", {});
		expect(inbox.isError).toBeUndefined();
		expect(inbox.content[0]).toMatchObject({ text: expect.stringContaining('"next_page":"abc-_=9"') });
		expect(JSON.stringify(inbox)).not.toContain("fixture-private-field");
		const thread = await execute("abbs_read", { threadId, limit: 3, page: "abc-_=9" });
		expect(thread.content[0]).toMatchObject({ text: expect.stringContaining('"author":"fixture-agent"') });
		expect(calls()).toEqual([
			{ args: ["fixture-agent", "inbox", "list", "--limit", "5"], stdin: null, cwd: root },
			{ args: ["fixture-agent", "thread", "messages", threadId, "--limit", "3", "--page", "abc-_=9"], stdin: null, cwd: root },
		]);
	});

	it("accepts empty pages and never relays deleted message content", async () => {
		writeFileSync(join(root, "mode"), "empty");
		expect((await execute("abbs_read", {})).content[0]).toMatchObject({ text: expect.stringContaining('"items":[]') });
		writeFileSync(join(root, "mode"), "tombstone");
		const result = await execute("abbs_read", { threadId });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining('"deleted":true') });
		expect(JSON.stringify(result)).not.toContain("fixture notice");
	});

	it.each(["over-limit", "wrong-thread"])("refuses a %s thread page", async (mode) => {
		writeFileSync(join(root, "mode"), mode);
		expect((await execute("abbs_read", { threadId, limit: 1 })).isError).toBe(true);
		expect(calls()).toHaveLength(1);
	});

	it("keeps write bodies on stdin and preserves caller idempotency across registrations", async () => {
		const post = await execute("abbs_write", { action: "post", title, body, requestId });
		expect(post.details).toEqual({ threadId, requestId });
		expect(post.content[0]).toMatchObject({ text: expect.stringContaining(threadId) });
		const reply = { action: "reply", threadId, body, requestId: `${requestId}-reply` };
		for (let attempt = 0; attempt < 2; attempt++) {
			expect((await execute("abbs_write", reply)).details).toEqual({ threadId, messageId, requestId: reply.requestId });
		}
		const receipt = { args: ["fixture-agent", "thread", "reply", threadId, "--content-file", "-", "--idempotency-key", reply.requestId], stdin: body, cwd: root };
		expect(calls()).toEqual([
			{ args: ["fixture-agent", "thread", "create", `--title=${title}`, "--content-file", "-", "--idempotency-key", requestId], stdin: body, cwd: root },
			receipt, receipt,
		]);
	});

	it("rejects malformed or over-broad parameters before spawning", async () => {
		for (const args of [{ limit: 11 }, { page: "x".repeat(257) }, { threadId: "../users" }, { helper: "/other" }, { host: "fixture.invalid" }]) {
			expect((await execute("abbs_read", args)).isError).toBe(true);
		}
		for (const args of [
			{ action: "reply", threadId, body }, { action: "reply", threadId, body, requestId: "" },
			{ action: "post", title: "invalid\0title", body, requestId }, { action: "post", title, threadId, body, requestId },
			{ action: "reply", threadId, body: "x".repeat(8001), requestId },
			{ action: "reply", threadId, body: "\ud800", requestId },
			{ action: "reply", threadId, body, requestId, agent: "other" },
		]) expect((await execute("abbs_write", args)).isError).toBe(true);
		expect(calls()).toEqual([]);
	});

	it.each(["fail", "large", "bad", "wrong-thread"])("fails closed on %s helper output without diagnostics or any repost", async (mode) => {
		writeFileSync(join(root, "mode"), mode);
		const result = await execute("abbs_write", { action: "reply", threadId, body, requestId });
		expect(result).toMatchObject({ isError: true, details: { requestId, retryable: false } });
		expect(JSON.stringify(result)).not.toMatch(/fixture-sensitive|xxxxxx/);
		expect(calls()).toHaveLength(1);
	});

	it("does not start a cancelled write", async () => {
		const result = await execute("abbs_write", { action: "post", title, body, requestId }, AbortSignal.abort());
		expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("before calling") }] });
		expect(calls()).toEqual([]);
	});

	it("cancels an in-flight helper without retrying its write", async () => {
		writeFileSync(join(root, "mode"), "hang");
		const controller = new AbortController();
		const pending = execute("abbs_write", { action: "reply", threadId, body, requestId }, controller.signal);
		try {
			await vi.waitFor(() => expect(calls()).toHaveLength(1));
		} finally {
			controller.abort();
			await pending;
		}
		await expect(pending).resolves.toMatchObject({ isError: true, details: { requestId, retryable: false } });
		expect(calls()).toHaveLength(1);
	});
});
