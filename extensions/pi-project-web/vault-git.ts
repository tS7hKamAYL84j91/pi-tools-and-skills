import { lstat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

export async function findVaultGit(cwd: string) {
	if (cwd.split(sep).includes(".git") || !(await lstat(cwd)).isDirectory())
		throw Error("Expected a Git working-tree directory");
	for (let root = cwd; ; root = dirname(root)) {
		const gitDir = join(root, ".git");
		const entry = await lstat(gitDir).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (entry) {
			// Never fall through a gitfile or symlink into a different parent repository.
			if (!entry.isDirectory()) throw Error("Expected a real .git directory");
			return {
				root,
				gitDir,
				args: [`--git-dir=${gitDir}`, `--work-tree=${root}`],
				env: { GIT_COMMON_DIR: gitDir, GIT_INDEX_FILE: join(gitDir, "index") },
			};
		}
		if (root === dirname(root)) throw Error("Expected a Git working-tree directory");
	}
}
