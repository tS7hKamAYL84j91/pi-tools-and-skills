/**
 * Tests for MaildirTransport (lib/transports/maildir.ts)
 *
 * Mocks node:fs — no real filesystem touched.
 * The inbox helpers are now private to maildir.ts and exercised via the public API.
 */

import {
	beforeEach,
	describe,
	expect,
	it,
	type MockedFunction,
	vi,
} from "vitest";

vi.mock("../../lib/agent-registry.js", () => ({
	REGISTRY_DIR: "/fake/.pi/agents",
	ensureRegistryDir: vi.fn(),
}));

vi.mock("node:fs", () => ({
	constants: { O_WRONLY: 1, O_CREAT: 64, O_EXCL: 128, O_NOFOLLOW: 131072 },
	mkdirSync: vi.fn(),
	chmodSync: vi.fn(),
	closeSync: vi.fn(),
	openSync: vi.fn(() => 1),
	lstatSync: vi.fn(() => ({ mode: 0o600, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => true })),
	writeFileSync: vi.fn(),
	readFileSync: vi.fn(),
	readdirSync: vi.fn(),
	renameSync: vi.fn(),
	unlinkSync: vi.fn(),
	rmSync: vi.fn(),
}));

vi.mock("node:crypto", () => ({
	randomUUID: vi.fn(() => "test-uuid-1234"),
}));

import * as nodefs from "node:fs";
import type { AgentRecord } from "../../lib/agent-registry.js";
import type { MessageTransport } from "../../lib/message-transport.js";
import { createMaildirTransport, durableWrite } from "../../lib/transports/maildir.js";

const mockWriteFileSync = nodefs.writeFileSync as MockedFunction<
	typeof nodefs.writeFileSync
>;
const mockChmodSync = nodefs.chmodSync as MockedFunction<typeof nodefs.chmodSync>;
// Pin to the string-returning overload to avoid Buffer overload ambiguity
const mockReadFileSync = nodefs.readFileSync as unknown as MockedFunction<
	(path: string, enc: BufferEncoding) => string
>;
const mockReaddirSync = nodefs.readdirSync as MockedFunction<
	typeof nodefs.readdirSync
>;
const mockRenameSync = nodefs.renameSync as MockedFunction<
	typeof nodefs.renameSync
>;
const mockUnlinkSync = nodefs.unlinkSync as MockedFunction<
	typeof nodefs.unlinkSync
>;
const mockRmSync = nodefs.rmSync as MockedFunction<
	typeof nodefs.rmSync
>;

const PEER: AgentRecord = {
	id: "peer-id",
	name: "alice",
	pid: 999,
	cwd: "/",
	model: "x",
	heartbeat: Date.now(),
	startedAt: Date.now(),
	status: "running",
};

let transport: MessageTransport;

beforeEach(() => {
	vi.resetAllMocks();
	mockReaddirSync.mockReturnValue([]);
	transport = createMaildirTransport();
});

// ── send ────────────────────────────────────────────────────────

describe("send", () => {
	it("writes to maildir and returns accepted", async () => {
		const result = await transport.send(PEER, "me", "hello");
		expect(result.accepted).toBe(true);
		expect(result.immediate).toBe(false);
		expect(result.reference).toMatch(/test-uuid-1234\.json$/);
	});

	it("returns not accepted when write fails", async () => {
		mockWriteFileSync.mockImplementation(() => {
			throw new Error("ENOSPC");
		});
		const result = await transport.send(PEER, "me", "hello");
		expect(result.accepted).toBe(false);
		expect(result.error).toBeDefined();
	});

	it("rejects empty peer ids instead of creating a root inbox", async () => {
		const result = await transport.send({ ...PEER, id: "" }, "me", "hello");

		expect(result.accepted).toBe(false);
		expect(result.error).toContain("invalid agent id");
		expect(mockChmodSync).not.toHaveBeenCalledWith("/fake/.pi/agents/inbox", 0o700);
	});

	it("rejects path-like peer ids", async () => {
		const result = await transport.send({ ...PEER, id: "../evil" }, "me", "hello");

		expect(result.accepted).toBe(false);
		expect(result.error).toContain("invalid agent id");
	});

	it("ignores mailbox paths on volatile pi records", async () => {
		const forgedMailbox = "/tmp/forged-external-mailbox";
		const result = await transport.send(
			{ ...PEER, kind: "pi", mailboxPath: forgedMailbox },
			"me",
			"hello",
		);

		expect(result.accepted).toBe(true);
		expect(mockChmodSync).not.toHaveBeenCalledWith(forgedMailbox, 0o700);
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/peer-id/inbox", 0o700);
	});

	it("rejects external peers without a validated mailbox path", async () => {
		const result = await transport.send(
			{ ...PEER, kind: "external" },
			"me",
			"hello",
		);

		expect(result.accepted).toBe(false);
		expect(result.error).toContain("has no mailbox path");
		expect(mockWriteFileSync).not.toHaveBeenCalled();
	});

	it("hardens the correct peer inbox", async () => {
		await transport.send(PEER, "me", "hello");
		expect(mockChmodSync).toHaveBeenCalledWith(expect.stringContaining("peer-id"), 0o700);
	});

	it("hardens tmp, new, cur subdirectories via ensureInbox", async () => {
		await transport.send(PEER, "me", "hello");
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/peer-id/inbox/tmp", 0o700);
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/peer-id/inbox/new", 0o700);
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/peer-id/inbox/cur", 0o700);
	});
});

// ── envelope metadata ──────────────────────────────────────────

describe("envelope metadata", () => {
	function writtenEnvelope(): Record<string, unknown> {
		const call = mockWriteFileSync.mock.calls.at(-1);
		expect(call).toBeDefined();
		return JSON.parse(String(call?.[1])) as Record<string, unknown>;
	}

	it("persists optional type, reply reference, and correlation", async () => {
		await transport.send(PEER, "alice", "review please", "peer-id", {
			type: "request",
			inReplyTo: "001.json",
			correlationId: "interaction-456",
		});
		expect(writtenEnvelope()).toEqual({
			id: "test-uuid-1234",
			from: "alice",
			text: "review please",
			ts: expect.any(Number),
			senderId: "peer-id",
			type: "request",
			inReplyTo: "001.json",
			correlationId: "interaction-456",
		});
	});

	it("keeps the legacy envelope when no metadata is supplied", async () => {
		await transport.send(PEER, "alice", "hello");
		const envelope = writtenEnvelope();
		expect(Object.keys(envelope).sort()).toEqual(["from", "id", "text", "ts"]);
	});

	it("omits metadata fields that were not supplied", async () => {
		await transport.send(PEER, "alice", "fyi", undefined, { correlationId: "batch-1" });
		const envelope = writtenEnvelope();
		expect(envelope).toMatchObject({ from: "alice", correlationId: "batch-1" });
		expect(envelope).not.toHaveProperty("type");
		expect(envelope).not.toHaveProperty("inReplyTo");
	});

	it("trims metadata and treats empty or whitespace-only values as absent", async () => {
		await transport.send(PEER, "alice", "fyi", undefined, {
			inReplyTo: "   ",
			correlationId: "  interaction-1  ",
		});
		const envelope = writtenEnvelope();
		expect(envelope.correlationId).toBe("interaction-1");
		expect(envelope).not.toHaveProperty("type");
		expect(envelope).not.toHaveProperty("inReplyTo");
	});

	it("keeps the legacy durableWrite string-target mailbox contract", () => {
		const result = durableWrite("peer-id", "alice", "hello", "/custom/external/mailbox");
		expect(result.accepted).toBe(true);
		expect(mockChmodSync).toHaveBeenCalledWith("/custom/external/mailbox", 0o700);
		expect(mockChmodSync).not.toHaveBeenCalledWith("/fake/.pi/agents/peer-id/inbox", 0o700);
	});
});

// ── receive ─────────────────────────────────────────────────────

describe("receive", () => {
	it("returns empty when no messages", () => {
		expect(transport.receive("my-id")).toEqual([]);
	});

	it("rejects empty ids before reading a root inbox", () => {
		expect(transport.receive("")).toEqual([]);
		expect(mockReaddirSync).not.toHaveBeenCalledWith("/fake/.pi/agents/inbox/new");
	});

	it("reads from the correct inbox/new directory", () => {
		transport.receive("my-id");
		expect(mockReaddirSync).toHaveBeenCalledWith(
			"/fake/.pi/agents/my-id/inbox/new",
		);
	});

	it("maps inbox messages using filename as id", () => {
		mockReaddirSync.mockReturnValue([
			"001.json",
			"002.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		mockReadFileSync
			.mockReturnValueOnce('{"id":"x","from":"alice","text":"ping","ts":1}')
			.mockReturnValueOnce('{"id":"y","from":"bob","text":"pong","ts":2}');
		const msgs = transport.receive("my-id");
		expect(msgs).toHaveLength(2);
		expect(msgs[0]).toEqual({
			id: "001.json",
			from: "alice",
			text: "ping",
			ts: 1,
		});
		expect(msgs[1]).toEqual({
			id: "002.json",
			from: "bob",
			text: "pong",
			ts: 2,
		});
	});

	it("passes through legacy envelopes without metadata fields", () => {
		mockReaddirSync.mockReturnValue([
			"001.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		mockReadFileSync.mockReturnValueOnce('{"id":"x","from":"alice","text":"ping","ts":1}');
		const [message] = transport.receive("my-id");
		expect(message).toEqual({ id: "001.json", from: "alice", text: "ping", ts: 1 });
	});

	it("returns envelope metadata to the receiver", () => {
		mockReaddirSync.mockReturnValue([
			"002.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		mockReadFileSync.mockReturnValueOnce(
			'{"id":"y","from":"bob","text":"pong","ts":2,"type":"reply","inReplyTo":"001.json","correlationId":"interaction-9"}',
		);
		expect(transport.receive("my-id")[0]).toEqual({
			id: "002.json",
			from: "bob",
			text: "pong",
			ts: 2,
			type: "reply",
			inReplyTo: "001.json",
			correlationId: "interaction-9",
		});
	});

	it("drops forged non-string metadata instead of echoing it", () => {
		mockReaddirSync.mockReturnValue([
			"003.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		mockReadFileSync.mockReturnValueOnce(
			'{"id":"z","from":"bob","text":"t","ts":3,"senderId":{},' +
				'"type":{"nested":1},"inReplyTo":{"a":1},"correlationId":42}',
		);
		expect(transport.receive("my-id")[0]).toEqual({
			id: "003.json",
			from: "bob",
			text: "t",
			ts: 3,
		});
	});

	it("drops an undocumented message type instead of rendering it", () => {
		mockReaddirSync.mockReturnValue([
			"004.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		mockReadFileSync.mockReturnValueOnce(
			'{"id":"q","from":"bob","text":"t","ts":4,"type":"REQUEST"}',
		);
		expect(transport.receive("my-id")[0]).toEqual({ id: "004.json", from: "bob", text: "t", ts: 4 });
	});

	it("keeps only well-formed attachments", () => {
		mockReaddirSync.mockReturnValue([
			"005.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		mockReadFileSync.mockReturnValueOnce(
			'{"id":"a","from":"bob","text":"t","ts":5,"attachments":[' +
				'"plain-string",7,{"nested":{"deep":[1,2]}},{"kind":9},' +
				'{"kind":"image","filename":" photo.png ","eventId":"$e1","sizeBytes":12,"encrypted":true,"mimeType":42}]}',
		);
		expect(transport.receive("my-id")[0]?.attachments).toEqual([
			{ kind: "image", filename: "photo.png", eventId: "$e1", sizeBytes: 12, encrypted: true },
		]);
	});

	it("skips files that fail to parse", () => {
		mockReaddirSync.mockReturnValue([
			"001.json",
			"bad.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		mockReadFileSync
			.mockReturnValueOnce('{"id":"x","from":"alice","text":"ping","ts":1}')
			.mockReturnValueOnce("not-valid-json");
		const msgs = transport.receive("my-id");
		expect(msgs).toHaveLength(1);
	});
});

// ── ack ──────────────────────────────────────────────────────────

describe("ack", () => {
	it("ignores empty ids before acknowledging a root inbox", () => {
		expect(() => transport.ack("", "001.json")).toThrow(/invalid agent id/);
		expect(mockRenameSync).not.toHaveBeenCalled();
	});

	it("renames file from new/ to cur/ via inboxAcknowledge", () => {
		transport.ack("my-id", "001.json");
		expect(mockRenameSync).toHaveBeenCalledWith(
			"/fake/.pi/agents/my-id/inbox/new/001.json",
			"/fake/.pi/agents/my-id/inbox/cur/001.json",
		);
	});
});

// ── prune ────────────────────────────────────────────────────────

describe("prune", () => {
	it("reads cur/ directory", () => {
		transport.prune("my-id");
		expect(mockReaddirSync).toHaveBeenCalledWith(
			"/fake/.pi/agents/my-id/inbox/cur",
		);
	});

	it("deletes files beyond the keep limit (default 50)", () => {
		// 52 files, keep=50 → delete the 2 oldest
		const files = Array.from(
			{ length: 52 },
			(_, i) => `${String(i).padStart(3, "0")}.json`,
		);
		mockReaddirSync.mockReturnValue(
			files as unknown as ReturnType<typeof nodefs.readdirSync>,
		);
		transport.prune("my-id");
		expect(mockUnlinkSync).toHaveBeenCalledTimes(2);
		expect(mockUnlinkSync).toHaveBeenCalledWith(
			"/fake/.pi/agents/my-id/inbox/cur/000.json",
		);
		expect(mockUnlinkSync).toHaveBeenCalledWith(
			"/fake/.pi/agents/my-id/inbox/cur/001.json",
		);
	});

	it.each([2, 49, 50])("does not delete files when within keep limit (%i files)", (count) => {
		const files = Array.from({ length: count }, (_, i) => `${String(i).padStart(3, "0")}.json`);
		mockReaddirSync.mockReturnValue(
			files as unknown as ReturnType<typeof nodefs.readdirSync>,
		);
		transport.prune("my-id");
		expect(mockUnlinkSync).not.toHaveBeenCalled();
	});
});

// ── init ────────────────────────────────────────────────────────

describe("init", () => {
	it("rejects empty ids before creating a root inbox", () => {
		expect(() => transport.init("")).toThrow(/invalid agent id/);
		expect(mockChmodSync).not.toHaveBeenCalledWith("/fake/.pi/agents/inbox", 0o700);
	});

	it("creates the complete pi inbox before a watcher starts", () => {
		transport.init("my-id");
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/my-id", 0o700);
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/my-id/inbox", 0o700);
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/my-id/inbox/tmp", 0o700);
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/my-id/inbox/new", 0o700);
		expect(mockChmodSync).toHaveBeenCalledWith("/fake/.pi/agents/my-id/inbox/cur", 0o700);
	});
});

// ── pendingCount ─────────────────────────────────────────────────

describe("pendingCount", () => {
	it("returns 0 when no messages", () => {
		mockReaddirSync.mockReturnValue([]);
		expect(transport.pendingCount("my-id")).toBe(0);
	});

	it("returns 0 for empty ids without reading a root inbox", () => {
		expect(transport.pendingCount("")).toBe(0);
		expect(mockReaddirSync).not.toHaveBeenCalledWith("/fake/.pi/agents/inbox/new");
	});

	it("counts .json files in new/ directory", () => {
		mockReaddirSync.mockReturnValue([
			"001.json",
			"002.json",
			"003.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		expect(transport.pendingCount("my-id")).toBe(3);
	});

	it("ignores non-json files", () => {
		mockReaddirSync.mockReturnValue([
			"001.json",
			"readme.txt",
			"002.json",
		] as unknown as ReturnType<typeof nodefs.readdirSync>);
		expect(transport.pendingCount("my-id")).toBe(2);
	});

	it("returns 0 on error (directory not found)", () => {
		mockReaddirSync.mockImplementation(() => {
			throw new Error("ENOENT");
		});
		expect(transport.pendingCount("my-id")).toBe(0);
	});
});

// ── cleanup ──────────────────────────────────────────────────────

describe("cleanup", () => {
	it("ignores empty ids before removing the registry root", () => {
		transport.cleanup("");
		expect(mockRmSync).not.toHaveBeenCalled();
	});

	it("removes only the detached empty directory", () => {
		transport.cleanup("my-id");
		expect(mockRmSync).toHaveBeenCalledWith(
			"/fake/.pi/agents/.recovery-my-id-test-uuid-1234",
			{ recursive: true, force: true },
		);
	});

	it("does not throw when directory does not exist", () => {
		mockRmSync.mockImplementation(() => {
			const err = new Error("ENOENT") as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		});
		expect(() => transport.cleanup("my-id")).not.toThrow();
	});

	it("uses correct path under REGISTRY_DIR", () => {
		transport.cleanup("agent-123");
		expect(mockRmSync).toHaveBeenCalledWith(
			"/fake/.pi/agents/.recovery-agent-123-test-uuid-1234",
			expect.any(Object),
		);
	});
});
