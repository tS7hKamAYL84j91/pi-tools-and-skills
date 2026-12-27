import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import * as matrix from "../voice-app/matrix-owner.ts";
import { installPiVoiceOwner } from "../voice-app/matrix-pi-owner.ts";
import type { PiOrigin } from "../voice-app/matrix-requests.ts";

test("private owner binds consultation, progress, scoped cancellation and verified receipt retry to one trusted Pi", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-owner-"));
	const spy = vi.spyOn(matrix, "installMatrixVoiceOwner");
	const model = { provider: "openai", api: "openai-responses", id: "fixture", baseUrl: "https://example.invalid", requestUrl: "https://example.invalid/responses" };
	const ctx = { cwd: directory, hasUI: true, mode: "tui", model, isIdle: () => true, isProjectTrusted: () => true,
		hasPendingMessages: () => false, sessionManager: { getSessionId: () => "fixture", getLeafId: () => null, getBranch: () => [] } } as unknown as ExtensionContext;
	const hooks = new Map<string, Array<(event: object, context: ExtensionContext) => void>>();
	const fire = (name: string) => hooks.get(name)?.forEach(fn => fn({}, ctx));
	const sendUserMessage = vi.fn();
	const pi = { on(name: string, fn: (event: object, context: ExtensionContext) => void) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
		registerCommand() {}, sendUserMessage } as unknown as ExtensionAPI;
	const caller = { sessionId: "fixture", roomId: "!private:example.invalid", operatorMxid: "@caller:example.invalid" };
	const route = new AbortController();
	const send = vi.fn(async () => true).mockResolvedValueOnce(false);
	const requestCancel = vi.fn(async (_id: string) => true);
	const owner = installPiVoiceOwner(pi, { ...caller, workspace: directory, model,
		authenticatedSpeech: { ...caller, policy: "matrix-jim-v1" }, homeserver: "https://example.invalid", botMxid: "@bot:example.invalid",
		voiceDeviceId: "device", sfuUrl: "wss://sfu.invalid", leaseSocket: "/fixture/lease", admission: { current: () => true, signal: route.signal },
		participant: { node: "/fixture/node", script: "/fixture/media.ts" }, brokerDrained: async () => true,
		liveProvider: { node: "/fixture/node", script: "/fixture/live.ts", readApiKey() { throw Error(); } }, async readAuthorization() { throw Error(); } },
	{ directory, send, requestCancel, authorizeTranscript: async () => true, consult: async () => "Counter: 0", shareOutcome: async () => undefined });
	try {
		const requests = spy.mock.calls[0]![1].piRequests!;
		const origin: PiOrigin = { ctx, sessionId: "fixture", requestId: "verified-turn", callId: "call", current: () => true,
			hangup: new AbortController().signal, interrupted: new AbortController().signal, progress: vi.fn() };
		const req = { seq: 1, turn: 1, kind: "consult" as const, transcript: "What is the lab counter?", interpretation: "untrusted" };
		expect((await requests.handle(req, origin)).status).toBe("denied");
		fire("session_start");
		expect((await requests.handleProvisional!({ ...req, transcript: "Ask Pi for the count", provisional: true }, origin)).status).toBe("clarify");
		expect((await requests.handle(req, origin)).text).toBe("Counter: 0");
		expect(sendUserMessage).not.toHaveBeenCalled();
		const action = { ...req, seq: 2, kind: "request_action" as const, transcript: "Increment the lab counter once." };
		const result = await requests.handle(action, origin);
		expect(result.status).toBe("accepted");
		expect(result.text).not.toMatch(/[0-9a-f]{64}/);
		expect(origin.progress).toHaveBeenCalled();
		expect(requestCancel).not.toHaveBeenCalled();
		expect((await requests.cancel!({ ...action, transcript: "Cancel something" }, origin)).status).toBe("denied");
		expect((await requests.cancel!({ ...action, transcript: "Cancel the current voice task." }, origin)).status).toBe("running");
		const id = requestCancel.mock.calls[0]![0];
		expect(requestCancel).toHaveBeenCalledTimes(1);
		fire("agent_settled");
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		await requests.flush!();
		expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
		expect(send.mock.calls[0]).toEqual([caller.roomId, caller.operatorMxid, `voice-${id}`, expect.stringContaining("unknown")]);
		route.abort();
		expect((await requests.handle(req, origin)).status).toBe("denied");
	} finally { owner.disarm(); spy.mockRestore(); rmSync(directory, { recursive: true, force: true }); }
});
