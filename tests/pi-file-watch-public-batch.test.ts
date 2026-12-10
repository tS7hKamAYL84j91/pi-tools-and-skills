import { mkdirSync, mkdtempSync, rmSync, writeFileSync, type WatchListener } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionShutdownEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import fileWatchExtension from "../extensions/pi-file-watch/index.js";

const watch = vi.hoisted(() => vi.fn((_path: string, _listener: WatchListener<string>) => ({ close() {} })));
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), watch }));

type Handler<E> = (event: E, ctx: ExtensionContext) => unknown;
type Registration =
	| ["session_start", Handler<SessionStartEvent>]
	| ["session_shutdown", Handler<SessionShutdownEvent>];

it("flushes a batch on time while the same file is still debouncing for the next batch", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "file-watch-public-batch-"));
	const on = vi.fn<(...registration: Registration) => void>();
	const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
	const host = {
		on, sendMessage, registerTool: vi.fn<ExtensionAPI["registerTool"]>(),
		registerCommand: vi.fn<ExtensionAPI["registerCommand"]>(),
	};
	const ctx = { cwd, hasUI: false } as ExtensionContext;
	vi.useFakeTimers();
	try {
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, "file.txt"), "fixture");
		writeFileSync(join(cwd, ".pi", "file-watch.json"), JSON.stringify({
			watch: ["file.txt"], debounceMs: 50, batchWindowMs: 100, triggerTurn: false,
		}));
		fileWatchExtension(host as unknown as ExtensionAPI);
		const start = on.mock.calls.find((call) => call[0] === "session_start");
		const shutdown = on.mock.calls.find((call) => call[0] === "session_shutdown");
		if (start?.[0] !== "session_start" || shutdown?.[0] !== "session_shutdown") {
			throw new Error("File Watch session hooks not registered");
		}
		try {
			await start[1]({ type: "session_start", reason: "startup" }, ctx);
			const subscription = watch.mock.calls[0];
			if (!subscription) throw new Error("File Watch did not subscribe");
			const [, change] = subscription;

			change("rename", "file.txt");
			vi.advanceTimersByTime(60); // First debounce expires at 50 ms; batch is due at 150 ms.
			change("change", "file.txt");
			vi.advanceTimersByTime(65); // Second debounce expires at 110 ms, in the same batch.
			change("rename", "file.txt"); // This debounce expires at 175 ms, after the first flush.
			vi.advanceTimersByTime(24);
			expect(sendMessage).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
				customType: "firewatch_batch",
				details: expect.objectContaining({ changes: [expect.objectContaining({
					path: "file.txt", event: "modified", change_count: 2,
				})] }),
			}), { triggerTurn: false });

			vi.advanceTimersByTime(124);
			expect(sendMessage).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(1);
			expect(sendMessage).toHaveBeenCalledTimes(2);
			expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
				customType: "firewatch_batch",
				details: expect.objectContaining({ changes: [expect.objectContaining({
					path: "file.txt", event: "rename", change_count: 1,
				})] }),
			}), { triggerTurn: false });
		} finally {
			await shutdown[1]({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	} finally {
		vi.useRealTimers();
		rmSync(cwd, { recursive: true, force: true });
	}
});
