import { afterEach, expect, it, vi } from "vitest";
import { installSpeakNext } from "../../extensions/pi-voice/index.js";
import { piper, run } from "../../extensions/pi-voice/local.js";

vi.mock("../../extensions/pi-voice/local.js", () => ({ piper: vi.fn(), run: vi.fn(), desktopAudio: {}, localSpeech: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

function graph() {
	const item = (id: number, type: string, props: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		({ id, type: `PipeWire:Interface:${type}`, info: { props, ...extra } });
	return [
		item(1, "Node", { "object.serial": 101, "media.class": "Audio/Sink", "node.name": "auto_null" }),
		item(2, "Node", { "object.serial": 102, "media.class": "Stream/Input/Audio" }),
		...["FL", "FR"].flatMap((channel, i) => [
			item(3 + i, "Port", { "node.id": 1, "port.direction": "out", "port.monitor": true, "audio.channel": channel }),
			item(5 + i, "Port", { "node.id": 2, "port.direction": "in", "audio.channel": channel }),
			item(7 + i, "Link", {}, { state: "active", "output-node-id": 1, "input-node-id": 2, "output-port-id": 3 + i, "input-port-id": 5 + i }),
		]),
	];
}

function fixture() {
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
	const on = vi.fn();
	const registerCommand = vi.fn();
	const nodes = graph();
	const pcm = Buffer.from([1, 2]);
	vi.mocked(piper).mockResolvedValue(pcm);
	vi.mocked(run).mockImplementation(async file => file === "/usr/bin/pw-dump" ? Buffer.from(JSON.stringify(nodes)) : Buffer.alloc(0));
	installSpeakNext({ on, registerCommand } as never, { sessionId: "one", piper: "/fixture/piper", model: "/fixture/voice.onnx", sinkSerial: 101, playbackSerial: 102 });
	const branch: { id: string; type: string; message?: object }[] = [{ type: "custom", id: "origin" }];
	const ctx = { hasUI: true, ui: { notify: vi.fn() }, isIdle: () => true, isProjectTrusted: () => true,
		hasPendingMessages: () => false, sessionManager: { getBranch: () => branch, getLeafId: () => branch.at(-1)?.id,
			getSessionId: vi.fn(() => "one") } };
	const emit = (type: string, event = {}) => on.mock.calls.find(([key]) => key === type)?.[1](event, ctx);
	const command = (args = "") => registerCommand.mock.calls[0]?.[1].handler(args, ctx);
	const start = (source = "interactive", messageType = "user") => {
		emit("input", { text: "say amber", source });
		emit("before_agent_start", { messageType, prompt: "say amber" });
		branch.push({ type: "message", id: "input", message: { role: "user", content: [{ type: "text", text: "say amber" }] } });
	};
	const settle = (aborted = false) => {
		branch.push({ type: "message", id: "answer", message: { role: "assistant", stopReason: "stop",
			content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "Amber seven" }] } });
		emit("agent_settled", { aborted });
	};
	return { command, emit, start, settle, ctx, branch, nodes, pcm };
}

it("speaks one settled interactive text reply through the pinned PipeWire serial and disarms", async () => {
	const f = fixture();
	await f.command();
	f.start();
	expect(run).not.toHaveBeenCalled();
	f.settle();
	await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
	expect(piper).toHaveBeenCalledExactlyOnceWith("/fixture/piper", "/fixture/voice.onnx", "Amber seven", expect.any(AbortSignal));
	expect(run).toHaveBeenLastCalledWith("/usr/bin/pw-play", ["--remote=pipewire-0", "--target=101", '--properties={"node.dont-fallback":true,"node.dont-reconnect":true,"node.dont-move":true,"node.follow-default-target":false}',
		"--rate=22050", "--channels=1", "--format=s16", "-"], f.pcm, 0, expect.any(AbortSignal));
	f.start(); f.settle();
	expect(run).toHaveBeenCalledTimes(3);
});

it.each(["extension", "rpc", "custom", "tool", "notification", "queued", "abort", "session", "wrong origin", "tree", "worker", "timeout"])("ignores %s work", async mode => {
	vi.useFakeTimers();
	const f = fixture();
	if (mode === "wrong origin") f.ctx.sessionManager.getSessionId.mockReturnValue("other");
	if (mode === "worker") vi.stubEnv("PI_PANOPTICON_PARENT_ID", "worker");
	await f.command();
	if (mode === "timeout") vi.advanceTimersByTime(120001);
	f.start(mode === "extension" || mode === "rpc" ? mode : "interactive", mode === "custom" ? "custom" : "user");
	if (mode === "tool") f.emit("tool_execution_start");
	if (mode === "notification") f.branch.push({ type: "custom_message", id: "matrix" });
	if (mode === "queued") f.emit("input", { text: "another", source: "interactive", streamingBehavior: "followUp" });
	if (mode === "session") f.ctx.sessionManager.getSessionId.mockReturnValue("other");
	if (mode === "tree") f.emit("session_tree");
	f.settle(mode === "abort");
	expect(run).not.toHaveBeenCalled();
	expect(piper).not.toHaveBeenCalled();
});

it.each(["stop", "session_shutdown", "session_tree", "model_select"])("cancels pending synthesis on %s", async mode => {
	const f = fixture();
	let finish!: (pcm: Buffer) => void;
	vi.mocked(piper).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
	await f.command(); f.start(); f.settle();
	await vi.waitFor(() => expect(piper).toHaveBeenCalledOnce());
	if (mode === "stop") await f.command("stop"); else f.emit(mode);
	expect(vi.mocked(piper).mock.calls[0]?.[3].aborted).toBe(true);
	finish(f.pcm);
	await new Promise(resolve => setImmediate(resolve));
	expect(run).toHaveBeenCalledOnce();
});

it.each(["leading", "duplicate", "late", "wrong prompt"])("checks the exact interactive turn with a %s system patch", async mode => {
	const f = fixture();
	await f.command();
	f.start();
	const patch = { type: "message", id: "patch", message: { role: "system", content: [] } };
	if (mode === "wrong prompt") f.branch[1]!.message = { role: "user", content: "another prompt" };
	f.branch.splice(mode === "late" ? 2 : 1, 0, patch);
	if (mode === "duplicate") f.branch.splice(1, 0, { ...patch, id: "second" });
	f.settle();
	await new Promise(resolve => setImmediate(resolve));
	expect(run).toHaveBeenCalledTimes(mode === "leading" ? 3 : 0);
});

it("accepts canonical decimal port IDs but not approximate matches", async () => {
	const f = fixture();
	for (const node of f.nodes) {
		if (node.type.endsWith(":Port")) node.info.props["node.id"] = String(node.info.props["node.id"]);
	}
	await f.command(); f.start(); f.settle();
	await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
});

it.each(["wrong serial", "missing channel", "extra route", "bad port ID", "not a monitor"])("never plays to a default sink on %s", async mode => {
	const f = fixture();
	for (const node of f.nodes) {
		if (node.id === 1 && mode === "wrong serial") node.info.props["object.serial"] = 999;
		if (node.id === 3 && mode === "bad port ID") node.info.props["node.id"] = "01";
		if (node.id === 3 && mode === "not a monitor") node.info.props["port.monitor"] = false;
	}
	if (mode === "missing channel") f.nodes.pop();
	if (mode === "extra route") f.nodes.push(...f.nodes.slice(4, 5));
	await f.command(); f.start(); f.settle();
	await new Promise(resolve => setImmediate(resolve));
	expect(piper).not.toHaveBeenCalled();
	expect(run).toHaveBeenCalledOnce();
});

it("fails without retry when the pinned sink vanishes after both checks but before attachment", async () => {
	const f = fixture();
	let fallback = false;
	vi.mocked(run).mockImplementation(async (file, args) => {
		if (file === "/usr/bin/pw-dump") return Buffer.from(JSON.stringify(f.nodes));
		// Model WirePlumber with a missing target and an available default sink.
		const properties = JSON.parse(args.find(arg => arg.startsWith("--properties="))?.slice("--properties=".length) ?? "{}");
		if (args.includes("--target=101") && properties["node.dont-fallback"] === true) throw new Error("defined target not found");
		fallback = true;
		return Buffer.alloc(0);
	});
	await f.command(); f.start(); f.settle();
	await new Promise(resolve => setImmediate(resolve));
	expect(vi.mocked(run).mock.calls.map(([file]) => file)).toEqual(["/usr/bin/pw-dump", "/usr/bin/pw-dump", "/usr/bin/pw-play"]);
	expect(fallback).toBe(false);
	expect(f.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Speech unavailable"), "warning");
});

it("aborts active playback when the RDP monitor disappears", async () => {
	vi.useFakeTimers();
	const f = fixture();
	let playing: AbortSignal | undefined;
	vi.mocked(run).mockImplementation(async (file, _args, _input, _limit, signal) => {
		if (file === "/usr/bin/pw-dump") return Buffer.from(JSON.stringify(f.nodes));
		playing = signal;
		return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("stopped"))));
	});
	await f.command(); f.start(); f.settle();
	await vi.advanceTimersByTimeAsync(0);
	expect(playing?.aborted).toBe(false);
	f.nodes.pop();
	await vi.advanceTimersByTimeAsync(500);
	expect(playing?.aborted).toBe(true);
});
