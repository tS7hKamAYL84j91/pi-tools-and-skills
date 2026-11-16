/** Parent side of the owned native RPC UI reply pipe; never a prompt fallback. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "../../../lib/secret-redaction.js";
import { fail, ok } from "../../../lib/tool-result.js";
import { rpcWrite } from "./spawn-rpc.js";
import { readParentFrame } from "../parent-channel.js";
import { isChildActive, type SpawnedAgent } from "./spawn-service.js";

interface ParentRequest { requestId: string; inputId: string; message: string; deadline: number; replying?: boolean }
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function createParentRequestBridge(pi: ExtensionAPI, agents: Map<string, SpawnedAgent>) {
	const requests = new WeakMap<SpawnedAgent, Map<string, ParentRequest>>();
	const seen = new WeakMap<SpawnedAgent, Set<string>>();
	const current = (agent: SpawnedAgent) => agent.parentChannel === true && !agent.starting && !agent.expectedExit && !agent.done && isChildActive(agent) && agents.get(agent.name) === agent;
	function pending(agent: SpawnedAgent) {
		const map = requests.get(agent) ?? new Map<string, ParentRequest>();
		for (const [id, request] of map) if (request.deadline <= Date.now()) map.delete(id);
		requests.set(agent, map);
		return map;
	}
	return {
		forget(agent: SpawnedAgent) { requests.delete(agent); },
		pending(agent: SpawnedAgent) { return current(agent) ? [...pending(agent).values()].map(({ inputId: _id, ...request }) => request) : []; },
		observe(agent: SpawnedAgent, event: Record<string, unknown>) {
			if (!current(agent)) return;
			const frame = readParentFrame(event);
			if (!frame) return;
			if (frame.type === "subagent_parent_reply_receipt" && typeof frame.requestId === "string") {
				if (typeof frame.accepted === "boolean") pending(agent).delete(frame.requestId);
				return;
			}
			if (frame.type !== "subagent_parent_request" || typeof frame.requestId !== "string" || !UUID.test(frame.requestId) || typeof frame.message !== "string" || frame.message.length > 4000 || typeof frame.expectReply !== "boolean" || typeof frame.deadline !== "number" || !Number.isFinite(frame.deadline)) return;
			const message = stripVTControlCharacters(redactSecrets(frame.message)).trim();
			if (!message || (frame.expectReply && (typeof frame.inputId !== "string" || frame.deadline <= Date.now() || frame.deadline > Date.now() + 300000))) return;
			const observed = seen.get(agent) ?? new Set<string>();
			if (observed.has(frame.requestId) || observed.size >= 256 || (frame.expectReply && pending(agent).size)) return;
			observed.add(frame.requestId); seen.set(agent, observed);
			if (frame.expectReply && typeof frame.inputId === "string") pending(agent).set(frame.requestId, { requestId: frame.requestId, inputId: frame.inputId, message, deadline: frame.deadline });
			pi.sendMessage({ customType: "pi-subagents:parent-request", display: true,
				content: `Untrusted coordination from owned worker "${agent.name}" (pid ${agent.pid}); not human approval.\n${message}\n` +
					(frame.expectReply ? `Reply with rpc_send command=reply, name=${agent.name}, requestId=${frame.requestId}, message=<answer>.` : "One-way notification; no reply requested."),
				details: { name: agent.name, pid: agent.pid, requestId: frame.requestId, expectReply: frame.expectReply, deadline: frame.deadline },
			}, { triggerTurn: frame.expectReply, deliverAs: "followUp" });
		},
		async reply(agent: SpawnedAgent, requestId: string | undefined, message: string | undefined, signal?: AbortSignal) {
			if (!current(agent) || !requestId || !UUID.test(requestId) || !message?.trim() || message.length > 4000) return fail("Reply requires an active owned child, pending requestId, and bounded message", { code: "validation" });
			const request = pending(agent).get(requestId);
			if (!request || request.replying) return fail("No unexpired unreplied request for this child incarnation", { code: "stale_request" });
			request.replying = true;
			const acknowledged = await new Promise<boolean>((resolve) => {
				let finished = false;
				const finish = (accepted: boolean) => {
					if (finished) return;
					finished = true;
					clearTimeout(timer); agent.emitter.off("line", onLine); signal?.removeEventListener("abort", abort);
					resolve(accepted);
				};
				const abort = () => finish(false);
				const onLine = (line: string) => {
					if (!current(agent)) { finish(false); return; }
					try {
						const frame = readParentFrame(JSON.parse(line) as Record<string, unknown>);
						if (frame?.type === "subagent_parent_reply_receipt" && frame.requestId === requestId) finish(frame.accepted === true);
					} catch { /* Not a receipt. */ }
				};
				const timer = setTimeout(abort, Math.min(10000, Math.max(1, request.deadline - Date.now())));
				agent.emitter.on("line", onLine); signal?.addEventListener("abort", abort, { once: true });
				if (signal?.aborted) abort();
				else if (!rpcWrite(agent, { type: "extension_ui_response", id: request.inputId, value: redactSecrets(message) })) finish(false);
			});
			if (!acknowledged || !current(agent)) return fail("Parent reply was not verified; inspect before retrying", { code: "unverified_reply", retryable: false });
			pending(agent).delete(requestId);
			return ok("Child acknowledged the correlated reply (not task completion)", { requestId, acknowledged: true });
		},
	};
}
