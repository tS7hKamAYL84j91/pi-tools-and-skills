import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { brokenMarkdownLinks } from "../architecture/docs-hygiene.js";

it("relative links in tracked Markdown resolve", () => {
	const root = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
	expect(brokenMarkdownLinks(root)).toEqual([]);
});

it("checks tracked documents, not untracked, deleted or linked sources", () => {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "docs-hygiene-"));
	const write = (file: string, text = "[broken](absent.md)") => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: root,
			env: {
				PATH: process.env.PATH,
				HOME: root,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		});
	try {
		git("init", "-q", "--template=");
		write(
			"guide/start.md",
			"[valid](../present.txt?view#section)\n[broken](missing.md)\n```md\n[example](absent.md)\n```\n",
		);
		write("present.txt", "present");
		write("deleted.md");
		write("replaced/doc.md");
		write("linked-dir/doc.md");
		write("untracked/doc.md");
		symlinkSync("untracked/doc.md", join(root, "linked.md"));
		git("add", "--", "guide", "deleted.md", "replaced", "linked-dir", "linked.md");
		rmSync(join(root, "deleted.md"));
		rmSync(join(root, "linked-dir"), { recursive: true });
		symlinkSync("untracked", join(root, "linked-dir"));
		rmSync(join(root, "replaced"), { recursive: true });
		write("replaced", "no longer a directory");

		const expected = ["guide/start.md -> missing.md"];
		expect(brokenMarkdownLinks(root)).toEqual(expected);
		rmSync(join(root, "linked-dir"));
		symlinkSync("linked-dir", join(root, "linked-dir"));
		expect(brokenMarkdownLinks(root)).toEqual(expected);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
