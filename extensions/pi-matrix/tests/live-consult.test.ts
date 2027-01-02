import { getChannels, onChannelNotify } from "../../../lib/message-transport.js";
import { lumenMailbox } from "../voice-channel.js";
import { sessionConsult } from "../session-consult.js";
import { EventEmitter } from "node:events";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindConsult, type VoiceUpdate } from "../live-consult.js";
import { openConversation } from "../live-conversation.js";
import { GRAVITAS_PILOT_MODEL } from "../voice-gravitas-pilot.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const tick = () => vi.advanceTimersByTimeAsync(0);
const background = "The owners agreed on the winter timetable at the last meeting.";
const question = "Ask Gravitas which time should we use?";
const clarify = "Which city are you in?";
const answer = "Use the afternoon slot in London.";
const spoken = (text: string, finished = true) => ({ serverContent: { inputTranscription: { text, finished } } });
const tool = (id: string, name = "consult", args = {}) => ({ toolCall: { functionCalls: [{ id, name, args }] } });
const result = (kind: string, text: string) => ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ kind, text }) }] });

function ownerFixture() {
	const lifetime = new AbortController();
	const stream = vi.fn(async () => result("answer", answer));
	const streamSimple = vi.fn((_model, _input, _options) => ({ result: stream }));
	const state = { session: "original", leaf: "first", current: true, idle: true };
	const ctx = {
		mode: "tui", hasUI: true, cwd: "/workspace", isProjectTrusted: () => true,
		model: { ...GRAVITAS_PILOT_MODEL }, modelRegistry: { streamSimple },
		isIdle: () => state.idle, hasPendingMessages: () => false,
		sessionManager: {
			getSessionId: () => state.session, getLeafId: () => state.leaf,
			buildSessionProjection: () => ({ messages: [
				{ role: "user", content: background },
				{ role: "user", content: "short private" },
				{ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hidden deliberation" }] },
				{ role: "toolResult", content: "hidden tool output" },
				{ role: "user", content: "API key: synthetic-private" },
			] }),
		},
	};
	const offered: { update: VoiceUpdate; signal: AbortSignal }[] = [];
	const pin = { sessionId: "original", model: { ...GRAVITAS_PILOT_MODEL }, current: () => state.current,
		onCall: (update: VoiceUpdate, signal: AbortSignal) => offered.push({ update, signal }) };
	const bind = () => bindConsult(ctx as unknown as ExtensionContext, "/workspace", pin, lifetime.signal);
	const consult = bind();
	if (!consult) throw Error("missing fixture binding");
	return { state, ctx, lifetime, pin, bind, consult, streamSimple, stream, offered };
}

async function call(owner = ownerFixture(), backgroundConsult: boolean | "coexist" | "transcript" = false, voiceBriefing?: string, voiceHub = false,
	lumenStartup?: () => { instructions: string; state?: string }) {
	const stop = new AbortController();
	const status = vi.fn();
	const sent: string[] = [];
	class Fake extends EventEmitter {
		bufferedAmount = 0;
		send(text: string) { sent.push(text); }
		terminate = vi.fn(() => this.emit("close"));
	}
	const wire = new Fake();
	const WebSocket = vi.fn(function () { return wire; });
	const drainAudio = vi.fn(async () => {});
	const capture = vi.fn(async () => {}), clear = vi.fn();
	const live = openConversation({ authorize: async () => ({ apiKey: "offline", expiresAt: Date.now() + 640000 }),
		WebSocket: WebSocket as never, consult: owner.consult, backgroundConsult, voiceBriefing, voiceHub, lumenStartup, status, admitted: () => true }, "generation", {
		signal: stop.signal, verify() {}, capture, clear, drainAudio, ready() {}, failed() {},
	});
	const receive = (message: object) => wire.emit("message", Buffer.from(JSON.stringify(message)));
	await tick();
	wire.emit("open");
	receive({ setupComplete: {} });
	await tick();
	return { ...owner, stop, status, sent, live, receive, wire, WebSocket, drainAudio, capture, clear };
}

const natural = "Which timetable did we choose?";
const asr = (text: string) => ({ serverContent: { inputTranscription: { text } } });
const ask = (id: string, text = natural) => tool(id, "consult", { question: text });
type Fixture = Awaited<ReturnType<typeof call>>;
function frames(f: Fixture, count: number, volume: number) {
	for (let i = 0; i < count; i++) {
		f.live.input(Int16Array.from({ length: 320 }, (_, j) => j % 2 ? volume : -volume));
		vi.advanceTimersByTime(20);
	}
}
function speech(f: Fixture) {
	frames(f, 8, 1200);
	frames(f, 15, 0);
}
const replies = (f: Fixture) => f.sent.map(s => JSON.parse(s)).filter(m => m.toolResponse);

it.each(["tool first", "asr first", "before quiet"])("supports natural read-only questions without a final flag: %s", async order => {
	const f = await call();
	frames(f, 8, 1200);
	if (order !== "before quiet") frames(f, 15, 0);
	if (order === "tool first") f.receive(ask("natural"));
	f.receive(asr("Which timetable "));
	f.receive(asr("did we choose?"));
	if (order !== "tool first") f.receive(ask("natural"));
	if (order === "before quiet") {
		expect(f.streamSimple).not.toHaveBeenCalled();
		frames(f, 15, 0);
	}
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.streamSimple.mock.calls[0]?.[1]).toMatchObject({ tools: [] });
	expect(replies(f)[0].toolResponse.functionResponses).toEqual([{ id: "natural", name: "consult", response: { status: "answer", text: answer } }]);
	expect(f.sent.join("")).not.toContain(background);
	f.stop.abort();
});

for (const asyncCall of [false, true]) it.each(["before", "during", "after", "combined", "early ASR", "late cancel", "tool first"])(`keeps a clarification across barge-in (background=${asyncCall}): %s`, async order => {
	const f = await call(ownerFixture(), asyncCall);
	f.stream.mockResolvedValueOnce(result("ask", clarify));
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("one"));
	await tick();
	if (asyncCall) {
		f.receive(complete);
		await vi.advanceTimersByTimeAsync(751);
		expect(pushed(f).map(m => m.kind)).toEqual(["ask"]);
		f.receive(spokenOutput);
	} else expect(f.status).toHaveBeenCalledWith("consult_question");
	if (order === "before") f.receive({ serverContent: { turnComplete: true } });
	if (order !== "after") frames(f, 5, 1200);
	if (order === "early ASR") f.receive(asr("London"));
	if (order === "combined") f.receive({ serverContent: { interrupted: true, inputTranscription: { text: "London" }, turnComplete: true } });
	else f.receive({ serverContent: { interrupted: true } });
	if (order === "late cancel") f.receive({ toolCallCancellation: { ids: ["one"] } });
	if (order === "tool first") f.receive(ask("two", "London"));
	if (order !== "before" && order !== "combined") f.receive({ serverContent: { turnComplete: true } });
	frames(f, 8, 1200);
	frames(f, 15, 0);
	if (order !== "early ASR" && order !== "combined") f.receive(asr("London"));
	if (order !== "tool first") f.receive(ask("two", "London"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledTimes(2);
	expect(JSON.stringify(f.streamSimple.mock.calls[1]?.[1])).toContain(clarify);
	if (asyncCall) {
		f.receive(complete);
		await vi.advanceTimersByTimeAsync(751);
		expect(pushed(f).map(m => m.kind)).toEqual(["ask", "answer"]);
	} else expect(f.status).toHaveBeenCalledWith("consult_answer");
	f.receive({ serverContent: { turnComplete: true } });
	speech(f);
	f.receive(asr("Which week?"));
	f.receive(ask("three", "Which week?"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledTimes(3);
	f.stop.abort();
});

it.each(["work", "repeat"])("refuses overlapping %s even without an interrupt event", async mode => {
	const base = ownerFixture(), route = sessionConsult(true);
	const request = vi.fn(), observeFinal = vi.fn();
	route.replace({ ...base.consult, work: () => ({ pending: () => false, reset() {}, request, observeFinal }) });
	const f = await call({ ...base, consult: route.binding });
	if (mode === "repeat") f.stream.mockResolvedValueOnce(result("ask", clarify));
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("first"));
	await tick();
	speech(f);
	if (mode === "work") f.receive(spoken("Request voice task check the private room membership"));
	f.receive({ serverContent: { turnComplete: true } });
	if (mode === "repeat") f.receive(asr(natural));
	f.receive(mode === "work" ? tool("work", "request_work") : ask("duplicate"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(request).not.toHaveBeenCalled();
	expect(observeFinal).not.toHaveBeenCalled();
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it("settles a same-turn retry without a second notice, inference or disconnection", async () => {
	const f = await call();
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("first", "Other wording?"));
	f.receive(ask("retry"));
	await tick();
	expect(replies(f).map(r => r.toolResponse.functionResponses[0].response.notice)).toEqual([true, false]);
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it("gives one notice, never prompts for retries, and accepts a fresh question after failure", async () => {
	const f = await call();
	const setup = JSON.parse(f.sent[0]!).setup.systemInstruction.parts[0].text;
	expect(setup).not.toContain("ask him to repeat");
	expect(setup).toContain("Do not retry");
	for (const id of ["first", "second", "third", "fourth", "fresh", "later"]) {
		speech(f);
		f.receive(asr(natural));
		f.receive(ask(id, id === "fresh" ? natural : "Different question?"));
		await tick();
		f.receive({ serverContent: { turnComplete: true } });
	}
	const refusal = { status: "unavailable", notice: true, retry: false };
	const silent = { ...refusal, notice: false };
	expect(replies(f).map(r => r.toolResponse.functionResponses[0].response)).toEqual([
		refusal, silent, silent, silent, { status: "answer", text: answer }, refusal,
	]);
	expect(f.status).toHaveBeenCalledWith("consult_mismatch");
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it("correlates a no-prefix spoken clarification in the same conversation", async () => {
	const f = await call();
	f.stream.mockResolvedValueOnce(result("ask", clarify));
	for (const [id, text] of [["a", natural], ["b", "London."]] as const) {
		speech(f);
		f.receive(asr(text));
		f.receive(ask(id, text));
		await tick();
		f.receive({ serverContent: { turnComplete: true } });
	}
	expect(f.streamSimple).toHaveBeenCalledTimes(2);
	const followUp = JSON.stringify(f.streamSimple.mock.calls[1]?.[1]);
	for (const text of [natural, clarify, "London."]) expect(followUp).toContain(text);
	expect(replies(f).map(m => m.toolResponse.functionResponses[0].response.status)).toEqual(["ask", "answer"]);
	expect(f.WebSocket).toHaveBeenCalledOnce();
	f.stop.abort();
});

it.each(["silence", "click", "no mic", "stale", "pre-speech", "mismatch", "partial", "interim", "no ASR", "second segment",
	"owner drift", "overlong", "no end", "model only"])("does not reason on %s evidence", async reason => {
	const f = await call();
	if (reason === "pre-speech") f.receive(asr(natural));
	if (reason === "silence") frames(f, 30, 0);
	else if (reason === "click") { frames(f, 1, 1200); frames(f, 15, 0); }
	else if (reason === "no end") frames(f, 12, 1200);
	else if (reason === "overlong") { frames(f, 751, 1200); frames(f, 15, 0); }
	else if (reason !== "no mic") speech(f);
	if (reason === "stale") await vi.advanceTimersByTimeAsync(4001);
	if (reason === "second segment") speech(f);
	if (reason === "owner drift") f.state.leaf = "other";
	if (reason === "partial") f.receive(spoken(natural, false));
	else if (reason === "interim") f.receive({ serverContent: { interimInputTranscription: { text: natural } } });
	else if (!["no ASR", "pre-speech", "model only"].includes(reason)) f.receive(asr(natural));
	f.receive(ask("id", reason === "mismatch" ? "Which timetable did we cancel?" : natural));
	if (reason === "model only") f.receive({ serverContent: { turnComplete: true } });
	await vi.advanceTimersByTimeAsync(4500);
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it.each(["revision", "interrupt", "cancel", "new mic", "hangup", "replace"])("rejects a pending natural answer after %s", async reason => {
	const f0 = ownerFixture(), route = sessionConsult();
	route.replace(f0.consult);
	const f = await call({ ...f0, consult: route.binding });
	let release!: () => void;
	f.stream.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(result("answer", "not current")); }));
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("pending"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	if (reason === "revision") f.receive(asr(" No, stop."));
	if (reason === "interrupt") f.receive({ serverContent: { interrupted: true } });
	if (reason === "cancel") f.receive({ toolCallCancellation: { ids: ["pending"] } });
	if (reason === "new mic") frames(f, 5, 1100);
	if (reason === "hangup") f.stop.abort();
	if (reason === "replace") route.replace(ownerFixture().consult);
	release();
	await tick();
	expect(f.sent.join("")).not.toContain("not current");
	f.stop.abort();
});

it.each(["current", "prior", "first only", "missing", "future", "invalid"])("uses only current audio offsets for end-only ASR across a pause: %s", async mode => {
	const f = await call();
	frames(f, 50, 0);
	frames(f, 10, 1200);
	frames(f, 23, 0);
	speech(f);
	const startOffset = mode === "prior" ? "0s" : mode === "invalid" ? "1.0" : "1s";
	const endOffset = mode === "first only" ? "1.2s" : mode === "future" ? "3s" : "1.820s";
	f.receive({ serverContent: { inputTranscription: { text: natural, ...(mode === "missing" ? {} : { startOffset, endOffset }) } } });
	f.receive(ask("paused"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledTimes(mode === "current" ? 1 : 0);
	f.stop.abort();
});

it.each(["mic first", "interrupt first", "combined", "early words", "no tail"])(
	"preserves the first lookup and subsequent questions across interrupted direct output: %s", async order => {
		const f = await call(ownerFixture(), "coexist");
		f.receive(spokenOutput);
		if (order !== "interrupt first") frames(f, 5, 1200);
		if (order === "early words") f.receive(asr("Which timetable "));
		f.receive({ serverContent: { interrupted: true, ...(order === "combined" ? { turnComplete: true } : {}) } });
		if (order === "interrupt first") frames(f, 5, 1200);
		if (order !== "combined" && order !== "no tail") f.receive(complete);
		for (const [i, text] of [natural, "Where are we meeting?", "Which week?"].entries()) {
			speech(f);
			f.receive(asr(i === 0 && order === "early words" ? "did we choose?" : text));
			f.receive(ask("lookup-" + i, text));
			f.receive(complete);
			await vi.advanceTimersByTimeAsync(751);
			expect(pushed(f)).toHaveLength(i + 1);
			f.receive(spokenOutput);
			f.receive(complete);
		}
		expect(f.streamSimple).toHaveBeenCalledTimes(3);
		expect(f.status).not.toHaveBeenCalledWith("consult_orphan");
		f.stop.abort();
	},
);

it.each(["late tail", "contradictory offset", "late work"])("checks interrupted caller evidence: %s", async mode => {
	const base = ownerFixture(), route = sessionConsult(true);
	const observeFinal = vi.fn(), request = vi.fn();
	route.replace({ ...base.consult, work: () => ({ pending: () => false, reset() {}, request, observeFinal }) });
	const f = await call({ ...base, consult: route.binding }, "coexist");
	frames(f, 100, 0);
	f.receive(spokenOutput);
	frames(f, 5, 1200);
	f.receive({ serverContent: { interrupted: true } });
	frames(f, 15, 0);
	f.receive(complete);
	f.receive(ask("first"));
	if (mode === "contradictory offset") {
		f.receive({ serverContent: { inputTranscription: { text: natural, startOffset: "0s", endOffset: "0.1s" } } });
	} else f.receive(spoken(mode === "late work" ? "Confirm voice task" : natural));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledTimes(mode === "late tail" ? 1 : 0);
	expect(observeFinal).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
	f.stop.abort();
});

it("does not send readiness into caller speech just because interrupted output completed", async () => {
	const f = await call(ownerFixture(), "coexist");
	f.receive(spokenOutput);
	frames(f, 5, 1200);
	f.receive({ serverContent: { interrupted: true } });
	f.receive(complete);
	frames(f, 15, 0);
	await vi.advanceTimersByTimeAsync(751);
	expect(await f.offered[0]?.update("Ready.", f.stop.signal)).toBe(false);
	f.receive(asr(natural));
	f.receive(ask("lookup"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(751);
	expect(pushed(f).map(m => m.kind)).toEqual(["answer"]);
	f.stop.abort();
});

it.each(["tool first", "input first", "orphan"])("uses call speech, not generated tool wording, after an interrupted greeting with a gap: %s", async order => {
	const f = await call(ownerFixture(), "transcript");
	expect(JSON.parse(f.sent[0] ?? "{}").setup.outputAudioTranscription).toEqual({});
	f.receive(spokenOutput);
	f.receive({ serverContent: { outputTranscription: { text: "How can I help?" } } });
	frames(f, 5, 1200);
	if (order !== "orphan") f.receive({ serverContent: { interrupted: true } });
	f.receive(complete);
	frames(f, 56, 0);
	speech(f);
	if (order === "tool first") f.receive(ask("one", "Invented summary"));
	f.receive(asr(natural));
	if (order !== "tool first") f.receive(ask("one", "Invented summary"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(800);
	expect(pushed(f).map(m => m.kind)).toEqual(["answer"]);
	const json = JSON.stringify(f.streamSimple.mock.calls[0]?.[1]);
	expect(json).toContain("How can I help?");
	expect(json).toContain(natural);
	expect(json).not.toContain("Invented summary");
	f.receive(complete);
	for (const [id, text] of [["again", natural], ["fresh", "What day was it?"]] as const) {
		speech(f);
		f.receive(asr(text));
		f.receive(ask(id, text));
		f.receive(complete);
		await vi.advanceTimersByTimeAsync(800);
		f.receive(complete);
	}
	// A fresh spoken repeat isn't a duplicate transport event.
	expect(f.streamSimple).toHaveBeenCalledTimes(3);
	expect(pushed(f)).toHaveLength(3);
	f.stop.abort();
});

it.each(["no speech", "only output", "no text", "secret", "explicit offset", "cancel"])("rejects transcript lookup: %s", async reason => {
	const f = await call(ownerFixture(), "transcript");
	if (reason !== "no speech") speech(f);
	if (reason === "secret") f.receive(asr("My password is bad"));
	if (reason === "only output") f.receive({ serverContent: { outputTranscription: { text: natural } } });
	if (reason === "no speech" || reason === "cancel") f.receive(asr(natural));
	if (reason === "explicit offset") f.receive({ serverContent: { inputTranscription: { text: natural, endOffset: "99s" } } });
	f.receive(ask("one"));
	if (reason === "cancel") f.receive(tool("withdraw", "cancel_consult"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(5000);
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(pushed(f)).toEqual([]);
	f.stop.abort();
});

it.each(["prior direct", "new owner", "cancelled"])("does not use a %s transcript for a later tool before its input arrives", async mode => {
	const base = ownerFixture(), route = sessionConsult();
	route.replace(base.consult);
	const f = await call({ ...base, consult: route.binding }, "transcript");
	speech(f);
	f.receive(asr("Earlier discussion"));
	if (mode === "cancelled") {
		f.receive(ask("cancelled"));
		f.receive(tool("cancel", "cancel_consult"));
	}
	f.receive(spokenOutput);
	f.receive(complete);
	const next = ownerFixture();
	if (mode === "new owner") {
		route.replace(next.consult);
		f.receive({ serverContent: { outputTranscription: { text: "Old owner text" } } });
	}
	speech(f);
	f.receive(ask("latest"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(750);
	expect(pushed(f)).toEqual([]);
	expect(f.streamSimple).not.toHaveBeenCalled();
	if (mode === "new owner") f.receive({ serverContent: { inputTranscription: { text: natural, startOffset: "0.46s", endOffset: "0.62s" } } });
	else f.receive(asr(natural));
	await vi.advanceTimersByTimeAsync(1000);
	expect(JSON.stringify(next.streamSimple.mock.calls)).not.toMatch(/Old owner text|Earlier discussion/);
	expect(pushed(f)).toHaveLength(1);
	if (mode !== "new owner") {
		const body = JSON.stringify(f.streamSimple.mock.calls[0]?.[1]);
		expect(body).toContain(natural);
	}
	f.stop.abort();
});

it("does not combine cancelled and fresh ASR or accept a stale offset with an untimed suffix", async () => {
	const f = await call(ownerFixture(), "transcript");
	speech(f);
	f.receive(asr("Earlier"));
	f.receive({ serverContent: { interrupted: true } });
	speech(f);
	f.receive(asr("Next"));
	f.receive(ask("first"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(800);
	expect(JSON.stringify(f.streamSimple.mock.calls)).not.toContain("EarlierNext");
	expect(f.streamSimple).toHaveBeenCalledOnce();
	f.receive(complete);
	speech(f);
	f.receive({ serverContent: { inputTranscription: { text: "Stale ", endOffset: "0.1s" } } });
	f.receive(asr("suffix"));
	f.receive(ask("second"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(1000);
	expect(f.streamSimple).toHaveBeenCalledOnce();
	f.stop.abort();
});

it("deduplicates finished speech and rejects unvoiced work after replacement", async () => {
	const owner = ownerFixture(), route = sessionConsult(true);
	const observeFinal = vi.fn(), request = vi.fn();
	const binding = { ...owner.consult, work: () => ({ pending: () => false, reset() {}, request, observeFinal }) };
	route.replace(binding);
	const f = await call({ ...owner, consult: route.binding }, "transcript");
	speech(f);
	f.receive(spoken(natural));
	f.receive(spoken(natural));
	f.receive(ask("one"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(800);
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(observeFinal).toHaveBeenCalledOnce();
	f.receive(complete);
	route.replace({ ...binding });
	for (const text of ["Request voice task check readiness", "Confirm voice task"]) {
		f.receive(spoken(text));
		f.receive(tool(text.split(" ")[0]!, "request_work"));
		f.receive(complete);
	}
	await tick();
	expect(observeFinal).toHaveBeenCalledOnce();
	expect(request).not.toHaveBeenCalled();
	f.stop.abort();
});

it.each(["9s", "invalid", "2.16s"])("refuses a contradictory transcript start %s for both tools", async startOffset => {
	for (const name of ["consult", "request_work"]) {
		const owner = ownerFixture(), route = sessionConsult(true);
		const observeFinal = vi.fn(), request = vi.fn();
		route.replace({ ...owner.consult, work: () => ({ pending: () => false, reset() {}, request, observeFinal }) });
		const f = await call({ ...owner, consult: route.binding }, "transcript");
		frames(f, 100, 0);
		speech(f);
		f.receive({ serverContent: { inputTranscription: { text: natural, startOffset, endOffset: "2.16s", finished: true } } });
		f.receive(name === "consult" ? ask("one") : tool("work", name));
		await vi.advanceTimersByTimeAsync(800);
		expect(f.streamSimple).not.toHaveBeenCalled();
		expect(observeFinal).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
		f.stop.abort();
	}
});

it.each(["silent", "waiting", "metadata", "audio", "generation"])("returns a lookup after a %s pending acknowledgement", async mode => {
	const f = await call(ownerFixture(), "transcript");
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("return"));
	if (mode === "waiting") f.receive({ serverContent: { waitingForInput: true } });
	if (mode === "metadata") {
		f.receive(complete);
		f.receive({ serverContent: { generationComplete: true } });
	}
	if (mode === "audio" || mode === "generation") f.receive(spokenOutput);
	await vi.advanceTimersByTimeAsync(749);
	expect(pushed(f)).toHaveLength(0);
	if (mode === "audio" || mode === "generation") {
		await vi.advanceTimersByTimeAsync(900);
		expect(pushed(f)).toHaveLength(0);
		f.receive(mode === "audio" ? complete : { serverContent: { generationComplete: true } });
	}
	await vi.advanceTimersByTimeAsync(1200);
	expect(pushed(f)).toHaveLength(1);
	expect(f.drainAudio).toHaveBeenCalled();
	expect(f.status).toHaveBeenCalledWith("consult_queued");
	expect(f.status).not.toHaveBeenCalledWith("consult_playback");
	f.receive(spokenOutput);
	await tick();
	expect(f.status).toHaveBeenCalledWith("consult_playback");
	f.stop.abort();
});

it("does not mistake repeated metadata for speech during an async return", async () => {
	const f = await call(ownerFixture(), "transcript");
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("metadata"));
	for (let i = 0; i < 10; i++) {
		await vi.advanceTimersByTimeAsync(200);
		f.receive({ serverContent: { waitingForInput: true } });
	}
	expect(pushed(f)).toHaveLength(1);
	f.stop.abort();
});

it.each(["noise", "barge", "cancel"])("resolves once through silent pending and %s without talking over the caller", async mode => {
	const f = await call(ownerFixture(), "transcript");
	const deferred = hold<ReturnType<typeof result>>();
	f.stream.mockReturnValueOnce(deferred.promise);
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("pending"));
	await vi.advanceTimersByTimeAsync(500);
	expect(f.streamSimple).toHaveBeenCalledOnce();
	frames(f, 1, 450);
	if (mode !== "noise") {
		f.receive({ serverContent: { interrupted: true } });
		frames(f, 5, 1200);
		f.receive(asr("Actually, no rush, go on."));
	}
	deferred.resolve(result("answer", answer));
	await tick();
	expect(pushed(f)).toHaveLength(0);
	if (mode === "cancel") f.receive(tool("cancel", "cancel_consult"));
	frames(f, 45, 0);
	await vi.advanceTimersByTimeAsync(1000);
	expect(pushed(f)).toHaveLength(mode === "cancel" ? 0 : 1);
	expect(f.streamSimple).toHaveBeenCalledOnce();
	f.stop.abort();
});

const lumen = (id: string) => tool(id, "message_gravitas", { message: "Which room?" });
const liveAddresses = () => [...getChannels()].filter(([name]) => name.startsWith("lumen/"));

it("loads the Lumen agent and fresh state once per call, never reusing an earlier state", async () => {
	const instructions = "You are Lumen. Read [STATE.md](STATE.md).";
	let state: string | undefined = "Review Monday";
	const load = vi.fn(() => ({ instructions, state }));
	const prompt = async () => {
		const f = await call(ownerFixture(), false, undefined, true, load);
		f.stop.abort();
		return JSON.parse(f.sent[0]!).setup.systemInstruction.parts[0].text;
	};
	expect(await prompt()).toContain("Review Monday");
	state = "Review Tuesday";
	const second = await prompt();
	expect(second).toContain("Review Tuesday");
	expect(second).not.toContain("Monday");
	state = undefined;
	expect(await prompt()).toBe(instructions);
	state = "x".repeat(4097);
	expect(await prompt()).toBe(instructions);
	load.mockImplementationOnce(() => { throw Error("missing file"); });
	expect(await prompt()).toContain("You are Lumen, the ship");
	expect(load).toHaveBeenCalledTimes(5);
	const other = await call(ownerFixture(), false, undefined, false, load);
	expect(load).toHaveBeenCalledTimes(5);
	other.stop.abort();
});

it("routes Lumen through Hub, not inference, and posts one transcript on hangup", async () => {
	const owner = ownerFixture(), route = sessionConsult(), notify = vi.fn();
	const off = onChannelNotify(notify);
	const postTranscript = lumenMailbox(owner.consult.valid, owner.lifetime.signal, vi.fn());
	route.replace({ ...owner.consult, postTranscript });
	const f = await call({ ...owner, consult: route.binding }, false, "Project Web", true);
	try {
		const setup = JSON.parse(f.sent[0]!).setup;
		expect(setup.tools[0].functionDeclarations.map((x: { name: string }) => x.name)).toEqual(["message_gravitas"]);
		expect(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
		expect(setup.systemInstruction.parts[0].text).toContain("British English accent");
		expect(setup.systemInstruction.parts[0].text).toContain("You are Lumen");
		expect(setup.systemInstruction.parts[0].text).toContain("Project Web");
		expect(setup.outputAudioTranscription).toEqual({});
		expect(setup.inputAudioTranscription).toEqual({});
		f.receive(asr("Where are we meeting?"));
		f.receive(lumen("one"));
		f.receive(lumen("one"));
		f.receive(lumen("two"));
		expect(notify).toHaveBeenCalledTimes(2);
		expect(liveAddresses()).toHaveLength(1);
		expect(replies(f)).toHaveLength(2);
		owner.state.leaf = "after message_read";
		await vi.advanceTimersByTimeAsync(120001);
		const [, transport] = liveAddresses()[0]!;
		expect(transport.pendingCount("self")).toBe(2);
		for (const remaining of [1, 0]) {
			expect(transport.skipDuringShutdown).toBe(true);
			expect((await transport.send({} as never, "self", "early")).accepted).toBe(false);
			const [msg] = transport.receive("self", undefined, 1);
			expect(msg?.text).toBe("Which room?");
			transport.ack("self", msg!.id);
			expect(transport.pendingCount("self")).toBe(remaining);
			expect((await transport.send({} as never, "self", "My password is private")).accepted).toBe(false);
			expect((await transport.send({} as never, "self", "The library.")).accepted).toBe(true);
			expect((await transport.send({} as never, "self", "again")).accepted).toBe(false);
		}
		await vi.advanceTimersByTimeAsync(2000);
		expect(pushed(f)).toEqual([{ type: "gravitas_reply", text: "The library." }]);
		f.receive(spokenOutput);
		f.receive({ serverContent: { outputTranscription: { text: "The library." }, turnComplete: true } });
		await vi.advanceTimersByTimeAsync(1000);
		expect(pushed(f)).toHaveLength(2);
		expect(owner.streamSimple).not.toHaveBeenCalled();
		f.stop.abort();
		expect(liveAddresses()).toHaveLength(0);
		const mailbox = getChannels().get("lumen")!;
		const [end] = mailbox.receive("self");
		expect(end?.text).toBe("Jim: Where are we meeting?\nLumen: The library.");
		mailbox.ack("self", end!.id);
		expect(mailbox.pendingCount("self")).toBe(0);
	} finally { f.stop.abort(); owner.lifetime.abort(); off(); }
	expect(getChannels().has("lumen")).toBe(false);
});

it("retires the provider after a delivered Hub reply even if Jim interrupted its audio", async () => {
	const owner = ownerFixture(), route = sessionConsult();
	route.replace(owner.consult);
	const f = await call({ ...owner, consult: route.binding }, false, "", true);
	f.receive(lumen("one"));
	const [, transport] = liveAddresses()[0]!;
	transport.ack("self", "one");
	await transport.send({} as never, "self", "The library.");
	await vi.advanceTimersByTimeAsync(800);
	expect(pushed(f)).toHaveLength(1);
	f.receive({ serverContent: { interrupted: true } });
	route.replace(ownerFixture().consult);
	expect(f.wire.terminate).toHaveBeenCalledOnce();
	f.stop.abort();
});

it.each(["hangup", "cancel", "switch"])("rejects stale Hub voice replies after %s", async mode => {
	const owner = ownerFixture(), route = sessionConsult();
	route.replace(owner.consult);
	const f = await call({ ...owner, consult: route.binding }, false, "", true);
	try {
		f.receive(lumen("one"));
		const [, transport] = liveAddresses()[0]!;
		transport.ack("self", "one");
		if (mode === "hangup") f.stop.abort();
		if (mode === "cancel") f.receive({ toolCallCancellation: { ids: ["one"] } });
		if (mode === "switch") {
			route.replace(ownerFixture().consult);
			f.receive(lumen("late"));
		}
		expect(liveAddresses()).toHaveLength(mode === "cancel" ? 1 : 0);
		expect((await transport.send({} as never, "self", "late")).accepted).toBe(false);
		expect(pushed(f)).toHaveLength(0);
	} finally { f.stop.abort(); }
});

it("briefs the voice on identity, tools and the result channel without exposing Pi history", async () => {
	const f = await call(ownerFixture(), "transcript", "The team is reviewing the winter routes.");
	const setup = JSON.parse(f.sent[0]!).setup;
	expect(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Charon");
	const prompt = setup.systemInstruction.parts[0].text;
	for (const term of ["Gemini", "Codex", "Gravitas", "consult_result", "winter routes"]) expect(prompt).toContain(term);
	expect(prompt).not.toContain(background);
	f.stop.abort();
});

it("recovers only a timed current question after orphaned input, never work", async () => {
	const base = ownerFixture(), route = sessionConsult(true);
	const observeFinal = vi.fn(), request = vi.fn();
	route.replace({ ...base.consult, work: () => ({
		pending: () => false, reset() {}, request, observeFinal,
	}) });
	const f = await call({ ...base, consult: route.binding });
	speech(f);
	f.receive({ serverContent: { turnComplete: true } });
	speech(f);
	f.receive({ serverContent: { inputTranscription: { text: "Previous question", startOffset: "0s", endOffset: "0.16s" } } });
	f.receive(ask("late", "Previous question"));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.receive({ serverContent: { turnComplete: true } });
	speech(f);
	f.receive({ serverContent: { inputTranscription: { text: natural, startOffset: "0.92s", endOffset: "1.08s", finished: true } } });
	f.receive(ask("current"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(observeFinal).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
	f.stop.abort();
});

it("keeps a natural pause with matching speech on both sides in one question", async () => {
	const f = await call();
	frames(f, 10, 1200);
	f.receive(asr("Which timetable "));
	frames(f, 23, 0);
	speech(f);
	f.receive(asr("did we choose?"));
	f.receive(ask("paused"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	f.stop.abort();
});

it.each(["interrupted", "turnComplete"])("a rejected segment never poisons fresh read-only speech after %s", async boundary => {
	const f = await call();
	frames(f, 3, 1200);
	f.receive(asr("Old question"));
	frames(f, 15, 0);
	f.receive(ask("broken", "Old question"));
	expect(f.status).toHaveBeenCalledWith("consult_segment");
	f.receive({ serverContent: { [boundary]: true } });
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("fresh"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.status).toHaveBeenCalledWith("consult_answer");
	f.receive({ serverContent: { turnComplete: true } });
	f.receive(spoken(question));
	f.receive(tool("late-final"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	f.stop.abort();
});

it("never pairs a late second segment with an unrelated question", async () => {
	const f = await call();
	speech(f);
	speech(f);
	f.receive(ask("broken", "Old question"));
	f.receive(asr("Old "));
	f.receive(asr("question"));
	await tick();
	expect(f.status).toHaveBeenCalledWith("consult_segment");
	f.receive({ serverContent: { turnComplete: true } });
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("next"));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.status).toHaveBeenCalledWith("consult_orphan");
	f.stop.abort();
});

it.each(["missing suffix", "unmatched split"])("refuses a same-turn work final with %s", async reason => {
	const base = ownerFixture(), route = sessionConsult(true);
	const observeFinal = vi.fn(), request = vi.fn(async () => ({ reason: "consult_stale" as const }));
	route.replace({ ...base.consult, work: () => ({
		pending: () => false, reset() {}, request, observeFinal,
	}) });
	const f = await call({ ...base, consult: route.binding });
	frames(f, 8, 1200);
	if (reason === "missing suffix") f.receive(asr("Confirm voice task"));
	frames(f, 15, 0);
	speech(f);
	if (reason === "unmatched split") f.receive(asr("Confirm voice task"));
	f.receive(spoken(""));
	f.receive(tool("work", "request_work"));
	await tick();
	expect(observeFinal).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
	f.stop.abort();
});

it("never forwards late work evidence from an untranscribed turn", async () => {
	const base = ownerFixture();
	const observeFinal = vi.fn(), request = vi.fn();
	const route = sessionConsult(true);
	route.replace({ ...base.consult, work: () => ({
		pending: () => false, reset() {}, request, observeFinal,
	}) });
	const f = await call({ ...base, consult: route.binding });
	speech(f);
	f.receive({ serverContent: { turnComplete: true } });
	speech(f);
	f.receive(spoken("Request voice task check the private room membership"));
	f.receive(tool("late-work", "request_work"));
	await tick();
	expect(observeFinal).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
	f.stop.abort();
});

it("does not bind an abandoned question to a new tool ID", async () => {
	const f = await call();
	speech(f);
	f.receive(ask("lost"));
	await vi.advanceTimersByTimeAsync(4001);
	f.receive({ serverContent: { turnComplete: true } });
	frames(f, 8, 1200);
	f.receive(asr(natural));
	frames(f, 15, 0);
	f.receive(ask("late"));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.stop.abort();
});

it("does not treat punctuation after a pause as fresh speech", async () => {
	const f = await call();
	speech(f);
	f.receive(asr("Which timetable did we choose"));
	speech(f);
	f.receive(asr("?"));
	f.receive(ask("old"));
	await vi.advanceTimersByTimeAsync(4001);
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.stop.abort();
});

it.each([true, false])("rejects late ASR after an untranscribed turn, during speech: %s", async during => {
	const f = await call();
	speech(f);
	f.receive({ serverContent: { turnComplete: true } });
	frames(f, 8, 1200);
	if (!during) frames(f, 15, 0);
	f.receive(asr(natural));
	if (during) frames(f, 15, 0);
	f.receive(ask("late"));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it("requires a fresh complete speech segment after mismatch and submits only original ASR", async () => {
	const f = await call();
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("bad", "Another question"));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.receive({ serverContent: { turnComplete: true } });
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("fresh", "which timetable did we choose."));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(JSON.stringify(f.streamSimple.mock.calls[0]?.[1])).toContain(natural);
	f.stop.abort();
});

it("does not turn a read-only match into final work evidence", async () => {
	const f0 = ownerFixture(), route = sessionConsult(true);
	const observeFinal = vi.fn(), request = vi.fn();
	const mic = vi.fn((samples: Int16Array) => { samples.fill(0); });
	const content = vi.fn((value: Record<string, unknown>) => { value.inputTranscription = { text: "mutated", finished: true }; });
	route.replace({ ...f0.consult, work: () => ({ pending: () => false, reset() {}, request, observeFinal, mic, content, mediaCurrent: () => f0.state.current }) });
	const f = await call({ ...f0, consult: route.binding });
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("id"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(mic).toHaveBeenCalledTimes(23);
	expect(content).toHaveBeenCalledOnce();
	f0.state.current = false;
	frames(f, 1, 0);
	f.receive({ serverContent: { generationComplete: true } });
	expect(mic).toHaveBeenCalledTimes(23);
	expect(content).toHaveBeenCalledOnce();
	f0.state.current = true;
	f.receive({ serverContent: { turnComplete: true } });
	speech(f);
	f.receive(asr("Confirm voice task"));
	f.receive(tool("work", "request_work"));
	await vi.advanceTimersByTimeAsync(4001);
	expect(observeFinal).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
	f.stop.abort();
});

it.each([true, false])("fences buffered owner audio on replacement (boundary=%s)", async complete => {
	const first = ownerFixture(), route = sessionConsult();
	route.replace(first.consult);
	const f = await call({ ...first, consult: route.binding });
	f.receive(spoken(question));
	f.receive(tool("owner"));
	await tick();
	expect(f.status).toHaveBeenCalledWith("consult_answer");
	const audio = { serverContent: { modelTurn: { parts: [{ inlineData: {
		mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(960).toString("base64"),
	} }] } } };
	f.capture.mockClear();
	f.receive(audio);
	f.receive(audio);
	if (complete) f.receive({ serverContent: { turnComplete: true } });
	route.replace(ownerFixture().consult);
	expect(f.clear).toHaveBeenCalledOnce();
	if (!complete) {
		f.receive(audio);
		f.receive({ serverContent: { turnComplete: true } });
	}
	await tick();
	expect(f.capture).toHaveBeenCalledTimes(1);
	f.receive(audio);
	await tick();
	expect(f.capture).toHaveBeenCalledTimes(2);
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it("does not route a spoken confirmation to a replacement owner", async () => {
	const route = sessionConsult(true);
	const request = vi.fn(async () => ({ kind: "ask" as const, text: "Confirm?" }));
	const work = () => ({ pending: () => true, reset() {}, request });
	route.replace({ ...ownerFixture().consult, work });
	const signal = new AbortController().signal;
	const turn = route.binding.work!("generation", () => true);
	turn.observeFinal!("Request voice task check status", signal);
	await turn.request("Request voice task check status", "one", signal);
	route.replace({ ...ownerFixture().consult, work });
	turn.observeFinal!("Confirm voice task", signal);
	expect(await turn.request("Confirm voice task", "two", signal)).toEqual({ reason: "consult_stale" });
	expect(request).toHaveBeenCalledTimes(1);
});

it("keeps direct media through busy and switched owners but never forwards a clarification to a new owner", async () => {
	const first = ownerFixture(), next = ownerFixture();
	const route = sessionConsult();
	first.state.idle = false;
	route.replace(first.consult);
	const f = await call({ ...first, consult: route.binding });
	const ask = async (id: string, text: string) => {
		f.receive(spoken(text));
		f.receive(tool(id));
		await tick();
		f.receive({ serverContent: { turnComplete: true } });
	};
	await ask("busy", question);
	expect(f.status).toHaveBeenCalledWith("consult_busy");
	first.state.idle = true;
	first.stream.mockResolvedValueOnce(result("ask", clarify));
	await ask("one", question);
	expect(f.status).toHaveBeenCalledWith("consult_question");
	first.lifetime.abort();
	route.replace();
	expect(first.offered[0]?.signal.aborted).toBe(true);
	route.replace(next.consult);
	await ask("clarification", "London");
	expect(f.status).toHaveBeenCalledWith("consult_stale");
	expect(next.stream).not.toHaveBeenCalled();
	await ask("fresh", question);
	expect(next.stream).toHaveBeenCalledTimes(1);
	expect(f.status).toHaveBeenCalledWith("consult_answer");
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
	const redial = await call({ ...next, consult: route.binding });
	redial.receive(spoken(question));
	redial.receive(tool("new-call"));
	await tick();
	expect(next.stream).toHaveBeenCalledTimes(2);
	expect(first.stream).toHaveBeenCalledTimes(1);
	redial.stop.abort();
});

it.each(["consult_no_transcript", "consult_partial", "consult_no_final", "consult_empty"])("isolates %s before reasoning without exposing caller text", async reason => {
	const f = await call();
	f.receive(tool("request"));
	if (reason === "consult_partial") f.receive(spoken(question, false));
	if (reason === "consult_no_final") f.receive({ serverContent: { inputTranscription: { text: question } } });
	if (reason === "consult_empty") f.receive({ serverContent: { inputTranscription: {} } });
	await vi.advanceTimersByTimeAsync(3999);
	expect(f.sent).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(f.status.mock.calls.slice(-2)).toEqual([[reason], ["consult_unavailable"]]);
	expect(f.status).not.toHaveBeenCalledWith("consult_started");
	f.receive(spoken("", true));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(JSON.parse(f.sent[1] ?? "{}").toolResponse.functionResponses[0].response).toEqual({ status: "unavailable", notice: true, retry: false });
	expect(f.sent.join("")).not.toContain(question);
	expect(f.sent.join("")).not.toContain(reason);
	f.stop.abort();
});

it.each(["interrupt", "cancel", "hangup", "turn end"])("does not revive a delayed transcript after %s", async mode => {
	const f = await call();
	f.receive(tool("request"));
	await vi.advanceTimersByTimeAsync(1900);
	if (mode === "interrupt") f.receive({ serverContent: { interrupted: true } });
	if (mode === "cancel") f.receive({ toolCallCancellation: { ids: ["request"] } });
	if (mode === "hangup") f.stop.abort();
	if (mode === "turn end") f.receive({ serverContent: { turnComplete: true } });
	f.receive(spoken(question));
	await vi.advanceTimersByTimeAsync(5000);
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.sent).toHaveLength(1);
	expect(f.status).not.toHaveBeenCalledWith("consult_unavailable");
	f.stop.abort();
});

it("an explicit partial after finalization cancels an outstanding answer", async () => {
	const f = await call();
	f.receive(spoken(question));
	f.receive(tool("first"));
	f.receive(spoken("", false));
	await tick();
	expect(f.status).toHaveBeenCalledWith("consult_cancelled");
	expect(f.sent).toHaveLength(1);
	f.stop.abort();
});

it.each(["timeout", "cancel", "interrupt", "undispatched"])("never assigns a late final from %s to a later tool ID", async mode => {
	const f = await call();
	f.receive(tool("a"));
	if (mode === "timeout") await vi.advanceTimersByTimeAsync(4001);
	if (mode === "cancel") f.receive({ toolCallCancellation: { ids: ["a"] } });
	if (mode === "interrupt") f.receive({ serverContent: { interrupted: true } });
	if (mode === "undispatched") {
		vi.setSystemTime(Date.now() + 4001);
		f.receive(spoken(question));
	}
	f.receive({ serverContent: { turnComplete: true } });
	f.receive(spoken(question));
	f.receive(tool("b"));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(f.status).toHaveBeenCalledWith("consult_stale");
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it("refuses a late model answer before timeout callback dispatch", async () => {
	const f = await call();
	f.receive(spoken(question));
	f.receive(tool("id"));
	vi.setSystemTime(Date.now() + 15001);
	await tick();
	expect(f.status).toHaveBeenCalledWith("consult_timeout");
	expect(f.sent.join("")).not.toContain(answer);
	f.stop.abort();
});

it("accepts delayed explicit finalization, never timing, as the trigger", async () => {
	const f = await call();
	f.receive(tool("id"));
	f.receive(spoken(question, false));
	await vi.advanceTimersByTimeAsync(3000);
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.receive({ serverContent: { inputTranscription: { finished: true } } });
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.status.mock.calls.slice(-2)).toEqual([["consult_started"], ["consult_answer"]]);
	f.stop.abort();
});

it.each(["consult_intent", "consult_busy", "consult_origin", "consult_stale", "consult_timeout",
	"consult_backend", "consult_format", "consult_privacy", "consult_limit"])("reports only bounded failure status: %s", async reason => {
	const f = await call();
	if (reason === "consult_busy") f.state.idle = false;
	if (reason === "consult_origin") f.state.current = false;
	if (reason === "consult_timeout") f.stream.mockImplementationOnce(() => new Promise(() => {}));
	if (reason === "consult_backend") f.stream.mockRejectedValueOnce(new Error("private failure"));
	if (reason === "consult_format") f.stream.mockResolvedValueOnce(result("action", "private failure"));
	if (reason === "consult_privacy") f.stream.mockResolvedValueOnce(result("answer", background));
	if (reason === "consult_limit") {
		f.stream.mockResolvedValue(result("ask", clarify));
		for (let i = 0; i < 2; i++) {
			f.receive(spoken(i ? "London" : question));
			f.receive(tool("ask-" + i));
			await tick();
			f.receive({ serverContent: { turnComplete: true } });
		}
	}
	f.receive(spoken(reason === "consult_intent" ? "Unrelated conversation" : question));
	if (reason === "consult_stale") f.state.leaf = "changed";
	f.receive(tool("request"));
	await vi.advanceTimersByTimeAsync(15000);
	expect(f.status.mock.calls.slice(-2)).toEqual([[reason], ["consult_unavailable"]]);
	expect(f.status.mock.calls.filter(([label]) => label === reason)).toHaveLength(1);
	expect(f.sent.join("")).not.toContain(reason);
	expect(f.sent.join("")).not.toContain("private failure");
	f.stop.abort();
});

it("correlates two spoken turns to a single originating context and returns only the question and final answer", async () => {
	const f = await call();
	f.stream.mockResolvedValueOnce(result("ask", clarify));
	const setup = JSON.parse(f.sent[0] ?? "{}").setup;
	expect(setup.tools[0].functionDeclarations.map((c: { name: string }) => c.name)).toEqual(["consult"]);
	expect(setup.inputAudioTranscription).toEqual({});
	f.receive(spoken(question));
	f.receive(tool("a"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.streamSimple.mock.calls[0]?.[1]).toMatchObject({ tools: [] });
	expect(f.streamSimple.mock.calls[0]?.[2]).toMatchObject({ toolChoice: "none", disableContinuation: true, cacheRetention: "none" });
	expect(JSON.parse(f.sent[1] ?? "{}").toolResponse.functionResponses).toEqual([{ id: "a", name: "consult", response: { status: "ask", text: clarify } }]);
	f.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAAAA==" } }] }, turnComplete: true } });
	f.receive(tool("b"));
	f.receive(spoken("London"));
	await tick();
	const request = JSON.stringify(f.streamSimple.mock.calls[1]?.[1]);
	for (const text of [question, clarify, "London", background]) expect(request).toContain(text);
	for (const text of ["hidden deliberation", "hidden tool output", "synthetic-private"]) expect(request).not.toContain(text);
	expect(JSON.parse(f.sent[2] ?? "{}").toolResponse.functionResponses).toEqual([{ id: "b", name: "consult", response: { status: "answer", text: answer } }]);
	expect(f.sent.join("")).not.toContain(background);
	expect(f.WebSocket).toHaveBeenCalledOnce();
	f.stop.abort();
	await f.live.drain();
});

it.each(["session", "owner", "workspace", "model", "endpoint"])("refuses a wrong %s before consulting", reason => {
	const f = ownerFixture();
	if (reason === "session") f.state.session = "other";
	if (reason === "workspace") f.ctx.cwd = "/other";
	if (reason === "owner") f.state.current = false;
	if (reason === "model") f.ctx.model.id = "other";
	if (reason === "endpoint") f.pin.model.requestUrl = "https://chatgpt.com/backend-api/other";
	expect(f.bind()?.valid()).not.toBe(true);
	expect(f.streamSimple).not.toHaveBeenCalled();
});

it.each(["interruption", "cancel", "timeout", "hangup", "session", "leaf", "model", "busy", "new speech"])("suppresses stale answers on %s", async reason => {
	const f = await call();
	let finish!: () => void;
	f.stream.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result("answer", "stale answer")); }));
	f.receive(spoken(question));
	f.receive(tool("request"));
	await tick();
	const signal = f.streamSimple.mock.calls[0]?.[2].signal as AbortSignal;
	if (reason === "interruption") f.receive({ serverContent: { interrupted: true } });
	if (reason === "cancel") f.receive({ toolCallCancellation: { ids: ["request"] } });
	if (reason === "timeout") await vi.advanceTimersByTimeAsync(15000);
	if (reason === "hangup") f.stop.abort();
	if (reason === "session") f.state.session = "other";
	if (reason === "leaf") f.state.leaf = "other";
	if (reason === "model") f.ctx.model.id = "other";
	if (reason === "busy") f.state.idle = false;
	if (reason === "new speech") f.receive(spoken("different question"));
	finish();
	await tick();
	expect(signal.aborted).toBe(true);
	expect(f.sent.join("")).not.toContain("stale answer");
	expect(f.sent.length).toBeLessThanOrEqual(2);
	f.stop.abort();
});

it.each(["partial", "ordinary", "args", "action", "history", "invalid", "replay"])("rejects %s without executing an action or leaking context", async reason => {
	const f = await call();
	if (reason === "history") f.stream.mockResolvedValueOnce(result("answer", background));
	if (reason === "invalid") f.stream.mockResolvedValueOnce(result("action", "done"));
	f.receive(spoken(reason === "ordinary" ? "Tell me a joke" : question, reason !== "partial"));
	f.receive(tool("id", reason === "action" ? "request_action" : "consult", reason === "args" ? { question: "fake" } : {}));
	await vi.advanceTimersByTimeAsync(4001);
	if (reason === "replay") {
		f.receive({ serverContent: { turnComplete: true } });
		f.receive(spoken(question));
		f.receive(tool("id"));
	}
	expect(f.streamSimple).toHaveBeenCalledTimes(["invalid", "history", "replay"].includes(reason) ? 1 : 0);
	expect(f.sent.join("")).not.toContain(background);
	if (reason !== "replay") expect(f.sent.join("")).not.toContain(answer);
	f.stop.abort();
});

it.each(["short private", "winter timetable at the last meeting", "Please repeat the WINTER timetable at the last meeting."])("rejects copied context: %s", async text => {
	const f = await call();
	f.stream.mockResolvedValueOnce(result("answer", text));
	f.receive(spoken(question));
	f.receive(tool("id"));
	await tick();
	expect(f.sent.join("")).not.toContain(text);
	expect(f.status).toHaveBeenCalledWith("consult_unavailable");
	f.stop.abort();
});

it("pins the leaf when speech starts, before the function request", async () => {
	const f = await call();
	f.receive(spoken(question));
	f.state.leaf = "changed";
	f.receive(tool("id"));
	await tick();
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.stop.abort();
});

it("drops clarification authority on late cancellation after the question was returned", async () => {
	const f = await call();
	f.stream.mockResolvedValueOnce(result("ask", clarify));
	f.receive(spoken(question));
	f.receive(tool("first"));
	await tick();
	f.receive({ toolCallCancellation: { ids: ["first"] } });
	f.receive({ serverContent: { turnComplete: true } });
	f.receive(spoken("London"));
	f.receive(tool("second"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.sent.join("")).not.toContain(answer);
	f.stop.abort();
});

it("exposes a single-call update capability without automatic delivery or caller request", async () => {
	const owner = ownerFixture();
	const f = await call(owner);
	const first = f.offered[0];
	if (!first) throw new Error("missing owner callback");
	const signal = new AbortController().signal;
	await vi.advanceTimersByTimeAsync(1000);
	expect(f.sent).toHaveLength(1);
	expect(await first.update("Status is green.", signal)).toBe(true);
	expect(JSON.parse(JSON.parse(f.sent[1] ?? "{}").realtimeInput.text)).toEqual({ type: "owner_status_update", text: "Status is green." });
	expect(await first.update("No overlap.", signal)).toBe(false);
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.stop.abort();
	expect(first.signal.aborted).toBe(true);
	const next = await call(owner);
	await vi.advanceTimersByTimeAsync(1000);
	expect(await first.update("Old call", signal)).toBe(false);
	expect(next.sent).toHaveLength(1);
	next.stop.abort();
});

it.each([1, 500, 900])("does not overtake an unacknowledged microphone turn (%i)", async level => {
	const f = await call();
	const first = f.offered[0];
	if (!first) throw new Error("missing owner callback");
	const signal = new AbortController().signal;
	f.live.input(new Int16Array(320).fill(level));
	await vi.advanceTimersByTimeAsync(1000);
	expect(await first.update("Do not overtake", signal)).toBe(false);
	f.receive({ serverContent: { turnComplete: true } });
	await vi.advanceTimersByTimeAsync(1000);
	expect(await first.update("After a settled turn", signal)).toBe(true);
	f.stop.abort();
});

it.each(["interrupt", "cancel", "hangup", "voice", "leaf", "session", "model", "deadline"])("drops an owner update during playout drain: %s", async reason => {
	const f = await call();
	const first = f.offered[0];
	if (!first) throw new Error("missing owner callback");
	const cancellation = new AbortController();
	await vi.advanceTimersByTimeAsync(1000);
	let release!: () => void;
	f.drainAudio.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
	const pending = first.update("Only this call.", cancellation.signal);
	if (reason === "interrupt") f.receive({ serverContent: { interrupted: true } });
	if (reason === "cancel") cancellation.abort();
	if (reason === "hangup") f.stop.abort();
	if (reason === "voice") f.live.input(new Int16Array(320).fill(900));
	if (reason === "leaf") f.state.leaf = "different";
	if (reason === "session") f.state.session = "different";
	if (reason === "model") f.ctx.model.id = "different";
	if (reason === "deadline") await vi.advanceTimersByTimeAsync(2001);
	release();
	expect(await pending).toBe(false);
	expect(f.sent.join("")).not.toContain("Only this call");
	f.stop.abort();
});

it("does not carry a pending question to a fresh call", async () => {
	const owner = ownerFixture();
	const first = await call(owner);
	first.stream.mockResolvedValueOnce(result("ask", clarify));
	first.receive(spoken(question));
	first.receive(tool("first"));
	await tick();
	first.stop.abort();
	const second = await call(owner);
	second.receive(spoken("London"));
	second.receive(tool("second"));
	await tick();
	expect(second.streamSimple).toHaveBeenCalledOnce();
	expect(second.sent.join("")).not.toContain(clarify);
	second.stop.abort();
});

function hold<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}
const complete = { serverContent: { turnComplete: true } };
const spokenOutput = { serverContent: { modelTurn: { parts: [{ inlineData: {
	mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(960).toString("base64"),
} }] } } };
const pushed = (f: Fixture) => f.sent.map(s => JSON.parse(s).realtimeInput?.text).filter(Boolean).map(s => JSON.parse(s));

it("settles rejected handoffs without a pending promise or repeated notice", async () => {
	const f = await call(ownerFixture(), "coexist");
	for (const id of ["one", "two"]) {
		speech(f);
		f.receive(asr("Unrelated words"));
		f.receive(ask(id));
		f.receive(complete);
	}
	expect(replies(f).map(v => v.toolResponse.functionResponses[0].response)).toEqual([
		{ status: "unavailable", notice: true, retry: false },
		{ status: "unavailable", notice: false, retry: false },
	]);
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.stop.abort();
});

it("reports a backend failure once without giving Gemini the reason or prompting a retry", async () => {
	const f = await call(ownerFixture(), "coexist");
	for (const id of ["one", "two"]) {
		f.stream.mockRejectedValueOnce(new Error("private details"));
		speech(f);
		f.receive(asr(natural));
		f.receive(ask(id));
		f.receive(complete);
		await vi.advanceTimersByTimeAsync(751);
		f.receive(complete);
	}
	expect(pushed(f)).toEqual([{ type: "consult_result", kind: "answer", text: "I couldn’t verify that from our conversation." }]);
	expect(f.sent.join("")).not.toContain("private details");
	expect(replies(f)).toHaveLength(2);
	f.stop.abort();
});

it("settles a background ID before ASR and reasoning and submits one answer after quiet playout", async () => {
	const owner = ownerFixture();
	const work = vi.fn();
	const route = sessionConsult(true);
	route.replace({ ...owner.consult, work });
	const f = await call({ ...owner, consult: route.binding }, true);
	const deferred = hold<ReturnType<typeof result>>();
	f.stream.mockReturnValueOnce(deferred.promise);
	speech(f);
	f.receive(ask("one"));
	expect(replies(f)[0].toolResponse.functionResponses).toEqual([{ id: "one", name: "consult", response: { status: "pending", retry: false } }]);
	expect(f.streamSimple).not.toHaveBeenCalled();
	f.receive(asr(natural));
	f.receive(complete);
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.streamSimple.mock.calls[0]?.[1]).toMatchObject({ tools: [] });
	expect(work).not.toHaveBeenCalled();
	expect(f.offered).toEqual([]);
	expect(f.sent[0]).not.toContain("request_work");
	deferred.resolve(result("answer", answer));
	await vi.advanceTimersByTimeAsync(749);
	expect(pushed(f)).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(pushed(f)).toEqual([{ type: "consult_result", kind: "answer", text: answer }]);
	expect(f.sent.join("")).not.toContain(background);
	expect(f.status).toHaveBeenCalledWith("consult_text_sent");
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(16000);
	expect(replies(f)).toHaveLength(1);
	expect(pushed(f)).toHaveLength(1);
	f.stop.abort();
});

it.each(["leaf", "replace", "hangup", "interrupt", "cancel", "correction", "speech", "deadline", "privacy", "no boundary"])(
	"discards a background answer on %s", async reason => {
		const owner = ownerFixture(), route = sessionConsult();
		route.replace(owner.consult);
		const f = await call({ ...owner, consult: route.binding }, true);
		if (reason === "privacy") f.stream.mockResolvedValueOnce(result("answer", background));
		speech(f);
		f.receive(asr(natural));
		f.receive(ask("one"));
		if (reason !== "no boundary") f.receive(complete);
		await tick();
		const drain = hold<void>();
		f.drainAudio.mockReturnValueOnce(drain.promise);
		await vi.advanceTimersByTimeAsync(750);
		if (reason === "replace") route.replace(ownerFixture().consult);
		if (reason === "leaf") f.state.leaf = "other";
		if (reason === "hangup") f.stop.abort();
		if (reason === "interrupt") f.receive({ serverContent: { interrupted: true } });
		if (reason === "cancel") f.receive({ toolCallCancellation: { ids: ["one"] } });
		if (reason === "correction") f.receive(asr("Actually, no."));
		if (reason === "speech") frames(f, 4, 1200);
		if (reason === "deadline") await vi.advanceTimersByTimeAsync(2001);
		drain.resolve();
		await vi.advanceTimersByTimeAsync(16000);
		expect(pushed(f)).toEqual([]);
		expect(replies(f)).toHaveLength(1);
		expect(f.status).not.toHaveBeenCalledWith("consult_text_sent");
		f.stop.abort();
	},
);

it("never binds a background tool to future speech, legacy input or a mismatched transcript", async () => {
	const f = await call(ownerFixture(), true);
	f.receive(ask("early"));
	speech(f);
	f.receive(spoken(question));
	f.receive(tool("legacy"));
	f.receive(complete);
	speech(f);
	f.receive(asr("Different question"));
	f.receive(ask("wrong"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(16000);
	expect(replies(f)).toHaveLength(3);
	expect(f.streamSimple).not.toHaveBeenCalled();
	expect(pushed(f)).toEqual([]);
	f.stop.abort();
});

it.each(["answer", "ask"])("keeps a pending %s across unrelated two-way speech without adding it to the lookup", async kind => {
	const f = await call(ownerFixture(), true);
	const held = hold<ReturnType<typeof result>>();
	f.stream.mockReturnValueOnce(held.promise);
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("first"));
	f.receive(complete);
	await tick();
	for (const topic of ["Tell me a joke", "How tall is a giraffe?"]) {
		speech(f);
		f.receive(asr(topic));
		f.receive(spokenOutput);
		if (topic.endsWith("?")) held.resolve(result(kind, kind === "ask" ? clarify : answer));
		await vi.advanceTimersByTimeAsync(1200);
		expect(pushed(f)).toEqual([]);
		f.receive(complete);
	}
	await vi.advanceTimersByTimeAsync(751);
	expect(pushed(f).map(m => m.kind)).toEqual([kind]);
	expect(replies(f)).toHaveLength(1);
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(f.wire.terminate).not.toHaveBeenCalled();
	if (kind === "ask") {
		f.receive(spokenOutput);
		f.receive(complete);
		speech(f);
		f.receive(asr("London"));
		f.receive(ask("second", "London"));
		f.receive(complete);
		await vi.advanceTimersByTimeAsync(751);
		expect(pushed(f).map(m => m.kind)).toEqual(["ask", "answer"]);
		expect(JSON.stringify(f.streamSimple.mock.calls[1]?.[1])).toContain(clarify);
	}
	expect(JSON.stringify(f.streamSimple.mock.calls)).not.toMatch(/giraffe|joke/);
	f.stop.abort();
});

it.each(["Actually, I meant Tuesday", "Forget that", "tool", "missing ASR", "missing output"])(
	"does not return a superseded lookup: %s", async reason => {
		const f = await call(ownerFixture(), true);
		const held = hold<ReturnType<typeof result>>();
		f.stream.mockReturnValueOnce(held.promise);
		speech(f);
		f.receive(asr(natural));
		f.receive(ask("first"));
		f.receive(complete);
		speech(f);
		if (reason === "tool") f.receive(tool("withdraw", "cancel_consult"));
		else if (reason !== "missing ASR") f.receive(asr(reason));
		if (reason !== "missing output") f.receive(spokenOutput);
		f.receive(complete);
		held.resolve(result("answer", answer));
		await vi.advanceTimersByTimeAsync(16000);
		expect(pushed(f)).toEqual([]);
		expect(f.wire.terminate).not.toHaveBeenCalled();
		f.stop.abort();
	},
);

it("drops a pending handoff on a second unexplained boundary", async () => {
	const f = await call(ownerFixture(), true);
	const held = hold<ReturnType<typeof result>>();
	f.stream.mockReturnValueOnce(held.promise);
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("one"));
	f.receive(complete);
	f.receive(complete);
	held.resolve(result("answer", answer));
	await vi.advanceTimersByTimeAsync(1000);
	expect(pushed(f)).toEqual([]);
	expect(f.status).toHaveBeenCalledWith("consult_cancelled");
	f.stop.abort();
});

it("keeps the correction that interrupted a pending background answer", async () => {
	const f = await call(ownerFixture(), true);
	const held = hold<ReturnType<typeof result>>();
	f.stream.mockReturnValueOnce(held.promise);
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("one"));
	f.receive(complete);
	frames(f, 5, 1200);
	f.receive({ serverContent: { interrupted: true } });
	f.receive(complete);
	held.resolve(result("answer", "stale"));
	await tick();
	frames(f, 15, 0);
	f.receive(asr("Which week?"));
	f.receive(ask("two", "Which week?"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(800);
	expect(f.streamSimple).toHaveBeenCalledTimes(2);
	expect(pushed(f)).toEqual([{ type: "consult_result", kind: "answer", text: answer }]);
	f.stop.abort();
});

it("does not publish a timed-out answer even if the backend ignores abort", async () => {
	const f = await call(ownerFixture(), true);
	const held = hold<ReturnType<typeof result>>();
	f.stream.mockReturnValueOnce(held.promise);
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("one"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(15001);
	expect(f.status).toHaveBeenCalledWith("consult_timeout");
	held.resolve(result("answer", answer));
	await vi.advanceTimersByTimeAsync(750);
	expect(pushed(f)).toEqual([]);
	expect(replies(f)).toHaveLength(1);
	f.stop.abort();
});

it("bounds an abort-ignoring backend and refuses retries without closing audio", async () => {
	const f = await call(ownerFixture(), true);
	const held = hold<ReturnType<typeof result>>();
	f.stream.mockReturnValueOnce(held.promise);
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("one"));
	f.receive(ask("duplicate"));
	f.receive(complete);
	speech(f);
	f.receive(asr("Which day?"));
	f.receive(ask("two", "Which day?"));
	f.receive(complete);
	held.resolve(result("answer", answer));
	await vi.advanceTimersByTimeAsync(16000);
	expect(f.streamSimple).toHaveBeenCalledOnce();
	expect(replies(f).map(m => m.toolResponse.functionResponses[0].response.status)).toEqual(["pending", "unavailable", "unavailable"]);
	expect(pushed(f)).toEqual([]);
	expect(f.wire.terminate).not.toHaveBeenCalled();
	f.stop.abort();
});

it("waits out playback and tolerates low-level noise after a real provider boundary", async () => {
	const f = await call(ownerFixture(), true);
	const capture = hold<void>();
	f.capture.mockReturnValueOnce(capture.promise);
	speech(f);
	f.receive(ask("one"));
	f.receive({ serverContent: { modelTurn: { parts: [{ inlineData: {
		mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(960).toString("base64"),
	} }] } } });
	f.receive(complete);
	f.receive(asr(natural));
	frames(f, 1, 1);
	await vi.advanceTimersByTimeAsync(1000);
	expect(pushed(f)).toEqual([]);
	capture.resolve();
	await vi.advanceTimersByTimeAsync(10);
	expect(pushed(f)).toEqual([{ type: "consult_result", kind: "answer", text: answer }]);
	f.stop.abort();
});

it.each(["late", "stitched"])("does not treat unsounded ask submission as a spoken turn: %s", async mode => {
	const f = await call(ownerFixture(), true);
	f.stream.mockResolvedValueOnce(result("ask", clarify));
	speech(f);
	f.receive(asr(natural));
	f.receive(ask("one"));
	f.receive(complete);
	await vi.advanceTimersByTimeAsync(751);
	speech(f);
	f.receive(asr("Good morning"));
	f.receive(complete);
	if (mode === "stitched") {
		speech(f);
		f.receive(asr(" London"));
	}
	f.receive(ask("two", mode === "stitched" ? "Good morning London" : "Good morning"));
	await tick();
	expect(f.streamSimple).toHaveBeenCalledOnce();
	f.stop.abort();
});

it("retains a spoken read-only clarification for the next matched question", async () => {
	const f = await call(ownerFixture(), true);
	f.stream.mockResolvedValueOnce(result("ask", clarify));
	for (const [id, question] of [["one", natural], ["two", "London"]] as const) {
		speech(f);
		f.receive(asr(question));
		f.receive(ask(id, question));
		await tick();
		f.receive(complete);
		await vi.advanceTimersByTimeAsync(751);
		f.receive(spokenOutput);
		f.receive(complete);
	}
	expect(pushed(f).map(m => m.kind)).toEqual(["ask", "answer"]);
	expect(JSON.stringify(f.streamSimple.mock.calls[1]?.[1])).toContain(clarify);
	f.stop.abort();
});
