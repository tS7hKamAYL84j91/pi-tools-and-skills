// Offline-only. In-memory real Pi SDK and Matrix SDK, deterministic provider,
// synthetic admission and microphone, private test pipes, no device or SFU.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { ringFixture } from "./matrix-ring-fixture.mjs";
import { createVoiceManager } from "../lib/voice.ts";

const authenticated = process.argv.at(-1) === "--authenticated";
if (authenticated) process.argv.pop();
assert(process.env.HOME === "/nonexistent" && process.env.PI_OFFLINE === "1" && [3, 4].includes(process.argv.length));
assert(Object.keys(process.env).every(key => ["PATH", "HOME", "PI_OFFLINE"].includes(key)));
const { stageMatrixVoice } = await import("../voice-app/matrix.ts");
const core = join(dirname(process.execPath), "../lib/node_modules/@earendil-works/pi-coding-agent");
// nosemgrep: tspi-unsafe-eval-typescript — offline fixture loads the globally installed Pi SDK, not user input.
const sdk = await import(join(core, "dist/index.js"));
// nosemgrep: tspi-unsafe-eval-typescript — same preinstalled SDK path, fixed under the agent's node_modules.
const ai = await import(join(core, "node_modules/@earendil-works/pi-ai/dist/index.js"));
const provider = ai.fauxProvider({ provider: "voicefixture", api: "voicefixture", models: [{ id: "offline" }], tokensPerSecond: 10000 });
const answer = ({ messages }) => {
	const users = messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content));
	assert(users[0].includes("origin marker"));
	if (users.length === 1) return ai.fauxAssistantMessage("Ready.");
	assert(users[1].includes("blue"));
	if (users.length === 2) return ai.fauxAssistantMessage("Your favorite color is blue. ".repeat(5));
	assert(users[2].includes("green"));
	if (users.length === 4) assert(users[3].includes("color"));
	return ai.fauxAssistantMessage("Your favorite color is green.");
};
provider.setResponses([answer, answer, answer, answer]);
const runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
runtime.registerNativeProvider(provider.provider);
const sessionManager = sdk.SessionManager.inMemory("/nonexistent");
const extensionRuntime = sdk.createExtensionRuntime();
const { session } = await sdk.createAgentSession({
	cwd: "/nonexistent", agentDir: "/nonexistent", sessionManager, modelRuntime: runtime, model: provider.getModel(),
	tools: [], noTools: "all", thinkingLevel: "off",
	settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
	resourceLoader: {
		getExtensions: () => ({ extensions: [], errors: [], runtime: extensionRuntime }), getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => "Synthetic offline test", getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
	},
});
assert(!session.getAllTools().length && !sessionManager.getSessionFile());
await session.prompt("origin marker", { expandPromptTemplates: false });
const original = sessionManager.getSessionId();
const scratch = mkdtempSync(resolve(".pi/fusion/matrix-stage-"));
const proof = join(scratch, "playout");
const file = join(scratch, "participant.py");
const f = await ringFixture();
const manager = createVoiceManager();
const events = new Map();
let approvals = 0, submissions = 0;
// Simulated UI is ONLY inside this disposable fixture. Production uses the real TUI confirmation.
const ctx = { sessionManager, mode: "tui", hasUI: true, isIdle: () => session.isIdle, hasPendingMessages: () => false,
	model: session.model, isProjectTrusted: () => true, ui: { confirm: async () => ++approvals <= 3 } };
const pi = {
	on(name, fn) { events.set(name, [...(events.get(name) ?? []), fn]); },
	sendUserMessage(text, opts) {
		assert.equal(opts.expandPromptTemplates, false);
		assert(text.startsWith(authenticated ? "[Authenticated Jim Matrix voice " : "[Desktop voice "));
		assert.equal(sessionManager.getSessionId(), original);
		assert(!session.getAllTools().length && session.model.provider === "voicefixture");
		// VAD may open an intermediate generation; no stray word may reach Pi.
		const expected = [/^my favorite color is blue$/, /^(actually )?my favorite color is green$/, /^what is my favorite color$/];
		assert(expected[submissions]?.test(text.split("\n").at(-1).trim().toLowerCase()), "unexpected or fragmented Pi input");
		submissions++;
		void session.prompt(text, { ...opts, source: "extension" });
	},
};
session.subscribe(event => { for (const fn of events.get(event.type) ?? []) fn(event, ctx); });
const venv = resolve(".pi/fusion/voice-compare");
writeFileSync(file, `import asyncio, sys\nsys.path.insert(0, ${JSON.stringify(resolve("tests"))})\nfrom matrix_participant_fixture import exercise\nasyncio.run(exercise(${[proof, f.expected.mediaPeer, f.expected.leadMediaPeer].map(s => JSON.stringify(s)).join(",")}))\n`, { mode: 0o600 });
const options = {
	sessionId: original,
	owner: { isIdle: manager.isIdle, open: launch => manager.open(launch, { current: () => true,
		reasoning: { close() {}, answer() { throw new Error("Unexpected second assistant"); } } }) },
	participant: { python: process.argv[3] ?? join(venv, "livekit/scratch/venv/bin/python"), script: file },
	pipeline: { python: join(venv, "pipecat/scratch/.venv/bin/python"), script: resolve("voice-app/matrix_pipeline.py"), bundle: process.argv[2] },
};
const stage = stageMatrixVoice(pi, options);
const readProof = () => existsSync(proof) ? readFileSync(proof, "utf8").trim().split("\n") : [];
async function until(check, limit) {
	const deadline = Date.now() + limit;
	while (!check() && Date.now() < deadline) await wait(20);
	assert(check(), "Expected stage transition did not occur");
}
try {
	assert(!stage.status().armed);
	const pin = { policy: "matrix-jim-v1", operatorMxid: f.policy.operatorMxid, roomId: f.policy.roomId, sessionId: original };
	assert(stage.arm(ctx, f.client, f.policy, f.broker, { current: () => true, signal: new AbortController().signal }, authenticated ? pin : undefined));
	await f.ring();
	await until(() => f.count.leaves || readProof().length === 3, 42000);
	assert.equal(f.count.leaves, 0);
	const frames = readProof().map(row => row.split(" "));
	assert.deepEqual(frames.map(([kind]) => kind), ["clear", "drain", "drain"]);
	assert(+frames[0][1] < +frames[1][1] && +frames[1][1] < +frames[2][1]);
	assert.equal(approvals, authenticated ? 0 : 3); assert.equal(submissions, 3);
	assert.equal(session.getLastAssistantText(), "Your favorite color is green.");
	f.leave();
	await until(() => f.count.leaves === 1 && manager.isIdle() && !stage.status().leasePending, 10000);
	stage.disarm();
	assert(stage.status().safeToClose);
	console.log("PASS private ring, same disposable Pi, synthetic approvals:", approvals, "local playout:", readProof(), "leave=1, idle");
} finally {
	stage.disarm(); f.close(); session.dispose();
	rmSync(scratch, { recursive: true, force: true });
}
