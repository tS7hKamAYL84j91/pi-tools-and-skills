// Q's disposable synthetic lab only. The native Pi tool sends on two separate bindings.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { loadMatrixLab } from "./matrix-outbound-lab-config.mjs";

let phase = "load synthetic descriptor", lab;
try {
	lab = await loadMatrixLab();
	phase = "load pinned Pi SDK and candidate sources";
	const sdkRoot = "/lab/pi-sdk";
	const require = createRequire(join(sdkRoot, "package.json"));
	const typebox = pathToFileURL(require.resolve("typebox")).href;
	registerHooks({ resolve(name, ctx, next) { return next(name === "typebox" ? typebox : name, ctx); } });
	// nosemgrep: tspi-unsafe-eval-typescript -- fixed read-only synthetic SDK mount.
	const sdk = await import(pathToFileURL(join(sdkRoot, "dist/index.js")).href);
	// nosemgrep: tspi-unsafe-eval-typescript -- fixed read-only synthetic SDK mount.
	const ai = await import(pathToFileURL(join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/index.js")).href);
	// nosemgrep: tspi-unsafe-eval-typescript -- fixed read-only synthetic SDK mount.
	const { loadExtensionFromFactory } = await import(pathToFileURL(join(sdkRoot, "dist/core/extensions/loader.js")).href);
	const { createMessaging } = await import("../extensions/pi-agent-hub/messaging/messaging.ts");
	const { MatrixBridgeClient } = await import("../extensions/pi-matrix/client.ts");
	const { matrixOutboxFor } = await import("../extensions/pi-matrix/config.ts");
	const { MatrixTransport } = await import("../extensions/pi-matrix/transport.ts");
	const { registerChannel, unregisterChannel } = await import("../lib/message-transport.ts");

	const actorA = lab.lead_text, actorB = lab.outsider, reader = lab.caller;
	assert.notEqual(actorA.user_id, actorB.user_id);
	const rng = randomUUID();
	const filename = `synthetic-${rng}.png`;
	const pngA = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQdF0FAAFrAQGFEEtJAAAAAElFTkSuQmCC", "base64");
	const pngB = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPYbSQBAAKxAQYLVZ1cAAAAAElFTkSuQmCC", "base64");
	const request = (identity, path, data) => fetch(`${lab.homeserver}${path}`, {
		method: data ? "POST" : "GET", headers: { Authorization: `Bearer ${identity.access_token}`,
			"Content-Type": "application/json" }, body: data ? JSON.stringify(data) : undefined,
		signal: AbortSignal.timeout(6000),
	});
	async function room(owner, invited) {
		const response = await request(owner, "/_matrix/client/v3/createRoom", {
			preset: "private_chat", visibility: "private", invite: invited.map(user => user.user_id),
		});
		assert(response.ok);
		const { room_id: id } = await response.json();
		assert(typeof id === "string" && /^![^/\s]{1,255}$/.test(id));
		for (const user of invited) {
			const join = await request(user, `/_matrix/client/v3/join/${encodeURIComponent(id)}`, {});
			assert(join.ok && (await join.json()).room_id === id);
		}
		return id;
	}
	async function sync(since) {
		const params = new URLSearchParams({ timeout: "0" });
		if (since) params.set("since", since);
		const response = await request(reader, `/_matrix/client/v3/sync?${params}`);
		assert(response.ok);
		return response.json();
	}

	phase = "create second private room and shared control room";
	const roomB = await room(actorB, [reader]);
	const shared = await room(actorA, [actorB, reader]);
	assert.equal(new Set([lab.room_id, roomB, shared]).size, 3);
	const privateHome = await mkdtemp("/tmp/matrix-default-outbox-lab-");
	try {
		phase = "derive default outboxes from two real bindings";
		function binding(identity, roomId) {
			const cfg = { homeserver: lab.homeserver, roomId, sharedRoomId: shared, userId: identity.user_id,
				accessToken: identity.access_token, trustedSenders: [reader.user_id], allowAnySender: false,
				maxAttachmentBytes: 1024, allowedMimePrefixes: [], ingress: {} };
			process.env.HOME = privateHome;
			try {
				assert.equal(matrixOutboxFor({ ...cfg, roomId: shared }), undefined);
				cfg.outbox = matrixOutboxFor(cfg);
			} finally { process.env.HOME = "/nonexistent"; }
			assert(cfg.outbox?.directory.startsWith(privateHome + "/") && cfg.outbox.recipient === reader.user_id);
			return cfg;
		}
		const a = binding(actorA, lab.room_id), b = binding(actorB, roomB);
		assert.notEqual(a.outbox.directory, b.outbox.directory);
		for (const cfg of [a, b]) await mkdir(cfg.outbox.directory, { recursive: true, mode: 0o700 });
		const pathA = join(a.outbox.directory, filename), pathB = join(b.outbox.directory, filename);
		await writeFile(pathB, pngB, { mode: 0o600 });
		const baseline = await sync();
		assert(typeof baseline.next_batch === "string" && [a.roomId, b.roomId, shared].every(id => baseline.rooms?.join?.[id]));

		async function withLead(config, operation) {
			const client = new MatrixBridgeClient(config, { crypto: null, async start() {}, async stop() {},
				async joinRoom() {}, isConnected: () => true });
			let session;
			try {
				await client.start(() => {});
				const transport = new MatrixTransport(client);
				registerChannel("matrix", transport);
				const runtime = sdk.createExtensionRuntime();
				const extension = await loadExtensionFromFactory(pi => {
					createMessaging({ send: transport, broadcast: transport })(pi, {});
				}, "/nonexistent", sdk.createEventBus(), runtime);
				const faux = ai.fauxProvider({ provider: "fixture", api: "fixture", models: [{ id: "offline" }], tokensPerSecond: 10000 });
				const modelRuntime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
					allowModelNetwork: false, refreshOnCreate: false });
				modelRuntime.registerNativeProvider(faux.provider);
				const sessionManager = sdk.SessionManager.inMemory("/nonexistent");
				({ session } = await sdk.createAgentSession({ cwd: "/nonexistent", agentDir: "/nonexistent", sessionManager,
					modelRuntime, model: faux.getModel(), tools: ["message_send"], noTools: "builtin", thinkingLevel: "off",
					settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }, { projectTrusted: true }),
					resourceLoader: {
						getExtensions: () => ({ extensions: [extension], errors: [], runtime }),
						getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
						getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
						getSystemPrompt: () => "Synthetic lab only", getSystemPromptSource: () => undefined,
						getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
					},
				}));
				await session.bindExtensions({ mode: "tui" });
				assert.deepEqual(session.getActiveToolNames(), ["message_send"]);
				assert(!sessionManager.getSessionFile());
				return await operation(async args => {
					const count = session.messages.filter(message => message.role === "toolResult").length;
					faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall("message_send", {
						channel: "matrix", attachment: filename, ...args,
					})], { stopReason: "toolUse" }), ai.fauxAssistantMessage("Synthetic fixture done.")]);
					await session.prompt(`Synthetic fixture ${randomUUID()}`, { expandPromptTemplates: false });
					const results = session.messages.filter(message => message.role === "toolResult");
					assert.equal(results.length, count + 1);
					return results.at(-1);
				});
			} finally { unregisterChannel("matrix"); session?.dispose(); await client.stop(); }
		}

		const caption = `Synthetic first lead ${rng}`;
		phase = "native tool rejects other lead's file, then sends own staged file";
		const resultA = await withLead(a, async send => {
			assert((await send({ message: `Must not appear ${rng}` })).isError);
			await writeFile(pathA, pngA, { mode: 0o600 });
			return send({ message: caption });
		});
		phase = "native tool sends second lead's file without caption";
		const resultB = await withLead(b, send => send({}));
		for (const result of [resultA, resultB]) assert(!result.isError && result.details?.reference?.startsWith("$"));

		phase = "verify two fixed-room events, no shared-room send, exact bytes";
		let matched = [];
		for (let attempt = 0; attempt < 5 && matched.length < 2; attempt++) {
			const delta = await sync(baseline.next_batch);
			matched = Object.entries(delta.rooms?.join ?? {}).flatMap(([room, state]) =>
				(state.timeline?.events ?? []).filter(event => event.content?.filename === filename ||
					event.content?.body === `Must not appear ${rng}`).map(event => ({ room, event })));
			if (matched.length < 2) await wait(150);
		}
		assert.equal(matched.length, 2);
		for (const [cfg, result, bytes, body] of [[a, resultA, pngA, caption], [b, resultB, pngB, filename]]) {
			const found = matched.find(({ room, event }) => room === cfg.roomId && event.event_id === result.details.reference);
			assert(found && found.event.sender === cfg.userId && found.event.type === "m.room.message");
			const { content } = found.event;
			assert(content.msgtype === "m.image" && content.body === body && content.filename === filename &&
				content.info.size === bytes.length && content.info.mimetype === "image/png");
			const mxc = /^mxc:\/\/([^/]+)\/([A-Za-z0-9_-]+)$/.exec(content.url);
			assert(mxc);
			const download = await request(reader, `/_matrix/client/v1/media/download/${encodeURIComponent(mxc[1])}/${encodeURIComponent(mxc[2])}`);
			assert(download.ok && Buffer.from(await download.arrayBuffer()).equals(bytes));
		}
	} finally { await rm(privateHome, { recursive: true, force: true }); }
	phase = "verify lab shutdown";
	await lab.finish();
	lab = undefined;
	console.log("PASS Matrix default outboxes: two native Pi bindings, foreign file denied, only their private rooms received byte-identical PNGs");
} catch {
	console.error(`FAIL Matrix default outbound lab: ${phase}`);
	process.exitCode = 1;
	if (lab) await lab.finish().catch(() => {});
}
