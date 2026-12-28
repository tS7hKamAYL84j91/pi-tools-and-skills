import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roomCheckWork } from "../room-check-work.js";
import { openVoiceWork } from "../voice-work.js";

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
	const pi = { on: (event: string, f: unknown) => handlers.set(event, f), sendUserMessage };
	const policy = roomCheckWork("/unused", config as never, () => true, pi as never);
	const signal = new AbortController().signal;
	const task = { ...proposal, request: "Request voice task: ask Q to check voice readiness." };
	for (const text of [task.request, task.confirmation]) policy.observeFinal!("call", text, signal);
	expect((await policy.review(task, signal))?.decision).toBe("approved");
	await policy.dispatch!("job", task);
	const input = JSON.parse(sendUserMessage.mock.calls[0]![0].match(/\{.*\}/)[0]);
	expect(input.name).toBe("Q");
	expect(input.correlationId).toBe("job");
	const event = { toolName: "agent_send", toolCallId: "one", input };
	expect(handlers.get("tool_call")(event).block).toBe(true);
	expect(handlers.get("tool_call")({ toolName: "bash", input: {} }).block).toBe(true);
	expect(handlers.get("tool_call")({ toolName: "agent_peek", input: {} })).toBeUndefined();
	handlers.get("tool_result")({ toolName: "agent_peek", isError: false, details: { agents: [{ name: "Q", registryName: "Q" }] } });
	expect(handlers.get("tool_call")({ ...event, input: { ...input, name: "elsewhere" } }).block).toBe(true);
	expect(handlers.get("tool_call")(event)).toBeUndefined();
	expect(handlers.get("tool_call")(event).block).toBe(true);
	expect(await policy.outcome("job")).toBeUndefined();
	handlers.get("tool_result")({ ...event, details: { ...input, immediate: false, messageLength: input.message.length } });
	expect(handlers.get("tool_call")(event).block).toBe(true);
	handlers.get("agent_settled")();
	expect((await policy.outcome("job"))?.text).toContain("not yet verified");
});

it("checks the actual roster after acceptance, survives hangup and refuses a changed roster before private delivery", async () => {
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
	const policy = roomCheckWork(dir, config as never, () => true);
	const inject = vi.fn();
	const work = openVoiceWork(scope, policy, () => true, inject);
	try {
		for (const text of [proposal.request, proposal.confirmation]) policy.observeFinal!("call", text, life.signal);
		expect(await work.submit(proposal, life.signal, () => true)).toBe("accepted");
		life.abort();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
		await new Promise(resolve => setImmediate(resolve));
		expect(sends).toEqual([]);
		extra = false;
		await work.flush();
		await work.flush();
		expect(sends).toHaveLength(1);
		expect(sends[0]).toMatch(/rooms\/!private%3Atest\/send\/m.room.message\/voice-[a-f0-9]{64}$/);
		expect(inject).not.toHaveBeenCalled();
	} finally {
		work.close();
		rmSync(dir, { recursive: true });
	}
});
