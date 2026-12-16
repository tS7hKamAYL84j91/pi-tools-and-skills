import { randomUUID } from "node:crypto";
import {
	copyFile,
	link,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	utimes,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import { spawnRuntimeChildProcess } from "../../lib/runtime-child-process.js";
import { findVaultGit } from "./vault-git.js";

function vaultGit(
	repo: Awaited<ReturnType<typeof findVaultGit>>,
	author: string,
	signal?: AbortSignal,
	index = repo.env.GIT_INDEX_FILE,
	workTree = repo.root,
) {
	return async (...args: string[]) => {
		const timeout = AbortSignal.timeout(15_000);
		const result = await spawnRuntimeChildProcess({
			command: "/usr/bin/git",
			cwd: workTree,
			label: "Project Web Git",
			args: [
				`--git-dir=${repo.gitDir}`,
				`--work-tree=${workTree}`,
				...(args[0] === "check-ignore" ? [] : ["--literal-pathspecs"]),
				"--no-optional-locks",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			env: {
				...repo.env,
				GIT_INDEX_FILE: index,
				GIT_AUTHOR_NAME: author,
				GIT_AUTHOR_EMAIL: "agent@project-web.invalid",
				GIT_COMMITTER_NAME: author,
				GIT_COMMITTER_EMAIL: "agent@project-web.invalid",
			},
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (args[0] === "check-ignore" && result.exitCode === 1) return "";
		if (!result.ok)
			throw Error("Git operation failed. Inspect the vault before retrying.");
		return result.stdout;
	};
}

type VaultGit = ReturnType<typeof vaultGit>;

async function withNoteIndex<T>(
	repo: Awaited<ReturnType<typeof findVaultGit>>,
	author: string,
	signal: AbortSignal | undefined,
	run: (
		stage: string,
		staged: VaultGit,
		treeGit: VaultGit,
		publish: () => Promise<void>,
	) => Promise<T>,
) {
	const index = repo.env.GIT_INDEX_FILE;
	const locked = `${index}.lock`;
	const lock = await open(locked, "wx", 0o600);
	try {
		await lock.close();
		if (
			(await readdir(repo.gitDir)).some((name) =>
				[
					"MERGE_HEAD",
					"CHERRY_PICK_HEAD",
					"REVERT_HEAD",
					"rebase-merge",
					"rebase-apply",
					"sequencer",
				].includes(name),
			)
		)
			throw Error("Finish the Git operation before managing notes");
		const stage = await mkdtemp(join(repo.gitDir, "project-web-"));
		const copy = join(stage, "index");
		const isolated = join(stage, "worktree");
		// Updating an index can read other index entries from its working tree.
		const staged = vaultGit(repo, author, signal, copy, isolated);
		const treeGit = vaultGit(
			repo,
			author,
			signal,
			join(stage, "tree"),
			isolated,
		);
		try {
			await mkdir(isolated);
			const existing = await stat(index).catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
				},
			);
			if (existing) await copyFile(index, copy);
			else await staged("read-tree", "--empty");
			if (await staged("ls-files", "-u"))
				throw Error("Resolve Git conflicts first");
			return await run(stage, staged, treeGit, async () => {
				if (existing) {
					// A newer index mtime can hide same-timestamp edits we did not recheck.
					const mtime = Math.floor(existing.mtimeMs / 1000);
					await utimes(copy, existing.atime, mtime);
				}
				await rename(copy, index);
			});
		} finally {
			for (const name of ["index", "tree", "next"])
				await rm(join(stage, name), { force: true });
			await rm(isolated, { recursive: true, force: true });
			await rmdir(stage).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOTEMPTY") throw error; // A preserved editor inode remains.
			});
		}
	} finally {
		await rm(locked, { force: true });
	}
}

async function noteCommit(
	git: VaultGit,
	staged: VaultGit,
	treeGit: VaultGit,
	head: string,
	update: string[],
	message: string,
) {
	// Build from HEAD, not the working tree or the user's staged changes.
	await treeGit("read-tree", head || "--empty");
	await treeGit(...update);
	await staged(...update);
	const tree = (await treeGit("write-tree")).trim();
	return (
		await git("commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message)
	).trim();
}

const byline = (author: string) => `\n\nProject Web author: ${author}\n`;

// JSON strings and arrays are YAML flow values. Keep wiki embeds in the body only.
function yamlValue(value: string | string[]) {
	return JSON.stringify(value).replaceAll("![[", "!\\u005b[");
}

function titleLine(text: string) {
	const first = text.trimStart().split(/\r?\n/, 1)[0] ?? "";
	const title = first.replace(/^#{1,6}\s+/, "").trim();
	return (
		"title: " +
		yamlValue(Array.from(title).slice(0, 160).join("") || "Untitled")
	);
}

function checkBody(text: string) {
	if (/^---[ \t]*(?:\r?\n|$)/.test(text.trimStart()))
		throw Error("Supply Markdown body only, without YAML frontmatter");
}

/** Publish without overwriting. Never include other staged paths in a commit. */
export async function createFoamNote(
	cwd: string,
	author: string,
	text: string,
	signal?: AbortSignal,
	sources: string[] = [],
) {
	checkBody(text);
	if (
		sources.length > 32 ||
		sources.some((s) => !s.trim() || s.length > 512 || /[\r\n]/.test(s))
	)
		throw Error(
			"Expected up to 32 nonempty single-line sources of at most 512 characters",
		);
	const header = [
		"---",
		titleLine(text),
		`author: ${yamlValue(author)}`,
		`created: ${yamlValue(new Date().toISOString())}`,
		`sources: ${yamlValue(sources)}`,
		"---",
		"",
	].join("\n");
	const repo = await findVaultGit(cwd);
	signal?.throwIfAborted();
	const path = `note-${randomUUID()}.md`;
	const file = join(cwd, path);
	const repoPath = relative(repo.root, file);
	const git = vaultGit(repo, author, signal);
	return withNoteIndex(
		repo,
		author,
		signal,
		async (stage, staged, treeGit, publish) => {
			if (await git("check-ignore", "--", `./${repoPath}`))
				throw Error("Git ignores the note path");
			const head = (await git("rev-parse", "--revs-only", "HEAD")).trim();
			const next = join(stage, "next");
			await writeFileAtomic(next, header + text + byline(author), {
				mode: 0o600,
			});
			const blob = (
				await git("hash-object", "-w", "--no-filters", "--", next)
			).trim();
			const commit = await noteCommit(
				git,
				staged,
				treeGit,
				head,
				["update-index", "--add", "--cacheinfo", "100644", blob, repoPath],
				`Add ${path}`,
			);
			signal?.throwIfAborted();
			await link(next, file);
			try {
				await git("update-ref", "HEAD", commit, head);
				await publish();
			} catch {
				throw Error(
					`Note ${path} exists but its commit was not confirmed. Inspect the vault before retrying.`,
				);
			}
			return { path, author };
		},
	);
}

type Change =
	| { action: "inspect"; path: string }
	| { action: "edit"; path: string; revision: string; text: string }
	| { action: "delete"; path: string; revision: string };

export async function changeFoamNote(
	cwd: string,
	author: string,
	request: Change,
	signal?: AbortSignal,
) {
	const { path } = request;
	if (!/^note-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.md$/.test(path))
		throw Error("Expected an agent-created note path");
	const file = join(cwd, path);
	const repo = await findVaultGit(cwd);
	const repoPath = relative(repo.root, file);
	const git = vaultGit(repo, author, signal);
	const info = await lstat(file);
	if (!info.isFile() || info.nlink !== 1 || info.size > 100_000)
		throw Error("Expected a regular agent note");
	const head = (await git("rev-parse", "--verify", "HEAD")).trim();
	const history = await git(
		"log",
		"-1",
		"--format=%H%n%an%n%ae",
		head,
		"--",
		repoPath,
	);
	const [revision, name, email] = history.trimEnd().split("\n");
	if (!revision || name !== author || email !== "agent@project-web.invalid")
		throw Error("Not your note");
	const stored = await git("cat-file", "blob", `${revision}:${repoPath}`);
	if (!stored.endsWith(byline(author)))
		throw Error("Missing matching author byline");
	if (
		(await git("status", "--porcelain", "--", repoPath)) ||
		!(await readFile(file)).equals(Buffer.from(stored))
	)
		throw Error("Note has local changes");
	const note = stored.slice(0, -byline(author).length);
	const header = note.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)?.[0] ?? "";
	const text = note.slice(header.length);
	if (request.action === "inspect") return { path, author, revision, text };
	if (request.revision !== revision)
		throw Error("Stale note revision; inspect again");
	if (request.action === "edit" && request.text === text)
		throw Error("No change");
	return withNoteIndex(
		repo,
		author,
		signal,
		async (stage, staged, treeGit, publish) => {
			await staged("diff", "--cached", "--quiet", head, "--", repoPath);
			const next = join(stage, "next");
			const prior = join(stage, "prior");
			let update: string[];
			if (request.action === "edit") {
				checkBody(request.text);
				// Preserve creation provenance and any manually added YAML. Legacy notes stay headerless.
				const updated = header.replace(/^title: .*$/m, (line) =>
					line === titleLine(text) ? titleLine(request.text) : line,
				);
				await writeFileAtomic(next, updated + request.text + byline(author), {
					mode: 0o600,
				});
				const blob = (
					await git("hash-object", "-w", "--no-filters", "--", next)
				).trim();
				// --cacheinfo takes a repository-root-relative path, unlike normal pathspecs.
				update = [
					"update-index",
					"--add",
					"--cacheinfo",
					"100644",
					blob,
					repoPath,
				];
			} else update = ["update-index", "--force-remove", "--", repoPath];
			const commit = await noteCommit(
				git,
				staged,
				treeGit,
				head,
				update,
				`${request.action} ${path}`,
			);
			signal?.throwIfAborted();
			// Keep this inode even on success: an editor may still hold it open.
			await rename(file, prior);
			try {
				if (
					!(await lstat(prior)).isFile() ||
					!(await readFile(prior)).equals(Buffer.from(stored))
				)
					throw Error("Concurrent edit");
				if (request.action === "edit") await link(next, file);
				await git("update-ref", "HEAD", commit, head);
				await publish();
			} catch {
				throw Error(
					`Unconfirmed ${request.action} of ${path}. Inspect the vault and preserved ${prior} before retrying.`,
				);
			}
			return {
				path,
				author,
				action: request.action,
				previousRevision: revision,
				commit,
				recovery: relative(cwd, prior),
			};
		},
	);
}
