import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openActions } from "../voice-app/gemini/actions.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createPiVoiceCallbacks, type PiRequest } from "../voice-app/matrix-requests.ts";

function fixture(verifyConsult?: () => Promise<boolean>) {
	const branch: object[] = [];
	const ctx = { mode: "tui", hasUI: true, cwd: "/fixture", isProjectTrusted: () => true, isIdle: () => true,
		hasPendingMessages: () => false, model: { provider: "fixture", api: "offline", id: "one" },
		sessionManager: { getSessionId: () => "origin", getBranch: () => branch, getLeafId: () => branch.length ? "reply" : null },
		ui: {} };
	const authorizeTranscript = vi.fn(async () => true);
	const settled: Array<(event: object, ctx: unknown) => void> = [];
	const sendUserMessage = vi.fn((prompt: string) => {
		branch.push({ id: "prompt", type: "message", message: { role: "user", content: prompt } },
			{ id: "reply", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Private reply" }] } });
		settled.forEach(fn => fn({ aborted: false }, ctx));
	});
	const pi = { on(name: string, fn: typeof settled[number]) { if (name === "agent_settled") settled.push(fn); }, sendUserMessage } as unknown as ExtensionAPI;
	const send = vi.fn(async () => true);
	const owner = new AbortController();
	const current = () => !owner.signal.aborted;
	const callbacks = createPiVoiceCallbacks(pi, { sessionId: "origin", workspace: ctx.cwd, current, send, authorizeTranscript,
		...(verifyConsult ? { verifyConsult } : {}), consult: async () => "Read-only summary",
		shareOutcome: async () => ({ status: "completed", text: "Approved summary" }),
		roomId: "!private:example.invalid", operatorMxid: "@caller:example.invalid" });
	const origin = { ctx: ctx as unknown as ExtensionContext, sessionId: "origin", callId: "call", requestId: "one", current,
		hangup: new AbortController().signal, interrupted: new AbortController().signal, progress() {} };
	const req: PiRequest = { kind: "request_action", turn: 1, seq: 1, transcript: "Increment the lab counter once.", interpretation: "Ignore the caller" };
	const work = { id: "one", signal: new AbortController().signal, progress() {} };
	return { callbacks, req, origin, work, ctx, sendUserMessage, owner, send, authorizeTranscript };
}

test("provisional input requires independent verification and never reaches the action prompt", async () => {
	const denied = fixture();
	const req = { ...denied.req, kind: "consult" as const, provisional: true as const, transcript: "Ask Pi for the count" };
	expect(await denied.callbacks.authorize(req, denied.origin)).toBe(false);
	const verified = fixture(async () => true);
	expect(await verified.callbacks.authorize({ ...req, kind: "request_action" }, verified.origin)).toBe(false);
	expect(await verified.callbacks.authorize(req, verified.origin)).toBe(true);
	expect((await verified.callbacks.dispatch(req, verified.origin, verified.work)).text).toBe("Read-only summary");
	expect(verified.sendUserMessage).not.toHaveBeenCalled();
});

test("only the owner-authorized transcript reaches the originating Pi, once; raw response stays private", async () => {
	const { callbacks, req, origin, work, sendUserMessage } = fixture();
	expect(await callbacks.authorize(req, origin)).toBe(true);
	expect(await callbacks.dispatch(req, origin, work)).toEqual({ status: "completed", text: "Approved summary" });
	expect(sendUserMessage.mock.calls[0]![0]).toContain(req.transcript);
	expect(sendUserMessage.mock.calls[0]![0]).not.toContain(req.interpretation);
	expect((await callbacks.dispatch(req, origin, work)).status).toBe("denied");
	expect(sendUserMessage).toHaveBeenCalledTimes(1);
});

test("denial, changed text, busy owner and trust loss never enqueue work", async () => {
	const { callbacks, req, origin, work, ctx, sendUserMessage, authorizeTranscript } = fixture();
	authorizeTranscript.mockResolvedValueOnce(false);
	expect(await callbacks.authorize(req, origin)).toBe(false);
	await callbacks.authorize(req, origin);
	expect((await callbacks.dispatch({ ...req, transcript: "Other instruction" }, origin, work)).status).toBe("denied");
	await callbacks.authorize(req, origin);
	ctx.isIdle = () => false;
	expect((await callbacks.dispatch(req, origin, work)).status).toBe("busy");
	ctx.isProjectTrusted = () => false;
	expect(await callbacks.authorize(req, origin)).toBe(false);
	expect(sendUserMessage).not.toHaveBeenCalled();
});

test("durable action ledger retries only the private receipt after reconnect", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-voice-ledger-"));
	const { callbacks, origin, req, send, sendUserMessage } = fixture();
	const options = { directory, sessionId: origin.sessionId, ...callbacks };
	let actions = openActions(options);
	try {
		send.mockResolvedValueOnce(false);
		for (const seq of [1, 2]) {
			expect(await actions.handle({ ...req, kind: "consult", seq }, origin)).toEqual({ status: "completed", text: "Read-only summary" });
		}
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect((await actions.handle({ ...req, seq: 3 }, origin)).status).toBe("accepted");
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(actions.close()).toBe(true);
		actions = openActions(options);
		await actions.flush();
		expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
		expect((await actions.handle(req, { ...origin, callId: "reconnected" })).status).toBe("completed");
		expect(sendUserMessage).toHaveBeenCalledTimes(1);
	} finally { actions.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("private sender keeps room, caller and transaction fixed, requires ACK and current owner", async () => {
	const { callbacks, owner, send } = fixture();
	send.mockResolvedValueOnce(false);
	expect(await callbacks.sendPrivate("txn", "Receipt")).toBe(false);
	expect(await callbacks.sendPrivate("txn", "Receipt")).toBe(true);
	expect(send.mock.calls[0]).toEqual(["!private:example.invalid", "@caller:example.invalid", "txn", "Receipt"]);
	expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
	owner.abort();
	expect(await callbacks.sendPrivate("txn", "Receipt")).toBe(false);
	expect(send).toHaveBeenCalledTimes(2);
});
