import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { activationSnapshot } from "../../extensions/pi-project-web/activation.js";

async function makeRepo(files: Record<string, string>) {
	const repo = await mkdtemp(join(tmpdir(), "project-web-embeds-"));
	onTestFinished(() => rm(repo, { recursive: true, force: true }));
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", ["-C", repo, ...args], {
			encoding: "utf8",
		}).trim();
	git("init", "-q", "--template=");
	for (const [p, content] of Object.entries(files)) {
		await mkdir(join(repo, p, ".."), { recursive: true });
		await writeFile(join(repo, p), content);
		git("add", "--", p);
	}
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@local.invalid",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"notes",
	);
	return repo;
}

it("keeps plain single-source behavior and returns sourceCount 1", async () => {
	const repo = await makeRepo({ "a.md": "Hello world\n" });
	const snap = await activationSnapshot(repo, "a.md");
	expect(snap.markdown).toBe("Hello world\n");
	expect(snap.sourceCount).toBe(1);
	expect(snap.snapshotId).toBe(snap.provenance.sha256);
	expect(snap.provenance.status).toBe("committed");
	expect(snap.provenance.gitRevision).toBeTruthy();
});

it("expands a full-note embed and reports each source provenance", async () => {
	const repo = await makeRepo({
		"child.md": "Child body\n",
		"root.md": "# Root\n\n![[child]]\n",
	});
	const snap = await activationSnapshot(repo, "root.md");
	expect(snap.markdown).toBe("# Root\n\nChild body\n\n");
	expect(snap.sourceCount).toBe(2);
	expect(snap.snapshotId).toBe(
		createHash("sha256").update(snap.markdown).digest("hex"),
	);
	expect(snap.provenance.path).toBe("root.md");
	expect(snap.sources?.[1]).toMatchObject({
		path: "child.md",
		status: "committed",
		gitRevision: snap.provenance.gitRevision,
	});
});

it("expands a block embed to only the referenced block", async () => {
	const repo = await makeRepo({
		"child.md": "Line one.\nLine two ^b1\nLine three.\n",
		"root.md": "![[child#^b1]]\n",
	});
	const snap = await activationSnapshot(repo, "root.md");
	expect(snap.markdown).toBe("Line one.\nLine two\nLine three.\n");
	expect(snap.sourceCount).toBe(2);
});

it("expands duplicate embeds but counts distinct sources", async () => {
	const repo = await makeRepo({
		"child.md": "x\n",
		"root.md": "![[child]]\n![[child]]\n",
	});
	const snap = await activationSnapshot(repo, "root.md");
	expect(snap.markdown).toBe("x\n\nx\n\n");
	expect(snap.sourceCount).toBe(2);
});

it("rejects an unresolved embed", async () => {
	const repo = await makeRepo({ "root.md": "![[nope]]\n" });
	await expect(activationSnapshot(repo, "root.md")).rejects.toThrow(
		"Unresolved embed",
	);
});

it.each([
	"other ^id2",
	"text ^id `trailing code`",
	"text \\^id",
	"one ^id\n\ntwo ^id",
])("rejects partial or repeated block IDs: %s", async (body) => {
	const repo = await makeRepo({
		"root.md": "![[child#^id]]",
		"child.md": body,
	});
	await expect(activationSnapshot(repo, "root.md")).rejects.toThrow(
		"Unresolved embed",
	);
});

it("rejects an unresolved block reference", async () => {
	const repo = await makeRepo({
		"child.md": "a\nb\n",
		"root.md": "![[child#^zzz]]\n",
	});
	await expect(activationSnapshot(repo, "root.md")).rejects.toThrow(
		"Unresolved embed",
	);
});

it("rejects an ambiguous basename embed", async () => {
	const repo = await makeRepo({
		"x/dup.md": "one\n",
		"y/dup.md": "two\n",
		"root.md": "![[dup]]\n",
	});
	await expect(activationSnapshot(repo, "root.md")).rejects.toThrow(
		"Ambiguous embed",
	);
});

it("keeps code examples literal, ignores fenced block markers and attributes selected blocks", async () => {
	const literal = [
		"`![[missing]]`",
		"~~~md",
		"![[missing]]",
		"~~~",
		"```",
		"    ```",
		"![[missing]]",
		"```",
		"`a ``` b `` ![[missing]]`",
		"\\``![[missing]]`",
		"\\![[missing]]",
		"",
	].join("\n");
	const repo = await makeRepo({
		"root.md": `${literal}![[child#^id]]`,
		"child.md": "~~~\nexample ^id\n~~~\n\nchosen ^id",
	});
	const result = await activationSnapshot(repo, "root.md");
	expect(result.markdown).toBe(`${literal}chosen`);
	expect(result.references).toEqual([{ path: "child.md", block: "^id" }]);
});

it("does not let an inline triple-backtick span hide later evidence", async () => {
	const repo = await makeRepo({
		"root.md": "```literal```\n\n![[child]]",
		"child.md": "selected",
	});
	const result = await activationSnapshot(repo, "root.md");
	expect(result.markdown).toBe("```literal```\n\nselected");
	expect(result.sourceCount).toBe(2);
});

it("rejects a cyclic embed", async () => {
	const repo = await makeRepo({
		"a.md": "![[b]]\n",
		"b.md": "![[a]]\n",
	});
	await expect(activationSnapshot(repo, "a.md")).rejects.toThrow(
		"Cyclic embed",
	);
});

it("rejects path escapes", async () => {
	const repo = await makeRepo({ "root.md": "![[../esc]]\n" });
	await expect(activationSnapshot(repo, "root.md")).rejects.toThrow(
		"Unresolved embed",
	);
});

it("rejects composed output exceeding the byte cap", async () => {
	const repo = await makeRepo({
		"child.md": "c".repeat(15_000),
		"root.md": `intro\n![[child]]${"x".repeat(1_200)}\n`,
	});
	await expect(activationSnapshot(repo, "root.md")).rejects.toThrow(
		"Composed evidence exceeds",
	);
});
