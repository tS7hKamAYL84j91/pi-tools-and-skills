/** Shared specialist Markdown profiles; enabled scopes fail closed on invalid files. */
import type { Dirent } from "node:fs";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

// Direct Node TypeScript loading by the sidebar must not depend on private TS imports.
const isValidAgentName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
export const MAX_PROFILE_BYTES = 64 * 1024;
export const MAX_PROFILE_NAME_LENGTH = 64;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const KNOWN_THINKING = new Set<string>(THINKING_LEVELS);

export type AgentProfileSource = "user" | "project";
export interface AgentProfileOptions {
	cwd: string;
	/** Directory containing user-scope `.md` profiles. */
	userDir: string;
	/** Explicitly include the nearest ancestor `.pi/agents`; project names override user names. */
	allowProject?: boolean;
}
export interface AgentProfile {
	name: string;
	description: string;
	/** Non-empty exact allow-list; omission preserves host defaults. */
	tools?: readonly string[];
	model?: string;
	thinking?: ThinkingLevel;
	systemPrompt: string;
	source: AgentProfileSource;
	filePath: string;
}

const TOOL_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:+@-]*$/;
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
function parseToolsField(value: unknown, filePath: string): readonly string[] | undefined {
	if (value === undefined) return undefined;
	const raw: unknown[] = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const invalid = () => new Error(`Profile ${filePath} has malformed or empty tools`);
	if (!raw.length) throw invalid();
	const tools: string[] = [];
	for (const tool of raw) {
		if (typeof tool !== "string") throw invalid();
		const trimmed = tool.trim();
		if (!trimmed || !TOOL_PATTERN.test(trimmed)) throw invalid();
		tools.push(trimmed);
	}
	return tools;
}

/** Inspect every path component without following links or changing permissions. */
function hasUnsafePathComponent(absPath: string): boolean {
	const resolved = resolve(absPath);
	const parts = resolved.split(sep).filter(Boolean);
	let current = resolved.startsWith(sep) ? sep : "";
	for (const part of parts) {
		current = current === "" || current === sep ? current + part : `${current}${sep}${part}`;
		try { if (lstatSync(current).isSymbolicLink()) return true; }
		catch { return true; }
	}
	return false;
}
type DirectoryState = "ok" | "missing" | "unsafe";
function directoryState(dir: string): DirectoryState {
	try { if (lstatSync(dir).isSymbolicLink()) return "unsafe"; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe"; }
	if (hasUnsafePathComponent(dir)) return "unsafe";
	try { return lstatSync(dir).isDirectory() ? "ok" : "unsafe"; }
	catch { return "unsafe"; }
}

/** No-follow/nonblocking open plus bounded looping reads handles races, growth and short reads. */
function readBoundedText(filePath: string): string | undefined {
	let fd: number;
	try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
	catch { return undefined; }
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) return undefined;
		const buffer = Buffer.allocUnsafe(MAX_PROFILE_BYTES + 1);
		let total = 0;
		while (total <= MAX_PROFILE_BYTES) {
			const read = readSync(fd, buffer, total, MAX_PROFILE_BYTES + 1 - total, total);
			if (read === 0) break;
			total += read;
			if (total > MAX_PROFILE_BYTES) return undefined;
		}
		return buffer.subarray(0, total).toString("utf8");
	} catch { return undefined; }
	finally { try { closeSync(fd); } catch { /* best effort */ } }
}
function parseProfile(filePath: string, content: string, source: AgentProfileSource): AgentProfile {
	let frontmatter: Record<string, unknown>;
	let body: string;
	try { ({ frontmatter, body } = parseFrontmatter(content)); }
	catch { throw new Error(`Malformed profile ${filePath}: invalid YAML`); }
	const { name, description } = frontmatter;
	if (typeof name !== "string" || name.length > MAX_PROFILE_NAME_LENGTH || !isValidAgentName(name)) {
		throw new Error(`Invalid profile name in ${filePath}`);
	}
	if (typeof description !== "string" || !description.trim()) throw new Error(`Profile ${filePath} is missing a description`);
	const tools = parseToolsField(frontmatter.tools, filePath);
	let model: string | undefined;
	if (frontmatter.model !== undefined) {
		if (typeof frontmatter.model !== "string" || !isValidModelId(frontmatter.model)) throw new Error(`Profile ${filePath} has an invalid model`);
		model = frontmatter.model;
	}
	let thinking: ThinkingLevel | undefined;
	if (frontmatter.thinking !== undefined) {
		if (typeof frontmatter.thinking !== "string" || !KNOWN_THINKING.has(frontmatter.thinking)) throw new Error(`Profile ${filePath} has an invalid thinking value`);
		thinking = frontmatter.thinking as ThinkingLevel;
	}
	return { name, description: description.trim(), tools, model, thinking, systemPrompt: body, source, filePath };
}
function loadProfilesFromDir(dir: string, source: AgentProfileSource): AgentProfile[] {
	let entries: Dirent[];
	try { entries = readdirSync(dir, { withFileTypes: true }); }
	catch { throw new Error(`Cannot read agent profiles directory ${dir}`); }
	const profiles: AgentProfile[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		const filePath = join(dir, entry.name);
		if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`Unsafe profile file rejected: ${filePath}`);
		const content = readBoundedText(filePath);
		if (content === undefined) throw new Error(`Cannot read profile ${filePath} (oversize or irregular)`);
		profiles.push(parseProfile(filePath, content, source));
	}
	return profiles;
}
function findNearestProjectAgentsDir(cwd: string): string | null {
	let current = resolve(cwd);
	while (true) {
		const candidate = join(current, ".pi", "agents");
		const state = directoryState(candidate);
		if (state === "ok") return candidate;
		if (state === "unsafe") throw new Error(`Unsafe project agent scope: ${candidate}`);
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}
function throwOnDuplicates(profiles: readonly AgentProfile[], scope: string): void {
	const seen = new Set<string>();
	for (const profile of profiles) {
		if (seen.has(profile.name)) throw new Error(`Duplicate agent profile name "${profile.name}" in ${scope} scope`);
		seen.add(profile.name);
	}
}

/** Enabled scopes reject malformed files and duplicates; returned names are sorted. */
export function discoverAgentProfiles(options: AgentProfileOptions): AgentProfile[] {
	const userDir = options.userDir;
	const state = directoryState(userDir);
	if (state === "unsafe") throw new Error(`Agent profile user directory is unsafe (symlink/inaccessible): ${userDir}`);
	const userProfiles = state === "missing" ? [] : loadProfilesFromDir(userDir, "user");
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
export function loadAgentProfile(name: string, options: AgentProfileOptions): AgentProfile {
	if (typeof name !== "string" || name.length > MAX_PROFILE_NAME_LENGTH || !isValidAgentName(name)) throw new Error("Unknown or malformed agent profile");
	const profile = discoverAgentProfiles(options).find((item) => item.name === name);
	if (!profile) throw new Error(`Unknown or malformed agent profile "${name}"`);
	return profile;
}
