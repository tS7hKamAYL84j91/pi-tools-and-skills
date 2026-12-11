/** Boost settings: read/validate and serialized-write the `boost` block of pi settings. */

import { join } from "node:path";
import { getAgentDir, withFileMutationQueue, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readPiSettingsBlock, savePiSettingsBlock } from "../../lib/pi-settings.js";

const THINKING_LEVELS: readonly ReturnType<ExtensionAPI["getThinkingLevel"]>[] = [
	"off", "minimal", "low", "medium", "high", "xhigh", "max",
];

/** Boost model ids look like provider/id (ADR-056: registry shapes, no provider literals). */
const BOOST_MODEL_ID_PATTERN = /^[\w.-]+\/\S+$/;

/** ADR-045 §1 hard maximum: at most 3 human yields per lease. */
const HARD_MAX_YIELDS = 3;

/**
 * Lease TTL: an idle expired lease renews on the next human /boost request.
 * This is not a model-switch timer: an in-flight boost restores on settle.
 */
export const BOOST_LEASE_TTL_MS = 600_000;

function piSettingsPath(): string {
	return join(getAgentDir(), "settings.json");
}

function boostBlock(): Promise<Record<string, unknown>> {
	return readPiSettingsBlock("boost", piSettingsPath());
}

/** Get the configured boost model ID, or undefined for auto-pick. */
export async function resolveBoostModel(): Promise<string | undefined> {
	const model = (await boostBlock()).model;
	return typeof model === "string" && BOOST_MODEL_ID_PATTERN.test(model)
		? model
		: undefined;
}

/** Optional per-boost override; missing or invalid values leave Pi's thinking behavior alone. */
export async function resolveBoostThinkingLevel() {
	const level = (await boostBlock()).thinkingLevel;
	return THINKING_LEVELS.find((candidate) => candidate === level);
}

/** Yield budget per lease; explicit prompts renew it (hard cap 3). */
export async function resolveMaxYields(): Promise<number> {
	const maxYields = (await boostBlock()).maxYields;
	return typeof maxYields === "number" && Number.isInteger(maxYields)
		? Math.max(1, Math.min(HARD_MAX_YIELDS, maxYields))
		: 3;
}

/** Lease length in minutes; invalid settings retain the 10-minute default. */
export async function resolveLeaseMinutes(): Promise<number> {
	const minutes = (await boostBlock()).leaseMinutes;
	return typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 60
		? minutes
		: BOOST_LEASE_TTL_MS / 60_000;
}

export function queueSaveBoostSetting(
	key: "model" | "maxYields" | "leaseMinutes",
	value: string | number,
): Promise<void> {
	const path = piSettingsPath();
	return withFileMutationQueue(path, () => savePiSettingsBlock("boost", block => { block[key] = value; }, path));
}
