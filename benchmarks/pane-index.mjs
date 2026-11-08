#!/usr/bin/env node
/** Offline data-path benchmark: no live registry, process inspection or Zellij.
 * Alternating warm-cache samples; timings are evidence, not a CI success gate.
 */
import {
	mkdtempSync,
	writeFileSync,
	lstatSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishScopeIndex, scopeIndexKey } from "../lib/agent-scope-index.mjs";
import { snapshot } from "../agent-hub-pane/pi-agents-pane.mjs";

const counts = [10, 1, 2, 3, 4, 5, 1, 2, 3, 4, 5];
const scopes = counts.map((_, i) => `group-${i}`);
const results = [];
for (const taskBytes of [128, 1024, 4096]) {
	const root = mkdtempSync(join(tmpdir(), "pane-index-cost-"));
	try {
		let recordBytes = 0;
		for (let i = 0; i < counts.length; i++)
			for (let j = 0; j < counts[i]; j++) {
				const id = `${scopes[i]}-${j}`;
				const record = {
					id,
					name: id,
					pid: process.pid,
					namespace: scopes[i],
					model: "fixture/model",
					status: "waiting",
					heartbeat: Date.now(),
					startedAt: Date.now(),
					cwd: root,
					task: "x".repeat(taskBytes),
				};
				const text = JSON.stringify(record, null, 2);
				recordBytes += Buffer.byteLength(text);
				const temp = join(root, `${id}.tmp`);
				writeFileSync(temp, text, { mode: 0o600 });
				const written = lstatSync(temp, { bigint: true });
				renameSync(temp, join(root, `${id}.json`));
				if (
					!publishScopeIndex(root, `${id}.json`, scopeIndexKey(record), written)
				)
					throw new Error("Fixture publication failed");
			}
		const timings = { full: [], indexed: [] };
		for (let round = 0; round < 110; round++)
			for (const indexed of round % 2 ? [true, false] : [false, true]) {
				const start = performance.now();
				for (const scope of scopes)
					snapshot(root, scope, () => "live", false, indexed);
				if (round >= 10)
					timings[indexed ? "indexed" : "full"].push(performance.now() - start);
			}
		const median = (values) =>
			values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
		const fullMs = median(timings.full),
			indexedMs = median(timings.indexed);
		results.push({
			agents: 40,
			tabs: 11,
			taskBytes,
			averageRecordBytes: recordBytes / 40,
			samples: 100,
			fullMs,
			indexedMs,
			ratio: indexedMs / fullMs,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
process.stdout.write(
	`${JSON.stringify({ environment: "warm local filesystem; data path only; no /proc", results })}\n`,
);
