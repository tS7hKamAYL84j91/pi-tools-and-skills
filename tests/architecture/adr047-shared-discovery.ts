/** ADR-047 Agent Hub and Boost boundary checks. */

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";
import { listTsFiles } from "./helpers.js";

const PANOPTICON_IMPORT = /from\s+["'][^"']*pi-agent-hub\//;
const BOOST_IMPORT = /from\s+["'][^"']*pi-boost\//;

function source(path: string): string {
	return readFileSync(path, "utf8");
}

describe("ADR-047 Agent Hub and Boost boundaries", () => {
	it("keeps pi-agent-hub and pi-boost free of cross-extension imports", () => {
		const violations: string[] = [];
		for (const file of listTsFiles("extensions/pi-agent-hub")) {
			if (BOOST_IMPORT.test(source(file)))
				violations.push(relative(process.cwd(), file));
		}
		for (const file of listTsFiles("extensions/pi-boost")) {
			if (PANOPTICON_IMPORT.test(source(file)))
				violations.push(relative(process.cwd(), file));
		}
		expect(violations).toEqual([]);
	});

	it("does not fall back to config.json in Boost", () => {
		const configFallbacks = listTsFiles("extensions/pi-boost")
			.filter((file) => /config\.json/.test(source(file)))
			.map((file) => relative(process.cwd(), file));
		expect(configFallbacks).toEqual([]);
	});
});
