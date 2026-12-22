// Installed Pi SDK and in-memory test-only tools. No actual command, model request or external action.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { reviewedTurnPort } from "../extensions/pi-voice/turn-port.ts";
assert(process.env.HOME === "/nonexistent" && process.env.PI_OFFLINE === "1");
assert(Object.keys(process.env).every(k => ["PATH", "HOME", "PI_OFFLINE"].includes(k)));
globalThis.fetch = async () => { throw new Error("Offline fixture only"); };
const root = join(dirname(process.execPath), "../lib/node_modules/@earendil-works/pi-coding-agent");
// nosemgrep: tspi-unsafe-eval-typescript — offline fixture loads the globally installed Pi SDK, not user input.
const sdk = await import(join(root, "dist/index.js"));
// nosemgrep: tspi-unsafe-eval-typescript — same preinstalled SDK path, fixed under the agent's node_modules.
const ai = await import(join(root, "node_modules/@earendil-works/pi-ai/dist/index.js"));
// nosemgrep: tspi-unsafe-eval-typescript — loader lives beside the pinned install; not attacker-controlled.
const { loadExtensionFromFactory } = await import(join(root, "dist/core/extensions/loader.js"));
const runtime = sdk.createExtensionRuntime();
const bus = sdk.createEventBus();
const counts = { command: 0, guarded: 0, executed: 0, reviews: 0 };
let open;
const extension = await loadExtensionFromFactory(pi => {
	pi.registerCommand("fixture-command", { description: "fixture only", handler: async () => { counts.command++; } });
	pi.registerTool({ name: "approval_fixture", label: "Inert", description: "Inert approval test",
		parameters: { type: "object", properties: {} }, async execute() { counts.executed++; throw new Error("must be denied"); } });
	pi.on("tool_call", event => {
		if (event.toolName === "approval_fixture") { counts.guarded++; return { block: true, reason: "Separate approval denied" }; }
	});
	open = reviewedTurnPort(pi);
}, "/nonexistent", bus, runtime);
const mock = ai.fauxProvider({ provider: "localfixture", api: "localfixture", models: [{ id: "offline" }], tokensPerSecond: 10000 });
mock.setResponses([
	ai.fauxAssistantMessage("literal"), ai.fauxAssistantMessage("literal"),
	ai.fauxAssistantMessage([ai.fauxToolCall("approval_fixture", {})], { stopReason: "toolUse" }),
	ai.fauxAssistantMessage("denied"),
]);
const modelRuntime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
modelRuntime.registerNativeProvider(mock.provider);
const sessionManager = sdk.SessionManager.inMemory("/nonexistent");
const { session } = await sdk.createAgentSession({
	cwd: "/nonexistent", agentDir: "/nonexistent", sessionManager, modelRuntime, model: mock.getModel(),
	tools: ["approval_fixture"], noTools: "builtin", thinkingLevel: "off",
	settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }, { projectTrusted: true }),
	resourceLoader: {
		getExtensions: () => ({ extensions: [extension], errors: [], runtime }), getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => "Synthetic only", getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
	},
});
try {
	await session.bindExtensions({ mode: "tui" });
	assert.deepEqual(session.getActiveToolNames(), ["approval_fixture"]);
	assert(!sessionManager.getSessionFile());
	const ctx = { mode: "tui", hasUI: true, model: session.model, sessionManager,
		isIdle: () => session.isIdle, isProjectTrusted: () => true, hasPendingMessages: () => false,
		ui: { confirm: async () => { counts.reviews++; return false; } } };
	const owner = new AbortController();
	const route = { sessionId: sessionManager.getSessionId(), routeId: "synthetic", signal: owner.signal, authenticated: () => !owner.signal.aborted };
	const port = open(ctx, route, { current: route.authenticated });
	let turnId = 0;
	const utterances = ["/fixture-command", "!fixture literal", "attempt guarded fixture"];
	for (const text of utterances) {
		const turn = { callId: port.origin.callId, turnId: ++turnId };
		assert(port.start(turn));
		const result = await port.review(turn, text);
		assert.equal(result?.text, turnId === 3 ? "denied" : "literal");
		assert(port.delivery(turn, "local-drained"));
	}
	const inputs = session.messages.filter(m => m.role === "user");
	assert.equal(inputs.length, 3);
	assert.deepEqual(inputs.map(m => m.content[0].text.split("\n").at(-1)), utterances);
	assert.equal(session.messages.filter(m => m.role === "toolResult" && m.isError).length, 1);
	assert.deepEqual(counts, { command: 0, guarded: 1, executed: 0, reviews: 0 });
	assert.deepEqual(session.getActiveToolNames(), ["approval_fixture"]);
	owner.abort();
	assert(port.signal.aborted);
	console.log("PASS installed Pi: 3 literal inputs; no slash or shell dispatch; action gate denied; no tool execution or loadout change");
} finally { session.dispose(); }
