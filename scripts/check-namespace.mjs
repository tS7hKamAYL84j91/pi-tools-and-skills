#!/usr/bin/env node
/**
 * Audit pi-tools slash-command namespaces against pi built-ins.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(SCRIPT_DIR, "..");
const EXTENSIONS_DIR = join(ROOT, "extensions");
const VOICE_APP_DIR = join(ROOT, "voice-app");
const PROMPTS_DIR = join(ROOT, "prompts");
const BUILTINS_PATH = join(SCRIPT_DIR, "builtins.json");
const COMMAND_REGEX = /\.registerCommand\(\s*["']([^"']+)["']/g;

function listFiles(dir, predicate) {
	const entries = readdirSync(dir, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...listFiles(path, predicate));
		} else if (predicate(path)) {
			files.push(path);
		}
	}
	return files;
}

const SOURCE_DIRS = [EXTENSIONS_DIR, VOICE_APP_DIR];

function collectSourceCommands() {
	return SOURCE_DIRS.flatMap((dir) =>
		listFiles(dir, (path) => path.endsWith(".ts")).flatMap((path) => {
			const text = readFileSync(path, "utf8");
			return Array.from(text.matchAll(COMMAND_REGEX), (match) => ({
				name: match[1],
				source: relative(ROOT, path),
			}));
		}),
	);
}

function collectPromptCommands() {
	if (!statSync(PROMPTS_DIR, { throwIfNoEntry: false })?.isDirectory()) {
		return [];
	}
	return listFiles(PROMPTS_DIR, (path) => extname(path) === ".md").map((path) => ({
		name: basename(path, ".md"),
		source: relative(ROOT, path),
	}));
}

const { commands } = JSON.parse(readFileSync(BUILTINS_PATH, "utf8"));
if (!Array.isArray(commands)) throw new Error("Expected a commands array in scripts/builtins.json.");
const builtins = new Set(commands);
const collisions = [...collectSourceCommands(), ...collectPromptCommands()]
	.filter(({ name }) => builtins.has(name))
	.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));

if (collisions.length > 0) {
	console.error("Namespace check failed: pi-tools commands collide with built-in pi commands.");
	for (const collision of collisions) {
		console.error(`  /${collision.name} (${collision.source})`);
	}
	process.exitCode = 1;
} else {
	console.log("Namespace check passed: no exact built-in slash-command collisions.");
}
