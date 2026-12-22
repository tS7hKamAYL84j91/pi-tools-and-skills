import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Message } from "@earendil-works/pi-ai";
import { MAX_VOICE_REPLY, type VoiceReasoning } from "../lib/voice.ts";

export const VOICE_MODEL = "gemma4-e4b-ct-local:latest";
const provider = "voice-loopback";
const baseUrl = "http://127.0.0.1:11434";
const instruction = "You are a voice conversation partner. Answer briefly in one or two plain spoken sentences. You have no tools or authority to perform actions. Never claim to have taken an action.";

async function chat(history: readonly Message[], signal?: AbortSignal) {
	// Only send plain conversation turns, never SDK prompt metadata, headers or credentials.
	const turns = history.filter(m => m.role !== "system").slice(-7).map(message => {
		if (message.role !== "user" && message.role !== "assistant") throw new Error("Unexpected role");
		const content = typeof message.content === "string" ? message.content : message.content.map(part => {
			if (part.type !== "text") throw new Error("Unexpected content");
			return part.text;
		}).join("");
		return { role: message.role, content };
	});
	if (turns.at(-1)?.role !== "user") throw new Error("Missing speech");
	const timeout = AbortSignal.timeout(60_000);
	const response = await fetch(`${baseUrl}/api/chat`, {
		method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model: VOICE_MODEL, messages: [{ role: "system", content: instruction }, ...turns],
			stream: false, think: false, keep_alive: "10s", options: { num_gpu: 0, num_thread: 4, num_ctx: 2048, num_predict: 48 } }),
	});
	if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error("Local model unavailable"); }
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.length;
		if (bytes > 65536) { await reader.cancel(); throw new Error("Oversized response"); }
		chunks.push(value);
	}
	const data = JSON.parse(Buffer.concat(chunks).toString());
	const text: unknown = data.message?.content;
	if (data.model !== VOICE_MODEL || data.done !== true || data.error || data.message?.role !== "assistant" ||
		data.message.tool_calls || typeof text !== "string" || !text.trim() || text.length > MAX_VOICE_REPLY) throw new Error("Invalid response");
	return text.trim();
}

export function hasPiVoiceEnvironment() {
	return process.env.HOME === "/nonexistent" && process.env.PI_OFFLINE === "1" &&
		Object.keys(process.env).every(key => ["PATH", "HOME", "PI_OFFLINE"].includes(key));
}

/** One disposable coding-agent SDK session. No discovery, model selection or fallback. */
export async function createPiVoice(): Promise<VoiceReasoning> {
	if (!hasPiVoiceEnvironment()) throw new Error("Clean launcher environment required");
	const root = join(dirname(process.execPath), "../lib/node_modules/@earendil-works/pi-coding-agent");
	// nosemgrep: tspi-unsafe-eval-typescript -- fixed SDK path relative to the trusted Node executable, not inputs or discovery.
	const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(pathToFileURL(join(root, "dist/index.js")).href);
	// nosemgrep: tspi-unsafe-eval-typescript -- use the same installed SDK's adapter dependency, not project code.
	const ai: typeof import("@earendil-works/pi-ai") = await import(pathToFileURL(join(root, "node_modules/@earendil-works/pi-ai/dist/index.js")).href);
	const modelRuntime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
		allowModelNetwork: false, refreshOnCreate: false });
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const disconnect = new AbortController();
	let active: AbortSignal | undefined;
	modelRuntime.registerProvider(provider, {
		baseUrl, api: provider, apiKey: "unused-local-placeholder", authHeader: false,
		models: [{ id: VOICE_MODEL, name: VOICE_MODEL, input: ["text"], reasoning: false, cost, contextWindow: 2048, maxTokens: 48 }],
		streamSimple(model, context, options) {
			if (model.provider !== provider || model.id !== VOICE_MODEL || model.baseUrl !== baseUrl) throw new Error("Unexpected route");
			const stream = ai.createAssistantMessageEventStream();
			const meta = { role: "assistant" as const, api: provider, provider, model: VOICE_MODEL, timestamp: Date.now(),
				usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
			// Pi may finish prompt preflight after abort() saw no active SDK run.
			if (!active || active.aborted) throw new Error("Voice turn cancelled");
			const signal = options?.signal ? AbortSignal.any([active, options.signal]) : active;
			signal.throwIfAborted();
			void chat(context.messages, signal).then(text => {
				stream.push({ type: "done", reason: "stop", message: { ...meta, stopReason: "stop", content: [{ type: "text", text }] } });
			}, () => {
				const reason = signal.aborted ? "aborted" : "error";
				stream.push({ type: "error", reason, error: { ...meta, stopReason: reason, content: [], errorMessage: "Local voice unavailable" } });
			});
			return stream;
		},
	});
	const model = modelRuntime.getModel(provider, VOICE_MODEL);
	if (!model) throw new Error("Missing voice model");
	const sessionManager = sdk.SessionManager.inMemory("/nonexistent");
	const runtime = sdk.createExtensionRuntime();
	const { session } = await sdk.createAgentSession({
		cwd: "/nonexistent", agentDir: "/nonexistent", sessionManager, model, modelRuntime, thinkingLevel: "off", tools: [], noTools: "all",
		settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
		resourceLoader: {
			getExtensions: () => ({ extensions: [], errors: [], runtime }), getSkills: () => ({ skills: [], diagnostics: [] }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => instruction, getSystemPromptSource: () => undefined,
			getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
		},
	});
	if (session.getAllTools().length || session.getActiveToolNames().length || sessionManager.getSessionFile()) {
		session.dispose();
		throw new Error("Voice session is not isolated");
	}
	const close = () => { if (!disconnect.signal.aborted) { disconnect.abort(); session.dispose(); } };
	return {
		async answer(text, signal, deliver) {
			if (disconnect.signal.aborted || active) throw new Error("Voice session closed or busy");
			if (signal.aborted) return;
			const leaf = sessionManager.getLeafId() ?? sessionManager.appendCustomEntry("voice-origin");
			active = AbortSignal.any([signal, disconnect.signal]);
			const abort = () => { void session.abort(); };
			signal.addEventListener("abort", abort, { once: true });
			let delivered = false;
			try {
				await session.prompt(text, { expandPromptTemplates: false, source: "extension" });
				const last = session.messages.at(-1);
				if (active.aborted) return;
				const reply = session.getLastAssistantText();
				if (last?.role !== "assistant" || last.stopReason !== "stop" || !reply) throw new Error("No voice reply");
				await deliver(reply, () => { delivered = true; });
				delivered ||= !signal.aborted;
			} finally {
				signal.removeEventListener("abort", abort);
				// A superseded reply must not become remembered conversation.
				if (!disconnect.signal.aborted && !delivered) {
					try {
						const result = await session.navigateTree(leaf, { summarize: false });
						if (result.cancelled || sessionManager.getLeafId() !== leaf) close();
					} catch { close(); }
				}
				active = undefined;
			}
		},
		close,
	};
}
