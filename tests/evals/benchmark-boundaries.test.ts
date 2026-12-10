/** Offline packaging and import boundaries. */
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listFiles, localImportSpecifiers } from "../architecture/helpers.js";

describe("benchmark isolation", () => {
	it("shipping sources do not import evaluation runners or tests", () => {
		const violations: string[] = [];
		for (const root of ["extensions", "lib", "fleet-mcp", "scripts"]) {
			for (const file of listFiles(root, [".ts", ".mjs", ".js"])) {
				if (/\.(test|spec)\.[cm]?[jt]s$/.test(file)) continue;
				for (const specifier of localImportSpecifiers(readFileSync(file, "utf8"))) {
					const target = relative(process.cwd(), resolve(dirname(file), specifier));
					if (/^(benchmarks|tests)\//.test(target)) violations.push(`${file} -> ${target}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("keeps runners outside the published package and preserves the Goal benchmark entrypoint", () => {
		const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
			files: string[];
			scripts: Record<string, string>;
		};
		expect(manifest.files).not.toContain("benchmarks");
		expect(manifest.files).not.toContain("tests");
		expect(manifest.scripts["benchmark:goal"]).toBe("python3 -B benchmarks/goal-benchmark.py");
	});
});
