import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_VOICE_REPLY } from "../../lib/voice.js";
import { rdpSpeaker, type RdpOutput } from "./rdp.js";

/** Output only. An operator-owned binding must explicitly install this command. */
export function installSpeakNext(pi: ExtensionAPI, options: RdpOutput & { readonly sessionId: string }) {
	const { sessionId } = options;
	if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("Missing originating session");
	const speak = rdpSpeaker(options);
	let armed: {
		leaf: string | null; prompt?: string; started: boolean;
		abort: AbortController; timer: NodeJS.Timeout;
	} | undefined;
	const stop = () => {
		if (!armed) return;
		const previous = armed;
		armed = undefined;
		clearTimeout(previous.timer);
		previous.abort.abort();
	};
	const same = (ctx: ExtensionContext) => ctx.hasUI && ctx.isProjectTrusted() &&
		!process.env.PI_PANOPTICON_PARENT_ID && ctx.sessionManager.getSessionId() === sessionId;
	pi.on("session_start", stop);
	pi.on("session_shutdown", stop);
	pi.on("session_before_tree", stop);
	pi.on("session_tree", stop);
	pi.on("model_select", stop);
	pi.on("tool_execution_start", stop);
	pi.registerCommand("speak-next", {
		description: "Read the next plain interactive answer once on the approved RDP output; /speak-next stop cancels",
		async handler(args, ctx) {
			stop();
			if (args.trim() === "stop") return;
			if (args.trim() || !same(ctx) || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Speak-next needs the approved, idle interactive session.", "warning");
				return;
			}
			armed = { leaf: ctx.sessionManager.getLeafId(), started: false,
				abort: new AbortController(), timer: setTimeout(stop, 120_000).unref() };
			ctx.ui.notify("Next plain answer will be spoken on RDP. /speak-next stop cancels.");
		},
	});
	pi.on("input", (event, ctx) => {
		if (!armed) return;
		if (!same(ctx) || armed.prompt || event.source !== "interactive" || event.streamingBehavior || event.images?.length ||
			!event.text.trim() || /^[!/]/.test(event.text.trimStart()) || ctx.sessionManager.getLeafId() !== armed.leaf) return stop();
		armed.prompt = event.text;
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (!armed) return;
		if (!same(ctx) || armed.started || !armed.prompt || event.messageType !== "user" || event.images?.length ||
			event.prompt !== armed.prompt || ctx.sessionManager.getLeafId() !== armed.leaf) return stop();
		armed.timer.refresh();
		armed.started = true;
	});
	pi.on("agent_settled", (event, ctx) => {
		const turn = armed;
		if (!turn) return;
		if (!turn.started || event.aborted || !same(ctx) || ctx.hasPendingMessages()) return stop();
		const branch = ctx.sessionManager.getBranch();
		const start = turn.leaf === null ? 0 : branch.findIndex(entry => entry.id === turn.leaf) + 1;
		if (turn.leaf !== null && !start) return stop();
		const entries = branch.slice(start).filter(entry => entry.type !== "custom");
		// Pi may prepend a single system patch when preparing the run.
		if (entries[0]?.type === "message" && entries[0].message.role === "system") entries.shift();
		const [user, answer] = entries;
		if (entries.length !== 2 || user?.type !== "message" || user.message.role !== "user" ||
			answer?.type !== "message" || answer.message.role !== "assistant" || answer.message.stopReason !== "stop") return stop();
		const input = user.message.content;
		const prompt = typeof input === "string" ? input : input.length === 1 && input[0]?.type === "text" ? input[0].text : undefined;
		if (prompt !== turn.prompt || answer.message.content.some(part => part.type === "toolCall")) return stop();
		const text = answer.message.content.map(part => part.type === "text" ? part.text : "").join("").trim();
		if (!text || text.length > MAX_VOICE_REPLY) return stop();
		clearTimeout(turn.timer);
		turn.started = false;
		turn.leaf = ctx.sessionManager.getLeafId();
		const current = () => armed === turn && same(ctx) && ctx.sessionManager.getLeafId() === turn.leaf && ctx.isIdle() && !ctx.hasPendingMessages();
		if (!current()) return stop();
		void speak(text, turn.abort.signal, current).catch(() => {
			if (armed === turn) ctx.ui.notify("Speech unavailable. Check the approved RDP route and local Piper bundle.", "warning");
		}).finally(() => { if (armed === turn) stop(); });
	});
}
