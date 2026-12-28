// Minimal disposable Pi SDK check session: in-memory faux provider, no tools,
// no network, no file writes, no real configs. One exact "PI-CHECK <32 hex>"
// input is accepted once per session; the faux provider reads the actual prompt
// and replies "PI-ACK <same hex>".
import {
	createAgentSession,
	createExtensionRuntime,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxProvider,
	InMemoryCredentialStore,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

export interface CheckSession {
	sessionId: string;
	/** Deliver text to the session. Rejects wrong session ids; only the first
	 *  well-formed `PI-CHECK <32 hex>` is accepted. Returns the assistant's reply
	 *  (PI-ACK <hex>) or "" when the input was rejected. */
	deliver(sessionId: string, text: string): Promise<string>;
	/** Number of user+assistant messages recorded in the session. */
	count(): number;
	close(): void;
}

const CHECK_RE = /^PI-CHECK ([0-9a-f]{32})$/;

function lastUserText(ctx: TranscriptContext): string | undefined {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i];
		if (m?.role === "user") {
			return typeof m.content === "string"
				? m.content
				: m.content.map(c => (c.type === "text" ? c.text : "")).join("");
		}
	}
	return undefined;
}

function exchangeCount(messages: readonly { role: string }[]): number {
	return messages.filter(m => m.role === "user" || m.role === "assistant").length;
}

function lastAssistantText(messages: readonly { role: string; content?: unknown }[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role !== "assistant") continue;
		const content = m.content as Array<{ type: string; text?: string }>;
		if (Array.isArray(content)) {
			return content.map(c => (c.type === "text" && c.text ? c.text : "")).join("");
		}
	}
	return "";
}

export async function openCheckSession(): Promise<CheckSession> {
	const mock = fauxProvider({
		provider: "checkfaux",
		api: "checkfaux",
		models: [{ id: "offline" }],
		tokensPerSecond: 10000,
	});
	mock.setResponses([
		// Read the actual supplied prompt; never a prearranged answer.
		ctx => {
			const match = CHECK_RE.exec(lastUserText(ctx) ?? "");
			return fauxAssistantMessage(match ? `PI-ACK ${match[1]}` : "ERR: no challenge");
		},
	]);

	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(mock.provider);

	const sessionManager = SessionManager.inMemory("/nonexistent");
	const runtime = createExtensionRuntime();
	const { session } = await createAgentSession({
		cwd: "/nonexistent",
		agentDir: "/nonexistent",
		sessionManager,
		settingsManager: SettingsManager.inMemory(
			{ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" },
			{ projectTrusted: true },
		),
		modelRuntime,
		model: mock.getModel(),
		tools: [],
		noTools: "all",
		thinkingLevel: "off",
		resourceLoader: {
			getExtensions: () => ({ extensions: [], errors: [], runtime }),
			getSkills: () => ({ skills: [], diagnostics: [] }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }),
			getThemes: () => ({ themes: [], diagnostics: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }),
			getSystemPrompt: () => "Synthetic only",
			getSystemPromptSource: () => undefined,
			getAppendSystemPrompt: () => [],
			getAppendSystemPromptSources: () => [],
			extendResources() {},
			async reload() {},
		},
	});
	await session.bindExtensions({});
	const sessionId = sessionManager.getSessionId();

	let challengeUsed = false;
	const deliver = async (id: string, text: string): Promise<string> => {
		if (id !== sessionId) throw new Error("session id mismatch");
		const match = CHECK_RE.exec(text);
		if (!match || challengeUsed) return "";
		challengeUsed = true;
		const before = exchangeCount(session.messages);
		// Untrusted input: template/command expansion disabled.
		await session.sendUserMessage(text, { expandPromptTemplates: false });
		await session.waitForIdle();
		if (exchangeCount(session.messages) - before !== 2) {
			throw new Error("expected exactly one user input and one assistant reply");
		}
		if (session.getActiveToolNames().length !== 0) {
			throw new Error("unexpected tools active");
		}
		if (session.messages.some(m => m.role === "toolResult")) {
			throw new Error("unexpected tool call");
		}
		const reply = lastAssistantText(session.messages);
		if (reply !== `PI-ACK ${match[1]}` || session.messages.filter(m => m.role === "user").length !== 1) {
			throw new Error("Unexpected Pi exchange");
		}
		return reply;
	};

	return {
		sessionId,
		deliver,
		count: () => exchangeCount(session.messages),
		close: () => session.dispose(),
	};
}
