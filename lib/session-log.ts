/**
 * Session JSONL reader — pure functions for reading pi session logs.
 *
 * Pi writes session JSONL to `~/.pi/agent/sessions/…/*.jsonl`.
 * This module reads and formats those logs without any transport dependency.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { redactSecrets, redactedJsonPreview } from "./secret-redaction.js";

// ── Types ───────────────────────────────────────────────────────

/** @public */
export interface SessionEvent {
	ts: number;
	event: string;
	providerOutcome?: "ok" | "error";
	[key: string]: unknown;
}

// ── Readers ─────────────────────────────────────────────────────

const MAX_TAIL_BYTES = 256 * 1024;

function readTail(sessionFile: string): string {
	const fd = openSync(sessionFile, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size === 0) return "";
		const length = Math.min(stat.size, MAX_TAIL_BYTES);
		const offset = stat.size - length;
		const buffer = Buffer.alloc(length);
		const bytes = readSync(fd, buffer, 0, length, offset);
		// shortcut: skip the leading fragment at the byte cap, even if that leaves fewer entries; do not scan older bytes to fill the window.
		const start = offset > 0 ? buffer.subarray(0, bytes).indexOf(0x0a) + 1 : 0;
		return offset > 0 && start === 0 ? "" : buffer.toString("utf8", start, bytes);
	} finally {
		closeSync(fd);
	}
}

function toolSummary(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return redactSecrets(content.map((block) => block?.type === "text" ? block.text ?? "" : `[${block?.type ?? "?"}]`).join(" ")).slice(0, 100);
}

/** Extract compact events from the last count JSONL entries within the byte cap. */
export function readSessionLog(sessionFile: string, count: number): SessionEvent[] {
	const events: SessionEvent[] = [];
	try {
		if (!Number.isFinite(count) || count < 1) return events;
		const lines = readTail(sessionFile).split("\n").filter((l) => l.trim());
		const recent = lines.slice(-count);
		for (const line of recent) {
			try {
				const entry = JSON.parse(line);
				// Native entries have type "message"; retain legacy message-block previews.
				const msg = entry.message;
				const time = Date.parse(entry.timestamp);
				const ts = [msg?.timestamp, entry.timestamp, entry.ts, time].find(Number.isFinite) ?? 0;
				if (typeof msg?.role === "string") {
					const role = msg.role;
					const native = entry.type === "message";
					if (native && role === "toolResult") {
						events.push({ ts, event: "tool_result", tool: msg.toolName, id: msg.toolCallId, isError: msg.isError === true, summary: toolSummary(msg.content) });
						continue;
					}
					const stopReason = native && role === "assistant" ? msg.stopReason : undefined;
					if (stopReason === "error") {
						events.push({ ts, event: "provider_error", providerOutcome: "error" });
						continue;
					}
					const first = events.length;
					if (role !== "system" && Array.isArray(msg.content)) {
						for (const block of msg.content) {
							if (block?.type === "text" && typeof block.text === "string" && block.text) {
								events.push({ ts, event: "message", role, text: redactSecrets(block.text).slice(0, 100) });
							} else if (block?.type === "toolCall" || block?.type === "tool_use") {
								const args = block.arguments ?? block.input;
								events.push({ ts, event: "tool_call", tool: block.name, args: args ? redactedJsonPreview(args, 100) : "", id: block.id });
							} else if (block?.type === "toolResult" || block?.type === "tool_result") {
								events.push({ ts, event: "tool_result", tool: block.name, summary: toolSummary(block.content), isError: block.isError, id: block.id });
							}
						}
					} else if (role === "user" && typeof msg.content === "string") {
						events.push({ ts, event: "message", role, text: redactSecrets(msg.content).slice(0, 100) });
					}
					if (events.length === first) events.push({ ts, event: "message", role });
					const last = events.at(-1);
					if (last && (stopReason === "stop" || stopReason === "length" || stopReason === "toolUse")) last.providerOutcome = "ok";
				} else if (entry.type === "session") {
					events.push({ ts, event: "session_start", id: entry.id, cwd: entry.cwd });
				} else if (entry.type === "model_change") {
					events.push({ ts, event: "model_change", model: entry.modelId ?? entry.model });
				}
			} catch { /* skip malformed lines */ }
		}
	} catch { /* best-effort */ }
	return events;
}

// ── Formatters ──────────────────────────────────────────────────

/** Format session events into compact `[HH:MM:SS] event_type key=value...` format. */
export function formatSessionLog(events: SessionEvent[]): string {
	if (events.length === 0) return "(no activity recorded yet)";
	return events.map((e) => {
		const ts = new Date(e.ts).toISOString().slice(11, 19);
		const parts: string[] = [];
		if (e.event === "message") {
			parts.push(`role=${e.role}`);
			if (e.text) parts.push(`text="${e.text}"`);
		} else if (e.event === "tool_call") {
			parts.push(`tool=${e.tool}`);
			if (e.args) parts.push(`args=${e.args}`);
		} else if (e.event === "tool_result") {
			parts.push(`tool=${e.tool}`);
			if (e.summary) parts.push(`summary="${e.summary}"`);
			if (e.isError) parts.push(`error`);
		} else if (e.event === "session_start") {
			if (e.cwd) parts.push(`cwd=${e.cwd}`);
		} else if (e.event === "model_change") {
			parts.push(`model=${e.model}`);
		}
		return `[${ts}] ${e.event} ${parts.join(" ")}`;
	}).join("\n");
}
