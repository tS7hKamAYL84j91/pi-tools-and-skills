/** Correlated, bounded RPC over one owned child's JSONL stream. */
import { randomUUID } from "node:crypto";
import { isChildActive, retainSpawnEvent, type SpawnedAgent } from "./spawn-service.js";

export function rpcWrite(agent: SpawnedAgent, cmd: Record<string, unknown>): boolean {
	if (agent.done || !agent.proc.stdin?.writable) return false;
	try {
		agent.proc.stdin.write(`${JSON.stringify(cmd)}\n`, (err) => {
			if (err) {
				agent.done = true;
				retainSpawnEvent(agent, `[stdin write error: ${err.message}]`);
				agent.emitter.emit("line", JSON.stringify({ type: "process_error", message: "stdin write failed" }));
			}
		});
		return true;
	} catch (err) {
		agent.done = true;
		retainSpawnEvent(agent, `[stdin write error: ${err}]`);
		return false;
	}
}

type RpcOutcome = "response" | "settled" | "timeout" | "cancelled" | "exited" | "protocol_unavailable" | "write_failed";
interface RpcResult {
	response: Record<string, unknown> | null;
	events: string[];
	outcome: RpcOutcome;
	settled: boolean;
}

/** Listeners precede writes; acceptance is distinct from final settlement. */
export function rpcCall(
	agent: SpawnedAgent,
	cmd: Record<string, unknown>,
	opts: { waitForAgent?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RpcResult> {
	const { waitForAgent = false, timeoutMs = 30_000, signal } = opts;
	return new Promise((resolve) => {
		const request = { ...cmd, id: cmd.id ?? randomUUID() };
		const history = { recentEvents: [] as string[] };
		let settled = false, finished = false;
		let response: Record<string, unknown> | null = null;
		const finish = (outcome: RpcOutcome) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			agent.emitter.off("line", onLine);
			signal?.removeEventListener("abort", onAbort);
			resolve({ response, events: history.recentEvents, outcome, settled });
		};
		const onAbort = () => finish("cancelled");
		const onLine = (line: string) => {
			retainSpawnEvent(history, line);
			if (agent.done) { finish(isChildActive(agent) ? "protocol_unavailable" : "exited"); return; }
			try {
				const evt = JSON.parse(line) as Record<string, unknown>;
				if (evt.type === "response" && evt.command === cmd.type && evt.id === request.id) {
					response = evt;
					const data = evt.data as { disposition?: string } | undefined;
					if (!waitForAgent || evt.success === false || data?.disposition === "handled" || settled) {
						finish(settled ? "settled" : "response");
						return;
					}
				}
				if (waitForAgent && evt.type === "agent_settled") {
					settled = true;
					if (response) finish("settled");
				}
			} catch { /* Non-JSON diagnostics are not protocol receipts. */ }
		};
		const timer = setTimeout(() => finish("timeout"), timeoutMs);
		agent.emitter.on("line", onLine);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) finish("cancelled");
		else if (!rpcWrite(agent, request) || agent.done) finish("write_failed");
	});
}
