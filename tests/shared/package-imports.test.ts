import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { RpcResponse } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const script = resolve("scripts/check-package-imports.mjs");

function runNode(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {}): Promise<string> {
	return new Promise((resolveOut, reject) => {
		const child = execFile(process.execPath, args, {
			cwd: options.cwd,
			env: options.env,
			encoding: "utf8",
			timeout: options.timeout ?? 10_000,
			killSignal: "SIGKILL",
		}, (err, stdout) => (err ? reject(err) : resolveOut(stdout)));
		if (options.input !== undefined) {
			child.stdin?.end(options.input);
		}
	});
}

describe("checkout package import smoke", () => {
	it.concurrent("resolves root and standalone Goal in an isolated checkout without running hooks", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-package-imports-"));
		try {
			for (const path of ["extensions", "lib", "package.json"]) cpSync(resolve(path), join(root, path), { recursive: true });
			symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
			const [rootOut, goalOut] = await Promise.all([
				execFileAsync(process.execPath, [script, root], { encoding: "utf8" }),
				execFileAsync(process.execPath, [script, join(root, "extensions/pi-goal")], { encoding: "utf8" }),
			]);
			expect(rootOut.stdout).toContain("Package imports resolved:");
			expect(goalOut.stdout).toContain("Package imports resolved:");
			writeFileSync(join(root, "package.json"), JSON.stringify({ pi: { extensions: ["missing/*/index.ts"] } }));
			await expect(execFileAsync(process.execPath, [script, root])).rejects.toThrow();
			writeFileSync(join(root, "extensions/pi-goal/index.ts"), 'import "../../lib/missing-smoke-module.js";');
			await expect(execFileAsync(process.execPath, [script, join(root, "extensions/pi-goal")])).rejects.toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

const piCli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
it.each([false, true])("Freehand CLI opt-in: --freehand=%s", async (enabled) => {
	const root = mkdtempSync(join(tmpdir(), "pi-freehand-cli-"));
	try {
		const probe = join(root, "probe.ts");
		writeFileSync(probe, `export default function (pi) {
			pi.on("session_start", () => pi.appendEntry("freehand-probe", pi.getActiveTools().includes("freehand_context")));
		}`);
		const output = await runNode([piCli, "--mode", "rpc", "--offline", "--no-session", "--no-approve",
			"-e", resolve("extensions/pi-freehand/index.ts"), "-e", probe, ...(enabled ? ["--freehand"] : [])], {
			cwd: root, env: { HOME: root, PI_CODING_AGENT_DIR: join(root, "agent") }, input: "",
		});
		expect(output).toContain(`"customType":"freehand-probe","data":${enabled}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 15_000);

it.concurrent.each([
	{ packagePath: ".", expected: ["agents", "goal", "commit-and-push", "skill:create-agent"] },
	{ packagePath: "extensions/pi-goal", expected: ["goal", "goal-clear"] },
	{ packagePath: "extensions/pi-freehand", expected: ["freehand"] },
	{ packagePath: "extensions/pi-voice", expected: ["voice"] },
	{ packagePath: "extensions/pi-matrix", expected: ["matrix"] },
])("installs and loads the local checkout package $packagePath through Pi", async ({ packagePath, expected }) => {
	const root = mkdtempSync(join(tmpdir(), "pi-package-install-"));
	try {
		const options = {
			cwd: root,
			timeout: 10_000,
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
		await runNode([piCli, "install", source], options);
		const output = await runNode([piCli, "--mode", "rpc", "--offline", "--no-session", "--no-context-files", "--no-approve"], {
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
