import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createFoamNote } from "../../extensions/pi-project-web/foam-create.js";

it("commits only the new attributed note and leaves an unrelated staged file alone", async () => {
	const repo = await mkdtemp(join(tmpdir(), "project-web-write-"));
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", ["-C", repo, ...args], {
			encoding: "utf8",
		}).trim();
	try {
		await expect(
			createFoamNote(repo, "Q", "unsafe workspace"),
		).rejects.toThrow();
		git("init", "-q", "--template=");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@local.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-qm",
			"initial",
		);
		await writeFile(join(repo, "operator.md"), "in progress\n");
		git("add", "--", "operator.md");
		const note = await createFoamNote(repo, "Q", "finding");
		expect(await readFile(join(repo, note.path), "utf8")).toBe(
			"finding\n\nProject Web author: Q\n",
		);
		expect(git("log", "-1", "--format=%an")).toBe("Q");
		expect(git("show", "--pretty=", "--name-only", "HEAD")).toBe(note.path);
		expect(git("diff", "--cached", "--name-only")).toBe("operator.md");
		await expect(
			createFoamNote(repo, "Q", "cancelled", AbortSignal.abort()),
		).rejects.toThrow();
		expect(git("status", "--porcelain")).toBe("A  operator.md");
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});
