import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import type { VoiceCallInput } from "../../../lib/voice.js";
import { matchesTrustedLocalSfu, openVoiceStdio, type TrustedLocalSfuPolicy, type TrustedLocalVoiceJoin } from "../voice-stdio.js";
import { fixtureJoin } from "../../../tests/matrix/voice-fixture.js";

const launch = { executable: "/fixture/python", args: ["worker.py"], env: { LANG: "C" } };
const join = fixtureJoin();
const encryptedReady = { type: "ready", encrypted: true };
const trustedPolicy = { sfuUrl: "wss://media.example.invalid", sfuRoom: "fixture-room" } satisfies TrustedLocalSfuPolicy;
const localJoin: TrustedLocalVoiceJoin = { url: trustedPolicy.sfuUrl, token: "fixture-only", peer: "fixture-peer", policy: "trusted-local-sfu", sfuRoom: trustedPolicy.sfuRoom };
const trustedReady = { type: "ready", encrypted: false, policy: "trusted-local-sfu", dtlsSrtp: true, sfuRoom: trustedPolicy.sfuRoom };
const plainHooks: VoiceCallInput = { start: vi.fn(), final: vi.fn(), disconnected: vi.fn(), released: vi.fn() };

const trustedAdmission = (readyIn = 10_000) => ({ ...trustedPolicy, readyBy: Date.now() + readyIn });

function trustedFixture(readyIn?: number) {
	const frames: unknown[] = [];
	const child = Object.assign(new EventEmitter(), {
		stdin: new Writable({ write: (bytes, _, done) => { frames.push(JSON.parse(bytes.toString())); done(); } }),
		stdout: new PassThrough(), kill: vi.fn(),
	});
	const begin = vi.fn(() => child);
	const start = vi.fn<VoiceCallInput["start"]>(() => true);
	const final = vi.fn<VoiceCallInput["final"]>(() => true);
	const hooks = { start, final, disconnected: vi.fn(), released: vi.fn() };
	const adapter = openVoiceStdio(launch, localJoin, hooks, begin, trustedAdmission(readyIn));
	if (!adapter) throw new Error("fixture adapter did not start");
	const feed = (...events: object[]) => child.stdout.write(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
	return { child, frames, hooks, adapter, begin, feed };
}

function fixture(overrides: Partial<Pick<VoiceCallInput, "start" | "final" | "audio">> = {}) {
	const frames: unknown[] = [];
	const child = Object.assign(new EventEmitter(), {
		stdin: new Writable({ write: (bytes, _, done) => { frames.push(JSON.parse(bytes.toString())); done(); } }),
		stdout: new PassThrough(), kill: vi.fn(),
	});
	const begin = vi.fn(() => child);
	const start = vi.fn<VoiceCallInput["start"]>(overrides.start ?? (() => true));
	const final = vi.fn<VoiceCallInput["final"]>(overrides.final ?? (() => true));
	const hooks = { start, final, audio: overrides.audio, disconnected: vi.fn(), released: vi.fn() };
	const adapter = openVoiceStdio({ ...launch, audio: hooks.audio ? "pcm-v1" : undefined }, join, hooks, begin);
	if (!adapter) throw new Error("fixture adapter did not start");
	const feed = (...events: object[]) => child.stdout.write(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
	return { child, frames, hooks, adapter, begin, feed };
}

it("requires local speech and matching encrypted PCM readiness without protocol downgrade", () => {
	const begin = vi.fn();
	expect(openVoiceStdio({ ...launch, audio: "pcm-v1" }, join, plainHooks, begin)).toBeUndefined();
	expect(begin).not.toHaveBeenCalled();
	for (const ready of [encryptedReady, { ...trustedReady, audio: "pcm-v1" }]) {
		const audio = vi.fn();
		const { feed, child } = fixture({ audio });
		feed(ready, { type: "start", id: 1 }, { type: "audio", id: 1, pcm: "AAA=" });
		expect(child.kill).toHaveBeenCalledOnce();
		expect(audio).not.toHaveBeenCalled();
	}
});

it("waits for matching playback completion, not pipe acceptance or an interrupted turn's acknowledgement", async () => {
	const { adapter, feed, child } = fixture({ audio: vi.fn() });
	feed({ ...encryptedReady, audio: "pcm-v1" });
	const first = new AbortController();
	const interrupted = adapter.play?.(1, Buffer.alloc(2), first.signal);
	first.abort();
	await interrupted;
	const finished = vi.fn();
	const next = adapter.play?.(2, Buffer.alloc(2), new AbortController().signal).then(finished);
	feed({ type: "played", id: 1 });
	await new Promise(resolve => setImmediate(resolve));
	expect(finished).not.toHaveBeenCalled();
	feed({ type: "played", id: 2 });
	await next;
	expect(finished).toHaveBeenCalledOnce();
	child.emit("close");
});

it("waits for backpressure after interruption without sending canceled audio or accepting premature ACKs", async () => {
	let flush!: () => void;
	const sent: number[] = [];
	const child = Object.assign(new EventEmitter(), {
		stdin: new Writable({ highWaterMark: 1024, write(bytes, _, done) {
			const frame = JSON.parse(bytes.toString());
			if (frame.type === "audio") sent.push(frame.id);
			if (frame.id === 1) flush = done;
			else done();
		} }),
		stdout: new PassThrough(), kill: vi.fn(),
	});
	const adapter = openVoiceStdio({ ...launch, audio: "pcm-v1" }, join, { ...plainHooks, audio: vi.fn() }, () => child);
	if (!adapter?.play) throw new Error("missing PCM adapter");
	const feed = (frame: object) => child.stdout.write(`${JSON.stringify(frame)}\n`);
	feed({ ...encryptedReady, audio: "pcm-v1" });
	for (const id of [1, 2]) {
		const controller = new AbortController();
		const pending = adapter.play(id, Buffer.alloc(2048), controller.signal);
		controller.abort();
		await pending;
		expect(child.stdin.listenerCount("drain")).toBe(0);
	}
	const finished = vi.fn();
	const next = adapter.play(3, Buffer.alloc(2), new AbortController().signal).then(finished);
	feed({ type: "played", id: 3 });
	expect(sent).toEqual([1]);
	expect(child.stdin.listenerCount("drain")).toBe(1);
	flush();
	await new Promise(resolve => setImmediate(resolve));
	expect(sent).toEqual([1, 3]);
	expect(finished).not.toHaveBeenCalled();
	feed({ type: "played", id: 3 });
	await next;
	expect(child.kill).not.toHaveBeenCalled();
	child.emit("close");
});

it.each(["timeout", "eof", "close"])("settles pending audio on %s but releases only on child close", async (event) => {
	vi.useFakeTimers();
	try {
		const { adapter, feed, child, hooks } = fixture({ audio: vi.fn() });
		feed({ ...encryptedReady, audio: "pcm-v1" });
		const pending = adapter.play?.(1, Buffer.alloc(2), new AbortController().signal);
		if (event === "timeout") vi.advanceTimersByTime(65_000);
		else if (event === "eof") child.stdout.emit("end");
		else child.emit("close");
		await pending;
		expect(hooks.disconnected).toHaveBeenCalledOnce();
		if (event !== "close") {
			expect(child.kill).toHaveBeenCalledOnce();
			expect(hooks.released).not.toHaveBeenCalled();
			child.emit("close");
		}
		expect(hooks.released).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	} finally { vi.useRealTimers(); }
});

it("bounds PCM frames across fragments before a newline arrives", () => {
	const { child, feed } = fixture({ audio: vi.fn() });
	feed({ ...encryptedReady, audio: "pcm-v1" });
	child.stdout.write(Buffer.alloc(320_064, 65));
	child.stdout.write(Buffer.alloc(320_064, 65));
	expect(child.kill).not.toHaveBeenCalled();
	child.stdout.write("A");
	expect(child.kill).toHaveBeenCalledOnce();
});

it("rejects noncanonical, misaligned, empty and oversized PCM", () => {
	for (const pcm of ["AAB=", "AA==", "", Buffer.alloc(480_002).toString("base64")]) {
		const audio = vi.fn();
		const { feed, child } = fixture({ audio });
		feed({ ...encryptedReady, audio: "pcm-v1" }, { type: "start", id: 1 }, { type: "audio", id: 1, pcm });
		expect(child.kill).toHaveBeenCalledOnce();
		expect(audio).not.toHaveBeenCalled();
	}
});

it("rejects an insecure grant URL before starting the process", () => {
	const begin = vi.fn();
	expect(openVoiceStdio(launch, { ...join, url: "ws://example.invalid" }, { start: vi.fn(), final: vi.fn(), disconnected: vi.fn(), released: vi.fn() }, begin)).toBeUndefined();
	expect(begin).not.toHaveBeenCalled();
});

it("does not start without distinct, well-formed sender keys and permitted indexes", () => {
	for (const mediaKeys of [
		{ ...join.mediaKeys, local: { ...join.mediaKeys.local, index: 1 } },
		{ ...join.mediaKeys, remote: { ...join.mediaKeys.remote, index: 256 } },
		{ ...join.mediaKeys, remote: { ...join.mediaKeys.remote, key: join.mediaKeys.local.key } },
		{ ...join.mediaKeys, remote: { ...join.mediaKeys.remote, key: `${join.mediaKeys.remote.key.slice(0, -3)}B==` } },
	]) {
		const begin = vi.fn();
		expect(openVoiceStdio(launch, { ...join, mediaKeys }, { start: vi.fn(), final: vi.fn(), disconnected: vi.fn(), released: vi.fn() }, begin)).toBeUndefined();
		expect(begin).not.toHaveBeenCalled();
	}
});

it("keeps grant and keys on stdin and routes accepted start/final frames to the hooks", () => {
	const { child, frames, hooks, begin, feed } = fixture();
	expect(begin).toHaveBeenCalledExactlyOnceWith({ ...launch, args: [...launch.args, "--require-e2ee"] });
	expect(frames).toEqual([{ type: "join", ...join }]);
	child.stdout.write(Buffer.from('{"ty'));
	child.stdout.write(Buffer.from('pe":"ready","encrypted":true}\n'));
	feed({ type: "start", id: 10 }, { type: "turn", id: 10, text: "first" }, { type: "start", id: 12 }, { type: "turn", id: 12, text: " next " });
	expect(hooks.start.mock.calls.map(([id]) => id)).toEqual([10, 12]);
	expect(hooks.final.mock.calls.map(([id, text]) => [id, text])).toEqual([[10, "first"], [12, "next"]]);
});

it("writes bounded replies for the given id, dropping invalid sender output", () => {
	const { frames, adapter, feed } = fixture();
	feed(encryptedReady, { type: "start", id: 12 }, { type: "turn", id: 12, text: "ok" });
	adapter.reply(12, "new");
	adapter.reply(12, "x".repeat(2_001));
	adapter.reply(-1, "bad");
	expect(frames.slice(1)).toEqual([{ type: "reply", id: 12, text: "new" }]);
});

it.each([
	[{ type: "turn", id: 1, text: "no ready" }],
	[{ type: "ready" }],
	[{ type: "ready", encrypted: false }],
	[encryptedReady, { type: "start", id: -1 }],
	[encryptedReady, encryptedReady],
	[encryptedReady, { type: "start", id: 1 }, { type: "turn", id: 1, text: "x".repeat(4_001) }],
	[encryptedReady, { type: "start", id: 1 }, { type: "reply", id: 1, text: "unsolicited" }],
])("disconnects on invalid frames %j", (...events) => {
	const { child, hooks, feed } = fixture();
	feed(...events);
	expect(hooks.disconnected).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
});

it("disconnects when the core rejects a start", () => {
	const { child, hooks, feed } = fixture({ start: () => false });
	feed(encryptedReady, { type: "start", id: 1 });
	expect(hooks.disconnected).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
});

it("disconnects when the core rejects a final transcript", () => {
	const { child, hooks, feed } = fixture({ final: () => false });
	feed(encryptedReady, { type: "start", id: 1 }, { type: "turn", id: 1, text: "hi" });
	expect(hooks.disconnected).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
});

it("kills a child that never becomes ready", () => {
	vi.useFakeTimers();
	try {
		const { child, hooks } = fixture();
		vi.advanceTimersByTime(10_000);
		expect(child.kill).toHaveBeenCalledOnce();
		expect(hooks.disconnected).toHaveBeenCalledOnce();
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
		expect(hooks.disconnected).toHaveBeenCalledExactlyOnceWith();
		expect(child.kill).toHaveBeenCalledOnce();
		expect(frames.slice(1)).toEqual(reason === "hangup" ? [{ type: "hangup" }] : []);
	}
});

it("fires released only when the child actually closes, after logical stop", () => {
	const { child, hooks, feed } = fixture();
	feed(encryptedReady, { type: "start", id: 1 }, { type: "end" });
	expect(hooks.disconnected).toHaveBeenCalledOnce();
	expect(hooks.released).not.toHaveBeenCalled();
	child.emit("close");
	expect(hooks.released).toHaveBeenCalledOnce();
});

it("trusted-local launches --trusted-local-sfu, joins without mediaKeys, and accepts the trusted ready contract", () => {
	const { frames, hooks, begin, feed } = trustedFixture();
	expect(begin).toHaveBeenCalledExactlyOnceWith({ ...launch, args: [...launch.args, "--trusted-local-sfu"] });
	expect(frames).toEqual([{ type: "join", ...localJoin, url: new URL(localJoin.url).href }]);
	feed(trustedReady, { type: "start", id: 1 }, { type: "turn", id: 1, text: "ok" });
	expect(hooks.start).toHaveBeenCalledExactlyOnceWith(1);
	expect(hooks.final.mock.calls).toEqual([[1, "ok"]]);
});

it("matchesTrustedLocalSfu pins exactly the canonical wss URL", () => {
	expect(matchesTrustedLocalSfu("wss://media.example.invalid", trustedPolicy)).toBe(true);
	for (const url of ["ws://media.example.invalid", "https://media.example.invalid", "wss://u:p@media.example.invalid", "wss://media.example.invalid?x=1", "wss://media.example.invalid#frag", "wss://other.example.invalid"]) {
		expect(matchesTrustedLocalSfu(url, trustedPolicy)).toBe(false);
	}
	expect(matchesTrustedLocalSfu("wss://media.example.invalid", { ...trustedPolicy, sfuUrl: "" })).toBe(false);
});

it("rejects a trusted-local join that does not exactly match the SFU pin", () => {
	const begin = vi.fn();
	for (const wrong of [{ url: "wss://other.example.invalid" }, { sfuRoom: "other-room" }]) {
		expect(openVoiceStdio(launch, { ...localJoin, ...wrong }, plainHooks, begin, trustedAdmission())).toBeUndefined();
	}
	expect(begin).not.toHaveBeenCalled();
});

it("requires the explicit trusted-local policy; a policy-carrying join without it is rejected by default E2EE", () => {
	const begin = vi.fn();
	expect(openVoiceStdio(launch, localJoin, plainHooks, begin)).toBeUndefined();
	expect(begin).not.toHaveBeenCalled();
});

it.each([
	[{ type: "ready", encrypted: false, policy: "trusted-local-sfu" }],
	[{ ...trustedReady, dtlsSrtp: false }],
	[{ ...trustedReady, encrypted: true }],
	[{ ...trustedReady, sfuRoom: "other-room" }],
	[trustedReady, trustedReady],
])("disconnects on invalid trusted-ready %j", (...events) => {
	const { child, hooks, feed } = trustedFixture();
	feed(...events);
	expect(hooks.disconnected).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
});

it("rejects a trusted-local grant carrying mediaKeys or conflicting policy flags", () => {
	const mixedGrant = { ...localJoin, mediaKeys: { local: { index: 0, key: Buffer.alloc(16, 1).toString("base64") }, remote: { index: 4, key: Buffer.alloc(16, 2).toString("base64") } } } as unknown as TrustedLocalVoiceJoin;
	const begin = vi.fn();
	expect(openVoiceStdio(launch, mixedGrant, plainHooks, begin, trustedAdmission())).toBeUndefined();
	expect(begin).not.toHaveBeenCalled();
	const begin2 = vi.fn();
	const conflicting = { ...launch, args: [...launch.args, "--require-e2ee"] };
	expect(openVoiceStdio(conflicting, localJoin, plainHooks, begin2, trustedAdmission())).toBeUndefined();
	expect(begin2).not.toHaveBeenCalled();
});

it("closes a trusted child that has not become ready before the issuer receipt expires", () => {
	vi.useFakeTimers();
	try {
		const { child, hooks, feed } = trustedFixture(5_000);
		vi.advanceTimersByTime(5_001);
		feed(trustedReady, { type: "start", id: 1 }, { type: "turn", id: 1, text: "late" });
		expect(child.kill).toHaveBeenCalledOnce();
		expect(hooks.disconnected).toHaveBeenCalledOnce();
		expect(hooks.final).not.toHaveBeenCalled();
	} finally { vi.useRealTimers(); }
});

it("rejects a local flag in default E2EE mode", () => {
	const begin = vi.fn();
	const localFlag = { ...launch, args: [...launch.args, "--trusted-local-sfu"] };
	expect(openVoiceStdio(localFlag, join, plainHooks, begin)).toBeUndefined();
	expect(begin).not.toHaveBeenCalled();
});
