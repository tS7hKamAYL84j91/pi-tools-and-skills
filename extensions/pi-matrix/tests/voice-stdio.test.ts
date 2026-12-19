import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { openVoiceStdio } from "../voice-stdio.js";

const launch = { executable: "/fixture/python", args: ["worker.py"], env: { LANG: "C" } };
const join = { url: "wss://example.invalid", token: "fixture-only", peer: "fixture-peer" };

function fixture() {
	const frames: unknown[] = [];
	const child = Object.assign(new EventEmitter(), {
		stdin: new Writable({ write: (bytes, _, done) => { frames.push(JSON.parse(bytes.toString())); done(); } }),
		stdout: new PassThrough(), kill: vi.fn(),
	});
	const start = vi.fn(() => child);
	const hooks = { turn: vi.fn<(id: number, text: string, signal: AbortSignal) => void>(), closed: vi.fn(), reaped: vi.fn() };
	const adapter = openVoiceStdio(launch, join, hooks, start);
	if (!adapter) throw new Error("fixture adapter did not start");
	const feed = (...events: object[]) => child.stdout.write(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
	return { child, frames, hooks, adapter, start, feed };
}

it("rejects an insecure grant URL before starting the process", () => {
	const start = vi.fn();
	expect(openVoiceStdio(launch, { ...join, url: "ws://example.invalid" }, { turn: vi.fn(), closed: vi.fn(), reaped: vi.fn() }, start)).toBeUndefined();
	expect(start).not.toHaveBeenCalled();
});

it("keeps join data on stdin and accepts one final and reply for the newest turn", () => {
	const { child, frames, hooks, adapter, start, feed } = fixture();
	expect(start).toHaveBeenCalledExactlyOnceWith(launch);
	expect(frames).toEqual([{ type: "join", ...join }]);
	child.stdout.write(Buffer.from('{"ty'));
	child.stdout.write(Buffer.from('pe":"ready"}\n'));
	feed({ type: "start", id: 10 }, { type: "turn", id: 10, text: "first" }, { type: "start", id: 12 });
	const oldSignal = hooks.turn.mock.calls[0]?.[2];
	expect(oldSignal?.aborted).toBe(true);
	feed({ type: "turn", id: 10, text: "stale" }, { type: "turn", id: 12, text: " next " });
	expect(hooks.turn.mock.calls.map(([id, text]) => [id, text])).toEqual([[10, "first"], [12, "next"]]);
	adapter.reply(10, "stale");
	adapter.reply(12, "new");
	adapter.reply(12, "duplicate");
	expect(frames.slice(1)).toEqual([{ type: "reply", id: 12, text: "new" }]);
	feed({ type: "end" });
	expect(hooks.turn.mock.calls[1]?.[2].aborted).toBe(true);
	expect(hooks.closed).toHaveBeenCalledOnce();
	expect(hooks.reaped).not.toHaveBeenCalled();
	child.emit("close");
	expect(hooks.reaped).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
});

it.each([
	[{ type: "turn", id: 1, text: "no ready" }],
	[{ type: "ready" }, { type: "start", id: -1 }],
	[{ type: "ready" }, { type: "start", id: 1 }, { type: "turn", id: 1, text: "x".repeat(4_001) }],
	[{ type: "ready" }, { type: "start", id: 1 }, { type: "turn", id: 1, text: "first" }, { type: "turn", id: 1, text: "duplicate" }],
])("disconnects on invalid frames %j", (...events) => {
	const { child, hooks, feed } = fixture();
	feed(...events);
	expect(hooks.closed).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
});

it("kills a child that never becomes ready", () => {
	vi.useFakeTimers();
	try {
		const { child, hooks } = fixture();
		vi.advanceTimersByTime(10_000);
		expect(child.kill).toHaveBeenCalledOnce();
		expect(hooks.closed).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

it("drops private errors and closes on oversized lines, EOF, child error or Pi hangup", () => {
	for (const reason of ["oversized", "eof", "error", "hangup"]) {
		const { child, frames, hooks, adapter } = fixture();
		if (reason === "oversized") child.stdout.write(Buffer.from(`${"x".repeat(32 * 1024 + 1)}\n`));
		if (reason === "eof") child.stdout.emit("end");
		if (reason === "error") child.emit("error", new Error("private diagnostics"));
		if (reason === "hangup") adapter.hangup();
		expect(hooks.closed).toHaveBeenCalledExactlyOnceWith();
		expect(child.kill).toHaveBeenCalledOnce();
		expect(frames.slice(1)).toEqual(reason === "hangup" ? [{ type: "hangup" }] : []);
	}
});
