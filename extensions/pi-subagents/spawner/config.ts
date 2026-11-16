/** Pure validation of caller-supplied settings and configured worker routes. */
export const SUBAGENT_CLASSIFICATIONS = ["sequential", "parallelisable", "high-entropy-search", "tool-heavy"] as const;
export type SubagentClassification = (typeof SUBAGENT_CLASSIFICATIONS)[number];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const KNOWN_CLASSIFICATIONS = new Set<string>(SUBAGENT_CLASSIFICATIONS);
const KNOWN_THINKING = new Set<string>(THINKING_LEVELS);
export const DEFAULT_MAX_WORKERS = 3;
export const MAX_WORKERS_ENV = "PI_SUBAGENTS_MAX_WORKERS";
const MAX_WORKERS_MIN = 1;
const MAX_WORKERS_MAX = 32;

export interface SubagentRoute { model: string; thinking?: ThinkingLevel }
export type ModelRoutes = Readonly<Record<string, SubagentRoute>>;
export interface SubagentConfig {
	maxWorkers: number;
	modelRoutes: ModelRoutes;
	parentRequests?: boolean;
	notifyOnSettled?: boolean;
}
export interface ResolvedRoute { model?: string; thinking?: ThinkingLevel }

const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+\-:@/]*$/;
function isValidModel(model: string): boolean {
	const slash = model.indexOf("/");
	return slash > 0 && model.length <= 256 && !model.endsWith("/") &&
		PROVIDER_PATTERN.test(model.slice(0, slash)) && MODEL_ID_PATTERN.test(model.slice(slash + 1));
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function configError(message: string): never {
	throw new Error(`Invalid subagents config: ${message}`);
}
function normalizeMaxWorkers(value: unknown, source: string): number {
	const num = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
	if (!Number.isInteger(num) || num < MAX_WORKERS_MIN || num > MAX_WORKERS_MAX) {
		configError(`${source} must be an integer between ${MAX_WORKERS_MIN} and ${MAX_WORKERS_MAX}`);
	}
	return num;
}
function parseModelRoutes(value: unknown): ModelRoutes {
	const routes: Record<string, SubagentRoute> = {};
	if (value === undefined) return routes;
	if (!isRecord(value)) configError("modelRoutes must be an object keyed by classification");
	for (const [key, rawRoute] of Object.entries(value)) {
		if (!KNOWN_CLASSIFICATIONS.has(key)) configError(`route key is not a known classification (expected one of ${SUBAGENT_CLASSIFICATIONS.join(", ")})`);
		if (!isRecord(rawRoute)) configError("route entry must be an object with a string model");
		const model = rawRoute.model;
		if (typeof model !== "string" || !isValidModel(model)) configError("route model must be an exact provider/modelId with no whitespace, globs, or aliases");
		const route: SubagentRoute = { model };
		const thinking = rawRoute.thinking;
		if (thinking !== undefined) {
			if (typeof thinking !== "string" || !KNOWN_THINKING.has(thinking)) configError(`route thinking must be one of ${THINKING_LEVELS.join(", ")}`);
			route.thinking = thinking as ThinkingLevel;
		}
		routes[key] = route;
	}
	return routes;
}

/** Cap precedence: explicit Pi setting → nonblank environment → built-in three. */
export function resolveSubagentConfig(settings: unknown, env: NodeJS.ProcessEnv): SubagentConfig {
	let block: Record<string, unknown> = {};
	if (isRecord(settings) && "subagents" in settings) {
		if (!isRecord(settings.subagents)) configError("settings.subagents must be an object when present");
		block = settings.subagents;
	}
	let maxWorkers: number;
	if (block.maxWorkers !== undefined) {
		maxWorkers = normalizeMaxWorkers(block.maxWorkers, "settings.subagents.maxWorkers");
	} else {
		const envValue = env[MAX_WORKERS_ENV];
		maxWorkers = envValue !== undefined && envValue.trim() !== "" ? normalizeMaxWorkers(envValue, MAX_WORKERS_ENV) : DEFAULT_MAX_WORKERS;
	}
	for (const key of ["parentRequests", "notifyOnSettled"]) {
		if (block[key] !== undefined && typeof block[key] !== "boolean") configError(`${key} must be boolean when present`);
	}
	return {
		maxWorkers,
		modelRoutes: parseModelRoutes(block.modelRoutes),
		...(block.parentRequests !== undefined ? { parentRequests: block.parentRequests as boolean } : {}),
		...(block.notifyOnSettled !== undefined ? { notifyOnSettled: block.notifyOnSettled as boolean } : {}),
	};
}

/** Explicit model/effort wins; an explicit model never borrows route effort. */
export function resolveSubagentRoute(config: SubagentConfig, classification?: string, explicitModel?: string, explicitThinking?: ThinkingLevel): ResolvedRoute {
	if (classification !== undefined && !KNOWN_CLASSIFICATIONS.has(classification)) configError(`classification is not a known classification (expected one of ${SUBAGENT_CLASSIFICATIONS.join(", ")})`);
	if (explicitModel !== undefined && !isValidModel(explicitModel)) configError("explicit model must be an exact provider/modelId with no whitespace, globs, or aliases");
	if (explicitThinking !== undefined && !KNOWN_THINKING.has(explicitThinking)) configError(`explicit thinking must be one of ${THINKING_LEVELS.join(", ")}`);
	const route = classification !== undefined ? config.modelRoutes[classification] : undefined;
	const model = explicitModel !== undefined ? explicitModel : route?.model;
	if (explicitModel === undefined && model !== undefined && !isValidModel(model)) configError("route model must be an exact provider/modelId with no whitespace, globs, or aliases");
	return { model, thinking: explicitThinking ?? (explicitModel === undefined ? route?.thinking : undefined) };
}
