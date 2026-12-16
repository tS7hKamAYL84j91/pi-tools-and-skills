import { randomUUID } from "node:crypto";
import {
	copyFile,
	link,
	lstat,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
} from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import { spawnRuntimeChildProcess } from "../../lib/runtime-child-process.js";

function vaultGit(
	cwd: string,
	author: string,
	signal?: AbortSignal,
	index = join(cwd, ".git", "index"),
) {
	const gitDir = join(cwd, ".git");
	return async (...args: string[]) => {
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
				GIT_INDEX_FILE: index,
				GIT_AUTHOR_NAME: author,
				GIT_AUTHOR_EMAIL: "agent@project-web.invalid",
				GIT_COMMITTER_NAME: author,
				GIT_COMMITTER_EMAIL: "agent@project-web.invalid",
			},
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!result.ok)
			throw Error("Git operation failed. Inspect the vault before retrying.");
		return result.stdout;
	};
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
	const gitDir = join(cwd, ".git");
	if (!(await lstat(gitDir)).isDirectory())
		throw Error("Project Web needs its own Git vault");
	signal?.throwIfAborted();
	const stage = await mkdtemp(join(gitDir, "project-web-"));
	const path = `note-${randomUUID()}.md`;
	try {
		const temp = join(stage, "note.md");
		await writeFileAtomic(temp, header + text + byline(author), {
			mode: 0o600,
		});
		signal?.throwIfAborted();
		await link(temp, join(cwd, path));
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
	const git = vaultGit(cwd, author, signal);
	try {
		await git("add", "--intent-to-add", "--", path);
		await git("commit", "--quiet", "--only", "-m", `Add ${path}`, "--", path);
	} catch {
		throw Error(
			`Note ${path} exists but its commit was not confirmed. Inspect the vault before retrying.`,
		);
	}
	return { path, author };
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
	const git = vaultGit(cwd, author, signal);
	const gitDir = join(cwd, ".git");
	if (!(await lstat(gitDir)).isDirectory())
		throw Error("Project Web needs its own Git vault");
	const index = join(gitDir, "index");
	const locked = join(gitDir, "index.lock");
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
		path,
	);
	const [revision, name, email] = history.trimEnd().split("\n");
	if (!revision || name !== author || email !== "agent@project-web.invalid")
		throw Error("Not your note");
	const stored = await git("cat-file", "blob", `${revision}:${path}`);
	if (!stored.endsWith(byline(author)))
		throw Error("Missing matching author byline");
	if (
		(await git("status", "--porcelain", "--", path)) ||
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
	// Hold Git's normal index lock; keep unrelated staged entries in the index only.
	const lock = await open(locked, "wx", 0o600);
	let published = false;
	try {
		await lock.close();
		if (
			(await readdir(gitDir)).some((name) =>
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
		await copyFile(index, locked);
		const staged = vaultGit(cwd, author, signal, locked);
		await staged("diff", "--cached", "--quiet", head, "--", path);
		if (await staged("ls-files", "-u"))
			throw Error("Resolve Git conflicts first");
		const stage = await mkdtemp(join(gitDir, "project-web-"));
		const next = join(stage, "next");
		const prior = join(stage, "prior");
		const treeGit = vaultGit(cwd, author, signal, join(stage, "tree"));
		try {
			await treeGit("read-tree", head);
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
				update = ["update-index", "--add", "--cacheinfo", "100644", blob, path];
			} else update = ["update-index", "--force-remove", "--", path];
			await treeGit(...update);
			await staged(...update);
			const tree = (await treeGit("write-tree")).trim();
			const commit = (
				await git(
					"commit-tree",
					tree,
					"-p",
					head,
					"-m",
					`${request.action} ${path}`,
				)
			).trim();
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
				await rename(locked, index);
				published = true;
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
				recovery: prior.slice(cwd.length + 1),
			};
		} finally {
			await rm(next, { force: true });
			await rm(join(stage, "tree"), { force: true });
		}
	} finally {
		if (!published) await rm(locked, { force: true });
	}
}
