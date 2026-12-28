import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ConsultOwner, VoiceUpdate } from "./live-consult.js";

/** External permission must independently bind a trusted non-voice turn and its exact shareable output. */
export interface UpdateAuthority {
	approve(input: Readonly<{ sessionId: string; turnIndex: number; toolCallId: string; leaf: string; text: string }>, signal: AbortSignal): Promise<boolean>;
}

const permits = new WeakMap<ConsultOwner, (text: string) => boolean>();
export function ownerPermit(owner: ConsultOwner, text: string) {
	return permits.get(owner)?.(text) === true;
}

/** Registration does not activate this model-only tool. No channel, background producer or Gemini function. */
export function ownerUpdates(pi: ExtensionAPI, workspace: string, owner: ConsultOwner, authority: UpdateAuthority): ConsultOwner {
	let call: { update: VoiceUpdate; signal: AbortSignal } | undefined;
	let turn: { index: number; call: NonNullable<typeof call>; stop: AbortController; id?: string; used: boolean } | undefined;
	const reset = () => { turn?.stop.abort(); turn = undefined; };
	const current = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI && ctx.cwd === workspace && ctx.isProjectTrusted() &&
		ctx.sessionManager.getSessionId() === owner.sessionId && owner.current() === true;
	pi.on("turn_start", (event, ctx) => {
		reset();
		if (call && !call.signal.aborted && current(ctx)) turn = { index: event.turnIndex, call, stop: new AbortController(), used: false };
	});
	pi.on("turn_end", reset);
	pi.on("agent_settled", reset);
	pi.on("session_shutdown", reset);
	pi.on("model_select", reset);
	pi.on("session_tree", reset);
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "voice_update") return;
		if (!turn || turn.used || turn.id || event.parentToolCallId || !current(ctx)) return { block: true, reason: "No eligible owner turn" };
		turn.id = event.toolCallId;
	});
	pi.registerTool({
		name: "voice_update", label: "Current private call update", exposure: "model-only", defaultActive: false,
		executionMode: "sequential", description: "Submit one independently approved, shareable question or update to Jim's current private call. Never for voice-originated instructions or relay.",
		parameters: Type.Object({ text: Type.String({ minLength: 1, maxLength: 512 }) }),
		async execute(id, { text }, signal, _progress, ctx) {
			const result = (sent: boolean) => ({ content: [{ type: "text" as const, text: sent ? "Submitted, playback unverified" : "Not submitted" }], details: { sent } });
			const bound = turn;
			const leaf = ctx.sessionManager.getLeafId();
			if (!bound || bound.used || !id || bound.id !== id || !leaf || !signal || !text.trim() || text.length > 512) return result(false);
			bound.used = true;
			const cancelled = AbortSignal.any([signal, bound.stop.signal, bound.call.signal, AbortSignal.timeout(5000)]);
			const deadline = Date.now() + 5000;
			const valid = () => !cancelled.aborted && Date.now() < deadline && bound === turn && bound.call === call &&
				ctx.sessionManager.getLeafId() === leaf && current(ctx);
			try {
				if (!valid()) return result(false);
				const approved = await Promise.race([
					new Promise<false>(resolve => cancelled.addEventListener("abort", () => resolve(false), { once: true })),
					authority.approve(Object.freeze({ sessionId: owner.sessionId, turnIndex: bound.index, toolCallId: id, leaf, text }), cancelled),
				]);
				if (approved !== true || !valid()) return result(false);
				permits.set(boundOwner, candidate => candidate === text && valid());
				try { return result(await bound.call.update(text, cancelled)); }
				finally { permits.delete(boundOwner); }
			} catch { return result(false); }
		},
	});
	const boundOwner: ConsultOwner = { sessionId: owner.sessionId, model: owner.model, current: () => owner.current(), onCall(update, signal) {
		if (signal.aborted || call) return;
		const next = { update, signal };
		call = next;
		signal.addEventListener("abort", () => { if (call === next) { reset(); call = undefined; } }, { once: true });
	} };
	return boundOwner;
}
