/** Real Pi RPC subprocesses, isolated fixture settings/provider; no model turns. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createWorkerSession } from "../../extensions/pi-subagents/lib/session-lineage.js";
import { buildArgList, spawnChild } from "../../extensions/pi-subagents/spawner/spawn-service.js";
import { PARENT_FRAME_PREFIX } from "../../extensions/pi-subagents/parent-channel.js";
import { createParentRequestBridge } from "../../extensions/pi-subagents/spawner/parent-requests.js";
import { rpcCall } from "../../extensions/pi-subagents/spawner/spawn-rpc.js";
import { asExtensionApi, makeMockExtensionApi, required } from "../agent-hub/helpers.js";

it.each(["channel", "no-extension", "model-guard"])("verifies real native RPC without unexpected model turns (%s)", async (variant) => {
	const withExtension = variant === "channel";
	const guardMismatch = variant === "model-guard";
	const root = mkdtempSync(join(tmpdir(), "subagents-native-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { mode: 0o700 });
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
		baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "fixture-only-not-a-secret",
		models: [{ id: "model-a", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 128,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	} } }), { mode: 0o600 });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "model-a", packages: [], extensions: [] }), { mode: 0o600 });
	const extension = join(root, "fixture-extension.mjs");
	// Forward every production registration to the actual Pi API. The fixture
	// command invokes the registered ask directly, without an LLM/tool planner.
	writeFileSync(extension, `import subagents from ${JSON.stringify(resolve("extensions/pi-subagents/index.ts"))};
export default function(pi) {
 const tools = new Map();
 subagents(new Proxy(pi, { get(target,key,receiver) { return key==='registerTool' ? definition=>{tools.set(definition.name,definition);target.registerTool(definition)} : Reflect.get(target,key,receiver) } }));
 pi.registerCommand('fixture-ask', {description:'isolated test only',handler:async(_args,ctx)=>{
  const result=await tools.get('subagent_ask_parent').execute('fixture-ask',{message:'Which fixture?',timeout_seconds:5},new AbortController().signal,undefined,ctx);
  ctx.ui.notify('fixture-result:'+JSON.stringify({answer:result.details.answer,isError:result.isError}),'info');
 }});
 pi.registerCommand('fixture-fork-resume', {description:'isolated composed primitive test',handler:async(_args,ctx)=>{
  const call=(name,params)=>tools.get(name).execute('fixture',params,new AbortController().signal,undefined,ctx);
  const fork=await call('spawn_agent',{name:'native-fork',fork:true,sessionDir:${JSON.stringify(join(root, "forked-sessions"))}});
  if(fork.isError)throw new Error('Native fork failed: '+fork.content[0].text);
  const page=await call('rpc_send',{name:'native-fork',command:'get_entries'});
  const prefix=page.details.entries?.some(e=>e.type==='message'&&e.message?.role==='user'&&e.message.content==='fixture parent context');
  const state=await call('rpc_send',{name:'native-fork',command:'get_state'});
  const stop=await call('kill_agent',{name:'native-fork',force:true});
  const resume=await call('spawn_agent',{name:'native-fork',resume:true});
  const stopped=await call('kill_agent',{name:'native-fork',force:true});
  ctx.ui.notify('fixture-primitives:'+JSON.stringify({prefix,idle:state.details.response?.data?.isStreaming===false,forked:!fork.isError,resumed:!resume.isError,sameSession:fork.details.sessionId===resume.details.sessionId,stopped:!stop.isError&&!stopped.isError}),'info');
 }});
}`, { mode: 0o600 });
	const session = createWorkerSession({ cwd: root, sessionDir: join(root, "sessions"), name: "native-fixture" });
	if (withExtension) {
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		SessionManager.open(session.sessionFile).appendMessage({ role: "user", content: "fixture parent context", timestamp: Date.now() });
	}
	const child = spawnChild({ name: "native-fixture", cwd: root, args: [
		...buildArgList({ name: "native-fixture", sessionFile: session.sessionFile, sessionDir: join(root, "sessions"), model: "fixture/model-a" }),
		// The isolated agent dir has no MCP configuration; the pinned CLI predates --no-mcp.
		"--offline", "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes",
		...(withExtension ? ["-e", extension] : []),
		...(guardMismatch ? ["-e", resolve("agent-hub-pane/pi-agents-pane-bootstrap-guard.mjs")] : []),
	], env: { PATH: process.env.PATH, HOME: root, TERM: "xterm-256color", PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir, PI_PANOPTICON_PARENT_ID: "fixture-parent", PI_SUBAGENTS_PARENT_CHANNEL: "1", PI_MATRIX_DISABLED: "1", ...(guardMismatch ? { PI_STANDING_EXPECTED_MODEL: "fixture/model-b" } : {}) } });
	let starts = 0;
	const api = makeMockExtensionApi();
	const bridge = createParentRequestBridge(asExtensionApi(api), new Map([[child.name, child]]));
	child.emitter.on("line", (line: string) => {
		try { const event = JSON.parse(line) as Record<string, unknown>; if (event.type === "agent_start") starts++; bridge.observe(child, event); }
		catch { /* diagnostics */ }
	});
	const closed = new Promise<void>((done) => child.proc.once("close", () => done()));
	try {
		if (guardMismatch) {
			await rpcCall(child, { type: "prompt", message: "Fixture task must not reach a substituted model" }, { timeoutMs: 5000 });
			let forced = false;
			const deadline = setTimeout(() => { forced = true; child.proc.kill("SIGKILL"); }, 3000);
			await closed; clearTimeout(deadline);
			expect(forced).toBe(false);
			expect(child.recentEvents.some((line) => line.includes("Standing bootstrap refused"))).toBe(true);
			expect(starts).toBe(0);
			return;
		}
		const ready = await rpcCall(child, { type: "get_state" }, { timeoutMs: 10000 });
		expect(ready.response, child.recentEvents.slice(-5).join("\n")).toMatchObject({ success: true, data: { sessionFile: session.sessionFile, sessionId: session.sessionId, isStreaming: false, model: { provider: "fixture", id: "model-a" } } });
		child.parentChannel = true;
		const entries = await rpcCall(child, { type: "get_entries" }, { timeoutMs: 2000 });
		expect(entries.response?.success).toBe(true);
		const invalid = await rpcCall(child, { type: "get_entries", since: "not-an-entry" }, { timeoutMs: 2000 });
		expect(invalid.response?.success).toBe(false);
		if (withExtension) {
			const primitives = await rpcCall(child, { type: "prompt", message: "/fixture-fork-resume" }, { timeoutMs: 10000 });
			expect(primitives.response, child.recentEvents.slice(-6).join("\n")).toMatchObject({ success: true, data: { disposition: "handled" } });
			const summary = primitives.events.map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return {}; } })
				.find((event) => typeof event.message === "string" && event.message.startsWith("fixture-primitives:"));
			if (typeof summary?.message !== "string") throw new Error("Missing actual primitive receipt");
			expect(JSON.parse(summary.message.slice("fixture-primitives:".length))).toEqual({ prefix: true, idle: true, forked: true, resumed: true, sameSession: true, stopped: true });
			const asked = new Promise<void>((done, reject) => {
				const timer = setTimeout(() => { child.emitter.off("line", check); reject(new Error("Native parent input was not observed")); }, 3000);
				const check = () => { if (bridge.pending(child).length) { clearTimeout(timer); child.emitter.off("line", check); done(); } };
				child.emitter.on("line", check);
			});
			const command = rpcCall(child, { type: "prompt", message: "/fixture-ask" }, { timeoutMs: 7000 });
			await asked;
			const request = required(bridge.pending(child)[0]);
			expect((await bridge.reply(child, request.requestId, "Inspect fixture A")).details.acknowledged).toBe(true);
			expect((await command).response).toMatchObject({ success: true, data: { disposition: "handled" } });
			expect(child.recentEvents.some((line) => line.includes("fixture-result:") && line.includes("Inspect fixture A"))).toBe(true);
		} else {
			// Even a forged/stale input from a child without Subagents can never
			// turn the parent's reply into an ordinary model prompt.
			const requestId = "00000000-0000-4000-8000-000000000001";
			bridge.observe(child, { type: "extension_ui_request", method: "input", id: "missing-input", title: PARENT_FRAME_PREFIX + JSON.stringify({ type: "subagent_parent_request", requestId, message: "fixture question", expectReply: true, deadline: Date.now() + 60000 }) });
			expect((await bridge.reply(child, requestId, "fixture answer", AbortSignal.timeout(100))).details.code).toBe("unverified_reply");
		}
		expect((await rpcCall(child, { type: "get_state" }, { timeoutMs: 2000 })).response).toMatchObject({ success: true, data: { isStreaming: false } });
		expect(starts).toBe(0);
	} finally {
		child.expectedExit = true; child.proc.stdin?.end();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([closed, new Promise<void>((done) => { timer = setTimeout(() => { child.proc.kill("SIGKILL"); done(); }, 3000); })]);
		if (timer) clearTimeout(timer);
		await closed;
		expect(child.closed).toBe(true);
		rmSync(root, { recursive: true, force: true });
	}
}, 20000);
