import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFoamNote } from "../../extensions/pi-project-web/foam-create.js";
import projectWeb from "../../extensions/pi-project-web/index.js";
import {
	PANOPTICON_PARENT_ID_ENV,
	PANOPTICON_SPAWN_NAME_ENV,
} from "../../lib/agent-registry.js";
import * as runtime from "../../lib/runtime-child-process.js";

vi.mock("../../lib/agent-identity.js", () => ({
	findCurrentAgentIdentity: () => ({ name: "Lead" }),
}));
let repo: string;
const git = (...args: string[]) =>
	execFileSync("/usr/bin/git", ["-C", repo, ...args], {
		encoding: "utf8",
	}).trim();
beforeEach(async () => {
	repo = await mkdtemp(join(tmpdir(), "project web manage-"));
	git("init", "-q", "--template=");
	await mkdir(join(repo, ".pi"));
	await writeFile(
		join(repo, ".pi/settings.json"),
		JSON.stringify({ projectWeb: { vault: repo } }),
	);
	vi.stubEnv("PROJECT_WEB_ENABLED", "1");
	vi.stubEnv("PROJECT_WEB_FOAM_BIN", "/unused");
	vi.stubEnv("PROJECT_WEB_FOAM_WRITE", "1");
	for (const key of [
		PANOPTICON_PARENT_ID_ENV,
		PANOPTICON_SPAWN_NAME_ENV,
		"PROJECT_WEB_FOAM_MANAGE",
		"PROJECT_WEB_FOAM_RECALL",
		"PROJECT_WEB_FOAM_CAPTURE",
	])
		vi.stubEnv(key, undefined);
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(repo, { force: true, recursive: true });
});
function setup() {
	const registerTool = vi.fn(),
		on = vi.fn();
	projectWeb({ registerTool, on } as unknown as ExtensionAPI);
	const tool = registerTool.mock.calls[0]?.[0];
	const ctx = {
		cwd: repo,
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionFile: () => "fixture",
			getSessionId: () => "fixture",
		},
		hasUI: true,
		ui: { confirm: vi.fn(), editor: vi.fn(), notify: vi.fn() },
		getContextUsage: () => ({ tokens: 1, contextWindow: 100000 }),
		model: { maxTokens: 1000 },
	};
	const call = async (request: object) =>
		(await tool.execute("test", { request }, undefined, undefined, ctx))
			.details;
	const hook = (name: string) =>
		on.mock.calls.find(([event]) => event === name)?.[1];
	return { ctx, call, hook, tool };
}
it("locates a vault with spaces and reports only a regular root AGENTS.md", async () => {
	const { call, ctx, hook } = setup();
	expect(await call({ action: "locate" })).toEqual({ root: repo });
	await writeFile(join(repo, "guide.md"), "fixture guide content");
	await symlink("guide.md", join(repo, "AGENTS.md"));
	expect(await call({ action: "locate" })).toEqual({ root: repo });
	await rm(join(repo, "AGENTS.md"));
	await writeFile(join(repo, "AGENTS.md"), "not injected");
	expect(await call({ action: "locate" })).toEqual({ root: repo, agentsMd: "AGENTS.md" });
	expect(hook("context")({ messages: [] }, ctx)).toBeUndefined();
});
it("fails closed for missing, invalid or untrusted workspace configuration", async () => {
	vi.stubEnv("PI_CODING_AGENT_DIR", join(repo, "missing-user-settings"));
	const { call, ctx } = setup();
	ctx.isProjectTrusted = () => false;
	await expect(call({ action: "locate" })).rejects.toThrow("Project Web unavailable");
	ctx.isProjectTrusted = () => true;
	for (const vault of [undefined, "relative", join(repo, ".git"), join(repo, "missing")]) {
		await writeFile(join(repo, ".pi/settings.json"), JSON.stringify({ projectWeb: { vault } }));
		await expect(call({ action: "locate" })).rejects.toThrow("Project Web unavailable");
	}
	const nested = join(repo, "nested checkout");
	await mkdir(nested);
	await writeFile(join(nested, ".git"), "gitdir: ../.git");
	await writeFile(join(repo, ".pi/settings.json"), JSON.stringify({ projectWeb: { vault: nested } }));
	await expect(call({ action: "locate" })).rejects.toThrow("Project Web unavailable");
});
it("does not redirect operations from an untrusted workspace override to the user vault", async () => {
	const agentDir = join(repo, "user settings");
	const userVault = join(repo, "user vault");
	await mkdir(agentDir);
	await mkdir(userVault);
	execFileSync("/usr/bin/git", ["-C", userVault, "init", "-q", "--template="]);
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ projectWeb: { vault: userVault } }));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const { call, ctx } = setup();
	ctx.isProjectTrusted = () => false;
	await expect(call({ action: "locate" })).rejects.toThrow("Project Web unavailable");
	await expect(call({ action: "create", text: "must not write" })).rejects.toThrow("requires project trust");
	expect(await readdir(userVault)).toEqual([".git"]);
	const local = join(repo, ".pi/settings.json");
	await rm(local);
	await symlink("missing.json", local);
	await expect(call({ action: "create", text: "must not follow link" })).rejects.toThrow("requires project trust");
	await rm(local);
	expect(await call({ action: "locate" })).toEqual({ root: userVault });
});
it("scopes a configured knowledge vault to its subdirectory in the parent repo", async () => {
	const vault = join(repo, "notes space", "knowledge");
	await mkdir(vault, { recursive: true });
	await writeFile(
		join(repo, ".pi/settings.json"),
		JSON.stringify({ projectWeb: { vault } }),
	);
	await writeFile(join(vault, "home.md"), "# Shared\n![[child]]");
	await writeFile(join(vault, "child.md"), "shared vault evidence");
	await writeFile(join(repo, "child.md"), "shared parent evidence");
	await writeFile(join(repo, "outside.md"), "shared outside evidence");
	git("add", "--", "notes space", "child.md", "outside.md");
	git(
		"-c", "user.name=Fixture",
		"-c", "user.email=fixture@local.invalid",
		"-c", "commit.gpgsign=false",
		"-c", "core.hooksPath=/dev/null",
		"commit", "-qm", "fixture",
	);
	const head = git("rev-parse", "HEAD");
	await writeFile(join(repo, "outside.md"), "shared staged parent edit");
	git("add", "--", "outside.md");
	await writeFile(join(repo, "outside.md"), "shared unstaged parent edit");

	vi.stubEnv("PROJECT_WEB_FOAM_MANAGE", "1");
	const { call, ctx, hook, tool } = setup();
	expect(await call({ action: "locate" })).toEqual({ root: vault });
	const search = await tool.execute(
		"id",
		{ request: { action: "search", scope: "content", query: "shared" } },
		undefined,
		undefined,
		ctx,
	);
	expect(JSON.parse(search.content[0].text)).toEqual([
		{ path: "child.md" },
		{ path: "home.md" },
	]);
	await call({ action: "activate", path: "home.md" });
	const context = hook("context")({ messages: [] }, ctx).messages[0].content;
	const snapshot = JSON.parse(context.split("\n")[1]);
	expect(snapshot.markdown).toBe("# Shared\nshared vault evidence");
	expect(snapshot.sources).toMatchObject([
		{ path: "home.md", status: "committed", gitRevision: head },
		{ path: "child.md", status: "committed", gitRevision: head },
	]);
	await writeFile(join(vault, "home.md"), "![[outside]]");
	await expect(call({ action: "activate", path: "home.md" })).rejects.toThrow(
		"Unresolved embed",
	);

	const parentStaged = git("diff", "--cached", "--binary");
	const ignore = join(vault, ".gitignore");
	await writeFile(ignore, "note-*.md\n");
	await expect(call({ action: "create", text: "ignored" })).rejects.toThrow("Git ignores");
	expect((await readdir(vault)).sort()).toEqual([".gitignore", "child.md", "home.md"]);
	expect(git("rev-parse", "HEAD")).toBe(head);
	await rm(ignore);
	const { path } = await call({ action: "create", text: "original" });
	const repoPath = `notes space/knowledge/${path}`;
	const onlyNoteCommitted = () =>
		expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")).toBe(
			repoPath,
		);
	onlyNoteCommitted();
	expect(git("diff", "--cached", "--binary")).toBe(parentStaged);
	await writeFile(join(repo, path), "same basename outside vault");
	git("add", "--", path);
	const staged = git("diff", "--cached", "--binary");
	const { revision } = await call({ action: "inspect", path });
	const edit = await call({ action: "edit", path, revision, text: "updated" });
	onlyNoteCommitted();
	expect(git("show", `HEAD:${repoPath}`)).toContain("updated");
	expect(await readFile(join(vault, edit.recovery), "utf8")).toContain("original");
	const updated = await call({ action: "inspect", path });
	await call({ action: "delete", path, revision: updated.revision });
	onlyNoteCommitted();
	expect(git("ls-tree", "HEAD", "--", repoPath)).toBe("");
	expect(await readdir(vault)).not.toContain(path);
	expect(await readFile(join(repo, path), "utf8")).toBe("same basename outside vault");
	expect(git("diff", "--cached", "--binary")).toBe(staged);
	expect(await readFile(join(repo, "outside.md"), "utf8")).toBe("shared unstaged parent edit");
});
it("creates the first commit without including other staged paths", async () => {
	await writeFile(join(repo, "operator.md"), "already staged");
	git("add", "--", "operator.md");
	const { call } = setup();
	const { path } = await call({ action: "create", text: "first note" });
	expect(git("ls-tree", "--name-only", "HEAD")).toBe(path);
	expect(git("diff", "--cached", "--name-only")).toBe("operator.md");
});
it("keeps an unrelated same-size, same-mtime edit visible to Git", async () => {
	const vault = join(repo, "knowledge");
	await mkdir(vault);
	git("config", "core.trustctime", "false");
	const sibling = join(repo, "outside.md");
	const mtime = Math.floor(Date.now() / 1000) - 10;
	await writeFile(sibling, "staged\n");
	await utimes(sibling, mtime, mtime);
	git("add", "--", "outside.md");
	await writeFile(sibling, "change\n");
	await utimes(sibling, mtime, mtime);
	await utimes(join(repo, ".git/index"), mtime, mtime);
	const status = () => git("--no-optional-locks", "status", "--porcelain", "--", "outside.md");
	expect(status()).toBe("AM outside.md");
	await createFoamNote(vault, "Lead", "new note");
	expect(status()).toBe("AM outside.md");
});
it("does not expand existing write permissions or capture/recall by default", async () => {
	const { call, hook, tool } = setup();
	expect(JSON.stringify(tool.parameters)).not.toContain('"delete"');
	expect(hook("agent_end")).toBeUndefined();
	expect(hook("session_start")).toBeUndefined();
	await expect(call({ action: "delete", path: "x" })).rejects.toThrow(
		"not enabled",
	);
});
it("requires a current own-note revision, preserves staging, and leaves deleted text recoverable", async () => {
	vi.stubEnv("PROJECT_WEB_FOAM_MANAGE", "1");
	const { call } = setup();
	const { path } = await call({
		action: "create",
		text: "one",
		sources: ["work@abc"],
	});
	const before = git("show", `HEAD:${path}`);
	expect(before).toContain('sources: ["work@abc"]');
	const other = await createFoamNote(repo, "Other", "theirs");
	await expect(call({ action: "inspect", path: other.path })).rejects.toThrow(
		"Not your note",
	);
	await expect(call({ action: "inspect", path: "../x.md" })).rejects.toThrow(
		"agent-created",
	);
	await writeFile(join(repo, "operator.md"), "staged");
	git("add", "operator.md");
	const { revision } = await call({ action: "inspect", path });
	await call({ action: "edit", path, revision, text: "two" });
	await expect(call({ action: "delete", path, revision })).rejects.toThrow(
		"Stale",
	);
	const updated = await call({ action: "inspect", path });
	expect(updated.text).toBe("two");
	expect(git("show", `HEAD:${path}`)).toBe(
		before
			.replace('title: "one"', 'title: "two"')
			.replace("\none\n", "\ntwo\n"),
	);
	const original = await readFile(join(repo, path));
	await writeFile(join(repo, path), "human edit");
	await expect(
		call({ action: "delete", path, revision: updated.revision }),
	).rejects.toThrow("local changes");
	git("add", path);
	await writeFile(join(repo, path), original);
	await expect(
		call({ action: "delete", path, revision: updated.revision }),
	).rejects.toThrow("local changes");
	git("restore", "--staged", "--", path);
	const deleted = await call({
		action: "delete",
		path,
		revision: updated.revision,
	});
	expect(git("show", `${deleted.previousRevision}:${path}`)).toContain("two");
	expect(await readdir(repo)).not.toContain(path);
	expect(git("diff", "--cached", "--name-only")).toBe("operator.md");
});
it.each([
	"edit",
	"delete",
])("commits only intended bytes on a racing %s and preserves both editor saves", async (action) => {
	vi.stubEnv("PROJECT_WEB_FOAM_MANAGE", "1");
	const { call } = setup();
	const { path } = await call({ action: "create", text: "first" });
	const { revision } = await call({ action: "inspect", path });
	const file = join(repo, path);
	const editor = await open(file, "a");
	const spawn = runtime.spawnRuntimeChildProcess;
	const spy = vi
		.spyOn(runtime, "spawnRuntimeChildProcess")
		.mockImplementation(async (request) => {
			if (request.args.includes("update-ref")) {
				await editor.write("late save");
				await writeFile(file, "other editor");
			}
			return spawn(request);
		});
	try {
		const result = await call({
			action,
			path,
			revision,
			...(action === "edit" ? { text: "second" } : {}),
		});
		expect(await readFile(join(repo, result.recovery), "utf8")).toContain(
			"late save",
		);
		expect(await readFile(file, "utf8")).toBe("other editor");
		if (action === "delete")
			expect(git("ls-tree", "HEAD", "--", path)).toBe("");
		else
			expect(git("show", `HEAD:${path}`)).toMatch(
				/^---\ntitle: "second"\n[\s\S]*\n---\nsecond\n\nProject Web author: Lead$/,
			);
	} finally {
		spy.mockRestore();
		await editor.close();
	}
});
it("searches literal body text in untracked Markdown without following symlinks or hidden paths", async () => {
	const { tool, ctx } = setup();
	await writeFile(join(repo, "a.md"), "Body --[a.*]");
	await writeFile(join(repo, ".pi/private.md"), "--[a.*]");
	await symlink(join(repo, "a.md"), join(repo, "alias.md"));
	const result = await tool.execute(
		"id",
		{ request: { action: "search", scope: "content", query: "--[A.*]" } },
		undefined,
		undefined,
		ctx,
	);
	expect(JSON.parse(result.content[0].text)).toEqual([{ path: "a.md" }]);
});
it("recalls one replaceable snapshot, cleared explicitly, and captures only reviewed text", async () => {
	vi.stubEnv("PROJECT_WEB_FOAM_RECALL", "home.md");
	vi.stubEnv("PROJECT_WEB_FOAM_CAPTURE", "1");
	await writeFile(join(repo, "home.md"), "![[child#^id]]");
	await writeFile(join(repo, "child.md"), "chosen ^id\n\nother");
	const { ctx, hook, call } = setup();
	await hook("session_start")({}, ctx);
	const active = () => hook("context")({ messages: [] }, ctx);
	expect(active().messages[0].content).toContain("chosen");
	expect(active().messages[0].content).not.toContain("other");
	await expect(
		call({ action: "activate", path: "absent.md" }),
	).rejects.toThrow();
	expect(active().messages).toHaveLength(1);
	await call({ action: "activate", path: null });
	expect(active()).toBeUndefined();
	const capture = () =>
		hook("agent_end")(
			{
				messages: [
					{
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: "draft" }],
					},
				],
			},
			ctx,
		);
	ctx.ui.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	ctx.ui.editor.mockResolvedValue("approved");
	await capture();
	expect(
		(await readdir(repo)).filter((p) => p.startsWith("note-")),
	).toHaveLength(0);
	ctx.ui.confirm.mockResolvedValue(true);
	await capture();
	expect(git("show", "--format=", "HEAD")).toContain('title: "approved"');
	expect(git("show", "--format=", "HEAD")).toContain("sources: []");
	expect(git("show", "--format=", "HEAD")).not.toContain("draft");
});
