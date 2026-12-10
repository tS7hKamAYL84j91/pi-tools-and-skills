import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RpcResponse } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

const script = resolve("scripts/check-package-imports.mjs");
describe("checkout package import smoke", () => {
	it("resolves root and standalone Goal in an isolated checkout without running hooks", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-package-imports-"));
		try {
			for (const path of ["extensions", "lib", "package.json"]) cpSync(resolve(path), join(root, path), { recursive: true });
			symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
			for (const dir of [root, join(root, "extensions/pi-goal")]) {
				expect(execFileSync(process.execPath, [script, dir], { encoding: "utf8" })).toContain("Package imports resolved:");
			}
			writeFileSync(join(root, "package.json"), JSON.stringify({ pi: { extensions: ["missing/*/index.ts"] } }));
			expect(() => execFileSync(process.execPath, [script, root], { stdio: "pipe" })).toThrow();
			writeFileSync(join(root, "extensions/pi-goal/index.ts"), 'import "../../lib/missing-smoke-module.js";');
			expect(() => execFileSync(process.execPath, [script, join(root, "extensions/pi-goal")], { stdio: "pipe" })).toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

const piCli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
it.each([
	{ packagePath: ".", expected: ["agents", "goal", "commit-and-push", "skill:create-agent"] },
	{ packagePath: "extensions/pi-goal", expected: ["goal", "goal-clear"] },
])("installs and loads the local checkout package $packagePath through Pi", ({ packagePath, expected }) => {
	const root = mkdtempSync(join(tmpdir(), "pi-package-install-"));
	try {
		const options = {
			cwd: root,
			encoding: "utf8" as const,
			timeout: 10_000,
			killSignal: "SIGKILL" as const,
			env: {
				HOME: root,
				TMPDIR: root,
				PI_CODING_AGENT_DIR: join(root, "agent"),
				PI_OFFLINE: "1",
				PI_MATRIX_DISABLED: "1",
				// Don't probe a resident Ollama service during umbrella startup.
				PI_OLLAMA_COMMAND: join(root, "no-ollama"),
			},
		};
		const source = resolve(packagePath);
		execFileSync(process.execPath, [piCli, "install", source], options);
		const output = execFileSync(process.execPath, [piCli, "--mode", "rpc", "--offline", "--no-session", "--no-context-files", "--no-approve"], {
			...options,
			input: '{"id":"package-smoke","type":"get_commands"}\n',
		});
		const events = output.trim().split("\n")
			.map((line) => JSON.parse(line) as RpcResponse | { type: "extension_error" });
		expect(events.filter((event) => event.type === "extension_error")).toEqual([]);
		const receipt = events.find((event) => event.type === "response" && event.id === "package-smoke");
		if (receipt?.type !== "response" || receipt.command !== "get_commands" || !receipt.success) {
			throw new Error(`Missing successful Pi command receipt:\n${output}`);
		}
		const commands = receipt.data.commands
			.filter(({ sourceInfo }) => sourceInfo?.origin === "package" && sourceInfo.baseDir === source)
			.map(({ name }) => name);
		if (packagePath === ".") {
			expect(commands).toEqual(expect.arrayContaining(expected));
			expect(commands).not.toContain("overview");
		} else expect(commands.sort()).toEqual(expected);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 25_000);
