/**
 * Pure configuration & routing helpers for pi-subagents spawning.
 *
 * These functions never read the filesystem, environment secrets, or spawn
 * processes. They validate caller-supplied settings and resolve a worker
 * route into a concrete model + thinking level. Callers supply merged host
 * settings; this module is intentionally side-effect free.
 *
 * Public surface:
 *   resolveSubagentConfig(settings: unknown, env: NodeJS.ProcessEnv): SubagentConfig
 *   resolveSubagentRoute(config, classification?, explicitModel?, explicitThinking?): ResolvedRoute
 */

// ── Supported classification set ───────────────────────────────
// Mirrors lib/task-brief.ts classification literals so routing keys use the
// same vocabulary the rest of subagents understands.

export const SUBAGENT_CLASSIFICATIONS = [
	"sequential",
	"parallelisable",
	"high-entropy-search",
	"tool-heavy",
] as const;

export type SubagentClassification = (typeof SUBAGENT_CLASSIFICATIONS)[number];

const KNOWN_CLASSIFICATIONS = new Set<string>(SUBAGENT_CLASSIFICATIONS);

/** Thinking levels accepted in routes and as explicit overrides. */
export const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const KNOWN_THINKING = new Set<string>(THINKING_LEVELS);

// ── maxWorkers defaults ────────────────────────────────────────

export const DEFAULT_MAX_WORKERS = 3;
const MAX_WORKERS_MIN = 1;
const MAX_WORKERS_MAX = 32;
export const MAX_WORKERS_ENV = "PI_SUBAGENTS_MAX_WORKERS";

// ── Types ──────────────────────────────────────────────────────

export interface SubagentRoute {
	model: string;
	thinking?: ThinkingLevel;
}

export type ModelRoutes = Readonly<Record<string, SubagentRoute>>;

export interface SubagentConfig {
	maxWorkers: number;
	modelRoutes: ModelRoutes;
	parentRequests?: boolean;
	notifyOnSettled?: boolean;
}

export interface ResolvedRoute {
	model?: string;
	thinking?: ThinkingLevel;
}

// ── Model syntax ────────────────────────────────────────────────
// Exact provider/modelId. Provider and model id are non-empty; the model id may
// contain a colon (e.g. `model:cloud`). Whitespace, glob/fuzzy metacharacters
// (* ? [ ] { } ~ \) are rejected; model IDs may contain namespace slashes. No raw value is echoed in
// errors so secret-shaped input never leaks.

const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+\-:@/]*$/;

function isValidModel(model: string): boolean {
	const slash = model.indexOf("/");
	if (slash <= 0 || model.length > 256 || model.endsWith("/")) return false;
	const provider = model.slice(0, slash);
	const modelId = model.slice(slash + 1);
	return PROVIDER_PATTERN.test(provider) && MODEL_ID_PATTERN.test(modelId);
}

// ── Shared validation ──────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configError(message: string): never {
	throw new Error(`Invalid subagents config: ${message}`);
}

function normalizeMaxWorkers(value: unknown, source: string): number {
	let num: number;
	if (typeof value === "number") {
		num = value;
	} else if (typeof value === "string" && value.trim() !== "") {
		num = Number(value);
	} else {
		num = NaN;
	}

	if (
		!Number.isInteger(num) ||
		num < MAX_WORKERS_MIN ||
		num > MAX_WORKERS_MAX
	) {
		configError(
			`${source} must be an integer between ${MAX_WORKERS_MIN} and ${MAX_WORKERS_MAX}`,
		);
	}
	return num;
}

function parseModelRoutes(value: unknown): ModelRoutes {
	const routes: Record<string, SubagentRoute> = {};
	if (value === undefined) return routes;
	if (!isRecord(value)) {
		configError("modelRoutes must be an object keyed by classification");
	}
	for (const [key, rawRoute] of Object.entries(value)) {
		if (!KNOWN_CLASSIFICATIONS.has(key)) {
			configError(
				`route key is not a known classification (expected one of ${SUBAGENT_CLASSIFICATIONS.join(", ")})`,
			);
		}
		if (!isRecord(rawRoute)) {
			configError("route entry must be an object with a string model");
		}

		const model = rawRoute.model;
		if (typeof model !== "string" || !isValidModel(model)) {
			configError(
				"route model must be an exact provider/modelId with no whitespace, globs, or aliases",
			);
		}

		const route: SubagentRoute = { model };
		const thinking = rawRoute.thinking;
		if (thinking !== undefined) {
			if (typeof thinking !== "string" || !KNOWN_THINKING.has(thinking)) {
				configError(
					`route thinking must be one of ${THINKING_LEVELS.join(", ")}`,
				);
			}
			route.thinking = thinking as ThinkingLevel;
		}
		routes[key] = route;
	}
	return routes;
}

// ── resolveSubagentConfig ──────────────────────────────────────

/**
 * Validate and resolve subagents settings into a concrete config.
 *
 * maxWorkers precedence: explicit `settings.subagents.maxWorkers` >
 * `PI_SUBAGENTS_MAX_WORKERS` env > built-in 3. The first source that supplies a
 * value wins; if that value is not an integer in 1..32, an actionable error is
 * thrown (no silent fallback).
 *
 * A present-but-malformed `settings.subagents` block (not an object) is rejected
 * rather than treated as absent. modelRoutes is a classification-keyed map;
 * unknown keys, malformed routes, and model strings that are not exact
 * provider/modelId are rejected. No provider/model defaults are injected.
 */
export function resolveSubagentConfig(
	settings: unknown,
	env: NodeJS.ProcessEnv,
): SubagentConfig {
	let block: Record<string, unknown> = {};
	if (isRecord(settings) && "subagents" in settings) {
		if (!isRecord(settings.subagents)) {
			configError("settings.subagents must be an object when present");
		}
		block = settings.subagents;
	}

	let maxWorkers: number;
	if (block.maxWorkers !== undefined) {
		maxWorkers = normalizeMaxWorkers(
			block.maxWorkers,
			"settings.subagents.maxWorkers",
		);
	} else {
		const envValue = env[MAX_WORKERS_ENV];
		if (envValue !== undefined && envValue.trim() !== "") {
			maxWorkers = normalizeMaxWorkers(envValue, MAX_WORKERS_ENV);
		} else {
			maxWorkers = DEFAULT_MAX_WORKERS;
		}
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

// ── resolveSubagentRoute ───────────────────────────────────────

/**
 * Resolve a classification into a concrete model + thinking level.
 *
 * - `model`: explicitModel wins; otherwise route.model; otherwise undefined.
 *   Any chosen model (explicit or route) must be an exact provider/modelId.
 * - `thinking`: explicitThinking wins; otherwise route.thinking; otherwise
 *   undefined. When explicitModel overrides the route and no explicitThinking is
 *   supplied, route thinking is deliberately NOT inherited — the host default
 *   applies instead.
 * - Unknown classifications throw. A known-but-unrouted classification yields
 *   undefined model/thinking (preserving host defaults).
 */
export function resolveSubagentRoute(
	config: SubagentConfig,
	classification?: string,
	explicitModel?: string,
	explicitThinking?: ThinkingLevel,
): ResolvedRoute {
	if (
		classification !== undefined &&
		!KNOWN_CLASSIFICATIONS.has(classification)
	) {
		configError(
			`classification is not a known classification (expected one of ${SUBAGENT_CLASSIFICATIONS.join(", ")})`,
		);
	}
	if (explicitModel !== undefined && !isValidModel(explicitModel)) {
		configError(
			"explicit model must be an exact provider/modelId with no whitespace, globs, or aliases",
		);
	}
	if (explicitThinking !== undefined && !KNOWN_THINKING.has(explicitThinking)) {
		configError(
			`explicit thinking must be one of ${THINKING_LEVELS.join(", ")}`,
		);
	}

	const route = classification !== undefined ? config.modelRoutes[classification] : undefined;

	const model = explicitModel !== undefined ? explicitModel : route?.model;
	if (model !== undefined && !isValidModel(model)) {
		configError(
			"route model must be an exact provider/modelId with no whitespace, globs, or aliases",
		);
	}

	let thinking: ThinkingLevel | undefined;
	if (explicitThinking !== undefined) {
		thinking = explicitThinking;
	} else if (explicitModel === undefined) {
		thinking = route?.thinking;
	}
	// When explicitModel overrides the route without an explicit thinking, route
	// thinking is not inherited — host default applies (thinking stays undefined).

	return { model, thinking };
}
