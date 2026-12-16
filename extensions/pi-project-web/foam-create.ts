import { randomUUID } from "node:crypto";
import { link, lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import { spawnRuntimeChildProcess } from "../../lib/runtime-child-process.js";

/** Publish a new path only. A failure after publication leaves the note for inspection. */
export async function createFoamNote(
	cwd: string,
	author: string,
	text: string,
	signal?: AbortSignal,
) {
	const gitDir = join(cwd, ".git");
	if (!(await lstat(gitDir)).isDirectory())
		throw Error("Project Web needs its own Git vault");
	signal?.throwIfAborted();
	const stage = await mkdtemp(join(gitDir, "project-web-"));
	const path = `note-${randomUUID()}.md`;
	try {
		const temp = join(stage, "note.md");
		await writeFileAtomic(temp, `${text}\n\nProject Web author: ${author}\n`, {
			mode: 0o600,
		});
		signal?.throwIfAborted();
		await link(temp, join(cwd, path));
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
	const git = async (args: string[]) => {
		const timeout = AbortSignal.timeout(15_000);
		const result = await spawnRuntimeChildProcess({
			command: "/usr/bin/git",
			cwd,
			label: "Project Web Git",
			args: [
				`--git-dir=${gitDir}`,
				`--work-tree=${cwd}`,
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			env: {
				GIT_INDEX_FILE: join(gitDir, "index"),
				GIT_AUTHOR_NAME: author,
				GIT_AUTHOR_EMAIL: "agent@project-web.invalid",
				GIT_COMMITTER_NAME: author,
				GIT_COMMITTER_EMAIL: "agent@project-web.invalid",
			},
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!result.ok)
			throw Error(
				`Note ${path} exists but its commit was not confirmed. Inspect the vault before retrying.`,
			);
		return result.stdout;
	};
	await git(["add", "--intent-to-add", "--", path]);
	await git(["commit", "--quiet", "--only", "-m", `Add ${path}`, "--", path]);
	return { path, author };
}
