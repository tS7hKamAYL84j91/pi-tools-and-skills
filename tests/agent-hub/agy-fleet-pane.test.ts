import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const entrypoint = resolve("scripts/agy-fleet-pane");
let root: string;
let descriptor: string;
let workspace: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agy-descriptor-"));
	workspace = join(root, "workspace");
	mkdirSync(workspace);
	descriptor = join(root, "pane.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeBinding(change: Record<string, unknown> = {}) {
	writeFileSync(descriptor, JSON.stringify({
		version: 1, workspaceRoot: workspace, role: "lead", scope: "desk", name: "desk",
		externalId: "ext-9add32ee-0fb2-4c08-8f64-62d707fb7e42", ...change,
	}), { mode: 0o600 });
}

function run(path = descriptor, operation = "--check-config") {
	return spawnSync(entrypoint, [operation, path], { encoding: "utf8", timeout: 5000, env: { HOME: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } });
}

it("returns a validation-only receipt for the operator's lead and sidekick descriptors", () => {
	for (const change of [{}, { role: "sidekick", name: "reviewer" }]) {
		writeBinding(change);
		const result = run();
		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({ status: "descriptor_valid", version: 1 });
	}
	expect(run(descriptor, "--config").status).toBe(2);
});

it("rejects extra authority, role/name confusion, alternate mailbox names and unsafe paths", () => {
	for (const change of [
		{ argv: ["agy"] }, { version: 2 }, { role: "sidekick" }, { name: "different" },
		{ externalId: "desk" }, { scope: "../other" }, { workspaceRoot: "relative" }, { workspaceRoot: "/" },
	]) {
		writeBinding(change);
		expect(run().status).toBe(2);
	}
	const outside = join(root, "alias");
	symlinkSync(workspace, outside);
	writeBinding({ workspaceRoot: outside });
	expect(run().status).toBe(2);
});

it("rejects non-private, linked, and oversized descriptors without exposing content", () => {
	writeBinding();
	chmodSync(descriptor, 0o644);
	expect(run().status).toBe(2);
	chmodSync(descriptor, 0o600);
	const hardlink = join(root, "other.json");
	linkSync(descriptor, hardlink);
	expect(run().status).toBe(2);
	rmSync(hardlink);
	symlinkSync(descriptor, hardlink);
	expect(run(hardlink).status).toBe(2);
	chmodSync(root, 0o755);
	expect(run().status).toBe(2);
	chmodSync(root, 0o700);
	writeFileSync(descriptor, "private-descriptor-placeholder".repeat(200));
	const result = run();
	expect(result.status).toBe(2);
	expect(result.stderr).not.toContain("private-descriptor-placeholder");
});
