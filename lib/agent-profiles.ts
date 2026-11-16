/**
 * Shared, simple file-defined specialist profile discovery and parsing.
 *
 * A profile is a Markdown file whose frontmatter declares its identity and
 * whose body is the system prompt:
 *
 *     ---
 *     name: research-assistant
 *     description: Deep literature search
 *     tools: read, web_fetch
 *     model: ollama/model:cloud
 *     thinking: medium
 *     ---
 *     <system prompt body>
 *
 * Minimal by design: no globs, overlays, orchestration, provider hardcodes,
 * or live configuration. Fail closed: any invalid or unsafe `.md` profile in
 * an enabled scope makes discovery fail visibly instead of silently falling
 * back to broader permissions or a same-name profile.
 */

import type { Dirent } from "node:fs";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
// Kept dependency-free for direct Node TypeScript loading by the sidebar.
const isValidAgentName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);

/** Hard cap on a profile file's size (reads are bounded against growth). */
export const MAX_PROFILE_BYTES = 64 * 1024;
/** Cap on profile/safe names. */
export const MAX_PROFILE_NAME_LENGTH = 64;

/** Allowed `thinking` vocabulary (mirrors subagents THINKING_LEVELS). */
export const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const KNOWN_THINKING = new Set<string>(THINKING_LEVELS);

export type AgentProfileSource = "user" | "project";

export interface AgentProfileOptions {
	/** Working directory used to locate the nearest project `.pi/agents` scope. */
	cwd: string;
	/** Directory containing user-scope profile `.md` files (the user scope). */
	userDir: string;
	/**
	 * When true, also read the nearest ancestor `.pi/agents` directory of
	 * `cwd`. Trusted project profiles override same-name user profiles.
	 * Defaults to false (project scope is opt-in).
	 */
	allowProject?: boolean;
}

export interface AgentProfile {
	name: string;
	description: string;
	/** Non-empty allow-list of tool names; omitted lets the host choose defaults. */
	tools?: readonly string[];
	model?: string;
	thinking?: ThinkingLevel;
	/** The Markdown body — the system prompt. */
	systemPrompt: string;
	source: AgentProfileSource;
	filePath: string;
}

// ── Validation ──────────────────────────────────────────────────

const TOOL_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:+@-]*$/;

/** `model` must be `provider/id`, id may carry a `:tag` suffix; safe charset. */
function isValidModelId(model: string): boolean {
	if (model.length > 128) return false;
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) return false;
	const provider = model.slice(0, slash);
	const id = model.slice(slash + 1);
	if (!PROVIDER_PATTERN.test(provider)) return false;
	if (id.length === 0 || id.startsWith("/") || id.endsWith("/")) return false;
	if (id.startsWith(":") || id.endsWith(":")) return false;
	return MODEL_ID_PATTERN.test(id);
}

/**
 * `tools` is a simple non-empty allow-list of identifiers: a comma-separated
 * string or array of strings, each matching `^[A-Za-z0-9_-]+$` (no globs,
 * paths, or overlay separators). Returns "omitted" when absent, a validated
 * list when present and valid, or null when malformed/empty (caller rejects).
 */
function parseToolsField(value: unknown): readonly string[] | "omitted" | null {
	if (value === undefined) return "omitted";
	const raw = Array.isArray(value)
		? value
		: typeof value === "string"
			? value.split(",")
			: null;
	if (raw === null || raw.length === 0) return null;
	const tools: string[] = [];
	for (const tool of raw) {
		if (typeof tool !== "string") return null;
		const trimmed = tool.trim();
		if (!trimmed || !TOOL_PATTERN.test(trimmed)) return null;
		tools.push(trimmed);
	}
	return tools;
}

// ── Filesystem safety ───────────────────────────────────────────

/** True when any component of `absPath` is a symlink or cannot be statted. */
function hasUnsafePathComponent(absPath: string): boolean {
	const resolved = resolve(absPath);
	const parts = resolved.split(sep).filter(Boolean);
	let current = resolved.startsWith(sep) ? sep : "";
	for (const part of parts) {
		current =
			current === "" || current === sep
				? current + part
				: `${current}${sep}${part}`;
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			return true;
		}
	}
	return false;
}

type DirectoryState = "ok" | "missing" | "unsafe";

function directoryState(dir: string): DirectoryState {
	try { if (lstatSync(dir).isSymbolicLink()) return "unsafe"; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe"; }
	if (hasUnsafePathComponent(dir)) return "unsafe";
	try {
		return lstatSync(dir).isDirectory() ? "ok" : "unsafe";
	} catch {
		return "unsafe";
	}
}

/**
 * Read a profile with a hard-bounded actual read: open with O_NOFOLLOW |
 * O_NONBLOCK (no symlinks, no blocking on FIFOs), verify via fstat it is a
 * regular file no larger than MAX_PROFILE_BYTES, then loop reads of at most
 * MAX_PROFILE_BYTES + 1 bytes so short reads and growth past the cap are both
 * handled. Returns undefined for any unsafe/unreadable/oversize case.
 */
function readBoundedText(filePath: string): string | undefined {
	let fd: number;
	try {
		fd = openSync(
			filePath,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch {
		return undefined;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) return undefined;
		const buffer = Buffer.allocUnsafe(MAX_PROFILE_BYTES + 1);
		let total = 0;
		while (total <= MAX_PROFILE_BYTES) {
			const read = readSync(
				fd,
				buffer,
				total,
				MAX_PROFILE_BYTES + 1 - total,
				total,
			);
			if (read === 0) break;
			total += read;
			if (total > MAX_PROFILE_BYTES) return undefined;
		}
		return buffer.subarray(0, total).toString("utf8");
	} catch {
		return undefined;
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* noop */
		}
	}
}

// ── Parsing ─────────────────────────────────────────────────────

/** Parse and validate a single profile file; throws to reject visibly. */
function parseProfile(
	filePath: string,
	content: string,
	source: AgentProfileSource,
): AgentProfile {
	let frontmatter: Record<string, unknown>;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter(content));
	} catch {
		throw new Error(`Malformed profile ${filePath}: invalid YAML`);
	}

	const { name, description } = frontmatter;
	if (
		typeof name !== "string" ||
		name.length > MAX_PROFILE_NAME_LENGTH ||
		!isValidAgentName(name)
	) {
		throw new Error(`Invalid profile name in ${filePath}`);
	}
	if (typeof description !== "string" || !description.trim()) {
		throw new Error(`Profile ${filePath} is missing a description`);
	}

	const toolsResult = parseToolsField(frontmatter.tools);
	if (toolsResult === null) {
		throw new Error(`Profile ${filePath} has malformed or empty tools`);
	}
	const tools = toolsResult === "omitted" ? undefined : toolsResult;

	let model: string | undefined;
	if (frontmatter.model !== undefined) {
		if (
			typeof frontmatter.model !== "string" ||
			!isValidModelId(frontmatter.model)
		) {
			throw new Error(`Profile ${filePath} has an invalid model`);
		}
		model = frontmatter.model;
	}

	let thinking: ThinkingLevel | undefined;
	if (frontmatter.thinking !== undefined) {
		if (
			typeof frontmatter.thinking !== "string" ||
			!KNOWN_THINKING.has(frontmatter.thinking)
		) {
			throw new Error(`Profile ${filePath} has an invalid thinking value`);
		}
		thinking = frontmatter.thinking as ThinkingLevel;
	}

	return {
		name,
		description: description.trim(),
		tools,
		model,
		thinking,
		systemPrompt: body,
		source,
		filePath,
	};
}

/** Read every `.md` profile in a directory; any unsafe/invalid `.md` fails visibly. */
function loadProfilesFromDir(
	dir: string,
	source: AgentProfileSource,
): AgentProfile[] {
	const profiles: AgentProfile[] = [];
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		throw new Error(`Cannot read agent profiles directory ${dir}`);
	}
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		const filePath = join(dir, entry.name);
		if (!entry.isFile() || entry.isSymbolicLink()) {
			throw new Error(`Unsafe profile file rejected: ${filePath}`);
		}
		const content = readBoundedText(filePath);
		if (content === undefined) {
			throw new Error(
				`Cannot read profile ${filePath} (oversize or irregular)`,
			);
		}
		profiles.push(parseProfile(filePath, content, source));
	}
	return profiles;
}

function loadUserProfiles(userDir: string): AgentProfile[] {
	const state = directoryState(userDir);
	if (state === "missing") return [];
	if (state === "unsafe") {
		throw new Error(
			`Agent profile user directory is unsafe (symlink/inaccessible): ${userDir}`,
		);
	}
	return loadProfilesFromDir(userDir, "user");
}

/** Nearest ancestor of `cwd` containing a real `.pi/agents` dir; unsafe → error. */
function findNearestProjectAgentsDir(cwd: string): string | null {
	let current = resolve(cwd);
	while (true) {
		const candidate = join(current, ".pi", "agents");
		const state = directoryState(candidate);
		if (state === "ok") return candidate;
		if (state === "unsafe") {
			throw new Error(`Unsafe project agent scope: ${candidate}`);
		}
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function throwOnDuplicates(
	profiles: readonly AgentProfile[],
	scope: string,
): void {
	const seen = new Set<string>();
	for (const profile of profiles) {
		if (seen.has(profile.name)) {
			throw new Error(
				`Duplicate agent profile name "${profile.name}" in ${scope} scope`,
			);
		}
		seen.add(profile.name);
	}
}

// ── Public API ──────────────────────────────────────────────────

/**
 * Discover all valid profiles across enabled scopes (user always; project only
 * when `allowProject`). A trusted project profile overrides a same-name user
 * profile. Any invalid or unsafe `.md` profile in an enabled scope, or a
 * duplicate name within a scope, fails visibly. Result is sorted by name.
 */
export function discoverAgentProfiles(
	options: AgentProfileOptions,
): AgentProfile[] {
	const userProfiles = loadUserProfiles(options.userDir);
	throwOnDuplicates(userProfiles, "user");

	const map = new Map<string, AgentProfile>();
	for (const profile of userProfiles) map.set(profile.name, profile);

	if (options.allowProject === true) {
		const projectDir = findNearestProjectAgentsDir(options.cwd);
		if (projectDir) {
			const projectProfiles = loadProfilesFromDir(projectDir, "project");
			throwOnDuplicates(projectProfiles, "project");
			for (const profile of projectProfiles) map.set(profile.name, profile);
		}
	}

	return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Load a single profile by name. Unknown or malformed profiles fail visibly;
 * discovery never silently broadens tools or falls back to a same-name profile.
 */
export function loadAgentProfile(
	name: string,
	options: AgentProfileOptions,
): AgentProfile {
	if (
		typeof name !== "string" ||
		name.length > MAX_PROFILE_NAME_LENGTH ||
		!isValidAgentName(name)
	) {
		throw new Error("Unknown or malformed agent profile");
	}
	const profile = discoverAgentProfiles(options).find((p) => p.name === name);
	if (!profile) {
		throw new Error(`Unknown or malformed agent profile "${name}"`);
	}
	return profile;
}
