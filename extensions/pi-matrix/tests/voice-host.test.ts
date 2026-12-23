import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { bindPiVoice } from "../../pi-voice/lib/session.js";
import type { VoiceCallInput } from "../../../lib/voice.js";
import { bindPiMatrixVoice } from "../voice-host.js";
import { openVoiceStdio } from "../voice-stdio.js";
import { fixtureJoin } from "../../../tests/matrix/voice-fixture.js";

const peer = { roomId: "!private:example.invalid", senderMxid: "@jim:example.invalid" };
const join = fixtureJoin();
const encryptedReady = { type: "ready", encrypted: true };

afterEach(() => vi.unstubAllEnvs());

it("shares one Pi session across Matrix stdio and a fake transport with cross-transport cancellation and isolation", async () => {
	vi.stubEnv("PI_MATRIX_DISABLED", undefined);
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
	const frames: unknown[] = [];
	const makeChild = () => Object.assign(new EventEmitter(), {
		stdin: new Writable({ write: (bytes, _, done) => { frames.push(JSON.parse(bytes.toString())); done(); } }),
		stdout: new PassThrough(), kill: vi.fn(),
	});
	const child = makeChild();
	const secondChild = makeChild();
	const spawn = vi.fn().mockReturnValueOnce(child).mockReturnValueOnce(secondChild);
	const on = vi.fn();
	const core = bindPiVoice({ on } as never, { enabled: true, persona: "You are Gravitas, Jim’s thinking partner." });
	const voice = bindPiMatrixVoice(core, {
		enabled: true, operatorMxid: peer.senderMxid, matrix: { roomId: peer.roomId, trustedSenders: [peer.senderMxid] },
	}, { executable: "/fixture/python", args: [] }, (launch, grant, hooks) => openVoiceStdio(launch, grant, hooks, spawn));
	const handler = (event: string) => on.mock.calls.find(([key]) => key === event)?.[1];
	let fakeInput: VoiceCallInput | undefined;
	const fakeReply = vi.fn();
	const fakeHangup = vi.fn();
	const fakeAdapter = vi.fn((input: VoiceCallInput) => {
		fakeInput = input;
		return { reply: fakeReply, hangup: fakeHangup };
	});
	const reply = (text: string) => ({ stopReason: "stop", content: [{ type: "text", text }] });
	let finishFirst!: (message: ReturnType<typeof reply>) => void;
	const first = new Promise<ReturnType<typeof reply>>((resolve) => { finishFirst = resolve; });
	const streamSimple = vi.fn()
		.mockReturnValueOnce({ result: () => first })
		.mockReturnValueOnce({ result: async () => reply("second answer") });
	const unrelatedAbort = vi.fn();
	const ctx = { model: { id: "current", provider: "fixture" }, modelRegistry: { streamSimple }, isProjectTrusted: () => true, abort: unrelatedAbort };

	expect(voice.accept(peer, join)).toBeUndefined();
	handler("session_start")({}, ctx);
	expect(voice.accept({ ...peer, roomId: "wrong room" }, join)).toBeUndefined();
	expect(voice.accept({ ...peer, senderMxid: "@jim:other.invalid" }, join)).toBeUndefined();
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", "spawned");
	expect(voice.accept(peer, join)).toBeUndefined();
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
	expect(spawn).not.toHaveBeenCalled();
	const handle = voice.accept(peer, join);
	if (!handle) throw new Error("fixture call not admitted");
	expect(voice.accept(peer, join)).toBeUndefined();
	expect(core.open(fakeAdapter)).toBeUndefined();
	expect(fakeAdapter).not.toHaveBeenCalled();
	const feed = (...frames: object[]) => child.stdout.write(frames.map((f) => `${JSON.stringify(f)}\n`).join(""));
	feed(encryptedReady, { type: "start", id: 1 }, { type: "turn", id: 1, text: "first question" });
	feed({ type: "start", id: 2 }, { type: "turn", id: 2, text: "second question" });
	expect(streamSimple.mock.calls[0]?.[2].signal.aborted).toBe(true);
	finishFirst(reply("do not speak"));
	await vi.waitFor(() => expect(frames.slice(1)).toEqual([{ type: "reply", id: 2, text: "second answer" }]), { interval: 1 });
	expect(unrelatedAbort).not.toHaveBeenCalled();
	handle.hangup();
	expect(child.kill).toHaveBeenCalledOnce();
	expect(frames.at(-1)).toEqual({ type: "hangup" });
	expect(voice.accept(peer, join)).toBeUndefined(); // SIGTERM is not process exit.
	child.emit("close");
	expect(voice.accept(peer, join)).toBeDefined();
	handle.hangup();
	expect(secondChild.kill).not.toHaveBeenCalled();
	let finishLast!: (message: ReturnType<typeof reply>) => void;
	const last = new Promise<ReturnType<typeof reply>>((resolve) => { finishLast = resolve; });
	streamSimple.mockReturnValueOnce({ result: () => last });
	secondChild.stdout.write('{"type":"ready","encrypted":true}\n{"type":"start","id":1}\n{"type":"turn","id":1,"text":"pending"}\n');
	handler("session_start")({}, ctx);
	expect(secondChild.kill).toHaveBeenCalledOnce();
	expect(streamSimple.mock.calls[2]?.[2].signal.aborted).toBe(true);
	secondChild.emit("close");
	expect(core.open(fakeAdapter)).toBeUndefined(); // The cancelled Matrix model request has not settled.
	finishLast(reply("do not speak"));
	const fakeLease = await vi.waitFor(() => {
		const call = core.open(fakeAdapter);
		if (!call) throw new Error("waiting for the Matrix model to settle");
		return call;
	}, { interval: 1 });
	expect(voice.accept(peer, join)).toBeUndefined();
	if (!fakeInput) throw new Error("fake adapter did not open");
	streamSimple.mockReturnValueOnce({ result: async () => reply("non-Matrix answer") });
	expect(fakeInput.final(1, "before start")).toBe(false);
	expect(fakeInput.start(1)).toBe(true); // Reuse the disconnected Matrix call's turn ID.
	expect(fakeInput.final(1, "fake question")).toBe(true);
	expect(fakeInput.final(1, "duplicate")).toBe(false);
	await vi.waitFor(() => expect(fakeReply).toHaveBeenCalledExactlyOnceWith(1, "non-Matrix answer"), { interval: 1 });
	expect(frames).not.toContainEqual({ type: "reply", id: 1, text: "do not speak" });
	expect(fakeInput.start(3)).toBe(true);
	expect(fakeInput.final(1, "stale")).toBe(true);
	expect(JSON.parse(streamSimple.mock.calls[3]?.[1].messages[0].content)).toEqual({ transcript: "fake question", previousExchanges: [] });
	voice.close();
	expect(fakeHangup).not.toHaveBeenCalled();
	fakeLease.hangup();
	expect(fakeHangup).toHaveBeenCalledOnce();
	expect(core.open(fakeAdapter)).toBeUndefined();
	fakeInput.released();
	core.close();
	handler("session_start")({}, ctx);
	expect(core.open(fakeAdapter)).toBeUndefined();
});

it("ends a transport acquired after the Matrix adapter revoked itself during launch", () => {
	const on = vi.fn();
	const core = bindPiVoice({ on } as never, { enabled: true });
	const streamSimple = vi.fn(() => ({ result: async () => ({ stopReason: "stop", content: [] }) }));
	on.mock.calls.find(([event]) => event === "session_start")?.[1]({}, {
		isProjectTrusted: () => true, model: {}, modelRegistry: { streamSimple },
	});
	const media = { hangup: vi.fn(), reply: vi.fn() };
	let input: VoiceCallInput | undefined;
	let duringStartup: boolean[] = [];
	const matrix = bindPiMatrixVoice(core, {
		enabled: true, operatorMxid: peer.senderMxid, matrix: { roomId: peer.roomId, trustedSenders: [peer.senderMxid] },
	}, { executable: "/fixture/python", args: [] }, (_launch, _grant, hooks) => {
		input = hooks;
		matrix.close();
		duringStartup = [hooks.start(1), hooks.final(1, "revoked before startup returned")];
		return media;
	});
	expect(matrix.accept(peer, join)).toBeUndefined();
	expect(duringStartup).toEqual([false, false]);
	expect(streamSimple).not.toHaveBeenCalled();
	expect(media.hangup).toHaveBeenCalledOnce();
	expect(input?.start(1)).toBe(false);
	input?.released();
});

it("requires opt-in, project trust, an allowlisted sender, and a direct model route", () => {
	const variants = [
		{ enabled: false, trusted: true, trustedSenders: [peer.senderMxid] },
		{ enabled: true, trusted: false, trustedSenders: [peer.senderMxid] },
		{ enabled: true, trusted: true, trustedSenders: [] },
		{ enabled: true, trusted: true, trustedSenders: [peer.senderMxid], api: "pi-virtual" },
	];
	for (const { enabled, trusted, trustedSenders, api } of variants) {
		const on = vi.fn();
		const wire = vi.fn();
		const core = bindPiVoice({ on } as never, { enabled: true });
		const voice = bindPiMatrixVoice(core, {
			enabled, operatorMxid: peer.senderMxid, matrix: { roomId: peer.roomId, trustedSenders },
		}, { executable: "/fixture/python", args: [] }, wire);
		on.mock.calls.find(([event]) => event === "session_start")?.[1]({}, { isProjectTrusted: () => trusted, model: { api } });
		expect(voice.accept(peer, join)).toBeUndefined();
		expect(wire).not.toHaveBeenCalled();
	}
});
