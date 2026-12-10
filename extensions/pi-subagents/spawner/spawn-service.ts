/**
 * Spawn service — child process lifecycle for pi agents.
 *
 * Tool-API agnostic. Provides the primitives any extension needs to start a
 * pi subprocess and shut it down cleanly. RPC and event-formatting helpers
 * live in spawn-rpc.ts and spawn-events.ts respectively.
 */

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { stripChildCredentials } from "../../../lib/child-env.js";
import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// ── PI binary resolution ────────────────────────────────────────

/** Locate the pi CLI: bundled with the current node binary, then check safe path directories, else literal "pi". */
function resolvePiBinary(): string {
	const candidate = join(dirname(process.execPath), "pi");
	if (existsSync(candidate)) return candidate;

	const allowedDirs = [
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		"/opt/homebrew/bin",
		join(homedir(), ".local", "bin")
	];

	for (const dir of allowedDirs) {
		const resolved = join(dir, "pi");
		if (existsSync(resolved)) return resolved;
	}

	return "pi";
}

const PI_BINARY = resolvePiBinary();

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

// ── Spawn arg building ──────────────────────────────────────────

interface ArgParams {
	model?: string;
	thinking?: string;
	sessionFile?: string;
	tools?: string[] | null;
	sessionDir?: string;
	name: string;
}

/** Slug for filesystem path segments derived from a caller-supplied name. */
export function safeSessionSlug(name: string): string {
	const slug = name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
	return slug || "agent";
}

export function defaultSubagentSessionDir(name: string): string {
	return join(homedir(), ".pi", "agent", "sessions", "subagents", safeSessionSlug(name));
}

/** Model IDs are charset-validated: anything secret- or path-shaped is dropped. */
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:+@/-]*$/;

/**
 * Build the CLI arg list for spawning a pi agent (pure — no side effects).
 * System-prompt file creation is handled separately by the caller. Nothing
 * secret- or traversal-shaped ever reaches argv (visible to other processes
 * via ps), regardless of what the caller passes in.
 */
export function buildArgList(p: ArgParams): string[] {
	const args = ["--mode", "rpc"];
	if (p.model && SAFE_MODEL_ID.test(p.model)) {
		const slash = p.model.indexOf("/");
		if (slash > 0) args.push("--provider", p.model.slice(0, slash), "--model", p.model.slice(slash + 1));
		else args.push("--models", p.model); // Legacy helper callers; tool routes are exact.
	}
	if (p.thinking && /^(off|minimal|low|medium|high|xhigh|max)$/.test(p.thinking)) args.push("--thinking", p.thinking);
	if (p.sessionFile) args.push("--session", p.sessionFile);
	args.push("--name", safeSessionSlug(p.name));
	const tools = Array.isArray(p.tools) ? p.tools : [];
	if (tools.length > 0) {
		const validToolName = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;
		const clean = tools.filter((t) => validToolName.test(t));
		if (clean.length > 0) args.push("--tools", clean.join(","));
	}
	const sessionDir = p.sessionDir ?? defaultSubagentSessionDir(p.name);
	args.push("--session-dir", sessionDir);
	return args;
}

// ── Types ───────────────────────────────────────────────────────

export interface SpawnedAgent {
	name: string;
	proc: ChildProcess;
	pid: number;
	cwd: string;
	model?: string;
	startedAt: number;
	sessionId?: string;
	starting?: boolean;
	parentChannel?: boolean;
	recentEvents: string[];
	emitter: EventEmitter;
	tempDir?: string;
	done: boolean;
	/** Process close observed; protocol failure alone is not proof of death. */
	closed?: boolean;
	/** Set before a deliberate stop so exit does not raise the missing-DONE notice. */
	expectedExit?: boolean;
}

export function isChildActive(agent: SpawnedAgent): boolean {
	return agent.closed === undefined ? !agent.done : !agent.closed;
}

const MAX_RECENT_EVENTS = 100;
const MAX_RECENT_BYTES = 1024 * 1024;
const MAX_STDERR_CHUNK_BYTES = 64 * 1024;
const MAX_RPC_FRAME_BYTES = 8 * 1024 * 1024;
const GRACEFUL_WAIT_MS = 2_000;

/** Bound diagnostic history without truncating frames delivered to RPC listeners. */
export function retainSpawnEvent(agent: Pick<SpawnedAgent, "recentEvents">, event: string): void {
	const retained = Buffer.byteLength(event) > MAX_RECENT_BYTES ? "[output omitted: event exceeds 1 MiB history limit]" : event;
	agent.recentEvents.push(retained);
	let bytes = agent.recentEvents.reduce((total, line) => total + Buffer.byteLength(line), 0);
	while (agent.recentEvents.length > MAX_RECENT_EVENTS || bytes > MAX_RECENT_BYTES) {
		bytes -= Buffer.byteLength(agent.recentEvents.shift() ?? "");
	}
}

// ── Graceful shutdown ─────────────────────────────────────────────

/** Graceful shutdown: abort → wait → SIGTERM → wait → SIGKILL. */
export async function gracefulKill(
	agent: SpawnedAgent,
	writeAbort: (a: SpawnedAgent) => void,
): Promise<void> {
	if (!isChildActive(agent)) return;
	const closed = new Promise<void>((res) => agent.proc.once("close", res));
	writeAbort(agent);
	await Promise.race([closed, sleep(GRACEFUL_WAIT_MS)]);
	if (isChildActive(agent)) {
		try {
			agent.proc.kill("SIGTERM");
		} catch {
			/* already exited */
		}
		await Promise.race([closed, sleep(GRACEFUL_WAIT_MS)]);
		if (isChildActive(agent)) {
			try { agent.proc.kill("SIGKILL"); } catch { /* already exited */ }
			await Promise.race([closed, sleep(GRACEFUL_WAIT_MS)]);
			if (isChildActive(agent)) throw new Error("Child termination is uncertain; owned slot retained");
		}
	}
}

// ── Child process spawning ──────────────────────────────────────

/**
 * Child environment: the caller's env (or the parent process env) minus the
 * named Matrix credential and sidebar-capability keys. A fresh object — the parent's process.env and any
 * caller-owned env object are never mutated. Not an OS boundary between
 * same-UID processes; it only stops the spawner from gratuitously handing a
 * suppressed helper a Matrix credential or autonomous tab-control capability.
 */
function childEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
	const child = stripChildCredentials(env ?? process.env);
	// Only this owning RPC launcher intentionally provisions the reply channel.
	if (env?.PI_SUBAGENTS_PARENT_CHANNEL === "1" && env.PI_PANOPTICON_PARENT_ID) child.PI_SUBAGENTS_PARENT_CHANNEL = "1";
	return child;
}

export function cleanupTempDir(tempDir: string | undefined): void {
	if (!tempDir) return;
	try {
		rmSync(tempDir, { recursive: true, force: true });
	} catch {
		/* best-effort cleanup */
	}
}

interface SpawnOpts {
	name: string;
	cwd: string;
	args: string[];
	model?: string;
	tempDir?: string;
	env?: NodeJS.ProcessEnv;
}

/** Spawn a pi child process, wire stdout/stderr to the agent's event stream. */
export function spawnChild(opts: SpawnOpts): SpawnedAgent {
	const { name, cwd: agentCwd, args, model, tempDir, env } = opts;
	const proc = spawn(PI_BINARY, args, {
		cwd: agentCwd,
		stdio: ["pipe", "pipe", "pipe"],
		env: childEnv(env),
	});

	const agent: SpawnedAgent = {
		name,
		proc,
		pid: proc.pid ?? 0,
		cwd: agentCwd,
		model,
		startedAt: Date.now(),
		recentEvents: [],
		emitter: new EventEmitter(),
		tempDir,
		done: !proc.pid,
		closed: !proc.pid,
	};

	proc.stdin?.on("error", () => {
		agent.done = true;
		retainSpawnEvent(agent, "[stdin pipe unavailable]");
		agent.emitter.emit("line", JSON.stringify({ type: "process_error", message: "stdin pipe unavailable" }));
	});

	let buf: Buffer = Buffer.alloc(0);
	proc.stdout?.on("data", (chunk: Buffer) => {
		if (agent.done) return;
		let offset = 0;
		while (offset < chunk.length) {
			const newline = chunk.indexOf(10, offset);
			const end = newline < 0 ? chunk.length : newline;
			if (buf.length + end - offset > MAX_RPC_FRAME_BYTES) {
				buf = Buffer.alloc(0);
				agent.done = true;
				const message = "Child RPC frame exceeds 8 MiB limit; child terminated";
				retainSpawnEvent(agent, `[process error: ${message}]`);
				try { proc.kill("SIGKILL"); } catch { /* already exited */ }
				agent.emitter.emit("line", JSON.stringify({ type: "process_error", message }));
				return;
			}
			buf = Buffer.concat([buf, chunk.subarray(offset, end)]);
			if (newline < 0) return;
			// Decode only complete frames so split UTF-8 characters remain intact.
			const line = buf.toString("utf8");
			buf = Buffer.alloc(0);
			offset = newline + 1;
			if (!line.trim()) continue;
			retainSpawnEvent(agent, line);
			agent.emitter.emit("line", line);
		}
	});

	proc.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.subarray(0, MAX_STDERR_CHUNK_BYTES).toString().trim();
		retainSpawnEvent(agent, `[stderr] ${text}${chunk.length > MAX_STDERR_CHUNK_BYTES ? " [truncated]" : ""}`);
	});

	proc.on("close", (code: number | null) => {
		agent.done = true;
		agent.closed = true;
		buf = Buffer.alloc(0);
		retainSpawnEvent(agent, `[process exited with code ${code}]`);
		agent.emitter.emit("line", JSON.stringify({ type: "process_exit", code }));
		cleanupTempDir(tempDir);
	});

	proc.on("error", (err: Error) => {
		agent.done = true;
		buf = Buffer.alloc(0);
		retainSpawnEvent(agent, `[process error: ${err.message}]`);
		agent.emitter.emit(
			"line",
			JSON.stringify({ type: "process_error", message: err.message }),
		);
		cleanupTempDir(tempDir);
	});

	proc.unref();
	return agent;
}
