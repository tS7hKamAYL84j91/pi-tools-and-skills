import { expect, it, vi } from "vitest";
import { createVoiceManager, MAX_VOICE_REPLY, type VoiceCallInput, type VoiceReasoning } from "../../lib/voice.js";

function bearer() {
	let input!: VoiceCallInput;
	const output = { reply: vi.fn(), play: vi.fn(async () => {}), hangup: vi.fn() };
	return {
		launch: vi.fn((hooks: VoiceCallInput) => { input = hooks; return output; }),
		get input() { return input; }, output,
	};
}

it("serializes reasoning, drops superseded turns and ignores stale or duplicate delivery without Pi", async () => {
	const manager = createVoiceManager();
	const call = bearer();
	let resume!: () => void;
	const wait = new Promise<void>(resolve => { resume = resolve; });
	const answer = vi.fn<VoiceReasoning["answer"]>(async (text, _signal, deliver) => {
		if (text === "first") await wait;
		await deliver(`answer: ${text}`);
		await deliver("duplicate");
	});
	const reasoning = { answer, close: vi.fn() };
	manager.open(call.launch, { reasoning, current: () => true });
	for (const [id, text] of [[1, "first"], [2, "queued"], [3, "latest"]] as const) {
		expect(call.input.start(id)).toBe(true);
		expect(call.input.final(id, text)).toBe(true);
	}
	expect(call.input.final(3, "duplicate")).toBe(false);
	expect(answer).toHaveBeenCalledOnce();
	expect(answer.mock.calls[0]?.[1].aborted).toBe(true);
	resume();
	await vi.waitFor(() => expect(call.output.reply).toHaveBeenCalledExactlyOnceWith(3, "answer: latest"));
	expect(answer.mock.calls.map(([text]) => text)).toEqual(["first", "latest"]);
	manager.hangup();
	expect(reasoning.close).toHaveBeenCalledOnce();
	expect(call.output.hangup).toHaveBeenCalledOnce();
	expect(manager.isIdle()).toBe(false);
	call.input.released();
	expect(manager.isIdle()).toBe(true);
});

it("keeps one lease across PCM playback, disconnect and pending delivery even after transport release", async () => {
	const manager = createVoiceManager();
	const call = bearer();
	const other = bearer();
	let finish!: () => void;
	call.output.play.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
	const speech = { transcribe: vi.fn(async () => "spoken"), synthesize: vi.fn(async () => Buffer.from([3, 4])) };
	const reasoning: VoiceReasoning = { answer: (text, _signal, deliver) => deliver(`reply: ${text}`), close: vi.fn() };
	const ports = { reasoning, speech, current: () => true };
	manager.open(call.launch, ports);
	expect(call.input.start(1)).toBe(true);
	expect(call.input.audio?.(1, Buffer.from([1, 2]))).toBe(true);
	await vi.waitFor(() => expect(call.output.play).toHaveBeenCalledExactlyOnceWith(1, Buffer.from([3, 4]), expect.any(AbortSignal)));
	expect(speech.synthesize).toHaveBeenCalledWith("reply: spoken", expect.any(AbortSignal));
	expect(call.output.reply).not.toHaveBeenCalled();
	call.input.disconnected();
	call.input.released();
	expect(reasoning.close).toHaveBeenCalledOnce();
	expect(manager.open(other.launch, ports)).toBeUndefined();
	expect(other.launch).not.toHaveBeenCalled();
	finish();
	await vi.waitFor(() => expect(manager.isIdle()).toBe(true));
	expect(manager.open(other.launch, { ...ports, reasoning: { ...reasoning, close: vi.fn() } })).toBeDefined();
	call.input.released();
	expect(manager.isIdle()).toBe(false);
	other.input.disconnected();
	other.input.released();
});

it.each(["one-shot", "empty", "oversize"])("ends a %s answer without accepting another turn", async mode => {
	const call = bearer();
	const manager = createVoiceManager();
	const reasoning: VoiceReasoning = {
		async answer(_text, _signal, deliver) {
			if (mode !== "one-shot") await deliver(mode === "empty" ? " " : "x".repeat(MAX_VOICE_REPLY + 1));
		},
		close: vi.fn(),
	};
	manager.open(call.launch, { reasoning, current: () => true, singleTurn: mode === "one-shot" });
	call.input.start(1);
	call.input.final(1, "question");
	await vi.waitFor(() => expect(call.output.hangup).toHaveBeenCalledOnce());
	expect(call.output.reply).not.toHaveBeenCalled();
	expect(call.input.start(2)).toBe(false);
	call.input.released();
});

it("ignores a detached delivery after the reasoning port returns", async () => {
	const call = bearer();
	const manager = createVoiceManager();
	let late!: (text: string) => Promise<void>;
	const reasoning: VoiceReasoning = { async answer(_text, _signal, deliver) { late = deliver; }, close: vi.fn() };
	manager.open(call.launch, { reasoning, current: () => true });
	call.input.start(1);
	call.input.final(1, "question");
	await new Promise(resolve => setImmediate(resolve));
	await late("stale");
	expect(call.output.reply).not.toHaveBeenCalled();
	manager.hangup();
	call.input.released();
});

it("refuses a stale binding before launch or delivery and does not revive a closed lease", async () => {
	const call = bearer();
	const manager = createVoiceManager();
	let current = false;
	const reasoning: VoiceReasoning = {
		async answer(_text, _signal, deliver) { current = false; await deliver("late"); },
		close: vi.fn(),
	};
	const ports = { reasoning, current: () => current };
	manager.open(call.launch, ports);
	expect(call.launch).not.toHaveBeenCalled();
	current = true;
	manager.open(call.launch, ports);
	call.input.start(1);
	call.input.final(1, "question");
	await vi.waitFor(() => expect(call.output.hangup).toHaveBeenCalledOnce());
	expect(call.output.reply).not.toHaveBeenCalled();
	current = true;
	expect(call.input.start(2)).toBe(false);
	call.input.released();
});
