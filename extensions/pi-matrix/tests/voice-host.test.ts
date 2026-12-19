import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { bindPiMatrixVoice } from "../voice-host.js";
import { openVoiceStdio } from "../voice-stdio.js";

const peer = { roomId: "!private:example.invalid", senderMxid: "@jim:example.invalid" };
const join = { url: "wss://example.invalid", token: "fixture-only", peer: "fixture-peer" };

afterEach(() => vi.unstubAllEnvs());

it("binds admitted stdio to the current Pi model, cancels only voice, and closes on session replacement", async () => {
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
	const voice = bindPiMatrixVoice({ on } as never, {
		enabled: true, operatorMxid: peer.senderMxid, matrix: { roomId: peer.roomId, trustedSenders: [peer.senderMxid] },
	}, { executable: "/fixture/python", args: [] }, (launch, grant, hooks) => openVoiceStdio(launch, grant, hooks, spawn));
	const handler = (event: string) => on.mock.calls.find(([key]) => key === event)?.[1];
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
	const feed = (...frames: object[]) => child.stdout.write(frames.map((f) => `${JSON.stringify(f)}\n`).join(""));
	feed({ type: "ready" }, { type: "start", id: 1 }, { type: "turn", id: 1, text: "first question" });
	feed({ type: "start", id: 2 }, { type: "turn", id: 2, text: "second question" });
	expect(streamSimple.mock.calls[0]?.[2].signal.aborted).toBe(true);
	finishFirst(reply("do not speak"));
	await vi.waitFor(() => expect(frames.slice(1)).toEqual([{ type: "reply", id: 2, text: "second answer" }]));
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
	secondChild.stdout.write('{"type":"ready"}\n{"type":"start","id":1}\n{"type":"turn","id":1,"text":"pending"}\n');
	handler("session_start")({}, ctx);
	expect(secondChild.kill).toHaveBeenCalledOnce();
	expect(streamSimple.mock.calls[2]?.[2].signal.aborted).toBe(true);
	secondChild.emit("close");
	expect(voice.accept(peer, join)).toBeUndefined(); // The cancelled model request has not settled.
	finishLast(reply("do not speak"));
	await last;
	voice.close();
	handler("session_start")({}, ctx);
	expect(voice.accept(peer, join)).toBeUndefined();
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
		const voice = bindPiMatrixVoice({ on } as never, {
			enabled, operatorMxid: peer.senderMxid, matrix: { roomId: peer.roomId, trustedSenders },
		}, { executable: "/fixture/python", args: [] }, wire);
		on.mock.calls.find(([event]) => event === "session_start")?.[1]({}, { isProjectTrusted: () => trusted, model: { api } });
		expect(voice.accept(peer, join)).toBeUndefined();
		expect(wire).not.toHaveBeenCalled();
	}
});
