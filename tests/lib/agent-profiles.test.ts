import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentProfile } from "../../lib/agent-profiles.js";
import {
	discoverAgentProfiles,
	loadAgentProfile,
	MAX_PROFILE_BYTES,
} from "../../lib/agent-profiles.js";

function findProfile(
	profiles: readonly AgentProfile[],
	name: string,
): AgentProfile {
	const profile = profiles.find((p) => p.name === name);
	if (!profile) throw new Error(`missing profile ${name}`);
	return profile;
}

function makeUserDir(): { dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "profiles-user-"));
	return { dir };
}

function writeProfile(
	dir: string,
	file: string,
	frontmatter: string,
	body = "You are a specialist.",
): string {
	const content = `---\n${frontmatter}---\n${body}`;
	const path = join(dir, file);
	writeFileSync(path, content);
	return path;
}

const VALID_FRONTMATTER = `name: research-assistant
description: Deep literature search
tools: read, web_fetch
model: ollama/model:cloud
thinking: medium
`;

describe("agent profile discovery", () => {
	it("parses valid profiles with comma-separated and array tools, model, thinking, and body", () => {
		const { dir } = makeUserDir();
		writeProfile(dir, "a.md", VALID_FRONTMATTER, "You are researcher.");
		writeProfile(
			dir,
			"b.md",
			`name: helper
description: A helper
tools: [bash, edit]
model: anthropic/claude-sonnet-4-5
`,
			"Be helpful.",
		);

		const profiles = discoverAgentProfiles({ cwd: dir, userDir: dir });
		expect(profiles.map((p) => p.name)).toEqual([
			"helper",
			"research-assistant",
		]);
		const research = findProfile(profiles, "research-assistant");
		expect(research.source).toBe("user");
		expect(research.tools).toEqual(["read", "web_fetch"]);
		expect(research.model).toBe("ollama/model:cloud");
		expect(research.thinking).toBe("medium");
		expect(research.systemPrompt).toBe("You are researcher.");
		expect(research.filePath).toBe(join(dir, "a.md"));

		const helper = findProfile(profiles, "helper");
		expect(helper.tools).toEqual(["bash", "edit"]);
		expect(helper.thinking).toBeUndefined();
		expect(helper.systemPrompt).toBe("Be helpful.");
	});

	it("treats omitted tools as undefined (host chooses defaults)", () => {
		const { dir } = makeUserDir();
		writeProfile(
			dir,
			"a.md",
			`name: plain
description: No tools
`,
		);
		const profiles = discoverAgentProfiles({ cwd: dir, userDir: dir });
		expect(profiles).toHaveLength(1);
		expect(findProfile(profiles, "plain").tools).toBeUndefined();
	});

	it("fails visibly on malformed or empty tool restrictions rather than broadening", () => {
		const malformed = [
			`tools: `,
			`tools: []`,
			`tools: [read, 42]`,
			`tools: {a: 1}`,
			`tools: - read`,
			`tools: 42`,
			// globs/paths/overlay separators must never be dropped to broaden
			`tools: read.*`,
			`tools: read/**`,
			`tools: tools/read`,
			`tools: read+extra`,
			`tools: read:write`,
		];
		for (const toolsLine of malformed) {
			const { dir } = makeUserDir();
			writeProfile(
				dir,
				"bad.md",
				`name: bad
description: Bad
${toolsLine}
`,
			);
			expect(
				() => discoverAgentProfiles({ cwd: dir, userDir: dir }),
				`tools line: ${JSON.stringify(toolsLine)}`,
			).toThrow(/tools|malformed/i);
			expect(() =>
				loadAgentProfile("bad", { cwd: dir, userDir: dir }),
			).toThrow();
		}
	});

	it("rejects unsafe names, missing descriptions, invalid models, and invalid thinking", () => {
		const badFrontmatters = [
			`name: ../escape
description: x
tools: read
`,
			`name: has space
description: x
tools: read
`,
			`name: ${"x".repeat(65)}
description: x
tools: read
`,
			`name: ok
tools: read
`,
			`name: ok
description: x
tools: read
model: no-slash
`,
			`name: ok
description: x
tools: read
model: /missing-provider
`,
			`name: ok
description: x
tools: read
model: provider/
`,
			`name: ok
description: x
tools: read
model: p/${"a".repeat(200)}
`,
			`name: ok
description: x
tools: read
model: provider/:bad
`,
			`name: ok
description: x
tools: read
thinking: huge
`,
			`name: ok
description: x
tools: read
thinking: 3
`,
		];
		for (const fm of badFrontmatters) {
			const { dir } = makeUserDir();
			writeProfile(dir, "bad.md", fm);
			expect(
				() => discoverAgentProfiles({ cwd: dir, userDir: dir }),
				`fm: ${JSON.stringify(fm)}`,
			).toThrow();
		}
	});

	it("rejects symlink, FIFO, and non-regular .md files visibly", () => {
		const { dir } = makeUserDir();
		const target = writeProfile(dir, "target.md", VALID_FRONTMATTER);
		symlinkSync(target, join(dir, "link.md"));
		expect(() => discoverAgentProfiles({ cwd: dir, userDir: dir })).toThrow(
			/Unsafe profile file/,
		);

		mkdirSync(join(dir, "sub.md"));
		writeFileSync(join(dir, "sub.md", "ignored.md"), "x");
		expect(() => discoverAgentProfiles({ cwd: dir, userDir: dir })).toThrow(
			/Unsafe profile file/,
		);
	});

	it("rejects FIFO profile files visibly when mkfifo is available", () => {
		if (process.platform === "win32") return;
		const { dir } = makeUserDir();
		const fifo = join(dir, "fifo.md");
		try {
			execSync(`mkfifo "${fifo}"`);
		} catch {
			return; // mkfifo unavailable; skip
		}
		writeProfile(dir, "ok.md", VALID_FRONTMATTER);
		expect(() => discoverAgentProfiles({ cwd: dir, userDir: dir })).toThrow(
			/Unsafe profile file|Cannot read profile/,
		);
	});

	it("rejects oversize files and never reads past the bound", () => {
		const { dir } = makeUserDir();
		writeFileSync(join(dir, "big.md"), "x".repeat(MAX_PROFILE_BYTES + 1));
		writeProfile(dir, "ok.md", VALID_FRONTMATTER);
		expect(() => discoverAgentProfiles({ cwd: dir, userDir: dir })).toThrow(
			/Cannot read profile/,
		);
	});

	it("ignores non-.md files including credentials and config", () => {
		const { dir } = makeUserDir();
		writeProfile(dir, "profile.md", VALID_FRONTMATTER);
		writeFileSync(join(dir, ".env"), "SECRET=topsecret\n");
		writeFileSync(join(dir, "config.json"), '{"apiKey":"x"}');
		writeFileSync(join(dir, "secrets.bin"), "\u0000\u0001");
		const profiles = discoverAgentProfiles({ cwd: dir, userDir: dir });
		expect(profiles.map((p) => p.name)).toEqual(["research-assistant"]);
	});

	it("fails visibly on a .md that is not a valid profile", () => {
		const { dir } = makeUserDir();
		writeProfile(dir, "profile.md", VALID_FRONTMATTER);
		writeFileSync(join(dir, "README.md"), "# docs");
		expect(() => discoverAgentProfiles({ cwd: dir, userDir: dir })).toThrow(
			/Invalid profile name/,
		);
	});

	it("throws when the user directory path contains a symlink component", () => {
		const base = mkdtempSync(join(tmpdir(), "profiles-link-"));
		const real = join(base, "real");
		mkdirSync(real);
		writeProfile(real, "a.md", VALID_FRONTMATTER);
		const linkDir = join(base, "linkdir");
		symlinkSync(real, linkDir);
		expect(() =>
			discoverAgentProfiles({ cwd: base, userDir: linkDir }),
		).toThrow(/unsafe/);
	});

	it("fails closed on duplicate names within a single scope", () => {
		const { dir } = makeUserDir();
		writeProfile(dir, "a.md", VALID_FRONTMATTER);
		writeProfile(
			dir,
			"b.md",
			`name: research-assistant
description: A duplicate
tools: read
`,
		);
		expect(() => discoverAgentProfiles({ cwd: dir, userDir: dir })).toThrow(
			/Duplicate agent profile name "research-assistant" in user scope/,
		);
	});

	it("project scope is opt-in and trusted project overrides same-name user profile", () => {
		const base = mkdtempSync(join(tmpdir(), "profiles-proj-"));
		const userDir = join(base, "user");
		mkdirSync(userDir);
		writeProfile(
			userDir,
			"shared.md",
			`name: shared\ndescription: User version\ntools: read\n`,
		);

		const projectRoot = join(base, "proj");
		const agentsDir = join(projectRoot, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeProfile(
			agentsDir,
			"shared.md",
			`name: shared\ndescription: Project version\ntools: bash\n`,
		);
		writeProfile(
			agentsDir,
			"project-only.md",
			`name: project-only\ndescription: Only in project\ntools: edit\n`,
		);
		const cwd = join(projectRoot, "nested", "deeper");
		mkdirSync(cwd, { recursive: true });

		// allowProject=false (default) => project scope absent.
		const without = discoverAgentProfiles({ cwd, userDir });
		expect(without.map((p) => p.name)).toEqual(["shared"]);
		expect(findProfile(without, "shared").description).toBe("User version");

		// allowProject=true => project overrides shared, and adds project-only.
		const withProject = discoverAgentProfiles({
			cwd,
			userDir,
			allowProject: true,
		});
		const names = withProject.map((p) => p.name);
		expect(names).toContain("project-only");
		const shared = findProfile(withProject, "shared");
		expect(shared.source).toBe("project");
		expect(shared.description).toBe("Project version");
		expect(shared.tools).toEqual(["bash"]);
	});

	it("regression: invalid project profile overrides user — discovery fails visibly", () => {
		const base = mkdtempSync(join(tmpdir(), "profiles-projbad-"));
		const userDir = join(base, "user");
		mkdirSync(userDir);
		writeProfile(
			userDir,
			"shared.md",
			`name: shared\ndescription: User version\ntools: read\n`,
		);

		const projectRoot = join(base, "proj");
		const agentsDir = join(projectRoot, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeProfile(
			agentsDir,
			"shared.md",
			`name: shared\ndescription: Project version\ntools: read.*\n`,
		);
		const cwd = join(projectRoot, "nested");
		mkdirSync(cwd, { recursive: true });

		expect(() =>
			discoverAgentProfiles({ cwd, userDir, allowProject: true }),
		).toThrow(/tools/);
	});

	it("errors on an unsafe nearest project .pi/agents instead of scanning upward", () => {
		const base = mkdtempSync(join(tmpdir(), "profiles-projunsafe-"));
		const userDir = join(base, "user");
		mkdirSync(userDir);
		writeProfile(userDir, "a.md", VALID_FRONTMATTER);

		const realAgents = join(base, "real-agents");
		mkdirSync(realAgents, { recursive: true });
		writeProfile(realAgents, "b.md", VALID_FRONTMATTER);

		// A symlinked .pi/agents closer to cwd must error, not fall back upward.
		const projectRoot = join(base, "proj");
		mkdirSync(join(projectRoot, ".pi"), { recursive: true });
		symlinkSync(realAgents, join(projectRoot, ".pi", "agents"));
		const cwd = join(projectRoot, "nested");
		mkdirSync(cwd, { recursive: true });

		expect(() =>
			discoverAgentProfiles({ cwd, userDir, allowProject: true }),
		).toThrow(/Unsafe project agent scope/);
	});

	it("finds no project scope when no ancestor has .pi/agents", () => {
		const root = mkdtempSync(join(tmpdir(), "profiles-noproj-"));
		const userDir = join(root, "user");
		mkdirSync(userDir);
		writeProfile(userDir, "a.md", VALID_FRONTMATTER);
		const profiles = discoverAgentProfiles({
			cwd: root,
			userDir,
			allowProject: true,
		});
		expect(profiles.map((p) => p.source)).toEqual(["user"]);
	});

	it("loadAgentProfile returns the effective profile and fails visibly for unknown names", () => {
		const { dir } = makeUserDir();
		writeProfile(dir, "a.md", VALID_FRONTMATTER);
		const loaded = loadAgentProfile("research-assistant", {
			cwd: dir,
			userDir: dir,
		});
		expect(loaded.name).toBe("research-assistant");
		expect(() => loadAgentProfile("nope", { cwd: dir, userDir: dir })).toThrow(
			/Unknown or malformed agent profile "nope"/,
		);
		expect(() =>
			loadAgentProfile("../bad", { cwd: dir, userDir: dir }),
		).toThrow(/Unknown or malformed/);
		expect(() =>
			loadAgentProfile("x".repeat(65), { cwd: dir, userDir: dir }),
		).toThrow(/Unknown or malformed/);
	});
});
