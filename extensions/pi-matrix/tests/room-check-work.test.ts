import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roomCheckWork } from "../room-check-work.js";
import { bindOwnerWork } from "../owner-work.js";
import { sessionConsult } from "../session-consult.js";
import { consultTurn } from "../consult-turn.js";
import { GRAVITAS_PILOT_MODEL } from "../voice-gravitas-pilot.js";

const scope = { operator: "@jim:test", bot: "@bot:test", backend: "test", roomId: "!private:test", deviceId: "device", sessionId: "one" };
const config = { homeserver: "https://test", privateBinding: { backend: "test", deviceId: "device" }, roomId: scope.roomId,
	sharedRoomId: "!group:test", trustedSenders: [scope.operator], accessToken: "offline", userId: scope.bot };
const proposal = { ...scope, generation: "call", request: "Request voice task, check the private room membership.",
	confirmation: "Confirm voice task.", requestId: "first", confirmationId: "second" };
afterEach(() => vi.unstubAllGlobals());

it("requires consecutive final utterances in this call and refuses arbitrary work", async () => {
	const policy = roomCheckWork("/unused", config as never, () => true);
	const signal = new AbortController().signal;
	const observe = (text: string) => policy.observeFinal!("call", text, signal);
	for (const request of ["Request voice task delete the project", proposal.request]) {
		observe(request);
		if (request === proposal.request) observe("Wait");
		observe(proposal.confirmation);
		expect(await policy.review({ ...proposal, request }, signal)).toBeUndefined();
	}
	observe(proposal.request);
	observe(proposal.confirmation);
	expect(await policy.review({ ...proposal, generation: "redial" }, signal)).toBeUndefined();
});

it("delegates only the fixed request and never treats a queued send as Q's result", async () => {
	const handlers = new Map();
	const sendUserMessage = vi.fn();
	const ctx = { sessionManager: { getSessionId: () => scope.sessionId } };
	const pi = { on: (event: string, f: Function) => handlers.set(event, (data: unknown) => f(data, ctx)), sendUserMessage };
	const policy = roomCheckWork("/unused", config as never, () => true, pi as never);
	const signal = new AbortController().signal;
	const task = { ...proposal, request: "Request voice task: ask Q to check voice readiness." };
	for (const text of [task.request, task.confirmation]) policy.observeFinal!("call", text, signal);
	expect((await policy.review(task, signal))?.decision).toBe("approved");
	await policy.dispatch!("job", task);
	handlers.get("agent_settled")();
	handlers.get("before_agent_start")({ messageType: "user", prompt: sendUserMessage.mock.calls[0]![0] });
	const input = JSON.parse(sendUserMessage.mock.calls[0]![0].match(/\{.*\}/)[0]);
	expect(input.name).toBe("Q");
	expect(input.correlationId).toBe("job");
	const event = { toolName: "agent_send", toolCallId: "one", input };
	expect(handlers.get("tool_call")(event).block).toBe(true);
	expect(handlers.get("tool_call")({ toolName: "bash", input: {} }).block).toBe(true);
	expect(handlers.get("tool_call")({ toolName: "agent_peek", toolCallId: "peek", input: {} })).toBeUndefined();
	handlers.get("tool_result")({ toolName: "agent_peek", toolCallId: "peek", isError: false, details: { agents: [{ name: "Q", registryName: "Q" }] } });
	expect(handlers.get("tool_call")({ ...event, input: { ...input, name: "elsewhere" } }).block).toBe(true);
	expect(handlers.get("tool_call")(event)).toBeUndefined();
	expect(handlers.get("tool_call")(event).block).toBe(true);
	expect(await policy.outcome("job")).toBeUndefined();
	handlers.get("tool_result")({ ...event, details: { ...input, immediate: false, messageLength: input.message.length } });
	expect(handlers.get("tool_call")(event).block).toBe(true);
	handlers.get("agent_settled")();
	expect((await policy.outcome("job"))?.status).toBe("submitted");
	expect((await policy.outcome("job"))?.text).toContain("not yet verified");
});

it.each([[false, false], [true, false], [true, true]])("joined owner path: hangup, roster drift and private receipt (dynamic=%s, natural=%s)", async (dynamic, natural) => {
	const dir = mkdtempSync(join(tmpdir(), "room-work-"));
	const life = new AbortController();
	let extra = false;
	const sends: string[] = [];
	const request = vi.fn(async (url: string, init: RequestInit) => {
		if (url.endsWith("/versions")) return Response.json({}, { headers: { "X-CoAS-Matrix-Backend": "test" } });
		if (url.endsWith("/whoami")) return Response.json({ user_id: scope.bot, device_id: scope.deviceId });
		if (url.endsWith("/state")) {
			const members = [scope.bot, scope.operator];
			if (extra) members.push("@extra:test");
			extra = true;
			return Response.json([{ type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
				...members.map(state_key => ({ type: "m.room.member", state_key, content: { membership: "join" } }))]);
		}
		if (init.method === "PUT") sends.push(url);
		return Response.json({ event_id: "$receipt" });
	});
	vi.stubGlobal("fetch", request);
	const verifier = vi.fn(async ({ expected }: { expected: string }) => ["check our private room membership", "yes please"].includes(expected));
	const policy = roomCheckWork(dir, config as never, () => true, undefined, natural ? verifier : undefined);
	const inject = vi.fn();
	const host = new AbortController();
	const handlers = new Map();
	const pi = { on: (event: string, fn: unknown) => handlers.set(event, fn), sendUserMessage: inject };
	const ctx = { mode: "tui", cwd: "/fixture", hasUI: true, isProjectTrusted: () => true, isIdle: () => true,
		hasPendingMessages: () => false, model: GRAVITAS_PILOT_MODEL, modelRegistry: {},
		sessionManager: { getSessionId: () => scope.sessionId, getLeafId: () => "leaf" } };
	const owner = { sessionId: scope.sessionId, model: GRAVITAS_PILOT_MODEL, current: () => true };
	const binding = bindOwnerWork(pi as never, ctx as never, { ...scope, workspace: ctx.cwd } as never, owner, policy, host.signal)!;
	const route = sessionConsult(true);
	route.replace(binding);
	const sent = vi.fn();
	const turn = consultTurn(dynamic ? route.binding : binding, life.signal, sent, vi.fn(), vi.fn(), "call", () => !life.signal.aborted);
	try {
		const prompts = natural ? ["Check our private room membership.", "Yes, please."] : [proposal.request, proposal.confirmation];
		for (const [id, text] of prompts.entries()) {
			if (natural) {
				for (let i = 0; i < 45; i++) turn.mic(new Int16Array(320).fill(i < 20 ? 950 : 0));
			}
			expect(turn.content({ inputTranscription: natural ? { text } : { text, finished: true } })).toBe(true);
			expect(turn.tool({ toolCall: { functionCalls: [{ id: String(id), name: "request_work", args: {} }] } })).toBe(true);
			await new Promise(resolve => setImmediate(resolve));
			if (natural && id === 0) {
				const question = sent.mock.calls[0]![0].toolResponse.functionResponses[0].response.text;
				turn.serverContent({ outputTranscription: { text: question }, modelTurn: { parts: [{ inlineData: { data: "audio" } }] } });
				turn.serverContent({ turnComplete: true });
			}
			turn.content({ turnComplete: true });
			if (natural && id === 0) turn.playout();
		}
		expect(verifier).toHaveBeenCalledTimes(natural ? 2 : 0);
		expect(JSON.stringify(sent.mock.calls)).toContain("accepted the request");
		life.abort();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
		await new Promise(resolve => setImmediate(resolve));
		expect(sends).toEqual([]);
		extra = false;
		handlers.get("agent_settled")();
		await vi.waitFor(() => expect(sends).toHaveLength(1));
		handlers.get("agent_settled")();
		await new Promise(resolve => setImmediate(resolve));
		expect(sends).toHaveLength(1);
		expect(sends[0]).toMatch(/rooms\/!private%3Atest\/send\/m.room.message\/voice-[a-f0-9]{64}$/);
		expect(inject).not.toHaveBeenCalled();
	} finally {
		host.abort();
		rmSync(dir, { recursive: true });
	}
});
