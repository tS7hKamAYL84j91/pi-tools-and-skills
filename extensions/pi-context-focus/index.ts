import { createHash } from "node:crypto";
import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { fail, ok } from "../../lib/tool-result.js";

const NAME = "context_focus";
const MAX_MESSAGES = 512;
const MAX_SELECTION = 12;
const callIdPattern = "^[A-Za-z0-9_:.|\\-]{1,128}$";
const validId = new RegExp(callIdPattern);
const inspect = new Set(["read", "grep", "find", "ls"]);
const args = Type.Object({
	action: Type.Union([Type.Literal("focus"), Type.Literal("restore")]),
	ids: Type.Optional(Type.Array(Type.String({ pattern: callIdPattern }), { minItems: 1, maxItems: MAX_SELECTION, uniqueItems: true })),
}, { additionalProperties: false });

type Messages = ContextEvent["messages"];
interface Candidate { id: string; index: number; tool: string; fingerprint: string; timestamp: number; }

function candidates(messages: Messages): Map<string, Candidate> {
	const eligible = new Map<string, Candidate>();
	if (messages.length > MAX_MESSAGES) return eligible;
	const counts = new Map<string, number>();
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") counts.set(block.id, (counts.get(block.id) ?? 0) + 1);
			}
		} else if (message.role === "toolResult") {
			counts.set(message.toolCallId, (counts.get(message.toolCallId) ?? 0) + 1);
		}
	}

	const visibleCopies = new Set<string>();
	let assistants = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const assistant = messages[i];
		if (assistant?.role !== "assistant") continue;
		assistants++;
		const result = messages[i + 1];
		if (assistant.stopReason !== "toolUse" || result?.role !== "toolResult" || result.isError !== false ||
			result.details !== undefined || result.nestedCalls !== undefined || result.usage !== undefined ||
			messages[i + 2]?.role === "toolResult") continue;
		const calls = assistant.content.filter((part) => part.type === "toolCall");
		const call = calls[0];
		if (calls.length !== 1 || !call || call.id !== result.toolCallId || call.name !== result.toolName ||
			call.namespace !== undefined || !inspect.has(call.name) || !validId.test(call.id) || counts.get(call.id) !== 2) continue;
		const content = result.content[0];
		if (result.content.length !== 1 || content?.type !== "text" || content.textSignature !== undefined ||
			content.text.length < 256 || content.text.length > 65_536) continue;
		const serialized = JSON.stringify([call.name, call.arguments, content]);
		if (serialized.length > 128 * 1024) continue;
		const fingerprint = createHash("sha256").update(serialized).digest("hex");
		// Never hide the newest full copy; even arbitrary prose in an inspection result remains visible.
		if (visibleCopies.has(fingerprint) && assistants > 2) {
			eligible.set(call.id, { id: call.id, index: i + 1, tool: call.name, fingerprint, timestamp: result.timestamp });
		}
		visibleCopies.add(fingerprint);
	}
	return eligible;
}

export default function contextFocus(pi: ExtensionAPI): void {
	let offered = new Map<string, Candidate>();
	let selected: Candidate[] = [];
	const active = () => pi.getActiveTools().includes(NAME);
	const reset = () => { offered.clear(); selected = []; };
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_compact", reset);

	pi.on("context", (event) => {
		if (!active()) { reset(); return; }
		offered = candidates(event.messages);
		const next = selected.map((candidate) => {
			const fresh = offered.get(candidate.id);
			return fresh?.fingerprint === candidate.fingerprint && fresh.timestamp === candidate.timestamp ? fresh : undefined;
		});
		if (next.some((candidate) => candidate === undefined)) { selected = []; return; }
		for (const candidate of next) {
			if (!candidate) continue;
			const message = event.messages[candidate.index];
			// Pi gives us request-local copies. Retaining list/item identity keeps native system patches in place.
			if (message?.role === "toolResult") message.content = [{ type: "text", text: "[Duplicate inspection output hidden; context_focus restore reveals it.]" }];
		}
	});

	pi.registerTool({
		name: NAME,
		label: "Focus request context",
		defaultActive: false,
		executionMode: "sequential",
		description: "With action focus and no ids, list eligible older duplicate inspection outputs. Pass listed ids to hide those bodies on the next and following requests. Action restore shows all original bodies. Never changes session history.",
		parameters: args,
		async execute(_id, params, signal) {
			if (!active() || signal?.aborted) return fail("Context focus is inactive or cancelled.");
			if (!Value.Check(args, params) || (params.action === "restore" && params.ids !== undefined)) return fail("Invalid focus/restore arguments.");
			if (params.action === "restore") {
				selected = [];
				return ok("Original context view will be restored on the next request.");
			}
			if (!params.ids) {
				const choices = [...offered.values()].slice(0, MAX_SELECTION).map(({ id, tool }) => ({ id, tool }));
				return ok(choices.length ? `Eligible duplicate outputs: ${JSON.stringify(choices)}` : "No eligible duplicate outputs in the current context.");
			}
			const requested: Candidate[] = [];
			for (const id of params.ids) {
				const candidate = offered.get(id);
				if (!candidate) return fail("Unknown, stale, or pinned result. List eligible outputs again.");
				requested.push(candidate);
			}
			selected = requested;
			return ok(`Focus will hide ${selected.length} duplicate output(s) on the next request.`);
		},
	});
}
