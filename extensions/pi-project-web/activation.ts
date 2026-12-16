import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { spawnRuntimeChildProcess } from "../../lib/runtime-child-process.js";

const LIMIT = 16_000;
const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

/** Plain Markdown until the Foam interface can resolve block embeds without a competing parser. */
export async function activationSnapshot(
	vault: string,
	path: string,
	signal?: AbortSignal,
) {
	if (
		isAbsolute(path) ||
		path.includes("\\") ||
		/\p{Cc}/u.test(path) ||
		!path.endsWith(".md") ||
		path.split("/").some((part) => !part || part.startsWith("."))
	)
		throw Error(
			`Use an exact relative Markdown path within the vault: ${JSON.stringify(path)}`,
		);
	const expected = join(vault, path);
	if ((await realpath(expected).catch(() => null)) !== expected)
		throw Error(
			`Missing, inaccessible or symlinked evidence path: ${JSON.stringify(path)}`,
		);
	const fd = await open(
		expected,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	let markdown: string;
	try {
		if (!(await fd.stat()).isFile())
			throw Error("Evidence must be a regular Markdown file");
		const buffer = Buffer.alloc(LIMIT + 1);
		let size = 0;
		while (size < buffer.length) {
			signal?.throwIfAborted();
			const { bytesRead } = await fd.read(
				buffer,
				size,
				buffer.length - size,
				size,
			);
			if (!bytesRead) break;
			size += bytesRead;
		}
		if (size > LIMIT)
			throw Error(
				`Evidence file ${JSON.stringify(path)} exceeds ${LIMIT} UTF-8 bytes`,
			);
		markdown = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(buffer.subarray(0, size));
	} finally {
		await fd.close();
	}
	if (!markdown.trim())
		throw Error(`Evidence file ${JSON.stringify(path)} is empty`);
	const embedded = /!\[\[([^\]\n]*)/.exec(markdown);
	if (embedded)
		throw Error(
			`Unresolved embed ${JSON.stringify(embedded[0])} in ${JSON.stringify(path)}. Activate plain Markdown with explicit quotations instead.`,
		);
	const git = (args: string[]) => {
		const timeout = AbortSignal.timeout(5_000);
		return spawnRuntimeChildProcess({
			command: "/usr/bin/git",
			args: [
				`--git-dir=${join(vault, ".git")}`,
				`--work-tree=${vault}`,
				...args,
			],
			cwd: vault,
			label: "Project Web evidence",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	};
	const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"]);
	if (!head.ok && head.exitCode !== 1)
		throw Error("Could not inspect the evidence vault's Git revision");
	let provenance: {
		path: string;
		sha256: string;
		status: "committed" | "modified" | "untracked";
		gitRevision?: string;
	} = { path, sha256: sha256(markdown), status: "untracked" };
	if (head.ok) {
		const commit = head.stdout.trim();
		const tracked = await git([
			"ls-tree",
			"-z",
			commit,
			"--",
			`:(literal)${path}`,
		]);
		if (!tracked.ok)
			throw Error(
				`Could not inspect Git provenance for ${JSON.stringify(path)}`,
			);
		if (tracked.stdout) {
			const stored = await git(["cat-file", "blob", `${commit}:${path}`]);
			if (!stored.ok)
				throw Error(
					`Could not read committed bytes for ${JSON.stringify(path)}`,
				);
			provenance =
				stored.stdout === markdown
					? { ...provenance, status: "committed", gitRevision: commit }
					: { ...provenance, status: "modified" };
		}
	}
	return { provenance, markdown };
}
