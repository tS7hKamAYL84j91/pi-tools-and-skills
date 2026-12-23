/** Disposable targets only: path policy, bounded hashing and reload cancellation. */
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync, rmSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fileWatchExtension from "../extensions/pi-file-watch/index.js";
import { parseFileWatchConfig } from "../extensions/pi-file-watch/config.js";
import { buildFirewatchUpdate, createRuntimeState, describeWatchedFiles, queueBatchUpdate, startFileWatch, stopFileWatch } from "../extensions/pi-file-watch/watcher.js";

vi.mock("node:fs", async (original) => ({
	...await original<typeof import("node:fs")>(),
	readSync: vi.fn((await original<typeof import("node:fs")>()).readSync),
	openSync: vi.fn((await original<typeof import("node:fs")>()).openSync),
	watch: vi.fn((await original<typeof import("node:fs")>()).watch),
}));
let root: string;
let cwd: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "watch-safety-"));
	cwd = join(root, "workspace");
	mkdirSync(cwd);
	vi.clearAllMocks();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function described(path: string) {
	const file = describeWatchedFiles(cwd, parseFileWatchConfig({ watch: [path] }))[0];
	if (!file) throw new Error("fixture file missing");
	return file;
}

for (const parent of [false, true]) for (const external of [false, true]) {
	describe(`${parent ? "parent-directory" : "file"} symlink to ${external ? "external" : "internal"} target`, () => {
		it.each([[false, false], [false, true], [true, false], [true, true]])("follow=%s external=%s", (followSymlinks, allowExternalPaths) => {
			const targetDir = join(external ? root : cwd, "target");
			mkdirSync(targetDir);
			writeFileSync(join(targetDir, "file"), "fixture");
			symlinkSync(parent ? targetDir : join(targetDir, "file"), join(cwd, "link"));
			const config = parseFileWatchConfig({ watch: [parent ? "link/file" : "link"], followSymlinks, allowExternalPaths });
			const file = describeWatchedFiles(cwd, config)[0];
			if (!file) throw new Error("fixture file missing");
			const allowed = followSymlinks && (!external || allowExternalPaths);
			expect(file.external).toBe(external);
			expect(file.status).toBe(allowed ? "watching" : "error");
			const update = buildFirewatchUpdate(file, "change");
			if (allowed) expect(update.hash).toMatch(/^[a-f0-9]{64}$/);
			else {
				expect(update.hash).toBeUndefined();
				expect(fs.openSync).not.toHaveBeenCalled();
				expect(fs.readSync).not.toHaveBeenCalled();
			}
		});
	});
}

describe("hash bounds and changing targets", () => {
	it("omits hashes above maxBytes without opening the file", () => {
		writeFileSync(join(cwd, "large"), "x".repeat(2048));
		const update = buildFirewatchUpdate(described("large"), "change", 512);
		expect(update).toMatchObject({ byte_size: 2048 });
		expect(update.hash).toBeUndefined();
		expect(fs.openSync).not.toHaveBeenCalled();
	});

	it("hashes an exact-limit file with a bounded read", () => {
		writeFileSync(join(cwd, "small"), "x".repeat(512));
		const update = buildFirewatchUpdate(described("small"), "change", 512);
		expect(update.hash).toMatch(/^[a-f0-9]{64}$/);
		expect(fs.readSync).toHaveBeenCalled();
	});

	it("omits the hash if the file grows during a bounded read", async () => {
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
		writeFileSync(join(cwd, "growing"), "x".repeat(512));
		const file = described("growing");
		const read = vi.mocked(fs.readSync);
		read.mockImplementationOnce((...args: Parameters<typeof fs.readSync>) => {
			actual.appendFileSync(file.absolutePath, "x".repeat(2048));
			return actual.readSync(...args);
		});
		expect(buildFirewatchUpdate(file, "change", 512).hash).toBeUndefined();
		const buffer = read.mock.calls[0]?.[1];
		expect(buffer?.byteLength).toBe(513);
	});

	it.each([false, true])("does not read a target repointed after discovery (parent=%s)", (parent) => {
		const localDir = join(cwd, "local"); mkdirSync(localDir);
		const outsideDir = join(root, "outside"); mkdirSync(outsideDir);
		writeFileSync(join(localDir, "file"), "local fixture");
		writeFileSync(join(outsideDir, "file"), "external fixture");
		symlinkSync(parent ? localDir : join(localDir, "file"), join(cwd, "link"));
		const file = described(parent ? "link/file" : "link");
		unlinkSync(join(cwd, "link"));
		symlinkSync(parent ? outsideDir : join(outsideDir, "file"), join(cwd, "link"));
		expect(buildFirewatchUpdate(file, "change").hash).toBeUndefined();
		expect(fs.openSync).not.toHaveBeenCalled();
	});

	it("does not follow a regular file replaced by a symlink", () => {
		writeFileSync(join(cwd, "file"), "local");
		writeFileSync(join(root, "outside"), "external");
		const file = described("file");
		unlinkSync(file.absolutePath); symlinkSync(join(root, "outside"), file.absolutePath);
		expect(buildFirewatchUpdate(file, "change").hash).toBeUndefined();
		expect(fs.openSync).not.toHaveBeenCalled();
	});

	it("omits hashes for deleted and unreadable files", () => {
		writeFileSync(join(cwd, "file"), "fixture");
		const file = described("file");
		vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error("EACCES fixture"); });
		expect(buildFirewatchUpdate(file, "change").hash).toBeUndefined();
		unlinkSync(file.absolutePath);
		expect(buildFirewatchUpdate(file, "rename")).toMatchObject({ path: "file", event: "rename" });
		expect(buildFirewatchUpdate(file, "rename").hash).toBeUndefined();
	});

	it("listing active watches does not discard a pending update", async () => {
		vi.useFakeTimers();
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "file-watch.json"), JSON.stringify({ watch: ["file"], debounceMs: 50, batchWindowMs: 100 }));
		writeFileSync(join(cwd, "file"), "fixture");
		const close = vi.fn();
		vi.mocked(fs.watch).mockReturnValueOnce({ close } as unknown as fs.FSWatcher);
		const on = vi.fn<(event: string, handler: (event: object, ctx: ExtensionContext) => Promise<void>) => void>();
		const registerTool = vi.fn<(tool: ToolDefinition) => void>();
		const sendMessage = vi.fn();
		const ctx = { cwd } as ExtensionToolContext;
		fileWatchExtension({ on, registerTool, sendMessage, registerCommand: vi.fn() } as unknown as ExtensionAPI);
		const start = on.mock.calls.find(([event]) => event === "session_start")?.[1];
		const stop = on.mock.calls.find(([event]) => event === "session_shutdown")?.[1];
		const list = registerTool.mock.calls.find(([tool]) => tool.name === "file_watch_list")?.[0];
		if (!start || !stop || !list) throw new Error("watch tools or lifecycle not registered");
		await start({}, ctx);
		try {
			const listener = vi.mocked(fs.watch).mock.calls[0]?.[1];
			if (typeof listener !== "function") throw new Error("watch not installed");
			listener("change", "file");
			await list.execute("list", {}, undefined, undefined, ctx);
			expect(close).not.toHaveBeenCalled();
			vi.runAllTimers();
			expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customType: "firewatch_batch" }), expect.anything());
		} finally { await stop({}, ctx); }
	});

	it("cancels a pending debounce on reload", () => {
		vi.useFakeTimers();
		writeFileSync(join(cwd, "file"), "fixture");
		const state = createRuntimeState();
		let changed: () => void = () => { throw new Error("watch not installed"); };
		state.watchFactory = (_path, callback) => {
			changed = () => callback("change", "file");
			return { close() {} };
		};
		const sendMessage = vi.fn();
		const pi = { sendMessage } as unknown as ExtensionAPI;
		const ctx = { cwd } as ExtensionContext;
		const config = parseFileWatchConfig({ watch: ["file"], debounceMs: 50, batchWindowMs: 100 });
		startFileWatch(pi, ctx, config, state);
		changed();
		expect(state.timers.size).toBe(1);
		startFileWatch(pi, ctx, config, state);
		vi.runAllTimers();
		expect(sendMessage).not.toHaveBeenCalled();
		stopFileWatch(state);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([0, 50])("preserves unrelated queued events when a sibling symlink retargets after %i ms", (delay) => {
		vi.useFakeTimers();
		mkdirSync(join(cwd, "inn"));
		writeFileSync(join(cwd, "inn", "file.txt"), "one");
		mkdirSync(join(cwd, "target"));
		writeFileSync(join(cwd, "target", "t.txt"), "target-one");
		mkdirSync(join(cwd, "target2"));
		writeFileSync(join(cwd, "target2", "t.txt"), "target-two");
		symlinkSync(join(cwd, "target", "t.txt"), join(cwd, "link"));

		const state = createRuntimeState();
		const listeners = new Map<string, Array<(event: string, filename: string | Buffer | null) => void>>();
		state.watchFactory = (dir, callback) => {
			const list = listeners.get(dir) ?? [];
			list.push(callback);
			listeners.set(dir, list);
			return { close() {} };
		};
		const sendMessage = vi.fn();
		const pi = { sendMessage } as unknown as ExtensionAPI;
		const ctx = { cwd } as ExtensionContext;
		const config = parseFileWatchConfig({
			watch: ["inn/file.txt", "link"],
			debounceMs: 50,
			batchWindowMs: 100,
		});
		const fileRealPath = join(cwd, "inn", "file.txt");
		const fire = (dir: string, event: string, filename: string) => {
			for (const cb of listeners.get(dir)?.slice() ?? []) cb(event, filename);
		};
		try {
			startFileWatch(pi, ctx, config, state);
			fire(join(cwd, "inn"), "change", "file.txt");
			fire(join(cwd, "target"), "change", "t.txt");
			vi.advanceTimersByTime(delay);
			unlinkSync(join(cwd, "link"));
			symlinkSync(join(cwd, "target2", "t.txt"), join(cwd, "link"));
			fire(cwd, "rename", "link");

			// The unrelated queued timer survives the retarget; nothing flushed early.
			expect(state.timers.has(fileRealPath) || state.batchChanges.has(fileRealPath)).toBe(true);
			expect(sendMessage).not.toHaveBeenCalled();
			vi.advanceTimersByTime(50);
			vi.advanceTimersByTime(100);
			expect(sendMessage).toHaveBeenCalledTimes(1);
			const first = sendMessage.mock.calls[0]?.[0]?.details.changes.map(
				(change: { path: string }) => change.path,
			);
			expect(first).toContain("inn/file.txt");
			expect(first.filter((path: string) => path === "link")).toHaveLength(1);

			// Retargeted symlink now watches its new target and reports under the link path.
			expect(state.files[1]?.realPath).toBe(join(cwd, "target2", "t.txt"));
			fire(join(cwd, "target2"), "change", "t.txt");
			vi.advanceTimersByTime(50);
			vi.advanceTimersByTime(100);
			expect(sendMessage).toHaveBeenCalledTimes(2);
			const second = sendMessage.mock.calls[1]?.[0]?.details.changes.map(
				(change: { path: string }) => change.path,
			);
			expect(second).toContain("link");
		} finally {
			stopFileWatch(state);
			expect(vi.getTimerCount()).toBe(0);
			vi.useRealTimers();
		}
	});

	it("uses configured hash bounds in batches and cancels queued work on reload", () => {
		vi.useFakeTimers();
		writeFileSync(join(cwd, "file"), "x".repeat(2048));
		const state = createRuntimeState();
		state.watchFactory = () => ({ close() {} });
		const sendMessage = vi.fn();
		const pi = { sendMessage } as unknown as ExtensionAPI;
		const ctx = { cwd } as ExtensionContext;
		const config = parseFileWatchConfig({ watch: ["file"], maxBytes: 512, batchWindowMs: 100 });
		const file = startFileWatch(pi, ctx, config, state)[0];
		if (!file) throw new Error("fixture file missing");
		queueBatchUpdate(pi, state, file, "change");
		vi.advanceTimersByTime(100);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		const batch = sendMessage.mock.calls[0]?.[0];
		expect(batch.details.changes[0].hash).toBeUndefined();
		expect(batch.details.changes[0].byte_size).toBe(2048);
		queueBatchUpdate(pi, state, file, "change");
		startFileWatch(pi, ctx, config, state);
		vi.advanceTimersByTime(100);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		stopFileWatch(state);
		expect(vi.getTimerCount()).toBe(0);
	});
});
