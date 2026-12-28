import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { bindOwnerWork } from "../owner-work.js";
import { ownerUpdates } from "../owner-update.js";
import { consultTurn } from "../consult-turn.js";
import { GRAVITAS_PILOT_MODEL } from "../voice-gravitas-pilot.js";
import { openVoiceWork, type WorkPolicy, type WorkProposal, type WorkScope } from "../voice-work.js";

const scope = { sessionId: "fixed", backend: "stock", deviceId: "lead", operator: "@jim:test", roomId: "!dm:test", bot: "@lead:test" };
const pins = { ...scope, workspace: "/fixture", sfuUrl: "wss://fixture:8443", endpoint: "v1" as const, rtcRoot: "/fixture", trust: "private-synapse-account" as const };
const request = "Request voice task check readiness with Q";
const confirmation = "Confirm voice task";
const proposal = { ...scope, generation: "g", requestId: "first", confirmationId: "second", request, confirmation };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "voice-ledger-"));
	cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
	const lifetime = new AbortController();
	cleanup.push(() => lifetime.abort());
	const call = new AbortController();
	const state = { valid: true, admitted: true, leaf: "leaf", session: "fixed" };
	const owner = { sessionId: "fixed", model: GRAVITAS_PILOT_MODEL, current: () => state.valid };
	const ctx = { mode: "tui", cwd: "/fixture", hasUI: true, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
		model: GRAVITAS_PILOT_MODEL, modelRegistry: {}, sessionManager: { getSessionId: () => state.session, getLeafId: () => state.leaf } } as unknown as ExtensionContext;
	const review = vi.fn<WorkPolicy["review"]>(async verified => ({ verified, decision: "approved", workId: "stable" }));
	const outcome = vi.fn<WorkPolicy["outcome"]>(async id => ({ id, status: "completed", text: "Verified ready" }));
	const sendPrivate = vi.fn(async (fixed: WorkScope, txnId: string, _text: string) => ({ txnId, recipient: fixed.operator, roomId: fixed.roomId, eventId: "$ack" }));
	const observeFinal = vi.fn();
	const policy: WorkPolicy = { directory, review, outcome, sendPrivate, observeFinal };
	const handlers = new Map<string, (event: Record<string, unknown>, ctx: ExtensionContext) => unknown>();
	const inject = vi.fn();
	let tool: { execute(id: string, args: { text: string }, signal: AbortSignal, progress: undefined, ctx: ExtensionContext): Promise<{ details: { sent: boolean } }>; defaultActive: boolean; exposure: string } | undefined;
	const pi = { on(name: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown) { handlers.set(name, handler); },
		registerTool(t: NonNullable<typeof tool>) { tool = t; }, sendUserMessage: inject } as unknown as ExtensionAPI;
	const sent = vi.fn();
	function start() {
		const binding = bindOwnerWork(pi, ctx, pins, owner, policy, lifetime.signal);
		if (!binding) throw Error("binding");
		return consultTurn(binding, call.signal, sent, vi.fn(), vi.fn(), "g", () => state.admitted);
	}
	return { state, ctx, pi, owner, policy, review, outcome, observeFinal, sent, sendPrivate, inject, start, call, lifetime,
		event: (name: string, data = {}) => handlers.get(name)?.(data, ctx), tool: () => tool };
}
const fn = (id: string) => ({ toolCall: { functionCalls: [{ id, name: "request_work", args: {} }] } });
async function say(turn: ReturnType<typeof consultTurn>, id: string, text: string) {
	expect(turn.content({ inputTranscription: { text, finished: true } })).toBe(true);
	expect(turn.tool(fn(id))).toBe(true);
	await tick();
	turn.content({ turnComplete: true });
}

it("requires two explicit finals, injects only the verified task once and never sends the outcome to Gemini", async () => {
	const f = fixture();
	const turn = f.start();
	await say(turn, "first", request);
	expect(f.review).not.toHaveBeenCalled();
	expect(f.inject).not.toHaveBeenCalled();
	await say(turn, "second", confirmation);
	expect(f.observeFinal.mock.calls.map(c => c[1])).toEqual([request, confirmation]);
	expect(f.review).toHaveBeenCalledExactlyOnceWith(proposal, expect.any(AbortSignal));
	expect(f.inject).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(request), { expandPromptTemplates: false });
	expect(f.sendPrivate).toHaveBeenCalledExactlyOnceWith(scope, expect.stringMatching(/^voice-[a-f0-9]{64}$/), expect.stringContaining("Verified ready"));
	expect(JSON.stringify(f.sent.mock.calls)).not.toContain("Verified ready");
});

it.each(["denied", "clarify", "changed wording", "not confirmed", "wrong session", "wrong leaf", "interrupted", "hangup", "no admission", "partial"])("no execution on %s", async scenario => {
	const f = fixture();
	const turn = f.start();
	if (scenario === "partial") {
		turn.content({ inputTranscription: { text: request, finished: false } });
		turn.tool(fn("first"));
		turn.content({ turnComplete: true });
		expect(f.observeFinal).not.toHaveBeenCalled();
	} else await say(turn, "first", request);
	if (scenario === "denied" || scenario === "clarify") f.review.mockResolvedValueOnce({ verified: proposal, decision: scenario, workId: "stable" });
	if (scenario === "changed wording") f.review.mockResolvedValueOnce({ verified: { ...proposal, request: "other" }, decision: "approved", workId: "stable" });
	if (scenario === "wrong session") f.state.session = "other";
	if (scenario === "wrong leaf") f.state.leaf = "other";
	if (scenario === "interrupted") turn.cancel();
	if (scenario === "no admission") f.state.admitted = false;
	if (scenario === "hangup") f.call.abort();
	else await say(turn, "second", scenario === "not confirmed" ? "yes" : confirmation);
	expect(f.inject).not.toHaveBeenCalled();
	expect(f.sendPrivate).not.toHaveBeenCalled();
});

it("finishes after hangup, retries unconfirmed private delivery after restart, and never reruns on redial", async () => {
	const f = fixture();
	let finish!: () => void;
	const dispatch = vi.fn(async () => new Promise<void>(resolve => { finish = resolve; }));
	f.policy.dispatch = dispatch;
	f.sendPrivate.mockResolvedValueOnce({ txnId: "wrong", roomId: "!shared:test", recipient: scope.operator, eventId: "$ack" });
	const turn = f.start();
	await say(turn, "first", request);
	await say(turn, "second", confirmation);
	expect(dispatch).toHaveBeenCalledOnce();
	f.call.abort();
	expect(f.observeFinal.mock.calls[0]?.[2].aborted).toBe(true);
	finish();
	await tick();
	expect(f.sendPrivate).toHaveBeenCalledOnce();
	f.lifetime.abort();
	const next = openVoiceWork(scope, f.policy, () => true, f.inject);
	cleanup.push(next.close);
	await next.flush();
	await next.flush();
	expect(f.sendPrivate).toHaveBeenCalledTimes(2);
	expect(f.sendPrivate.mock.calls[1]).toEqual(f.sendPrivate.mock.calls[0]);
	const replay: WorkProposal = { ...proposal, generation: "redial", requestId: "r", confirmationId: "c" };
	expect(await next.submit(replay, new AbortController().signal, () => true)).toBe("duplicate");
	expect(await next.submit({ ...replay, request: "different" }, new AbortController().signal, () => true)).toBe("denied");
	expect(dispatch).toHaveBeenCalledOnce();
});

it("retries an older receipt while a newer outcome is unresolved", async () => {
	const f = fixture();
	const work = openVoiceWork(scope, f.policy, () => true, async () => {});
	cleanup.push(work.close);
	const signal = new AbortController().signal;
	f.sendPrivate.mockRejectedValueOnce(new Error("lost ACK"));
	await work.submit(proposal, signal, () => true);
	await tick();
	f.review.mockImplementationOnce(async verified => ({ decision: "approved", verified, workId: "next" }));
	f.outcome.mockResolvedValue(undefined);
	await work.submit({ ...proposal, generation: "new" }, signal, () => true);
	await tick();
	expect(f.sendPrivate).toHaveBeenCalledOnce();
	await work.flush();
	expect(f.sendPrivate).toHaveBeenCalledTimes(2);
	expect(f.sendPrivate.mock.calls[0]).toEqual(f.sendPrivate.mock.calls[1]);
});

it("reruns settlement requested during an in-flight outcome lookup", async () => {
	const f = fixture();
	let release!: () => void;
	f.outcome.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(undefined); }));
	const work = openVoiceWork(scope, f.policy, () => true, async () => {});
	cleanup.push(work.close);
	await work.submit(proposal, new AbortController().signal, () => true);
	await tick();
	const pending = work.flush();
	release();
	await pending;
	expect(f.outcome).toHaveBeenCalledTimes(2);
	expect(f.sendPrivate).toHaveBeenCalledOnce();
});

it.each(["dispatch", "outcome", "owner drift"])("persists authoritative late %s without delivery to a replacement owner", async stage => {
	const f = fixture();
	let release!: () => void;
	const hold = new Promise<void>(resolve => { release = resolve; });
	const dispatch = vi.fn(async () => { if (stage !== "outcome") await hold; });
	f.outcome.mockImplementation(async id => {
		if (stage === "outcome") await hold;
		return { id, status: "completed", text: "Verified late outcome" };
	});
	const first = openVoiceWork(scope, { ...f.policy, dispatch }, () => f.state.valid, f.inject);
	cleanup.push(first.close);
	expect(await first.submit(proposal, f.call.signal, () => true)).toBe("accepted");
	await tick();
	if (stage === "owner drift") f.state.valid = false;
	else first.close();
	const restored = { ...f.policy, outcome: vi.fn(async () => undefined) };
	const other = openVoiceWork({ ...scope, sessionId: "other" }, restored, () => true, f.inject);
	cleanup.push(other.close);
	release();
	await tick();
	await other.flush();
	expect(f.sendPrivate).not.toHaveBeenCalled();
	first.close();
	const same = openVoiceWork(scope, restored, () => true, f.inject);
	cleanup.push(same.close);
	await same.flush();
	await same.flush();
	expect(f.sendPrivate).toHaveBeenCalledExactlyOnceWith(scope, expect.stringMatching(/^voice-[a-f0-9]{64}$/), expect.stringContaining("Verified late outcome"));
	expect(restored.outcome).not.toHaveBeenCalled();
	expect(dispatch).toHaveBeenCalledOnce();
	expect(f.inject).not.toHaveBeenCalled();
});

it("settles a slow dispatch once after the former three-second cutoff without polling or retry", async () => {
	const f = fixture();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		let release!: () => void;
		const dispatch = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
		const work = openVoiceWork(scope, { ...f.policy, dispatch }, () => true, f.inject);
		cleanup.push(work.close);
		await work.submit(proposal, f.call.signal, () => true);
		await vi.advanceTimersByTimeAsync(10000);
		expect(f.outcome).not.toHaveBeenCalled();
		expect(f.sendPrivate).not.toHaveBeenCalled();
		release();
		await tick();
		expect(f.sendPrivate).toHaveBeenCalledOnce();
		expect(f.outcome).toHaveBeenCalledOnce();
		expect(dispatch).toHaveBeenCalledOnce();
	} finally { vi.useRealTimers(); }
});

it("delivers a late authoritative lookup even after an explicit flush timed out", async () => {
	const f = fixture();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		let release!: () => void;
		const dispatch = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
		f.outcome.mockImplementationOnce(async id => {
			await new Promise(resolve => setTimeout(resolve, 4000));
			return { id, status: "completed", text: "Verified late result" };
		});
		const work = openVoiceWork(scope, { ...f.policy, dispatch }, () => true, f.inject);
		cleanup.push(work.close);
		await work.submit(proposal, f.call.signal, () => true);
		const pending = work.flush();
		await vi.advanceTimersByTimeAsync(3001);
		await pending;
		expect(f.sendPrivate).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1000);
		release();
		await tick();
		expect(f.sendPrivate).toHaveBeenCalledOnce();
		expect(f.outcome).toHaveBeenCalledOnce();
		expect(dispatch).toHaveBeenCalledOnce();
	} finally { vi.useRealTimers(); }
});

it("allows independent reconciliation even when dispatch acknowledgement stalls", async () => {
	const f = fixture();
	let release!: () => void;
	const dispatch = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
	f.sendPrivate.mockRejectedValue(new Error("lost ACK"));
	const work = openVoiceWork(scope, { ...f.policy, dispatch }, () => true, f.inject);
	cleanup.push(work.close);
	await work.submit(proposal, new AbortController().signal, () => true);
	await work.flush();
	expect(f.sendPrivate).toHaveBeenCalledOnce();
	expect(dispatch).toHaveBeenCalledOnce();
	release();
	await tick();
	expect(f.outcome).toHaveBeenCalledOnce();
	expect(f.sendPrivate).toHaveBeenCalledOnce();
});

it("refuses additional work rather than starving receipts behind a full backlog", async () => {
	const f = fixture();
	f.review.mockImplementation(async verified => ({ decision: "approved", verified, workId: verified.generation }));
	f.sendPrivate.mockRejectedValue(new Error("no ACK"));
	const work = openVoiceWork(scope, f.policy, () => true, async () => {});
	cleanup.push(work.close);
	for (let i = 0; i <= 32; i++) {
		const status = await work.submit({ ...proposal, generation: String(i) }, new AbortController().signal, () => true);
		expect(status).toBe(i === 32 ? "busy" : "accepted");
		await tick();
	}
});

it("does not accept after losing the call while waiting for approval", async () => {
	const f = fixture();
	const turn = f.start();
	await say(turn, "first", request);
	f.review.mockImplementationOnce(async verified => { f.call.abort(); return { verified, workId: "stable", decision: "approved" }; });
	turn.content({ inputTranscription: { text: confirmation, finished: true } });
	turn.tool(fn("second"));
	await tick();
	expect(f.inject).not.toHaveBeenCalled();
});

it.each(["send", "denied", "nested", "stale", "new call", "other session"])("originating turn alone may explicitly propose an update: %s", async scenario => {
	const f = fixture();
	const update = vi.fn(async () => true);
	const owner = ownerUpdates(f.pi, pins.workspace, f.owner, { approve: async () => {
		if (scenario === "stale") f.event("turn_end");
		if (scenario === "new call") { f.call.abort(); owner.onCall?.(update, new AbortController().signal); }
		return scenario !== "denied";
	} });
	owner.onCall?.(update, f.call.signal);
	f.event("turn_start", { turnIndex: 3 });
	if (scenario === "other session") f.state.session = "other";
	f.event("tool_call", { toolName: "voice_update", toolCallId: "id", parentToolCallId: scenario === "nested" ? "outer" : undefined });
	expect(update).not.toHaveBeenCalled();
	const tool = f.tool();
	if (!tool) throw Error("tool missing");
	expect(tool.defaultActive).toBe(false);
	expect(tool.exposure).toBe("model-only");
	const run = () => tool.execute("id", { text: "The review is ready." }, new AbortController().signal, undefined, f.ctx);
	expect((await run()).details.sent).toBe(scenario === "send");
	expect((await run()).details.sent).toBe(false);
	expect(update).toHaveBeenCalledTimes(scenario === "send" ? 1 : 0);
});
