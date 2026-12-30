import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ok } from "../../lib/tool-result.js";
import { EDIT, METER, request, workingView } from "./view.js";

function allowance(name: string) {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function meter(ctx: ExtensionContext) {
	let input = 0, output = 0, read = 0, write = 0, total = 0, cost = 0;
	let priced = true;
	const sm = ctx.sessionManager;
	// Spend belongs to the session, including abandoned branches, not the current view.
	for (const entry of sm.getEntries()) {
		const usage = entry.type === "message" && entry.message.role === "assistant" ? entry.message.usage
			: "usage" in entry ? entry.usage : undefined;
		if (!usage) continue;
		input += usage.input;
		output += usage.output;
		read += usage.cacheRead;
		write += usage.cacheWrite;
		const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		total += tokens;
		const dollars = usage.cost?.total;
		if (Number.isFinite(dollars) && dollars > 0) cost += dollars;
		else if (tokens) priced = false;
	}
	const dollars = priced && cost > 0;
	const limit = allowance(dollars ? "PI_FREEHAND_BUDGET_USD" : "PI_FREEHAND_BUDGET_TOKENS");
	const used = dollars ? cost : total;
	const format = (n: number) => dollars ? `$${n.toFixed(4)}` : `${n} tokens`;
	const context = ctx.getContextUsage();
	const start = sm.getHeader()?.timestamp;
	const elapsed = start ? Math.max(0, Math.floor((Date.now() - Date.parse(start)) / 1000)) : "?";
	return `[Freehand] context ${context?.tokens ?? "?"}/${context?.contextWindow ?? ctx.model?.contextWindow ?? "?"}` +
		` | ${elapsed}s | in ${input} out ${output} cache read ${read} write ${write} total ${total}` +
		` | used ${format(used)}; remaining ${limit === undefined ? "unknown" : format(limit - used)}`;
}

export default function freehand(pi: ExtensionAPI) {
	const tool = "freehand_context";
	let enabled = false;
	let verified: ReturnType<typeof workingView>["verified"];
	function toggle(on: boolean) {
		verified = undefined;
		enabled = on;
		const active = pi.getActiveTools();
		if (active.includes(tool) !== on) pi.setActiveTools(on ? [...active, tool] : active.filter(name => name !== tool));
	}
	pi.registerFlag("freehand", { type: "boolean", description: "Enable reversible context editing and session meter" });
	pi.registerCommand("freehand", {
		description: "Turn Freehand on or off for this session",
		async handler(args, ctx) {
			const mode = args.trim();
			if (mode !== "on" && mode !== "off") return ctx.ui.notify("Usage: /freehand on|off", "warning");
			toggle(mode === "on");
			pi.appendEntry("pi-freehand:enabled", enabled);
			ctx.ui.notify(`Freehand ${mode}`, "info");
		},
	});
	pi.on("session_start", (event, ctx) => {
		const last = ctx.sessionManager.getEntries().slice().reverse().find(e => e.type === "custom" && e.customType === "pi-freehand:enabled");
		const launch = event.reason === "startup" && pi.getFlag("freehand") === true;
		toggle(launch || (last?.type === "custom" && last.data === true));
		if (launch && !(last?.type === "custom" && last.data === true)) pi.appendEntry("pi-freehand:enabled", true);
	});
	pi.registerTool({
		name: tool, label: "Freehand context", defaultActive: false, executionMode: "sequential",
		description: "Manage working context for the next request. Inspect editable IDs (offset pages of 30). Shorten a tool result or plain assistant message with text. Prune/restore a whole group by ID, move one before another in its section, or undo the last edit. Never changes session history or spend.",
		parameters: Type.Object({ request }),
		async execute(_id, { request: op }, _signal, _update, ctx) {
			if (!enabled) throw new Error("Freehand is off");
			const preview = workingView(ctx).check(op, verified);
			if (!preview) pi.appendEntry(EDIT, op);
			return ok(preview ?? "Edit recorded for next request.");
		},
	});
	pi.on("turn_end", (_event, ctx) => {
		if (!enabled) return;
		const last = ctx.sessionManager.getBranch().reverse().find(e => e.type === "message");
		if (last) pi.appendEntry(METER, { after: last.id, line: meter(ctx) });
	});
	pi.on("context", (event, ctx) => {
		if (!enabled) return;
		verified = undefined;
		const view = workingView(ctx, event.messages);
		const messages = view.messages();
		if (messages) verified = view.verified;
		if (messages) return { messages };
	});
}
