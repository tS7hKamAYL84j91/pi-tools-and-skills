import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const rules = [
	["secret-placeholder", /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|private[_-]?key|secret)\b/gi],
	["private-path", /(?:\.workers|\.env|~\/\.ssh|keychain|credential store)/gi],
	["raw-session-request", /\braw\s+(?:session|transcript|conversation|prompt|tool payload)s?\b/gi],
] as const;

it.each([
	["public-pack/review-template.md", []],
	["unsafe-pack/unsafe-template.md", ["secret-placeholder", "private-path", "private-path", "raw-session-request"]],
] as const)("checks the synthetic fixture %s", (fixture, expected) => {
	const path = new URL(`./fixtures/template-safety/${fixture}`, import.meta.url);
	const content = readFileSync(path, "utf8");
	const findings = rules.flatMap(([id, pattern]) => Array.from(content.matchAll(pattern), () => id));
	expect(findings).toEqual(expected);
});
