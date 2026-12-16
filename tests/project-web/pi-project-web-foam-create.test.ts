import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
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
		const title = 'Review: "yes" #1 ![[example]]';
		const text = `# ${title}\n\nfinding`;
		const sources = ["repo@abc: docs/#one", 'a "quoted" source'];
		const note = await createFoamNote(repo, "Q", text, undefined, sources);
		const stored = await readFile(join(repo, note.path), "utf8");
		const { frontmatter, body } = parseFrontmatter(stored);
		expect(frontmatter).toEqual({
			title,
			author: "Q",
			created: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
			sources,
		});
		expect(body).toBe(`${text}\n\nProject Web author: Q`);
		expect(stored.split("![[example]]")).toHaveLength(2);
		await expect(
			createFoamNote(repo, "Q", "---\nauthor: Fake\n---\nbody"),
		).rejects.toThrow("frontmatter");
		await expect(
			createFoamNote(repo, "Q", "body", undefined, ["bad\nsource"]),
		).rejects.toThrow("sources");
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
