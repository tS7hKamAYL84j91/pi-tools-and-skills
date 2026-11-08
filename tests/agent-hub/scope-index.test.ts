import { execFileSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	indexedCandidates,
	publishScopeIndex,
	removeScopeIndex,
	scopeIndexKey,
	SCOPE_INDEX_DIR,
} from "../../lib/agent-scope-index.mjs";
import { paneChildEnv } from "./helpers.js";

const paneUrl = pathToFileURL(
	resolve("agent-hub-pane/pi-agents-pane.mjs"),
).href;
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pane-index-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function row(id: string, fields: Record<string, unknown> = {}) {
	return {
		id,
		name: id,
		pid: process.pid,
		status: "waiting",
		model: "fixture/model",
		heartbeat: Date.now(),
		startedAt: Date.now(),
		...fields,
	};
}
function canonical(record: ReturnType<typeof row>, indexed = true) {
	const filename = `${record.id}.json`,
		tmp = join(root, `${record.id}.tmp`);
	writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
	const written = lstatSync(tmp, { bigint: true });
	renameSync(tmp, join(root, filename));
	if (indexed)
		expect(
			publishScopeIndex(root, filename, scopeIndexKey(record), written),
		).toBe(true);
	return written;
}
function views(scopes: string[], indexed: boolean) {
	return JSON.parse(
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
let reads=0;const original=fs.readSync;fs.readSync=(...args)=>{reads++;return original(...args)};syncBuiltinESMExports();
const {snapshot}=await import(${JSON.stringify(paneUrl)}); reads=0;
const result=${JSON.stringify(scopes)}.map(scope=>snapshot(${JSON.stringify(root)},scope,()=> 'live',false,${indexed}));
process.stdout.write(JSON.stringify({reads,result}));
`,
			],
			{ env: paneChildEnv(), encoding: "utf8" },
		),
	) as {
		reads: number;
		result: Array<{
			records: Array<{ id: string; name: string }>;
			skipped: number;
		}>;
	};
}

it("reads 40 canonical records rather than 440 across 11 disjoint scopes, with identical views", () => {
	const counts = [10, 1, 2, 3, 4, 5, 1, 2, 3, 4, 5];
	const scopes = counts.map((_, i) => `group-${i}`);
	counts.forEach((count, i) => {
		for (let j = 0; j < count; j++)
			canonical(
				row(
					`${scopes[i]}-${j}`,
					j ? { namespace: scopes[i] } : { declared_name: scopes[i] },
				),
			);
	});
	const full = views(scopes, false),
		fast = views(scopes, true);
	expect(fast.result).toEqual(full.result);
	expect(full.reads).toBe(440);
	expect(fast.reads).toBe(40);
	const index = join(root, SCOPE_INDEX_DIR);
	expect(lstatSync(index).mode & 0o777).toBe(0o700);
	for (const file of readdirSync(index)) {
		expect(file).toMatch(
			/^[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]+(?:-[a-f0-9]+){4}\.idx$/,
		);
		expect(readFileSync(join(index, file)).length).toBe(0);
		expect(lstatSync(join(index, file)).mode & 0o777).toBe(0o600);
	}
});

it("does not make metadata a record or a name claim", () => {
	canonical(row("a", { namespace: "scope" }));
	expect(views(["scope"], false).result[0]?.skipped).toBe(0);
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`const {nameAvailable}=await import(${JSON.stringify(paneUrl)});process.stdout.write(JSON.stringify(nameAvailable(${JSON.stringify(root)},'new-agent')));`,
		],
		{ encoding: "utf8", env: paneChildEnv() },
	);
	expect(JSON.parse(output)).toBe(true);
});

it("keeps exact declared-name case and normalized helper namespaces", () => {
	canonical(row("root", { name: "renamed", declared_name: "Lead" }));
	canonical(row("helper", { namespace: "lead" }));
	canonical(row("wrong", { namespace: "Lead" }));
	canonical(row("alias", { name: "Lead", declared_name: "other" }));
	expect(views(["Lead", "lead", "other"], true).result).toEqual(
		views(["Lead", "lead", "other"], false).result,
	);
	expect(views(["Lead"], true).result[0]?.records.map((r) => r.id)).toEqual([
		"root",
		"helper",
	]);
});

it("falls back on legacy joins and crash windows, then recovers after publication", () => {
	canonical(row("a", { declared_name: "a" }));
	const joined = row("b", { namespace: "b" });
	const written = canonical(joined, false);
	expect(indexedCandidates(root, "a")).toBeNull();
	expect(views(["a", "b"], true)).toEqual(views(["a", "b"], false));
	expect(
		publishScopeIndex(root, "b.json", scopeIndexKey(joined), written),
	).toBe(true);
	expect(views(["a", "b"], true).reads).toBe(2);
});

it("handles legacy renames and in-place namespace moves without hiding agents", () => {
	canonical(row("a", { name: "old" }));
	const renamed = row("a", { name: "new" });
	canonical(renamed, false);
	expect(indexedCandidates(root, "old")).toBeNull();
	expect(views(["old", "new"], true).result).toEqual(
		views(["old", "new"], false).result,
	);
	canonical(renamed);
	writeFileSync(
		join(root, "a.json"),
		JSON.stringify(row("a", { namespace: "moved" })),
	);
	expect(indexedCandidates(root, "new")).toBeNull();
	expect(views(["new", "moved"], true).result).toEqual(
		views(["new", "moved"], false).result,
	);
	canonical(row("a", { namespace: "moved" }));
	expect(views(["new", "moved"], true).reads).toBe(1);
});

it("does not label another writer's replacement with our captured scope", () => {
	const first = row("a", { namespace: "old" });
	const written = canonical(first, false);
	canonical(row("a", { namespace: "replacement" }), false);
	expect(publishScopeIndex(root, "a.json", scopeIndexKey(first), written)).toBe(
		false,
	);
	expect(views(["old", "replacement"], true).result).toEqual(
		views(["old", "replacement"], false).result,
	);
});

it("keeps one marker per writer update and cleans only the deleted ID", () => {
	canonical(row("a", { namespace: "group" }));
	canonical(row("b", { namespace: "group" }));
	for (let i = 0; i < 20; i++)
		canonical(row("a", { namespace: "group", model: `fixture/${i}` }));
	expect(readdirSync(join(root, SCOPE_INDEX_DIR))).toHaveLength(2);
	unlinkSync(join(root, "a.json")); // crash before marker cleanup still cannot resurrect it
	expect(views(["group"], true).result[0]?.records.map((r) => r.id)).toEqual([
		"b",
	]);
	removeScopeIndex(root, "a.json");
	expect(readdirSync(join(root, SCOPE_INDEX_DIR))).toHaveLength(1);
	expect(readFileSync(join(root, "b.json"), "utf8")).toContain('"id":"b"');
});

it.each([
	"missing",
	"malformed",
	"symlink",
	"public-directory",
	"public-record",
])("falls back read-only on %s index state", (mode) => {
	canonical(row("a", { declared_name: "scope" }));
	const index = join(root, SCOPE_INDEX_DIR);
	const marker = readdirSync(index)[0];
	if (!marker) throw new Error("fixture marker missing");
	if (mode === "missing") unlinkSync(join(index, marker));
	if (mode === "malformed") writeFileSync(join(index, "unknown"), "");
	if (mode === "symlink")
		symlinkSync(join(root, "a.json"), join(index, "link"));
	if (mode === "public-directory") chmodSync(index, 0o755);
	if (mode === "public-record") chmodSync(join(root, "a.json"), 0o644);
	const modes = [root, index, join(root, "a.json")].map(
		(p) => lstatSync(p).mode,
	);
	expect(indexedCandidates(root, "scope")).toBeNull();
	expect(views(["scope"], true).result).toEqual(views(["scope"], false).result);
	expect(
		[root, index, join(root, "a.json")].map((p) => lstatSync(p).mode),
	).toEqual(modes);
});

it("never writes through a symlinked index directory or accepts traversal filenames", () => {
	mkdirSync(join(root, "outside"), { mode: 0o700 });
	symlinkSync(join(root, "outside"), join(root, SCOPE_INDEX_DIR));
	const record = row("a", { namespace: "scope" }),
		written = canonical(record, false);
	expect(
		publishScopeIndex(root, "a.json", scopeIndexKey(record), written),
	).toBe(false);
	expect(
		publishScopeIndex(root, "../other.json", scopeIndexKey(record), written),
	).toBe(false);
	removeScopeIndex(root, "../other.json");
	expect(readdirSync(join(root, "outside"))).toEqual([]);
	expect(views(["scope"], true).result[0]?.records.map((r) => r.id)).toEqual([
		"a",
	]);
});

it("rejects ambiguous current markers and never injects a foreign-scope row", () => {
	canonical(row("a", { namespace: "a" }));
	const index = join(root, SCOPE_INDEX_DIR),
		original = readdirSync(index)[0];
	if (!original) throw new Error("fixture marker missing");
	const parts = original.split(".");
	parts[1] = scopeIndexKey(row("a", { namespace: "b" })) ?? "";
	writeFileSync(join(index, parts.join(".")), "", { mode: 0o600 });
	expect(indexedCandidates(root, "a")).toBeNull();
	expect(views(["a", "b"], true).result).toEqual(
		views(["a", "b"], false).result,
	);
	unlinkSync(join(index, original));
	// Even a forged sole hint is not a substitute for the candidate's own scope.
	expect(views(["b"], true).result[0]?.records).toEqual([]);
	expect(views(["a"], false).result[0]?.records.map((r) => r.id)).toEqual([
		"a",
	]);
});

it("falls back when a selected canonical record changes during its read", () => {
	canonical(row("a", { namespace: "a" }));
	const changed = row("a", { namespace: "b" });
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const original=fs.readSync;let change=false;
fs.readSync=(...args)=>{const n=original(...args);if(change){change=false;fs.writeFileSync(${JSON.stringify(join(root, "a.json"))},${JSON.stringify(JSON.stringify(changed))});}return n};
syncBuiltinESMExports();const {snapshot}=await import(${JSON.stringify(paneUrl)});change=true;
process.stdout.write(JSON.stringify(snapshot(${JSON.stringify(root)},'a',()=> 'live',false,true)));
`,
		],
		{ env: paneChildEnv(), encoding: "utf8" },
	);
	expect(JSON.parse(output).records).toEqual([]);
	expect(views(["b"], true).result[0]?.records.map((r) => r.id)).toEqual(["a"]);
});

it("does not grow a capped index on repeated failed publication", () => {
	const index = join(root, SCOPE_INDEX_DIR);
	mkdirSync(index, { mode: 0o700 });
	for (let i = 0; i < 8193; i++)
		writeFileSync(join(index, `unknown-${i}`), "", { mode: 0o600 });
	const record = row("a", { namespace: "scope" });
	for (let i = 0; i < 3; i++) {
		const written = canonical(record, false);
		expect(
			publishScopeIndex(root, "a.json", scopeIndexKey(record), written),
		).toBe(false);
	}
	expect(readdirSync(index)).toHaveLength(8193);
	expect(views(["scope"], true).result[0]?.records.map((r) => r.id)).toEqual([
		"a",
	]);
});

it("detects root/index changes after candidate selection", () => {
	canonical(row("a"));
	const selected = indexedCandidates(root, "a");
	expect(selected?.unchanged()).toBe(true);
	canonical(row("b"));
	expect(selected?.unchanged()).toBe(false);
});
