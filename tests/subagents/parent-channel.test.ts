import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupParentChannel, readParentFrame, PARENT_CHANNEL_ENV, PARENT_FRAME_PREFIX } from "../../extensions/pi-subagents/parent-channel.js";
import { asExtensionApi, makeMockExtensionApi, required, toolText } from "../agent-hub/helpers.js";
import type { ToolResult } from "../../lib/tool-result.js";

beforeEach(() => { vi.stubEnv(PARENT_CHANNEL_ENV, "1"); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
function fixture() {
	const api = makeMockExtensionApi();
	const notify = vi.fn();
	let answer: (value?: string) => void = () => {};
	const input = vi.fn((_title: string, _placeholder?: string, options?: { signal?: AbortSignal }) => new Promise<string | undefined>((resolve) => {
		const abort = () => finish(undefined);
		const finish = (value?: string) => { options?.signal?.removeEventListener("abort", abort); resolve(value); };
		answer = finish;
		options?.signal?.addEventListener("abort", abort, { once: true });
	}));
	setupParentChannel(asExtensionApi(api));
	const ctx = { mode: "rpc", ui: { input, notify } };
	return {
		api, input, notify, ctx, answer: (value?: string) => answer(value),
		async execute(name: string, params: Record<string, unknown>, signal = new AbortController().signal): Promise<ToolResult> {
			return await required(api.registeredTools.get(name)).execute("call", params, signal, undefined, ctx) as ToolResult;
		},
	};
}
function receipt(notify: ReturnType<typeof vi.fn>) {
	return readParentFrame({ type: "extension_ui_request", method: "notify", message: notify.mock.calls.at(-1)?.[0] });
}

describe("parent-channel provisioning and native UI", () => {
	it.each([undefined, "0", "true", "yes"])("does not register for absent/invalid provisioning %j", (flag) => {
		vi.stubEnv(PARENT_CHANNEL_ENV, flag);
		const api = makeMockExtensionApi(); setupParentChannel(asExtensionApi(api));
		expect(api.registeredTools.size).toBe(0);
		expect(api.getSettings).not.toHaveBeenCalled();
	});
	it.each([false, null, "yes", 1])("rejects disabled/invalid runtime settings %j without using factory actions", async (flag) => {
		const f = fixture(); f.api.getSettings.mockReturnValue({ subagents: { parentRequests: flag } });
		expect(f.api.getSettings).not.toHaveBeenCalled();
		expect((await f.execute("subagent_ask_parent", { message: "question" })).details.code).toBe("authorization");
		expect((await f.execute("subagent_notify_parent", { message: "notice" })).details.code).toBe("authorization");
		expect(f.input).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
	});
	it("never prompts the human in non-RPC mode", async () => {
		const f = fixture(); f.ctx.mode = "tui";
		expect((await f.execute("subagent_ask_parent", { message: "question" })).isError).toBe(true);
		expect(f.input).not.toHaveBeenCalled();
	});
	it("uses native input for a question and emits an explicit correlated receipt", async () => {
		const f = fixture(); const pending = f.execute("subagent_ask_parent", { message: "question" });
		const title = f.input.mock.calls[0]?.[0];
		const request = readParentFrame({ type: "extension_ui_request", method: "input", id: "native-input-id", title });
		expect(request).toMatchObject({ type: "subagent_parent_request", message: "question", expectReply: true, inputId: "native-input-id" });
		f.answer("answer");
		expect((await pending).details.answer).toBe("answer");
		expect(receipt(f.notify)).toMatchObject({ type: "subagent_parent_reply_receipt", requestId: request?.requestId, accepted: true });
		expect(f.api.registeredCommands.size).toBe(0); // No slash-command/model-prompt fallback.
	});
	it("bounds concurrent asks and frees the slot after a reply", async () => {
		const f = fixture(); const pending = f.execute("subagent_ask_parent", { message: "first" });
		expect((await f.execute("subagent_ask_parent", { message: "second" })).isError).toBe(true);
		f.answer("done"); await pending;
		const next = f.execute("subagent_ask_parent", { message: "third" }); f.answer("done again");
		expect((await next).isError).toBeUndefined();
	});
	it("cleans up timeout without inventing an answer", async () => {
		vi.useFakeTimers(); const f = fixture();
		const pending = f.execute("subagent_ask_parent", { message: "question", timeout_seconds: 1 });
		await vi.advanceTimersByTimeAsync(1000);
		expect((await pending).details.code).toBe("timeout");
		expect(receipt(f.notify)?.accepted).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});
	it.each(["abort", "shutdown"])("cancels native input on %s", async (how) => {
		const f = fixture(); const controller = new AbortController();
		const pending = f.execute("subagent_ask_parent", { message: "question" }, controller.signal);
		if (how === "abort") controller.abort();
		else for (const handler of f.api.eventHandlers.get("session_shutdown") ?? []) await handler();
		expect((await pending).details.code).toBe("cancelled");
		expect(receipt(f.notify)?.accepted).toBe(false);
	});
	it("redacts questions/answers and refuses oversized inputs", async () => {
		const f = fixture();
		expect((await f.execute("subagent_ask_parent", { message: "x".repeat(4001) })).isError).toBe(true);
		const pending = f.execute("subagent_ask_parent", { message: "api_key=fixture-secret-value" });
		expect(f.input.mock.calls[0]?.[0]).not.toContain("fixture-secret-value");
		f.answer("password=fixture-answer-secret");
		expect(toolText(await pending)).not.toContain("fixture-answer-secret");
		const invalid = f.execute("subagent_ask_parent", { message: "question" }); f.answer("x".repeat(4001));
		expect((await invalid).isError).toBe(true);
	});
	it("emits one-way notifications without claiming consumption or approval", async () => {
		const f = fixture(); const result = await f.execute("subagent_notify_parent", { message: "progress" });
		expect(receipt(f.notify)).toMatchObject({ type: "subagent_parent_request", expectReply: false, message: "progress" });
		expect(toolText(result)).toContain("not proof"); expect(f.input).not.toHaveBeenCalled();
	});
	it("does not decode generic input, confirm, auth or malformed UI requests", () => {
		const encoded = `${PARENT_FRAME_PREFIX}${JSON.stringify({ type: "subagent_parent_request", expectReply: true })}`;
		expect(readParentFrame({ type: "extension_ui_request", method: "confirm", id: "id", title: encoded })).toBeUndefined();
		expect(readParentFrame({ type: "extension_ui_request", method: "input", id: "id", title: "ordinary UI" })).toBeUndefined();
		expect(readParentFrame({ type: "extension_ui_request", method: "notify", message: encoded })).toBeUndefined();
		expect(readParentFrame({ type: "extension_ui_request", method: "input", id: "../bad", title: encoded })).toBeUndefined();
	});
});
