/**
 * Registry sync persistence helpers.
 */

import { join } from "node:path";
import { type BigIntStats, lstatSync, renameSync } from "node:fs";
import { publishScopeIndex, scopeIndexKey } from "../../../lib/agent-scope-index.mjs";
import type { AgentRecord } from "../../../lib/agent-registry.js";
import {
	ensureRegistryDir,
	REGISTRY_DIR,
} from "../../../lib/agent-registry.js";
import {
	assertPrivateFileTarget,
	writeNewPrivateFileSync,
} from "../../../lib/private-local-mode.js";

/** Best-effort atomic flush of a single registry record to disk. */
export function flushRecord(record: AgentRecord | undefined): void {
	if (!record) return;
	try {
		ensureRegistryDir();
		const filename = `${record.id}.json`;
		let route: string | null = null;
		try { route = scopeIndexKey(record); } catch { /* index unavailable, canonical write still proceeds */ }
		const path = join(REGISTRY_DIR, filename);
		const tmpPath = `${path}.${process.pid}.tmp`;
		assertPrivateFileTarget(tmpPath);
		// Heavily justified: called synchronously on agent shutdown to update status to terminated.
		writeNewPrivateFileSync(tmpPath, JSON.stringify(record, null, 2));
		let written: BigIntStats | undefined;
		try { written = lstatSync(tmpPath, { bigint: true }); } catch { /* advisory metadata only */ }
		assertPrivateFileTarget(path);
		renameSync(tmpPath, path);
		// Advisory publication cannot roll back or block a committed record.
		if (written && route) publishScopeIndex(REGISTRY_DIR, filename, route, written);
	} catch {
		// best-effort
	}
}
