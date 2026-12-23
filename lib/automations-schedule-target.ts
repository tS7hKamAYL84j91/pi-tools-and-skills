/** Minimal schedule-env reader for cross-extension consumers. */

import { join } from "node:path";
import { ConfinedStore } from "./confined-store.js";
import type { AutomationsConfig } from "./automations-types.js";

function unquoteShellValue(value: string): string {
	const trimmed = value.trim();
	if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/'"'"'/g, "'");
	if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replace(/\\"/g, '"');
	return trimmed;
}

export function parseEnv(content: string): Record<string, string> {
	const values: Record<string, string> = {};
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const index = trimmed.indexOf("=");
		if (index <= 0) continue;
		const key = trimmed.slice(0, index);
		if (/^[A-Z0-9_]+$/.test(key)) values[key] = unquoteShellValue(trimmed.slice(index + 1));
	}
	return values;
}

export async function readScheduleFields(config: AutomationsConfig, taskId: string): Promise<Record<string, string> | undefined> {
	const store = await ConfinedStore.openRoot(config.automationsHome);
	if (!store) return undefined;
	const envPath = join(config.automationsHome, "schedules", `${taskId}.env`);
	const raw = await store.readOptionalFile(envPath);
	if (raw === undefined) return undefined;
	return parseEnv(raw);
}
