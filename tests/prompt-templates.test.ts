import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("ships slash-command templates with descriptions and nonempty bodies", () => {
	const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
		pi: { prompts: string[] }; files: string[];
	};
	expect(manifest.pi.prompts).toContain("./prompts");
	expect(manifest.files).toContain("prompts");

	const templates = readdirSync("prompts").filter((name) => name.endsWith(".md"));
	expect(templates.length).toBeGreaterThan(0);
	for (const name of templates) {
		const content = readFileSync(join("prompts", name), "utf8");
		const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(content);
		expect(match?.[1], name).toMatch(/^description:[ \t]+\S/m);
		expect(match?.[2]?.trim(), name).toBeTruthy();
	}
});
