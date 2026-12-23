import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { connectDesktop } from "../../lib/voice-desktop.js";
import { installVoiceExtension } from "../../extensions/pi-voice/index.js";

async function fixture(mode = "turn") {
	const child = spawn("python3", ["-I", "-B", "tests/voice_desktop_fixture.py", mode], {
		env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "ignore"],
	});
	const lines: string[] = [];
	createInterface({ input: child.stdout }).on("line", line => lines.push(line));
	const exit = once(child, "exit");
	const sessionManager = SessionManager.inMemory(process.cwd());
	const ctx = { sessionManager, hasUI: true, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
		model: { provider: "fixture", id: "original" }, ui: { confirm: vi.fn(async () => true), notify: vi.fn() } };
	const on = vi.fn();
	const registerCommand = vi.fn();
	const emit = (name: string) => { for (const [key, handler] of on.mock.calls) if (key === name) handler({ aborted: false }, ctx); };
	const sendUserMessage = vi.fn((content: string) => {
		sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() });
		const history = JSON.stringify(sessionManager.getBranch());
		const text = content.endsWith("remember amber") ? "noted" : history.includes("remember amber") ? "amber" : "forgotten";
		sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() } as never);
		queueMicrotask(() => emit("agent_settled"));
	});
	const sendMessage = vi.fn((message: { customType: string; content: string; display: boolean }) => {
		sessionManager.appendCustomMessageEntry(message.customType, message.content, message.display);
		const text = message.content.includes("remember amber") ? "noted" : JSON.stringify(sessionManager.getBranch()).includes("remember amber") ? "amber" : "forgotten";
		sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() } as never);
		queueMicrotask(() => emit("agent_settled"));
	});
	const getActiveTools = vi.fn((): string[] => []);
	const desktop = { record: vi.fn(), play: vi.fn() };
	const speech = {
		transcribe: vi.fn(async (pcm: Buffer) => { if (!pcm.includes(Buffer.from([0, 8]))) throw new Error("unexpected fixture audio"); return sendUserMessage.mock.calls.length || sendMessage.mock.calls.length ? "what colour?" : "remember amber"; }),
		synthesize: vi.fn(async (_text: string) => Buffer.alloc(mode === "talk" && sendMessage.mock.calls.length === 1 ? 70560 : 17640, Buffer.from([1, 2]))),
	};
	const owner = installVoiceExtension({ on, registerCommand, sendUserMessage, sendMessage, getActiveTools } as never, { speech, desktop, talkLab: mode === "talk" });
	const command = (args: string) => registerCommand.mock.calls[0]?.[1].handler(args, ctx);
	try {
		emit("session_start");
		await vi.waitFor(() => expect(lines[0]).toContain("Spark voice app this desktop directory"), { timeout: 3000, interval: 1 });
		const dir = lines[0]?.split(" ").at(-1) ?? "";
		await command(`connect ${dir}`);
		await vi.waitFor(async () => { await command("status"); expect(ctx.ui.notify).toHaveBeenCalledWith("Desktop connected"); }, { interval: 1 });
		return { child, dir, exit, command, owner, lines, desktop, speech, sendUserMessage, sendMessage, getActiveTools, ctx };
	} catch (error) { child.kill(); throw error; }
}

it.concurrent("reviews two turns on one Pi branch and plays both back on the initiating endpoint only", async () => {
	const f = await fixture();
	try {
		expect(() => connectDesktop(f.dir, vi.fn())).toThrow();
		for (const turn of [1, 2]) {
			await f.command("thread");
			await vi.waitFor(() => expect(f.lines.filter(line => line === "capturing")).toHaveLength(turn), { interval: 1 });
			expect(f.sendUserMessage).toHaveBeenCalledTimes(turn - 1);
			await f.command("finish");
			await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true), { timeout: 3000, interval: 1 });
			expect(f.sendUserMessage).toHaveBeenCalledTimes(turn);
		}
		expect(f.ctx.ui.confirm).toHaveBeenCalledTimes(5);
		expect(f.speech.synthesize.mock.calls.map(([text]) => text)).toEqual(["noted", "amber"]);
		expect(f.lines.filter(line => line === "played 17640")).toHaveLength(2);
		await f.command("stop");
		expect((await f.exit)[0]).toBe(0);
		await f.command("thread");
		expect(f.desktop.record).not.toHaveBeenCalled();
		expect(f.desktop.play).not.toHaveBeenCalled();
	} finally { f.child.kill(); }
});

it.concurrent("runs two hands-free lab turns in one tool-free branch, pausing, resuming and flushing old playback", async () => {
	const f = await fixture("talk");
	try {
		f.getActiveTools.mockReturnValueOnce(["bash"]);
		await f.command("talk");
		expect(f.ctx.ui.confirm).toHaveBeenCalledOnce();
		await f.command("talk");
		await vi.waitFor(() => expect(f.lines.filter(line => line.startsWith("closed "))).toHaveLength(2), { timeout: 9000, interval: 1 });
		expect(f.ctx.ui.confirm).toHaveBeenCalledTimes(2);
		expect(f.sendUserMessage).not.toHaveBeenCalled();
		expect(f.sendMessage).toHaveBeenCalledTimes(2);
		expect(f.speech.synthesize.mock.calls.map(([text]) => text)).toEqual(["noted", "amber"]);
		const progress = f.lines.filter(line => line.startsWith("played ")).map(line => Number(line.split(" ")[1]));
		expect(progress).toHaveLength(3);
		expect(progress[0]).toBeLessThan(progress[1] ?? 0);
		expect(progress[1]).toBeLessThan(70560);
		expect(progress[2]).toBe(17640);
		await f.command("status");
		const timing = f.ctx.ui.notify.mock.calls.at(-1)?.[0];
		expect(timing).toMatch(/^Desktop voice open firstAudioMs=\d+ pauseMs=\d+ flushMs=\d+$/);
		if (process.env.VOICE_TEST_METRICS === "1") process.stdout.write(`Synthetic endpoint: ${timing}\n`);
		await f.command("stop");
		expect((await f.exit)[0]).toBe(0);
		expect(f.owner.isIdle()).toBe(true);
	} finally { f.child.kill(); }
}, 12000);

it.concurrent.each(["oversize", "short", "encoding", "index", "stall"])("closes the private audio channel on malformed frames or stalled flush: %s", async mode => {
	const child = spawn("python3", ["-I", "-B", "scripts/voice-stdio.py"], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const close = vi.fn();
	try {
		const { path } = JSON.parse((await lines.next()).value ?? "");
		const device = connectDesktop(path, close);
		await lines.next();
		child.stdin.write('{"type":"ready","version":1}\n');
		await vi.waitFor(() => expect(device.isReady()).toBe(true), { interval: 1 });
		const controller = new AbortController();
		const playing = mode === "index" || mode === "stall";
		const pending = playing ? device.play(Buffer.alloc(1600), controller.signal) : device.record(controller.signal);
		const failed = expect(pending).rejects.toThrow("Desktop audio link unavailable");
		const request = JSON.parse((await lines.next()).value ?? "");
		if (mode === "stall") controller.abort();
		else if (mode === "oversize") child.stdin.write("x".repeat(1201));
		else child.stdin.write(`${JSON.stringify({ id: request.id, at: 100, type: playing ? "progress" : "mic", index: 1,
			pcm: mode === "short" ? "AAA=" : `${Buffer.alloc(640).toString("base64")}!` })}\n`);
		await failed;
		expect(close).toHaveBeenCalledOnce();
		expect(device.isReady()).toBe(false);
	} finally { child.stdin.end(); child.kill(); }
});

it.concurrent.each(["fault", "stop"])("fails closed on desktop %s during capture, never using the Spark microphone", async mode => {
	const f = await fixture(mode);
	try {
		await f.command("thread");
		if (mode === "stop") await f.command("stop");
		await f.exit;
		await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true), { interval: 1 });
		await f.command("thread");
		expect(f.speech.transcribe).not.toHaveBeenCalled();
		expect(f.sendUserMessage).not.toHaveBeenCalled();
		expect(f.desktop.record).not.toHaveBeenCalled();
	} finally { f.child.kill(); }
});
