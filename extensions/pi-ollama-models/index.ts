/** Live Ollama catalog; only the explicit sync tool writes models.json. */

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { createProvider, type Model, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { withAdvisoryLock } from "../../lib/file-lock.js";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import { ok, type ToolResult } from "../../lib/tool-result.js";

const execFileAsync = promisify(execFile);
const DEFAULT_BASE_URL = "http://localhost:11434/v1";
const DEFAULT_COMPAT = { supportsDeveloperRole: false, supportsReasoningEffort: false };
const DEFAULT_CONTEXT_WINDOW = 8192; // Conservative fallback to prevent context overflow on small local models
const DEFAULT_MAX_TOKENS = 4096; // Standard max output token limit for stable completions
const STANDARD_OLLAMA_COMMANDS: readonly string[] = [
	"/opt/homebrew/bin/ollama", // Apple Silicon Homebrew
	"/usr/local/bin/ollama", // Intel Homebrew and manual installs
	"/usr/bin/ollama", // distribution packages
	join(homedir(), ".local", "bin", "ollama"), // upstream install.sh
];

/** Normal local state, not a fault: no approved Ollama executable exists. */
class OllamaNotInstalledError extends Error {}

/** Ollama is installed but its local service did not answer `ollama list`. */
class OllamaServiceUnavailableError extends Error {}

interface PiModelConfig {
	providers?: Record<string, PiProviderConfig>;
}

interface PiProviderConfig {
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	compat?: Record<string, unknown>;
	models?: PiModel[];
	[key: string]: unknown;
}

type OllamaModel = Model<"openai-completions">;
type PiModel = Omit<OllamaModel, "api" | "provider" | "baseUrl">;

interface SyncToolParams {
	modelsPath?: string;
	ollamaCommand?: string;
	dryRun?: boolean;
}

function prettyName(modelId: string): string {
	let name = modelId.replace(":", " (");
	if (name.includes("(")) name += ")";
	return `${name.replaceAll("-", " ").replace(/\b\w/g, (char) => char.toUpperCase())} (Ollama)`;
}

export function parseOllamaList(output: string): string[] {
	return output
		.split("\n")
		.slice(1)
		.map((line) => line.trim().split(/\s+/)[0])
		.filter((id): id is string => id !== undefined && id.length > 0);
}

export function modelFromOllamaShow(modelId: string, showOutput: string): PiModel {
	const contextMatch = /context length\s+(\d+)/i.exec(showOutput);
	const architecture = /architecture\s+([^\n]+)/i.exec(showOutput)?.[1]?.trim().toLowerCase() ?? "";
	const showLower = showOutput.toLowerCase();
	const idLower = modelId.toLowerCase();
	const compat = architecture.startsWith("qwen") ? { thinkingFormat: "qwen-chat-template" as const } : undefined;
	return {
		id: modelId,
		name: prettyName(modelId),
		reasoning: showLower.includes("thinking") || showLower.includes("reasoning") || idLower.includes("think") || idLower.includes("reason"),
		input: showLower.includes("vision") || idLower.includes("llava") ? ["text", "image"] : ["text"],
		contextWindow: contextMatch === null ? DEFAULT_CONTEXT_WINDOW : Number.parseInt(contextMatch[1] ?? `${DEFAULT_CONTEXT_WINDOW}`, 10),
		maxTokens: DEFAULT_MAX_TOKENS,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...(compat ? { compat } : {}),
	};
}

export function mergeOllamaModelsConfig(existing: PiModelConfig, models: PiModel[]): PiModelConfig {
	const providers = { ...(existing.providers ?? {}) };
	const currentOllama = providers.ollama ?? {};
	providers.ollama = {
		baseUrl: DEFAULT_BASE_URL,
		api: "openai-completions",
		apiKey: "ollama",
		...currentOllama,
		compat: { ...DEFAULT_COMPAT, ...currentOllama.compat },
		// Discovery owns inventory; existing fields are explicit configuration.
		models: models.map(model => {
			const override = currentOllama.models?.find(existingModel => existingModel.id === model.id);
			return { ...model, ...override, ...(model.compat || override?.compat ? { compat: { ...model.compat, ...override?.compat } } : {}) };
		}),
	};
	return { ...existing, providers };
}

async function readExistingConfig(path: string): Promise<PiModelConfig> {
	try {
		const content = await readFile(path, "utf8");
		if (!content.trim()) return {};
		return JSON.parse(content) as PiModelConfig;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		// If parsing fails, preserve the original by throwing a clear error instead of overwriting blindly
		throw new Error(`Failed to parse existing models.json config at ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function validateOllamaCommand(command: string): void {
	if (!isAbsolute(command)) {
		throw new Error("Security validation failed: PI_OLLAMA_COMMAND must be an absolute path");
	}
	const name = basename(command);
	if (name !== "ollama") {
		throw new Error(`Security validation failed: command executable basename must be 'ollama', received '${name}'`);
	}
}

async function isExecutable(path: string): Promise<boolean> {
	try {
		const metadata = await stat(path);
		if (!metadata.isFile()) {
			return false;
		}
		await access(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function resolveOllamaCommand(): Promise<string> {
	const configuredCommand = process.env.PI_OLLAMA_COMMAND;
	if (configuredCommand !== undefined) {
		validateOllamaCommand(configuredCommand);
		if (!(await isExecutable(configuredCommand))) {
			throw new Error(`Configured Ollama executable is not executable: ${configuredCommand}`);
		}
		return configuredCommand;
	}
	for (const candidate of STANDARD_OLLAMA_COMMANDS) {
		if (await isExecutable(candidate)) {
			return candidate;
		}
	}
	throw new OllamaNotInstalledError(`No Ollama executable found at approved standard paths: ${STANDARD_OLLAMA_COMMANDS.join(", ")}`);
}

async function discoverOllamaModels(signal?: AbortSignal): Promise<PiModel[]> {
	const command = await resolveOllamaCommand();
	signal?.throwIfAborted();
	const options = { signal, timeout: 10_000, maxBuffer: 1024 * 1024 };
	let stdout: string;
	try {
		({ stdout } = await execFileAsync(command, ["list"], options));
	} catch (error) {
		signal?.throwIfAborted();
		throw new OllamaServiceUnavailableError(`Failed to query Ollama service via command '${command}': ${error instanceof Error ? error.message : String(error)}`);
	}
	const ids = parseOllamaList(stdout);
	const models = new Array<PiModel>(ids.length);
	let next = 0;
	const worker = async () => {
		while (next < ids.length) {
			const index = next++;
			const id = ids[index];
			if (id === undefined) break;
			const show = await execFileAsync(command, ["show", id], options).catch(() => ({ stdout: "" }));
			signal?.throwIfAborted();
			models[index] = modelFromOllamaShow(id, show.stdout);
		}
	};
	await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
	return models;
}

export function modelIdsChanged(existing: PiModelConfig, models: PiModel[]): boolean {
	const previous = existing.providers?.ollama?.models?.map((model) => model.id) ?? [];
	const next = models.map((model) => model.id);
	return previous.length !== next.length || previous.some((id, index) => id !== next[index]);
}

async function syncOllamaModels(dryRun: boolean, signal?: AbortSignal): Promise<ToolResult> {
	const modelsPath = process.env.PI_OLLAMA_MODELS_PATH ?? join(getAgentDir(), "models.json");
	const models = await discoverOllamaModels(signal);
	const mergeAndSave = async () => {
		const existing = await readExistingConfig(modelsPath);
		signal?.throwIfAborted();
		const changed = modelIdsChanged(existing, models);
		const config = mergeOllamaModelsConfig(existing, models);
		if (!dryRun) {
			await writeFileAtomic(modelsPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
		}
		return ok(JSON.stringify({ dryRun, modelsPath, modelCount: models.length, changed, models: models.map((model) => model.id) }, null, 2), { dryRun, modelsPath, modelCount: models.length, changed });
	};
	return dryRun ? mergeAndSave() : withAdvisoryLock(modelsPath, mergeAndSave);
}

export default function piOllamaModelsExtension(pi: ExtensionAPI): void {
	let catalog: OllamaModel[] = [];
	const provider = createProvider({
		id: "ollama",
		name: "Ollama",
		baseUrl: DEFAULT_BASE_URL,
		auth: {
			apiKey: {
				name: "Ollama API key",
				resolve: async ({ credential }) => ({
					auth: { apiKey: credential?.key ?? "ollama" },
					source: credential ? "configured API key" : "local Ollama",
				}),
			},
		},
		api: openAICompletionsApi(),
		models: [],
	});
	pi.registerProvider({
		...provider,
		getModels: () => catalog,
		getAllModels: () => catalog,
		async refreshModels({ allowNetwork, signal, publish }) {
			if (!allowNetwork || signal.aborted) return;
			try {
				const discovered = await discoverOllamaModels(signal);
				const models: OllamaModel[] = discovered.map(model => ({
					...model,
					api: "openai-completions",
					provider: "ollama",
					baseUrl: DEFAULT_BASE_URL,
					compat: { ...DEFAULT_COMPAT, ...model.compat },
				}));
				await publish({ update: () => { catalog = models; } });
			} catch (error) {
				// A missing executable or stopped server is normal; keep the last good catalog.
				if (!(signal.aborted || error instanceof OllamaNotInstalledError || error instanceof OllamaServiceUnavailableError)) throw error;
			}
		},
	});

	pi.registerTool({
		name: "pi_ollama_sync_models",
		label: "Pi Ollama Sync Models",
		description: "Export a static snapshot of local Ollama models to Pi models.json. Use dryRun to report inventory without writing.",
		parameters: Type.Object({
			modelsPath: Type.Optional(Type.String({
				description: "Deprecated compatibility input. Ignored; model callers cannot select the output path.",
				deprecated: true,
			})),
			ollamaCommand: Type.Optional(Type.String({
				description: "Deprecated compatibility input. Ignored and never executed; only PI_OLLAMA_COMMAND configures the executable.",
				deprecated: true,
			})),
			dryRun: Type.Optional(Type.Boolean({ description: "Discover and report without writing models.json." })),
		}, { additionalProperties: false }),
		async execute(_id, params: SyncToolParams, signal): Promise<ToolResult> {
			return syncOllamaModels(params.dryRun === true, signal);
		},
	});
}
