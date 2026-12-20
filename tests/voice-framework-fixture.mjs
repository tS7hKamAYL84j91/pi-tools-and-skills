// Explicit disposable TUI fixture. Never installed or discovered as a package entry.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { reviewedTurnPort } from "../extensions/pi-voice/turn-port.ts";
import { checkBundle } from "../lib/voice-local.ts";

export default function fixture(pi) {
	const { HOME, VOICE_TEST_ID: sessionId, VOICE_TEST_BUNDLE: bundle, VOICE_TEST_ROOT: root } = process.env;
	if (!sessionId || HOME !== process.cwd() || !basename(HOME).startsWith("voice-fixture-") ||
		!HOME.startsWith(`${root}/.pi/fusion/voice-fixture-`) || process.env.PI_OFFLINE !== "1") throw new Error("Disposable profile required");
	const record = event => appendFileSync("events", `${event}\n`, { mode: 0o600 });
	const fake = fauxProvider({ provider: "pipecatfixture", api: "pipecatfixture", models: [{ id: "offline" }] });
	let child, call;
	const send = event => { if (child?.stdin.writable) child.stdin.write(`${JSON.stringify(event)}\n`); };
	const answer = async ({ messages }) => {
		const prompts = messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content));
		const n = prompts.length;
		if (!prompts[0].includes("favorite color is blue") || (n > 1 && !prompts[1].includes("favorite color is green")) ||
			(n === 3 && !prompts[2].includes("what is my favorite color"))) throw new Error("Unexpected synthetic history");
		record(`submitted ${n}`);
		if (n === 1) {
			send({ kind: "thinking", callId: call.origin.callId, turnId: 1 });
			await new Promise(resolve => setTimeout(resolve, 5500));
		}
		return fauxAssistantMessage(`Your favorite color is ${prompts.some(p => p.includes("green")) ? "green" : "blue"}.`);
	};
	fake.setResponses([answer, answer, answer]);
	pi.registerProvider(fake.provider);
	const open = reviewedTurnPort(pi);
	pi.on("session_start", (_, ctx) => {
		if (ctx.mode === "tui" && ctx.sessionManager.getSessionId() === sessionId && ctx.model?.provider === "pipecatfixture" &&
			ctx.isProjectTrusted() && !pi.getActiveTools().length) record("ready");
	});
	pi.on("session_shutdown", () => call?.close());
	pi.registerCommand("voice-fixture", { description: "Offline synthetic Pipecat fixture only", async handler(args, ctx) {
		if (args || child || ctx.model?.provider !== "pipecatfixture" || pi.getActiveTools().length) return;
		checkBundle(bundle);
		const route = new AbortController();
		call = open(ctx, { sessionId, routeId: "private-synthetic-child", signal: route.signal,
			authenticated: () => ctx.model?.provider === "pipecatfixture" && !pi.getActiveTools().length });
		const { callId } = call.origin;
		if (!await ctx.ui.confirm("Admit synthetic desktop?", "Offline synthetic speech, three reviewed turns only.", { signal: call.signal }) || call.signal.aborted) {
			call.close(); return;
		}
		child = spawn(`${root}/.pi/fusion/voice-compare/pipecat/scratch/.venv/bin/python`,
			["-IB", `${root}/tests/voice_framework.py`, bundle, callId], {
				cwd: root, env: { HOME, TMPDIR: HOME, OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", CUDA_VISIBLE_DEVICES: "", LOGURU_LEVEL: "ERROR" },
				stdio: ["pipe", "pipe", "ignore"], timeout: 85000,
			});
		child.on("error", () => route.abort());
		child.stdin.on("error", () => route.abort());
		child.on("close", code => { record(code === 0 ? "closed" : "failed"); route.abort(); });
		call.signal.addEventListener("abort", () => child.stdin.end(), { once: true });
		const lines = createInterface({ input: child.stdout });
		lines.on("line", line => {
			try {
				if (line.length > 24000 || call.signal.aborted) throw new Error();
				const m = JSON.parse(line);
				if (m.callId !== callId || ![1, 2, 3].includes(m.turnId)) throw new Error();
				if (m.kind === "start" && call.start(m)) record(`start ${m.turnId}`);
				else if (m.kind === "review") {
					void call.review(m, m.transcript).then(reply => {
						if (!call.signal.aborted) send({ kind: "reply", callId, turnId: m.turnId, approval: "withheld", ...reply });
					}, () => route.abort());
				} else if (m.kind === "delivered" && call.delivery(m, "delivered")) record(`delivered ${m.turnId}`);
				else if (m.kind === "proof" && [m.partialMs, m.clearMs, m.finalMs].every(Number.isSafeInteger)) record(`proof ${m.partialMs} ${m.clearMs} ${m.finalMs}`);
				else route.abort();
			} catch { route.abort(); }
		});
	} });
}
