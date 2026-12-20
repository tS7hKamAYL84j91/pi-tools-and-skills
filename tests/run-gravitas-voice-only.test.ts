/**
 * Verification for scripts/run-gravitas-voice-only.sh.
 * Uses a disposable fake `pi` on PATH (no real Pi/provider/Matrix call) and
 * asserts exact cwd/argv and that invalid input never invokes the process.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const LAUNCHER = join(process.cwd(), "scripts", "run-gravitas-voice-only.sh");

let sandbox: string;

beforeEach(() => {
	sandbox = mkdtempSync(join(realpathSync(tmpdir()), "gravitas-voice-launch-"));
});

afterEach(() => {
	if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

function setupSandbox() {
	const fakeBin = join(sandbox, "fake-bin");
	const fakeLog = join(sandbox, "fake-pi.log");
	mkdirSync(fakeBin, { recursive: true });
	const fakePi = [
		"#!/usr/bin/env bash",
		`echo "CWD=$PWD" >> "$PI_FAKE_LOG"`,
		`i=0; for a in "$@"; do echo "ARG[$i]=$a" >> "$PI_FAKE_LOG"; i=$((i+1)); done`,
		"exit 0",
	].join("\n") + "\n";
	writeFileSync(join(fakeBin, "pi"), fakePi, { mode: 0o755 });
	return { fakeBin, fakeLog };
}

function runLauncher(args: string[], env: Record<string, string> = {}, cwd?: string) {
	const { fakeBin, fakeLog } = setupSandbox();
	const result = spawnSync(LAUNCHER, args, {
		cwd: cwd ?? sandbox,
		env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, PI_FAKE_LOG: fakeLog, ...env },
		encoding: "utf8",
	});
	const log = existsSync(fakeLog) ? readFileSync(fakeLog, "utf8") : "";
	return { status: result.status, stdout: result.stdout, stderr: result.stderr, log };
}

describe("run-gravitas-voice-only.sh", () => {
	it("invokes the fake pi from the canonical workspace with the exact argv", () => {
		const ws = join(sandbox, "ws");
		const va = join(sandbox, "va");
		const binding = join(sandbox, "binding.mjs");
		mkdirSync(ws, { recursive: true });
		mkdirSync(va, { recursive: true });
		writeFileSync(binding, "export default {};\n");

		const run = runLauncher([ws, va, binding], { HOME: join(sandbox, "home") });
		expect(run.status).toBe(0);

		const lines = run.log.trim().split("\n");
		expect(lines[0]).toBe(`CWD=${realpathSync(ws)}`);
		const argv = lines.slice(1).map((l) => l.replace(/^ARG\[\d+\]=/, ""));

		const expected = [
			"--agent-dir", va,
			"--no-session",
			"--no-extensions",
			"--no-mcp",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-context-files",
			"--no-tools",
			"--offline",
			"--provider", "openai-codex",
			"--model", "gpt-6.3-astra",
			"-e", binding,
		];
		expect(argv).toEqual(expected);
	});

	it.each([
		["relative workspace", (s: string, binding: string) => ["ws", join(s, "va"), binding]],
		["workspace equals voice agent-dir", (s: string, binding: string) => {
			const same = join(s, "same");
			mkdirSync(same, { recursive: true });
			return [same, same, binding];
		}],
		["voice agent-dir nested in workspace", (s: string, binding: string) => {
			mkdirSync(join(s, "ws", "va"), { recursive: true });
			return [join(s, "ws"), join(s, "ws", "va"), binding];
		}],
		["voice agent-dir equals active agent-dir", (s: string, binding: string) => {
			mkdirSync(join(s, "va"), { recursive: true });
			return [join(s, "ws"), join(s, "va"), binding];
		}],
		["wrong argument count", (s: string) => [join(s, "ws"), join(s, "va")]],
	])("rejects %s without invoking the process", (_name, build) => {
		const binding = join(sandbox, "binding.mjs");
		writeFileSync(binding, "export default {};\n");
		const args = build(sandbox, binding);

		const active = join(sandbox, "va");
		const env = { HOME: join(sandbox, "home"), PI_CODING_AGENT_DIR: _name === "voice agent-dir equals active agent-dir" ? active : "" };

		const run = runLauncher(args, env);
		expect(run.status).toBe(64);
		expect(run.log).toBe("");
	});
});
