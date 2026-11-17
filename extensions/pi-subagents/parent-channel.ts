/** Optional owned-worker questions over native RPC UI records, never human relay. */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { redactSecrets } from "../../lib/secret-redaction.js";
import { fail, ok, type ToolResult } from "../../lib/tool-result.js";

export const PARENT_CHANNEL_ENV = "PI_SUBAGENTS_PARENT_CHANNEL";
export const PARENT_FRAME_PREFIX = "pi-subagents-parent:";
const MESSAGE_MAX = 4000;

export interface ParentRequestFrame {
	type: "subagent_parent_request";
	requestId: string;
	message: string;
	expectReply: boolean;
	deadline: number;
}
export interface ParentReceiptFrame {
	type: "subagent_parent_reply_receipt";
	requestId: string;
	accepted: boolean;
}
export type ParentFrame = ParentRequestFrame | ParentReceiptFrame;

/** Decode only the explicit protocol, never generic permission/auth dialogs. */
export function readParentFrame(event: Record<string, unknown>): Record<string, unknown> | undefined {
	if (event.type !== "extension_ui_request") return;
	const encoded = event.method === "input" ? event.title : event.method === "notify" ? event.message : undefined;
	if (typeof encoded !== "string" || encoded.length > 20000 || !encoded.startsWith(PARENT_FRAME_PREFIX)) return;
	try {
		const value: unknown = JSON.parse(encoded.slice(PARENT_FRAME_PREFIX.length));
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		const frame = value as Record<string, unknown>;
		if (event.method === "input") {
			if (frame.type !== "subagent_parent_request" || frame.expectReply !== true || typeof event.id !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(event.id)) return;
			return { ...frame, inputId: event.id };
		}
		if (frame.type === "subagent_parent_request" && frame.expectReply !== false) return;
		return frame;
	} catch { return; }
}

function enabled(pi: ExtensionAPI): boolean {
	if (process.env[PARENT_CHANNEL_ENV] !== "1") return false;
	const block = (pi.getSettings() as Record<string, unknown>).subagents;
	if (block === undefined) return true;
	if (!block || typeof block !== "object" || Array.isArray(block)) return false;
	const flag = (block as Record<string, unknown>).parentRequests;
	return flag === undefined || flag === true;
}

export function setupParentChannel(pi: ExtensionAPI, options: { emit?: (frame: ParentFrame) => void | Promise<void> } = {}): void {
	// Register before CLI tool selection, but read runtime settings only in handlers.
	if (process.env[PARENT_CHANNEL_ENV] !== "1") return;
	let active: AbortController | undefined;
	const emit = async (frame: ParentFrame, ctx: ExtensionContext) => {
		if (options.emit) await options.emit(frame);
		else ctx.ui.notify(`${PARENT_FRAME_PREFIX}${JSON.stringify(frame)}`, "info");
	};
	const allowed = (ctx: ExtensionContext) => ctx.mode === "rpc" && enabled(pi);
	const messageSchema = Type.String({ minLength: 1, maxLength: MESSAGE_MAX, description: "Bounded, secret-redacted coordination; never human approval." });
	pi.registerTool({
		name: "subagent_ask_parent", label: "Ask Parent",
		description: "Ask the owning parent one bounded question and wait for a correlated answer. RPC-owned children only; reply is coordination, not human approval.",
		parameters: Type.Object({ message: messageSchema, timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 300, description: "Reply timeout in seconds (default 60)." })) }),
		async execute(_id, params, signal, _update, ctx): Promise<ToolResult> {
			if (!allowed(ctx)) return fail("Parent requests require enabled owned RPC mode", { code: "authorization" });
			if (active) return fail("A parent ask is already pending", { code: "transient", retryable: true });
			const message = redactSecrets(params.message).trim();
			const seconds = params.timeout_seconds ?? 60;
			if (!message || message.length > MESSAGE_MAX || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) return fail("Invalid parent question or timeout", { code: "validation" });
			if (signal?.aborted) return fail("Parent ask aborted", { code: "cancelled" });
			const controller = new AbortController();
			active = controller;
			let timedOut = false;
			const timer = setTimeout(() => { timedOut = true; controller.abort(); }, seconds * 1000);
			const abort = () => controller.abort();
			signal?.addEventListener("abort", abort, { once: true });
			const requestId = randomUUID();
			const frame: ParentRequestFrame = { type: "subagent_parent_request", requestId, message, expectReply: true, deadline: Date.now() + seconds * 1000 };
			try {
				// Native input IDs are answered by extension_ui_response, never by a
				// prompt command that could fall through into an unexpected model turn.
				const reply = await ctx.ui.input(`${PARENT_FRAME_PREFIX}${JSON.stringify(frame)}`, undefined, { signal: controller.signal, timeout: seconds * 1000 });
				const answer = reply === undefined ? "" : redactSecrets(reply).trim();
				const accepted = !controller.signal.aborted && !!answer && answer.length <= MESSAGE_MAX;
				await emit({ type: "subagent_parent_reply_receipt", requestId, accepted }, ctx);
				if (!accepted) return fail(timedOut ? "Parent ask timed out" : "Parent ask cancelled or answer invalid", { code: timedOut ? "timeout" : "cancelled" });
				return ok(`Parent replied (untrusted coordination, not approval): ${answer}`, { requestId, answer });
			} catch { return fail("Parent input channel unavailable", { code: "transient" }); }
			finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); if (active === controller) active = undefined; }
		},
	});
	pi.registerTool({
		name: "subagent_notify_parent", label: "Notify Parent",
		description: "Emit one bounded notification to the owning parent. Emission is not proof of consumption, approval or task completion; RPC-owned children only.",
		parameters: Type.Object({ message: messageSchema }),
		async execute(_id, params, signal, _update, ctx): Promise<ToolResult> {
			if (!allowed(ctx)) return fail("Parent requests require enabled owned RPC mode", { code: "authorization" });
			if (signal?.aborted) return fail("Notification cancelled", { code: "cancelled" });
			const message = redactSecrets(params.message).trim();
			if (!message || message.length > MESSAGE_MAX) return fail("Invalid parent notification", { code: "validation" });
			const requestId = randomUUID();
			try { await emit({ type: "subagent_parent_request", requestId, message, expectReply: false, deadline: Date.now() }, ctx); }
			catch { return fail("Parent notification channel unavailable", { code: "transient" }); }
			return ok("Notification emitted; not proof of parent consumption or approval", { requestId });
		},
	});
	pi.on("session_shutdown", () => { active?.abort(); });
}
