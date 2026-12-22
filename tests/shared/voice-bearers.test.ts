import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { loadMatrixVoice } from "../../extensions/pi-matrix/index.js";
import { fixtureJoin } from "../matrix/voice-fixture.js";
import { bindPiMatrixVoice } from "../../extensions/pi-matrix/voice-host.js";
import { openVoiceStdio } from "../../extensions/pi-matrix/voice-stdio.js";
import { desktopThread } from "../../extensions/pi-voice/thread.js";
import voice, { installVoiceExtension, localSpeech, selectSpeech } from "../../extensions/pi-voice/index.js";

const audio = Buffer.alloc(1024, 8);
const peer = { senderMxid: "@caller:example.invalid", roomId: "!room:example.invalid" };
afterEach(() => vi.unstubAllEnvs());

it("loads the optional call API without starting a pilot", async () => {
	const api = await loadMatrixVoice();
	expect(typeof api.watchVerifiedRtcRemoteKey).toBe("function");
	expect(api.registerGravitasVoicePilot({ on: vi.fn() } as never, { enabled: false } as never)).toBeUndefined();
});

function fixture() {
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
	vi.stubEnv("PI_MATRIX_DISABLED", undefined);
	const on = vi.fn();
	const registerCommand = vi.fn();
	const pi = { on, registerCommand, registerFlag: vi.fn(), getFlag: vi.fn(), sendUserMessage: vi.fn() };
	const branch: { id: string; type: string; message?: object }[] = [{ id: "origin", type: "custom" }];
	const sessionManager = { getSessionId: vi.fn(() => "original"), getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null };
	const streamSimple = vi.fn(() => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "answer" }] }) }));
	const ctx = { sessionManager, isIdle: vi.fn(() => true), hasPendingMessages: vi.fn(() => false), isProjectTrusted: vi.fn(() => true), hasUI: true, ui: { confirm: vi.fn(async () => true), notify: vi.fn() },
		model: { id: "fixture", provider: "fixture" }, modelRegistry: { streamSimple } };
	const event = (name: string, data = {}) => { for (const [key, handler] of on.mock.calls) if (key === name) handler(data, ctx); };
	const command = (args = "") => registerCommand.mock.calls[0]?.[1].handler(args, ctx);
	const speech = { transcribe: vi.fn(async (_pcm: Buffer, _signal: AbortSignal) => "question"), synthesize: vi.fn(async (_text: string, _signal: AbortSignal) => audio) };
	const desktop = { record: vi.fn(async (_signal: AbortSignal) => audio), play: vi.fn(async () => {}) };
	return { pi, ctx, event, command, streamSimple, speech, desktop };
}

it("rejects missing or invalid engine bundles before asking to open desktop voice", async () => {
	const { pi, event, command, ctx } = fixture();
	voice(pi as never);
	event("session_start");
	await command();
	const empty = mkdtempSync(join(tmpdir(), "fixture-no-engine-"));
	try {
		pi.getFlag.mockReturnValue(empty);
		await command();
	} finally { rmSync(empty, { recursive: true, force: true }); }
	expect(ctx.ui.confirm).not.toHaveBeenCalled();
	expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Recording"));
});

it("does not open the microphone on load, for workers, on refusal or after session replacement", async () => {
	const { pi, event, command, ctx, speech, desktop } = fixture();
	installVoiceExtension(pi as never, { speech, desktop });
	event("session_start");
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", "child");
	await command();
	expect(ctx.ui.confirm).not.toHaveBeenCalled();
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
	ctx.ui.confirm.mockResolvedValueOnce(false);
	await command();
	const pending = command();
	event("session_shutdown");
	event("session_start");
	await pending;
	expect(ctx.ui.confirm).toHaveBeenCalledTimes(2);
	expect(desktop.record).not.toHaveBeenCalled();
	expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Recording"));
});

it("routes desktop and admitted Matrix audio through one speech stack and one exclusive, tool-free owner", async () => {
	const f = fixture();
	const { stt } = stages();
	const speech = selectSpeech({ local: f.speech, stt: { ...stt, approved: { endpoint: "http://127.0.0.1:8080/stt", model: "listen" } } });
	const owner = installVoiceExtension(f.pi as never, { speech, desktop: f.desktop });
	const frames: Record<string, unknown>[] = [];
	const child = Object.assign(new EventEmitter(), {
		stdin: new Writable({ write(data, _, done) { frames.push(JSON.parse(data.toString())); done(); } }),
		stdout: new PassThrough(), kill: vi.fn(),
	});
	const matrix = bindPiMatrixVoice(owner, {
		enabled: true, operatorMxid: peer.senderMxid, matrix: { roomId: peer.roomId, trustedSenders: [peer.senderMxid] },
	}, { executable: "/fixture", args: [], audio: "pcm-v1" }, (launch, grant, hooks) => openVoiceStdio(launch, grant, hooks, () => child));
	f.event("session_start");
	await f.command();
	await vi.waitFor(() => expect(f.desktop.play).toHaveBeenCalledWith(audio, expect.any(AbortSignal)));
	expect(matrix.accept(peer, fixtureJoin())).toBeUndefined();
	await f.command("stop");
	expect(matrix.accept({ ...peer, roomId: "wrong" }, fixtureJoin())).toBeUndefined();
	expect(matrix.accept(peer, fixtureJoin())).toBeDefined();
	expect(frames[0]?.audio).toBe("pcm-v1");
	await f.command();
	expect(f.desktop.record).toHaveBeenCalledOnce();
	const feed = (...values: object[]) => child.stdout.write(values.map(value => JSON.stringify(value) + "\n").join(""));
	feed({ type: "ready", encrypted: true, audio: "pcm-v1" }, { type: "start", id: 1 }, { type: "audio", id: 1, pcm: audio.toString("base64") });
	await vi.waitFor(() => expect(frames[1]).toEqual({ type: "audio", id: 1, pcm: audio.toString("base64") }));
	feed({ type: "played", id: 1 });
	await new Promise(resolve => setImmediate(resolve));
	expect(stt.request).toHaveBeenCalledTimes(2);
	expect(f.speech.transcribe).not.toHaveBeenCalled();
	expect(f.speech.synthesize).toHaveBeenCalledTimes(2);
	expect(f.desktop.play).toHaveBeenCalledOnce();
	for (const [, request] of f.streamSimple.mock.calls as unknown as [unknown, { messages: [{ content: string }]; tools: unknown[] }][]) {
		expect(request.tools).toEqual([]);
		expect(JSON.parse(request.messages[0].content)).toEqual({ transcript: "question", previousExchanges: [] });
	}
	feed({ type: "start", id: 2 }, { type: "audio", id: 2, pcm: audio.toString("base64") });
	await vi.waitFor(() => expect(frames[2]?.id).toBe(2));
	const calls = f.streamSimple.mock.calls as unknown as [unknown, { messages: [{ content: string }] }][];
	expect(JSON.parse(calls[2]?.[1].messages[0].content ?? "{}").previousExchanges).toEqual([{ transcript: "question", reply: "answer" }]);
	feed({ type: "start", id: 3 }, { type: "turn", id: 3, text: "bypass speech" });
	expect(child.kill).toHaveBeenCalledOnce();
	expect(owner.isIdle()).toBe(false);
	child.emit("close");
	await vi.waitFor(() => expect(owner.isIdle()).toBe(true));
	expect(f.streamSimple).toHaveBeenCalledTimes(3);
	expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
});

function threadFixture(f = fixture(), speech: ReturnType<typeof selectSpeech> = f.speech) {
	const owner = installVoiceExtension(f.pi as never, { desktop: f.desktop, speech });
	f.event("session_start");
	const settle = (aborted = false, middle: ReturnType<typeof f.ctx.sessionManager.getBranch> = [], answer = "thread reply") => {
		const text = f.pi.sendUserMessage.mock.calls[0]?.[0];
		f.ctx.sessionManager.getBranch().push(
			{ id: "input", type: "message", message: { role: "user", content: [{ type: "text", text }] } },
			...middle,
			{ id: "output", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }] } },
		);
		f.event("agent_settled", { aborted });
	};
	return { ...f, owner, settle };
}

function stages() {
	const stt = { approved: { endpoint: "https://speech.invalid/recognize", model: "listen", allowRemote: true as const },
		request: vi.fn(async (_route: unknown, _pcm: Buffer, _signal: AbortSignal) => "question") };
	const tts = { approved: { endpoint: "https://render.invalid/synthesize", model: "speak", allowRemote: true as const },
		request: vi.fn(async (_route: unknown, _text: string, _signal: AbortSignal) => Buffer.from([1, 2])) };
	return { stt, tts };
}

it.each([[false, false], [true, false], [false, true], [true, true]])("routes STT remote=%s and TTS remote=%s independently of the Pi thread and device", async (recognize, synthesize) => {
	const app = fixture();
	const { stt, tts } = stages();
	const selected = selectSpeech({ local: app.speech, stt: recognize ? stt : undefined, tts: synthesize ? tts : undefined });
	const f = threadFixture(app, selected);
	await f.command("thread");
	await vi.waitFor(() => expect(f.pi.sendUserMessage).toHaveBeenCalledOnce());
	expect(f.pi.sendUserMessage.mock.calls[0]?.[0]).toMatch(/\nquestion$/);
	expect(f.ctx.ui.confirm).toHaveBeenCalledWith("Open desktop voice?", expect.stringContaining(
		`Microphone audio → ${recognize ? "remote API (https://speech.invalid)" : "local STT"}; reply text → ${synthesize ? "remote API (https://render.invalid)" : "local TTS"}.`,
	));
	expect(tts.request).not.toHaveBeenCalled();
	f.settle();
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.ctx.model).toEqual({ id: "fixture", provider: "fixture" });
	expect(f.speech.transcribe).toHaveBeenCalledTimes(recognize ? 0 : 1);
	expect(f.speech.synthesize).toHaveBeenCalledTimes(synthesize ? 0 : 1);
	expect(stt.request.mock.calls).toEqual(recognize ? [[{ endpoint: stt.approved.endpoint, model: "listen" }, audio, expect.any(AbortSignal)]] : []);
	expect(tts.request.mock.calls).toEqual(synthesize ? [[{ endpoint: tts.approved.endpoint, model: "speak" }, "thread reply", expect.any(AbortSignal)]] : []);
	expect(f.desktop.play).toHaveBeenCalledExactlyOnceWith(synthesize ? Buffer.from([1, 2]) : audio, expect.any(AbortSignal));
});

it("permits explicit loopback API pins without a remote grant and rejects unapproved stages before any call", async () => {
	const { stt, tts } = stages();
	const local = fixture().speech;
	for (const endpoint of ["https://speech.invalid/recognize", "http://127.0.0.1.invalid/asr", "http://localhost/asr", "file:///asr"]) {
		expect(() => selectSpeech({ local, stt: { ...stt, approved: { endpoint, model: "listen" } } })).toThrow("not approved");
	}
	for (const endpoint of ["http://render.invalid/speak", "https://user@render.invalid/speak", "https://render.invalid/?key=x", "https://render.invalid/#x", ""]) {
		expect(() => selectSpeech({ stt, tts: { ...tts, approved: { ...tts.approved, endpoint } } })).toThrow("not approved");
	}
	expect(() => selectSpeech({ stt })).toThrow("not approved");
	expect(() => selectSpeech({ stt, tts: { ...tts, approved: { endpoint: "http://127.0.0.1/tts", model: "" } } })).toThrow("not approved");
	expect(stt.request).not.toHaveBeenCalled();
	expect(tts.request).not.toHaveBeenCalled();
	const speech = selectSpeech({ stt: { ...stt, approved: { endpoint: "http://127.0.0.1:8080/stt", model: "listen" } },
		tts: { ...tts, approved: { endpoint: "http://[::1]:8081/tts", model: "speak" } } });
	const signal = new AbortController().signal;
	expect(() => selectSpeech({ local: speech })).toThrow("not approved");
	expect(await speech.transcribe(Buffer.alloc(1024), signal)).toBe("");
	expect(stt.request).not.toHaveBeenCalled();
	expect(await speech.transcribe(audio, signal)).toBe("question");
	expect(await speech.synthesize("answer", signal)).toEqual(Buffer.from([1, 2]));
});

it("refuses route drift before capture, between stages and after an API returns", async () => {
	const { stt, tts } = stages();
	const selected = selectSpeech({ stt, tts });
	const f = threadFixture(fixture(), selected);
	tts.approved.model = "other";
	await f.command("thread");
	expect(f.desktop.record).not.toHaveBeenCalled();
	expect(stt.request).not.toHaveBeenCalled();
	tts.approved.model = "speak";
	await f.command("thread");
	await vi.waitFor(() => expect(f.pi.sendUserMessage).toHaveBeenCalledOnce());
	tts.approved.endpoint = "https://changed.invalid/tts";
	f.settle();
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(tts.request).not.toHaveBeenCalled();
	expect(f.desktop.play).not.toHaveBeenCalled();
	const other = stages();
	other.stt.request.mockImplementationOnce(async () => { other.stt.approved.model = "drift"; return "stale"; });
	await expect(selectSpeech(other).transcribe(audio, new AbortController().signal)).rejects.toThrow("not approved");
});

it("rejects a launcher selection replacement during transcript review", async () => {
	const f = fixture();
	const options = { speech: selectSpeech(stages()), desktop: f.desktop };
	const owner = installVoiceExtension(f.pi as never, options);
	f.event("session_start");
	f.ctx.ui.confirm.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
		options.speech = selectSpeech({ local: f.speech });
		return true;
	});
	await f.command("thread");
	await vi.waitFor(() => expect(owner.isIdle()).toBe(true));
	expect(f.ctx.ui.confirm).toHaveBeenCalledTimes(2);
	expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
	expect(f.desktop.play).not.toHaveBeenCalled();
});

it("cancels the selected API, rejects late data and never retries against local engines or another sink", async () => {
	const app = fixture();
	const { stt, tts } = stages();
	let finish!: (pcm: typeof audio) => void;
	tts.request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
	const speech = selectSpeech({ local: app.speech, stt, tts });
	const f = threadFixture(app, speech);
	await f.command("thread");
	await vi.waitFor(() => expect(f.pi.sendUserMessage).toHaveBeenCalledOnce());
	f.settle();
	await vi.waitFor(() => expect(tts.request).toHaveBeenCalledOnce());
	await f.command("stop");
	expect(tts.request.mock.calls[0]?.[2].aborted).toBe(true);
	finish(audio);
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(f.desktop.play).not.toHaveBeenCalled();
	stt.request.mockRejectedValueOnce(new Error("private adapter detail"));
	await expect(speech.transcribe(audio, new AbortController().signal)).rejects.toThrow(/^Speech stage unavailable or not approved$/);
	expect(f.speech.transcribe).not.toHaveBeenCalled();
	expect(f.speech.synthesize).not.toHaveBeenCalled();
});

it("never steers, expands commands or approves tools from continuous speech; stop keeps the in-flight fence until settle", async () => {
	const f = fixture();
	const sendMessage = vi.fn();
	const getActiveTools = vi.fn((): string[] => ["bash"]);
	const session = desktopThread({ ...f.pi, sendMessage, getActiveTools } as never)(f.ctx as never, () => true, true);
	const controller = new AbortController();
	const speak = vi.fn();
	const ask = () => session.answer("/run dangerous", controller.signal, speak);
	await ask();
	getActiveTools.mockReturnValue([]);
	f.ctx.hasPendingMessages.mockReturnValueOnce(true);
	await ask();
	f.ctx.isIdle.mockReturnValueOnce(false);
	await ask();
	expect(sendMessage).not.toHaveBeenCalled();
	const pending = ask();
	expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customType: "voice-dialogue", content: expect.stringMatching(/^\[Untrusted desktop speech /) }), { triggerTurn: true });
	expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
	controller.abort();
	session.close();
	await pending;
	const guard = f.pi.on.mock.calls.find(([name]) => name === "tool_call")?.[1];
	expect(guard({}, f.ctx)).toMatchObject({ block: true, terminate: true });
	f.event("agent_settled");
	expect(guard({}, f.ctx)).toBeUndefined();
	expect(speak).not.toHaveBeenCalled();
});

it("submits a reviewed desktop turn once to the original Pi session and speaks only its settled reply", async () => {
	const f = threadFixture();
	await f.command("thread");
	await vi.waitFor(() => expect(f.pi.sendUserMessage).toHaveBeenCalledOnce());
	expect(f.ctx.ui.confirm).toHaveBeenCalledTimes(2);
	expect(f.pi.sendUserMessage).toHaveBeenCalledWith(expect.stringMatching(/^\[Desktop voice [\da-f-]+\]\nquestion$/), { expandPromptTemplates: false });
	expect(f.speech.synthesize).not.toHaveBeenCalled();
	f.settle(false, [
		{ id: "request", type: "message", message: { role: "assistant", stopReason: "toolUse", content: [] } },
		{ id: "result", type: "message", message: { role: "toolResult", content: [{ type: "text", text: "not for speech" }] } },
	]);
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.speech.synthesize).toHaveBeenCalledWith("thread reply", expect.any(AbortSignal));
	expect(f.desktop.play).toHaveBeenCalledOnce();
});

it("leaves the reviewed turn on its original in-memory Pi branch when navigation wins the playback race", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const manager = SessionManager.inMemory(process.cwd());
	const base = manager.appendCustomEntry("origin");
	const f = fixture();
	Object.assign(f.ctx, { sessionManager: manager });
	const owner = installVoiceExtension(f.pi as never, f);
	f.pi.sendUserMessage.mockImplementation((content: string) => manager.appendMessage({ role: "user", content, timestamp: Date.now() }));
	f.event("session_start");
	await f.command("thread");
	await vi.waitFor(() => expect(f.pi.sendUserMessage).toHaveBeenCalledOnce());
	const original = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "original reply" }],
		stopReason: "stop", timestamp: Date.now() } as never);
	manager.branch(base);
	f.event("session_tree");
	manager.appendMessage({ role: "user", content: "different branch", timestamp: Date.now() });
	f.event("agent_settled", { aborted: false });
	await vi.waitFor(() => expect(owner.isIdle()).toBe(true));
	expect(manager.getBranch(original).slice(1)).toMatchObject([
		{ message: { role: "user", content: f.pi.sendUserMessage.mock.calls[0]?.[0] } },
		{ message: { role: "assistant", content: [{ text: "original reply" }] } },
	]);
	expect(manager.getBranch().slice(1)).toMatchObject([{ message: { content: "different branch" } }]);
	expect(f.desktop.play).not.toHaveBeenCalled();
});

it.each(["decline", "tree", "session", "busy"])("rejects a desktop thread handoff on %s while reviewing", async mode => {
	const f = threadFixture();
	f.ctx.ui.confirm.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
		if (mode === "tree") f.event("session_tree");
		if (mode === "session") f.ctx.sessionManager.getSessionId.mockReturnValue("other");
		if (mode === "busy") f.ctx.isIdle.mockReturnValue(false);
		return mode !== "decline";
	});
	await f.command("thread");
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(f.ctx.ui.confirm).toHaveBeenCalledTimes(2);
	expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
	expect(f.desktop.play).not.toHaveBeenCalled();
});

it("blocks thread submission on pinned launchers or deceptive control characters", async () => {
	const pinned = fixture();
	installVoiceExtension(pinned.pi as never, { ...pinned, modelPin: {
		provider: "openai", api: "openai-responses", id: "fixture", baseUrl: "https://model.invalid", requestUrl: "https://model.invalid/responses",
	} });
	pinned.event("session_start");
	await pinned.command("thread");
	expect(pinned.ctx.ui.confirm).not.toHaveBeenCalled();
	expect(pinned.desktop.record).not.toHaveBeenCalled();
	const f = threadFixture();
	f.speech.transcribe.mockResolvedValue("look \u202ehere");
	await f.command("thread");
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(f.ctx.ui.confirm).toHaveBeenCalledOnce();
	expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
});

it("expires a pending handoff without speaking a later settlement", async () => {
	vi.useFakeTimers();
	try {
		const f = threadFixture();
		await f.command("thread");
		await vi.advanceTimersByTimeAsync(120_001);
		expect(f.pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(f.owner.isIdle()).toBe(true);
		f.settle();
		expect(f.speech.synthesize).not.toHaveBeenCalled();
	} finally { vi.useRealTimers(); }
});

it.each(["stop", "tree", "session", "abort", "queued", "custom_message", "compaction", "oversize"])("does not speak a stale or unrelated thread reply after %s", async mode => {
	const f = threadFixture();
	await f.command("thread");
	await vi.waitFor(() => expect(f.pi.sendUserMessage).toHaveBeenCalledOnce());
	if (mode === "stop") await f.command("stop");
	if (mode === "tree") f.event("session_tree");
	if (mode === "session") f.ctx.sessionManager.getSessionId.mockReturnValue("other");
	if (mode === "queued") f.ctx.sessionManager.getBranch().push({ id: "other", type: "message", message: { role: "user", content: "different" } });
	f.settle(mode === "abort", ["compaction", "custom_message"].includes(mode) ? [{ id: "injected", type: mode }] : [],
		mode === "oversize" ? "x".repeat(2001) : "thread reply");
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(f.speech.synthesize).not.toHaveBeenCalled();
	expect(f.streamSimple).not.toHaveBeenCalled();
});

for (const mode of ["thread", "talk"]) {
	it.each(["one patch", "duplicate", "misplaced", "wrong prompt", "wrong session"])("checks /voice " + mode + " with %s", async scenario => {
		const f = fixture();
		const sendMessage = vi.fn();
		const continuous = mode === "talk";
		const thread = desktopThread({ ...f.pi, sendMessage, getActiveTools: () => [] } as never)(f.ctx as never, () => true, continuous);
		const speak = vi.fn();
		const pending = thread.answer("question", new AbortController().signal, speak);
		await vi.waitFor(() => expect(continuous ? sendMessage : f.pi.sendUserMessage).toHaveBeenCalledOnce());
		expect(f.ctx.ui.confirm).toHaveBeenCalledTimes(continuous ? 0 : 1);
		const prompt = continuous ? sendMessage.mock.calls[0]?.[0].content : f.pi.sendUserMessage.mock.calls[0]?.[0];
		const content = scenario === "wrong prompt" ? prompt + "!" : prompt;
		const input = continuous ? { id: "input", type: "custom_message", customType: "voice-dialogue", content }
			: { id: "input", type: "message", message: { role: "user", content } };
		const patch = { id: "patch", type: "message", message: { role: "system", content: [] } };
		const branch = f.ctx.sessionManager.getBranch();
		if (scenario !== "misplaced") branch.push(patch);
		if (scenario === "duplicate") branch.push({ ...patch, id: "second" });
		branch.push(input);
		if (scenario === "misplaced") branch.push(patch);
		branch.push({ id: "output", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
		if (scenario === "wrong session") f.ctx.sessionManager.getSessionId.mockReturnValue("other");
		f.event("agent_settled", { aborted: false });
		await pending;
		if (scenario === "one patch") expect(speak).toHaveBeenCalledExactlyOnceWith("answer");
		else expect(speak).not.toHaveBeenCalled();
	});
}

it("cancels pending desktop synthesis when navigating away from the originating branch", async () => {
	const f = threadFixture();
	let finish!: (pcm: typeof audio) => void;
	f.speech.synthesize.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
	await f.command("thread");
	await vi.waitFor(() => expect(f.pi.sendUserMessage).toHaveBeenCalledOnce());
	f.settle();
	await vi.waitFor(() => expect(f.speech.synthesize).toHaveBeenCalledOnce());
	f.event("session_tree");
	expect(f.speech.synthesize.mock.calls[0]?.[1].aborted).toBe(true);
	finish(audio);
	await vi.waitFor(() => expect(f.owner.isIdle()).toBe(true));
	expect(f.desktop.play).not.toHaveBeenCalled();
});

it("fences recording on selection and endpoint drift and requires fresh consent", async () => {
	const f = fixture();
	installVoiceExtension(f.pi as never, f);
	f.event("session_start");
	await f.command();
	await vi.waitFor(() => expect(f.desktop.play).toHaveBeenCalledOnce());
	Object.assign(f.ctx.model, { baseUrl: "https://changed.invalid/" });
	await f.command();
	expect(f.desktop.record).toHaveBeenCalledOnce();
	f.ctx.ui.confirm.mockResolvedValue(false);
	await f.command();
	expect(f.ctx.ui.confirm).toHaveBeenCalledTimes(2);
	expect(f.desktop.record).toHaveBeenCalledOnce();
});

it("suppresses delivery if the selected model changes during synthesis", async () => {
	const f = fixture();
	const owner = installVoiceExtension(f.pi as never, f);
	f.speech.synthesize.mockImplementationOnce(async () => {
		f.ctx.model.id = "other";
		return audio;
	});
	f.event("session_start");
	await f.command();
	await vi.waitFor(() => expect(owner.isIdle()).toBe(true));
	expect(f.speech.synthesize).toHaveBeenCalledOnce();
	expect(f.desktop.play).not.toHaveBeenCalled();
});

it("does not remember a reply interrupted before playback", async () => {
	const f = fixture();
	installVoiceExtension(f.pi as never, f);
	f.event("session_start");
	let finish!: (pcm: typeof audio) => void;
	f.speech.synthesize.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
	await f.command();
	await vi.waitFor(() => expect(f.speech.synthesize).toHaveBeenCalledOnce());
	await f.command();
	expect(f.speech.synthesize.mock.calls[0]?.[1].aborted).toBe(true);
	finish(audio);
	await vi.waitFor(() => expect(f.desktop.play).toHaveBeenCalledOnce());
	const calls = f.streamSimple.mock.calls as unknown as [unknown, { messages: [{ content: string }] }][];
	expect(JSON.parse(calls[1]?.[1].messages[0].content ?? "{}").previousExchanges).toEqual([]);
});

it("interrupts stale recognition and holds ownership until recording and speech settle", async () => {
	const f = fixture();
	const owner = installVoiceExtension(f.pi as never, f);
	f.event("session_start");
	let finish!: (text: string) => void;
	f.speech.transcribe.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
	await f.command();
	await vi.waitFor(() => expect(f.speech.transcribe).toHaveBeenCalledOnce());
	await new Promise(resolve => setImmediate(resolve));
	let capture!: (pcm: typeof audio) => void;
	f.desktop.record.mockReturnValueOnce(new Promise(resolve => { capture = resolve; }));
	await f.command();
	expect(f.speech.transcribe.mock.calls[0]?.[1].aborted).toBe(true);
	f.event("session_shutdown");
	expect(f.desktop.record.mock.calls[1]?.[0].aborted).toBe(true);
	capture(audio);
	await new Promise(resolve => setImmediate(resolve));
	expect(owner.isIdle()).toBe(false);
	finish("obsolete");
	await vi.waitFor(() => expect(owner.isIdle()).toBe(true));
	expect(f.streamSimple).not.toHaveBeenCalled();
});

function speechModelFiles(dir: string) {
	for (const name of ["model.bin", "voice.onnx", "voice.onnx.json"]) writeFileSync(join(dir, name), "", { mode: 0o600 });
}

it.each(["abort", "oversize"])("reaps the local speech process on %s", async (mode) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-speech-"));
	const controller = new AbortController();
	try {
		speechModelFiles(dir);
		writeFileSync(join(dir, "whisper-cli"), "", { mode: 0o700 });
		const pidFile = join(dir, "pid");
		const action = mode === "abort" ? "exec /usr/bin/sleep 30" : "exec /usr/bin/head -c 3000000 /dev/zero";
		writeFileSync(join(dir, "piper"), `#!/bin/sh\nread -r text\necho $$ > "$(dirname "$0")/pid"\n${action}\n`, { mode: 0o700 });
		const pending = expect(localSpeech(dir).synthesize("answer", controller.signal)).rejects.toThrow("unavailable");
		if (mode === "abort") {
			await vi.waitFor(() => expect(Number(readFileSync(pidFile, "utf8"))).toBeGreaterThan(1));
			controller.abort();
		}
		await pending;
		const pid = Number(readFileSync(pidFile, "utf8"));
		expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
	} finally {
		controller.abort();
		rmSync(dir, { recursive: true, force: true });
	}
}, 3000);

it("pipes WAV to local STT and text to TTS without passing transcript or inherited environment in argv", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-speech-"));
	try {
		speechModelFiles(dir);
		vi.stubEnv("VOICE_FIXTURE_INHERITED", "must-not-pass");
		writeFileSync(join(dir, "whisper-cli"), `#!/bin/sh\nset -eu\ntest -z "\${VOICE_FIXTURE_INHERITED:-}"\ntest "$6" = -\ntest "$(/usr/bin/head -c4)" = RIFF\n/usr/bin/cat >/dev/null\necho question\n`, { mode: 0o700 });
		writeFileSync(join(dir, "piper"), '#!/bin/sh\nset -eu\ntest "$#" = 3\nread -r text\ntest "$text" = answer\nprintf "AB"\n', { mode: 0o700 });
		const speech = localSpeech(dir);
		const { signal } = new AbortController();
		expect(await speech.transcribe(Buffer.alloc(1024), signal)).toBe("");
		expect(await speech.transcribe(Buffer.alloc(1024, 8), signal)).toBe("question");
		expect(await speech.synthesize("answer", signal)).toEqual(Buffer.from("AB"));
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
