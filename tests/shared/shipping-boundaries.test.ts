/** Offline packaging and import boundaries. */
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listFiles, localImportSpecifiers } from "../architecture/helpers.js";

describe("test isolation", () => {
	it("shipping sources do not import tests", () => {
		const violations: string[] = [];
		for (const root of ["extensions", "lib", "fleet-mcp", "scripts"]) {
			for (const file of listFiles(root, [".ts", ".mjs", ".js"])) {
				if (/\.(test|spec)\.[cm]?[jt]s$/.test(file)) continue;
				for (const specifier of localImportSpecifiers(readFileSync(file, "utf8"))) {
					const target = relative(process.cwd(), resolve(dirname(file), specifier));
					if (target.startsWith("tests/")) violations.push(`${file} -> ${target}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("keeps tests outside the published package", () => {
		const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };
		expect(manifest.files).not.toContain("tests");
	});
});
