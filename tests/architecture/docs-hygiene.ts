/** Relative-link validation for tracked Markdown (decision 068). */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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

describe("docs hygiene", () => {
	it("relative links in tracked Markdown resolve", () => {
		const broken: string[] = [];
		const root = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
		for (const file of trackedMarkdown(root)) {
			const path = resolve(root, file);
			// Deleted files, symlinks and symlinked ancestors are not working-tree documents to read.
			if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) continue;
			for (const target of relativeLinkTargets(readFileSync(path, "utf8"))) {
				const clean = (target.split("#")[0] ?? "").split("?")[0] ?? "";
				if (clean.length === 0) continue;
				if (!existsSync(resolve(dirname(path), clean))) broken.push(`${file} -> ${target}`);
			}
		}

		expect(broken).toEqual([]);
	});
});
