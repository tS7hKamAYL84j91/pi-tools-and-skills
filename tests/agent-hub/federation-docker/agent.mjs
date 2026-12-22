// Script only the model decisions. Pi loads the actual extension, schedules the
// inbox notification and executes every tool through the normal agent loop.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	fauxAssistantMessage as say,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

assert(
	process.env.HUB_DOCKER_TEST === "1" && process.env.HOME === "/home/ubuntu",
);
const name = process.env.PI_PANOPTICON_SPAWN_NAME;
assert(name === "alice" || name === "bob");
const initiator = name === "alice";
const peer = initiator ? "beta/bob" : "alpha/alice";
const challenge = initiator ? randomUUID() : undefined;
const cwd = process.cwd();
const settingsManager = SettingsManager.inMemory(
	{ retry: { enabled: false }, cacheWarming: "off" },
	{ projectTrusted: true },
);
const resourceLoader = new DefaultResourceLoader({
	cwd,
	agentDir: `${cwd}/.pi/agent`,
	settingsManager,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	additionalExtensionPaths: ["/repo/extensions/pi-agent-hub/index.ts"],
});
await resourceLoader.reload();
assert.equal(
	resourceLoader.getExtensions().errors.length,
	0,
	"Hub extension failed to load",
);
const modelRuntime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
const model = fauxProvider({
	provider: "hubfixture",
	api: "hubfixture",
	models: [{ id: "offline" }],
	tokensPerSecond: 10000,
});
modelRuntime.registerNativeProvider(model.provider);
const tools = ["agent_peek", "agent_send", "message_read"];
const { session } = await createAgentSession({
	cwd,
	settingsManager,
	resourceLoader,
	modelRuntime,
	model: model.getModel(),
	sessionManager: SessionManager.inMemory(cwd),
	noTools: "builtin",
	tools,
	thinkingLevel: "off",
});
const call = (tool, args = {}) =>
	say([fauxToolCall(tool, args)], { stopReason: "toolUse" });
function result(tool) {
	const last = session.messages.at(-1);
	assert.equal(last.role, "toolResult");
	assert.equal(last.toolName, tool);
	assert(!last.isError, `${tool} failed`);
	return last;
}
function receipt() {
	const { details } = result("agent_send");
	assert.equal(details.transport, "federation");
	assert.equal(details.status, "accepted");
}
let verified = false;
model.setResponses([
	call("agent_peek"),
	() => {
		assert(
			result("agent_peek").content.some((item) => item.text?.includes(peer)),
			"peer missing from Hub",
		);
		return initiator
			? call("agent_send", { name: peer, message: `ping ${challenge}` })
			: say("Listening");
	},
	...(initiator
		? [
				() => {
					receipt();
					return say("Listening");
				},
			]
		: []),
	// No polling prompts: this turn can happen only when Agent Hub wakes Pi.
	call("message_read"),
	() => {
		const { messages } = result("message_read").details;
		assert.equal(messages.length, 1);
		const [message] = messages;
		assert.equal(message.channel, "agent-federation");
		assert.equal(message.from, peer);
		assert(!message.operatorInstruction && !message.acknowledgementUnconfirmed);
		if (initiator) {
			assert.equal(message.text, `pong ${challenge}`);
			verified = true;
			return say("Verified");
		}
		assert.match(message.text, /^ping [0-9a-f-]{36}$/);
		return call("agent_send", {
			name: message.from,
			message: `pong ${message.text.slice(5)}`,
		});
	},
	...(!initiator
		? [
				() => {
					receipt();
					verified = true;
					return say("Verified");
				},
			]
		: []),
]);
try {
	await session.bindExtensions({ mode: "rpc" });
	for (const tool of tools)
		assert(session.getActiveToolNames().includes(tool), `missing ${tool}`);
	await session.prompt("Discover your peer and exchange a challenge.");
	const deadline = Date.now() + 35000;
	while (!verified && Date.now() < deadline) {
		assert.notEqual(
			session.messages.at(-1)?.stopReason,
			"error",
			"agent tool sequence failed",
		);
		await sleep(100);
	}
	assert(verified, "no matching federated message after notification");
	await session.waitForIdle();
	assert.equal(session.getLastAssistantText(), "Verified");
	console.log(
		`PASS ${name}: discovered ${peer}, sent over SSH, woke and read verified ${initiator ? "reply" : "challenge"}`,
	);
} finally {
	await session.extensionRunner.emit({
		type: "session_shutdown",
		reason: "quit",
	});
	session.dispose();
}
