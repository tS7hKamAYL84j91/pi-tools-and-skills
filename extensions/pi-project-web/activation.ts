import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { spawnRuntimeChildProcess } from "../../lib/runtime-child-process.js";
import { findVaultGit } from "./vault-git.js";

const LIMIT = 16_000;
const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");
const EMBED_RE = /!\[\[([^\]\n]+)\]\]/g;

type Provenance = {
	path: string;
	sha256: string;
	status: "committed" | "modified" | "untracked";
	gitRevision?: string;
};

const readSource = async (vault: string, rel: string, signal?: AbortSignal) => {
	const expected = join(vault, rel);
	if ((await realpath(expected).catch(() => null)) !== expected)
		throw Error(
			`Missing, inaccessible or symlinked evidence path: ${JSON.stringify(rel)}`,
		);
	const fd = await open(
		expected,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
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
				`Evidence file ${JSON.stringify(rel)} exceeds ${LIMIT} UTF-8 bytes`,
			);
		return new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(buffer.subarray(0, size));
	} finally {
		await fd.close();
	}
};

// Preserve offsets while ignoring literal examples in fenced, indented and inline code.
function prose(markdown: string) {
	let fence = "";
	return markdown
		.split("\n")
		.map((line) => {
			// A backtick fence cannot contain backticks in its info string.
			const delimiter = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1];
			if (fence || delimiter) {
				if (!fence) fence = delimiter ?? "";
				else if (delimiter?.startsWith(fence) && line.trim() === delimiter)
					fence = "";
				return " ".repeat(line.length);
			}
			if (/^(?: {4}|\t)/.test(line)) return " ".repeat(line.length);
			const tokens = /\\[\\`!^]|`+/g;
			let masked = line;
			for (let token = tokens.exec(line); token; token = tokens.exec(line)) {
				let end = tokens.lastIndex;
				if (token[0].startsWith("`")) {
					const closing = [...line.slice(end).matchAll(/`+/g)].find(
						(match) => match[0] === token[0],
					);
					if (!closing) continue;
					end += closing.index + closing[0].length;
				}
				masked =
					masked.slice(0, token.index) +
					" ".repeat(end - token.index) +
					masked.slice(end);
				tokens.lastIndex = end;
			}
			return masked;
		})
		.join("\n");
}

const extractBlock = (markdown: string, id: string) => {
	if (!/^[\w-]+$/.test(id)) throw Error("Unresolved embed: invalid block ID");
	const marker = new RegExp(`(?:^|[ \\t]+)\\^${id}[ \\t]*\\r?$`);
	const lines = markdown.split("\n");
	const visible = prose(markdown).split("\n");
	const matches = visible.flatMap((line, index) =>
		marker.test(line) && marker.test(lines[index] ?? "") ? [index] : [],
	);
	const i = matches[0];
	if (i === undefined || matches.length !== 1)
		throw Error(`Unresolved embed: expected one block ^${id}`);
	lines[i] = (lines[i] ?? "").replace(marker, "");
	let start = i;
	while (lines[start - 1]?.trim()) start--;
	let end = i + 1;
	while (lines[end]?.trim()) end++;
	return lines.slice(start, end).join("\n").trimEnd();
};

export const notePaths = [
	"*.md",
	":(exclude,glob)**/.*",
	":(exclude,glob)**/.*/**",
];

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
	const rootText = await readSource(vault, path, signal);
	if (!rootText.trim())
		throw Error(`Evidence file ${JSON.stringify(path)} is empty`);

	const repo = await findVaultGit(vault);
	const git = (args: string[]) => {
		const timeout = AbortSignal.timeout(5_000);
		return spawnRuntimeChildProcess({
			command: "/usr/bin/git",
			args: [...repo.args, ...args],
			env: repo.env,
			cwd: vault,
			label: "Project Web evidence",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	};
	const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"]);
	if (!head.ok && head.exitCode !== 1)
		throw Error("Could not inspect the evidence vault's Git revision");
	const provenanceFor = async (
		rel: string,
		text: string,
	): Promise<Provenance> => {
		let provenance: Provenance = {
			path: rel,
			sha256: sha256(text),
			status: "untracked",
		};
		if (head.ok) {
			const commit = head.stdout.trim();
			const tracked = await git([
				"ls-tree",
				"-z",
				commit,
				"--",
				`:(literal)${rel}`,
			]);
			if (!tracked.ok)
				throw Error(
					`Could not inspect Git provenance for ${JSON.stringify(rel)}`,
				);
			if (tracked.stdout) {
				const stored = await git(["cat-file", "blob", `${commit}:./${rel}`]);
				if (!stored.ok)
					throw Error(
						`Could not read committed bytes for ${JSON.stringify(rel)}`,
					);
				provenance =
					stored.stdout === text
						? { ...provenance, status: "committed", gitRevision: commit }
						: { ...provenance, status: "modified" };
			}
		}
		return provenance;
	};

	const view = prose(rootText);
	if (!view.includes("![[")) {
		const provenance = await provenanceFor(path, rootText);
		return {
			provenance,
			markdown: rootText,
			sourceCount: 1,
			snapshotId: sha256(rootText),
		};
	}

	const files = await git([
		"ls-files",
		"-z",
		"--cached",
		"--others",
		"--exclude-standard",
		"--",
		...notePaths,
	]);
	if (!files.ok || !files.stdout.endsWith("\0"))
		throw Error("Unresolved embed: cannot list vault or listing too large");
	const paths = new Set(
		files.stdout.split("\0").filter((p) => p && !/[\\\p{Cc}]/u.test(p)),
	);
	const textBySource = new Map([[path, rootText]]);
	const references: { path: string; block?: string }[] = [];
	let markdown = "";
	let last = 0;
	for (const m of view.matchAll(EMBED_RE)) {
		if (view.slice(last, m.index).includes("![["))
			throw Error("Unresolved embed: malformed reference");
		signal?.throwIfAborted();
		if (references.length >= 64) throw Error("Too many embeds (maximum 64)");
		const [ref, block, extra] = (m[1] ?? "").split("#");
		if (
			!ref ||
			extra !== undefined ||
			(block !== undefined && !block.startsWith("^"))
		)
			throw Error("Unresolved embed: expected note or note#^block");
		const file = ref.endsWith(".md") ? ref : `${ref}.md`;
		const matches = file.includes("/")
			? [file]
			: [...paths].filter((p) => basename(p) === file);
		const target = matches[0];
		if (!target || !paths.has(target)) throw Error(`Unresolved embed ${m[0]}`);
		if (matches.length > 1) throw Error(`Ambiguous embed ${m[0]}`);
		if (target === path) throw Error(`Cyclic embed ${m[0]}`);
		let body = textBySource.get(target);
		if (body === undefined) {
			if (textBySource.size >= 16)
				throw Error("Too many evidence sources (maximum 16)");
			body = await readSource(vault, target, signal);
			textBySource.set(target, body);
		}
		if (block) body = extractBlock(body, block.slice(1));
		if (!body.trim()) throw Error(`Unresolved embed: empty ${m[0]}`);
		if (prose(body).includes("![["))
			throw Error(`Cyclic embed or unsupported nested embed in ${target}`);
		references.push({ path: target, block });
		markdown += rootText.slice(last, m.index) + body;
		last = m.index + m[0].length;
		if (Buffer.byteLength(markdown) > LIMIT)
			throw Error(`Composed evidence exceeds ${LIMIT} UTF-8 bytes`);
	}
	if (view.slice(last).includes("![["))
		throw Error("Unresolved embed: malformed reference");
	markdown += rootText.slice(last);
	if (Buffer.byteLength(markdown) > LIMIT)
		throw Error(`Composed evidence exceeds ${LIMIT} UTF-8 bytes`);
	const rootProvenance = await provenanceFor(path, rootText);
	const sources: Provenance[] = [rootProvenance];
	for (const [rel, text] of textBySource)
		if (rel !== path) sources.push(await provenanceFor(rel, text));
	return {
		provenance: rootProvenance,
		sources,
		references,
		markdown,
		sourceCount: sources.length,
		snapshotId: sha256(markdown),
	};
}
