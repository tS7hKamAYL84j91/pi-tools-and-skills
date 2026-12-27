/**
 * Tests for setup-pi package settings wiring.
 */

import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface PackageEntry {
	source?: string;
	extensions?: string[];
}

interface PiSettings {
	packages?: PackageEntry[];
	extensions?: string[];
}

const SETTINGS_SCRIPT = join(
	process.cwd(),
	"scripts",
	"pi-package-settings.py",
);
const MAKE_FILE = join(process.cwd(), "Makefile");
const SETUP_PI_SCRIPT = join(process.cwd(), "scripts", "setup-pi");
const SETUP_PI_CLEAN_SCRIPT = join(process.cwd(), "scripts", "setup-pi-clean");
const SHIPPED_EXTENSIONS_DIR = join(process.cwd(), "extensions");
const GLOBAL_EXTENSION_ALLOWLIST = [
	"extensions/pi-agent-hub/**",
	"extensions/pi-subagents/**",
	"extensions/pi-goal/**",
];

let tmpDir: string;
let settingsPath: string;
let packageDir: string;
let extensionsDir: string;

function hasPython3(): boolean {
	const result = spawnSync("python3", ["--version"], { encoding: "utf8" });
	return result.status === 0;
}

type SettingsAction = "register" | "clean" | "register-package" | "clean-package";

function runSettingsHelperResult(action: SettingsAction, packageName?: string) {
	const script = action.startsWith("clean") ? "setup-pi-clean" : "setup-pi";
	return spawnSync(join(packageDir, "scripts", script), packageName ? [packageName] : [], {
		encoding: "utf8", env: { ...process.env, HOME: join(tmpDir, "helper-home") },
	});
}

function runSettingsHelper(action: SettingsAction, packageName?: string): void {
	const result = runSettingsHelperResult(action, packageName);
	if (result.status !== 0) throw new Error(result.stderr);
}

function readSettings(): PiSettings {
	return JSON.parse(readFileSync(settingsPath, "utf8")) as PiSettings;
}

/** Package sets declared by the settings helper, in file order. */
function declaredPackageSets(): {
	userInstallable: string[];
	projectOnly: string[];
} {
	const source = readFileSync(SETTINGS_SCRIPT, "utf8");
	const read = (name: string): string[] => {
		const block = new RegExp(`${name} = \\{([\\s\\S]*?)\\}`).exec(source);
		const body = block?.[1];
		if (body === undefined) {
			throw new Error(`${name} not found in pi-package-settings.py`);
		}
		return [...body.matchAll(/"([^"]+)"/g)].flatMap((match) => match[1] ?? []);
	};
	return {
		userInstallable: read("USER_INSTALLABLE_PACKAGES"),
		projectOnly: read("PROJECT_ONLY_PACKAGES"),
	};
}

beforeEach(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "setup-pi-wiring-"));
	settingsPath = join(tmpDir, "helper-home/.pi/agent/settings.json");
	mkdirSync(dirname(settingsPath), { recursive: true });
	packageDir = join(tmpDir, "pi-tools-and-skills");
	const scripts = join(packageDir, "scripts");
	mkdirSync(scripts, { recursive: true });
	for (const name of ["pi-package-settings.py", "setup-pi", "setup-pi-clean"]) {
		copyFileSync(join(process.cwd(), "scripts", name), join(scripts, name));
	}
	extensionsDir = join(packageDir, "extensions");
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

const describeIfPython = hasPython3() ? describe : describe.skip;

describeIfPython("setup-pi package wiring", () => {
	it("globally enables the reusable operator extensions through the package filter", () => {
		runSettingsHelper("register");

		const settings = readSettings();
		expect(settings.extensions).toBeUndefined();
		expect(settings.packages).toHaveLength(1);
		expect(settings.packages?.[0]).toEqual({
			source: packageDir,
			extensions: GLOBAL_EXTENSION_ALLOWLIST,
		});
	});

	it("registers an individual user-installable package globally", () => {
		runSettingsHelper("register-package", "pi-matrix");

		const settings = readSettings();
		expect(settings.extensions).toBeUndefined();
		expect(settings.packages).toEqual([{ source: join(packageDir, "extensions", "pi-matrix") }]);
	});

	it("registers standalone pi-subagents without Agent Hub", () => {
		runSettingsHelper("register-package", "pi-subagents");

		expect(readSettings().packages).toEqual([{ source: join(packageDir, "extensions", "pi-subagents") }]);
	});

	it.each(["pi-abbs", "pi-team-workflows", "pi-teams"])("rejects installing retired %s", (name) => {
		const result = runSettingsHelperResult("register-package", name);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`Unknown or non-user-installable package: ${name}`);
		expect(existsSync(settingsPath)).toBe(false);
	});

	it.each(["pi-abbs", "pi-team-workflows", "pi-teams"])("only cleans local registrations for retired %s", (name) => {
		const source = join(extensionsDir, name);
		const legacy = join(tmpDir, "tools-and-skills", "extensions", name);
		const external = `/external/extensions/${name}`;
		const packages = [{ source: external }, `npm:@solo-visual/${name}`, `${source}-extra`, { source: join(extensionsDir, "pi-goal") }];
		const extensions = [external, join(external, "index.ts"), join(extensionsDir, "pi-goal")];
		writeFileSync(settingsPath, JSON.stringify({
			packages: [source, { source: legacy }, relative(dirname(settingsPath), source), ...packages],
			extensions: [source, join(legacy, "index.ts"), ...extensions],
			defaultModel: "keep",
		}));

		runSettingsHelper("clean-package", name);

		expect(readSettings()).toEqual({ packages, extensions, defaultModel: "keep" });
	});

	it("rejects pi-research-tools because canonical ownership moved to pi-extension-poc", () => {
		const result = runSettingsHelperResult("register-package", "pi-research-tools");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Unknown or non-user-installable package");
	});

	it.each(["pi-kanban", "pi-agentmail"])("rejects %s for global individual install", (name) => {
		const result = runSettingsHelperResult("register-package", name);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`${name} is project-specific`);
	});

	it("cleans an individual user-installable package registration", () => {
		writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					packages: [{ source: join(packageDir, "extensions", "pi-goal") }, { source: "/external/package" }],
				},
				null,
				2,
			),
		);

		runSettingsHelper("clean-package", "pi-goal");

		const settings = readSettings();
		expect(settings.packages).toEqual([{ source: "/external/package" }]);
	});

	it("cleans legacy direct and retired standalone registrations for owned extensions", () => {
		writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					extensions: [
						join(extensionsDir, "pi-agent-hub"),
						join(extensionsDir, "pi-subagents"),
						join(extensionsDir, "pi-team-workflows"),
						join(extensionsDir, "pi-teams", "index.ts"),
						join(extensionsDir, "pi-kanban"),
						join(extensionsDir, "pi-automations"),
						join(extensionsDir, "pi-overview"),
						"/external/extension",
					],
					packages: [
						{ source: packageDir, extensions: GLOBAL_EXTENSION_ALLOWLIST },
						{ source: join(extensionsDir, "pi-team-workflows") },
						join(tmpDir, "tools-and-skills", "extensions", "pi-teams"),
						"/external/extensions/pi-teams",
					],
				},
				null,
				2,
			),
		);

		runSettingsHelper("clean");

		const settings = readSettings();
		expect(settings.extensions).toEqual(["/external/extension"]);
		expect(settings.packages).toEqual(["/external/extensions/pi-teams"]);
	});

	it("rejects a non-object settings root before writing anything", () => {
		const original = JSON.stringify(["not", "an", "object"]);
		writeFileSync(settingsPath, original);

		const result = runSettingsHelperResult("register");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("invalid root type");
		expect(readFileSync(settingsPath, "utf8")).toBe(original);
	});

	it("rejects a non-list packages value before writing anything", () => {
		const original = JSON.stringify({ packages: { source: "x" }, extensions: ["keep"] });
		writeFileSync(settingsPath, original);

		const result = runSettingsHelperResult("register");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("must be a list");
		expect(readFileSync(settingsPath, "utf8")).toBe(original);
	});

	it("preserves unrelated direct registrations while normalizing local sources on filtered setup", () => {
		const base = dirname(settingsPath);
		writeFileSync(
			settingsPath,
			JSON.stringify({
				extensions: [join(extensionsDir, "pi-matrix")],
				packages: [
					{ source: `./${relative(base, packageDir)}/`, extensions: ["stale"] },
					{ source: join(packageDir, "extensions", "pi-matrix") },
					{ source: "/external/package" },
				],
			}),
		);

		runSettingsHelper("register");

		expect(readSettings().packages).toEqual([
			{ source: join(packageDir, "extensions", "pi-matrix") },
			{ source: "/external/package" },
			{ source: packageDir, extensions: GLOBAL_EXTENSION_ALLOWLIST },
		]);
		runSettingsHelper("clean");
		expect(readSettings().extensions).toEqual([join(extensionsDir, "pi-matrix")]);
	});

	it.each(["clean", "register"] as const)("normalizes direct filtered entrypoints on %s", action => {
		const entries = ["pi-tools-and-skills", "tools-and-skills", "other"].map(dir =>
			relative(dirname(settingsPath), join(tmpDir, dir, "extensions", "pi-goal", "index.ts")));
		writeFileSync(settingsPath, JSON.stringify({ extensions: entries }));
		runSettingsHelper(action);
		expect(readSettings().extensions).toEqual([entries[2]]);
	});

	it("cleans local sources in relative string and object forms while preserving unrelated and remote entries", () => {
		const base = dirname(settingsPath);
		const goalModern = join(packageDir, "extensions", "pi-goal");
		const goalRelative = relative(base, goalModern);
		const goalLegacy = join(tmpDir, "tools-and-skills", "extensions", "pi-goal");
		writeFileSync(
			settingsPath,
			JSON.stringify({
				packages: [
					{ source: "/external/package" },
					goalRelative,
					{ source: goalModern },
					{ source: goalLegacy },
					{ source: join(packageDir, "extensions", "pi-matrix") },
				],
			}),
		);

		runSettingsHelper("clean-package", "pi-goal");

		expect(readSettings()).toEqual({
			packages: [
				{ source: "/external/package" },
				{ source: join(packageDir, "extensions", "pi-matrix") },
			],
		});
	});
});

describeIfPython("setup-pi package classification", () => {
	it("classifies every extension package that ships a manifest", () => {
		const { userInstallable, projectOnly } = declaredPackageSets();
		const classified = new Set([...userInstallable, ...projectOnly]);
		const shipped = readdirSync(SHIPPED_EXTENSIONS_DIR, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() &&
					existsSync(join(SHIPPED_EXTENSIONS_DIR, entry.name, "package.json")),
			)
			.map((entry) => entry.name);

		expect(shipped.length).toBeGreaterThan(0);
		expect(shipped.filter((name) => !classified.has(name))).toEqual([]);
	});

	it("advertises the same user-installable packages in make and setup-pi help", () => {
		const { userInstallable } = declaredPackageSets();
		const advertised = [...userInstallable].sort().join("|");
		const makefile = readFileSync(MAKE_FILE, "utf8");
		const help = spawnSync(SETUP_PI_SCRIPT, ["--help"], { encoding: "utf8" });
		expect(help.status).toBe(0);
		const setupTarget = makefile
			.split("\n")
			.find((line) => line.startsWith("setup-package:"));
		const cleanTarget = makefile
			.split("\n")
			.find((line) => line.startsWith("setup-package-clean:"));

		expect(setupTarget).toContain(advertised);
		expect(cleanTarget).toContain(advertised);
		for (const name of userInstallable) expect(help.stdout).toContain(name);
	});
});

describeIfPython("setup-pi settings scope", () => {
	it.runIf(process.platform !== "win32")("preserves project settings when the replacement write fails", () => {
		const dir = join(tmpDir, ".pi");
		mkdirSync(dir, { recursive: true });
		const path = join(dir, "settings.json");
		const original = '{"keep":"original"}\n';
		writeFileSync(path, original, { mode: 0o600 });
		const result = spawnSync("python3", ["-c", [
			"import os, resource, signal, sys",
			"signal.signal(signal.SIGXFSZ, signal.SIG_IGN)",
			"resource.setrlimit(resource.RLIMIT_FSIZE, (40, 40))",
			"os.execv(sys.argv[1], sys.argv[1:])",
		].join("\n"), SETUP_PI_SCRIPT, "--project", tmpDir], {
			encoding: "utf8",
			env: { HOME: tmpDir, PATH: process.env.PATH },
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("cannot write settings");
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(readdirSync(dir)).toEqual(["settings.json"]);
	});

	function runScript(
		script: string,
		args: string[],
		home: string,
	) {
		return spawnSync(script, args, {
			encoding: "utf8",
			env: { ...process.env, HOME: home },
		});
	}

	function readJson(path: string): PiSettings {
		return JSON.parse(readFileSync(path, "utf8")) as PiSettings;
	}

	it("registers into one project's settings file when --project is given", () => {
		const home = join(tmpDir, "home");
		const projectDir = join(tmpDir, "workspace");
		mkdirSync(projectDir, { recursive: true });

		const result = runScript(SETUP_PI_SCRIPT, ["--project", projectDir], home);

		expect(result.status).toBe(0);
		const settings = readJson(join(projectDir, ".pi", "settings.json"));
		expect(settings.packages).toEqual([
			{
				source: realpathSync(process.cwd()),
				extensions: GLOBAL_EXTENSION_ALLOWLIST,
			},
		]);
		expect(existsSync(join(home, ".pi", "agent", "settings.json"))).toBe(false);
	});

	it("registers globally when --project is omitted", () => {
		const home = join(tmpDir, "home-global");
		mkdirSync(home, { recursive: true });

		const result = runScript(SETUP_PI_SCRIPT, [], home);

		expect(result.status).toBe(0);
		const settings = readJson(join(home, ".pi", "agent", "settings.json"));
		expect(settings.packages).toEqual([
			{
				source: realpathSync(process.cwd()),
				extensions: GLOBAL_EXTENSION_ALLOWLIST,
			},
		]);
	});

	it("rejects installing the retired pi-overview package but can remove its local registration", () => {
		const home = join(tmpDir, "home-retired");
		const agentDir = join(home, ".pi", "agent");
		mkdirSync(agentDir, { recursive: true });
		const path = join(agentDir, "settings.json");
		const retired = join(realpathSync(process.cwd()), "extensions", "pi-overview");
		const kept = [
			{ source: "/external/extensions/pi-overview" },
			{ source: join(SHIPPED_EXTENSIONS_DIR, "pi-goal") },
		];
		const original = JSON.stringify({ packages: [{ source: retired }, ...kept, retired] });
		writeFileSync(path, original);

		const help = runScript(SETUP_PI_SCRIPT, ["--help"], home);
		expect(help.status).toBe(0);
		expect(help.stdout).not.toContain("pi-overview");
		const install = runScript(SETUP_PI_SCRIPT, ["pi-overview"], home);
		expect(install.status).toBe(1);
		expect(install.stderr).toContain("Unknown or non-user-installable package: pi-overview");
		expect(readFileSync(path, "utf8")).toBe(original);

		const clean = runScript(SETUP_PI_CLEAN_SCRIPT, ["pi-overview"], home);
		expect(clean.status, clean.stderr).toBe(0);
		expect(readJson(path)).toEqual({ packages: kept });
	});

	it("rejects a project directory that does not exist", () => {
		const result = runScript(
			SETUP_PI_SCRIPT,
			["--project", join(tmpDir, "absent")],
			join(tmpDir, "home-missing"),
		);

		expect(result.status).toBe(1);
		expect(`${result.stdout}${result.stderr}`).toContain(
			"project directory not found",
		);
	});

	it("cleans one project's settings file when --project is given", () => {
		const home = join(tmpDir, "home-clean");
		const projectDir = join(tmpDir, "workspace-clean");
		mkdirSync(projectDir, { recursive: true });
		runScript(SETUP_PI_SCRIPT, ["--project", projectDir], home);

		const result = runScript(SETUP_PI_CLEAN_SCRIPT, ["--project", projectDir], home);

		expect(result.status).toBe(0);
		const settings = readJson(join(projectDir, ".pi", "settings.json"));
		expect(settings.packages).toBeUndefined();
	});
});
