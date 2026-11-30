/** Relative-link validation for tracked Markdown (decision 068). */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

function trackedMarkdown(cwd: string): string[] {
	return execFileSync("git", ["ls-files", "-z", "--deduplicate", "--", "*.md"], {
		cwd,
		encoding: "utf8",
	})
		.split("\0")
		.filter(Boolean);
}

/** Drop fenced code blocks so illustrative `[text](path)` examples are not link-checked. */
function stripFencedCode(markdown: string): string {
	const lines: string[] = [];
	let inFence = false;
	for (const line of markdown.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (!inFence) lines.push(line);
	}
	return lines.join("\n");
}

const MARKDOWN_LINK = /\[[^\]]*\]\(([^)]+)\)/g;

function relativeLinkTargets(markdown: string): string[] {
	return [...stripFencedCode(markdown).matchAll(MARKDOWN_LINK)]
		.map((match) => (match[1] ?? "").trim().replace(/^<|>$/g, ""))
		.filter((target) => target.length > 0 && !/^(https?:|mailto:|#|\/)/.test(target));
}

export function brokenMarkdownLinks(root: string): string[] {
	const broken: string[] = [];
	for (const file of trackedMarkdown(root)) {
		const path = resolve(root, file);
		try {
			if (!lstatSync(path).isFile() || realpathSync(path) !== path) continue;
		} catch (error) {
			// A tracked path can disappear when its parent becomes a file or a link.
			const { code } = error as NodeJS.ErrnoException;
			if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") continue;
			throw error;
		}
		for (const target of relativeLinkTargets(readFileSync(path, "utf8"))) {
			const clean = (target.split("#")[0] ?? "").split("?")[0] ?? "";
			if (clean.length === 0) continue;
			if (!existsSync(resolve(dirname(path), clean))) broken.push(`${file} -> ${target}`);
		}
	}
	return broken;
}
