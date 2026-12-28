// In-memory Pi fixture: no tools, network, real accounts or external model.
import { phases, kinds, teardownKinds, observationKind } from "./claim.ts";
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
	/** Only exact, ordered synthetic fixture inputs are admitted. */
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

function answer(text: string, step: "text" | "image" | "voice") {
	if (step === "text") {
		const match = CHECK_RE.exec(text);
		return match ? `PI-ACK ${match[1]}` : "";
	}
	if (step === "image") {
		if (text === "RGB 255 0 0") return "PI-IMAGE red";
		if (text === "RGB 0 255 0") return "PI-IMAGE green";
		if (text === "RGB 0 0 255") return "PI-IMAGE blue";
	}
	if (step === "voice" && text === "twenty four") return "PI-VOICE 24";
	if (step === "voice" && text === "twenty five") return "PI-VOICE 25";
	return "";
}

export function acceptsObservation(text: string, kind: typeof kinds[number]): boolean {
	return answer(text, kind) !== "";
}

export async function openCheckSession(media: boolean | "voice" | "coexist" | "coexist-resume" | "coexist-audio" | "teardown" | "old-before" | "old-after" = false): Promise<CheckSession> {
	const steps: readonly (typeof kinds[number])[] = media === "old-before" || media === "old-after" ? kinds :
		media === "teardown" ? phases.flatMap(() => teardownKinds.map(observationKind)) :
		media === "coexist-audio" ? phases.slice(2).flatMap(() => kinds) :
		media === "coexist-resume" ? phases.slice(1).flatMap(() => kinds) :
		media === "coexist" ? phases.flatMap(() => kinds) :
		media === "voice" ? ["voice"] : media ? ["image", "voice"] : ["text"];
	const challenges = new Set<string>();
	const mock = fauxProvider({
		provider: "checkfaux",
		api: "checkfaux",
		models: [{ id: "offline" }],
		tokensPerSecond: 10000,
	});
	mock.setResponses(steps.map(step => (ctx: TranscriptContext) => fauxAssistantMessage(answer(lastUserText(ctx) ?? "", step))));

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

	let next = 0;
	const deliver = async (id: string, text: string): Promise<string> => {
		if (id !== sessionId) throw new Error("session id mismatch");
		const step = steps[next];
		if (!step || !acceptsObservation(text, step) || !session.isIdle || challenges.has(text)) return "";
		if (step === "text") challenges.add(text);
		next++;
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
		if (reply !== answer(text, step) || session.messages.filter(m => m.role === "user").length !== next) {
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
