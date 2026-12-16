import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	symlink,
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
	repo = await mkdtemp(join(tmpdir(), "project-web-manage-"));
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
