/** Tests for agent hub health activity helpers. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatSessionLog, readSessionLog } from "../../lib/session-log.js";
import { agentSocketPath, computeActivityHash, detectApiErrors } from "../../extensions/pi-agent-hub/registry/health.js";

function withSession(lines: string[], test: (file: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "hub-health-"));
	try {
		const file = join(dir, "session.jsonl");
		writeFileSync(file, lines.join("\n"));
		test(file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const entry = (message: object) => JSON.stringify({ type: "message", timestamp: "2026-01-01T00:00:00Z", message });
const assistant = (stopReason: string, content: object[] = []) => entry({ role: "assistant", stopReason, content, errorMessage: "raw provider error body" });
const failedTool = entry({ role: "toolResult", toolName: "bash", toolCallId: "call_1", isError: true, content: [{ type: "text", text: "file not found" }], timestamp: 1000 });

it("distinguishes native provider outcomes from tool errors and aborted responses", () => {
	withSession([
		assistant("error"),
		assistant("aborted"),
		failedTool,
	], (file) => {
		const events = readSessionLog(file, 20);
		expect(detectApiErrors(events)).toBe(true);
		expect(detectApiErrors(readSessionLog(file, 2))).toBe(false);
		expect(events[2]).toMatchObject({ event: "tool_result", tool: "bash", id: "call_1", ts: 1000, isError: true });
		expect(formatSessionLog(events)).toContain('tool_result tool=bash summary="file not found" error');
		expect(formatSessionLog(events)).not.toContain("raw provider error body");
	});
});

it("clears a provider error on a subsequent native tool-calling response", () => {
	withSession([assistant("error"), assistant("toolUse", [
		{ type: "toolCall", name: "bash", id: "call_1", arguments: { command: "pwd" } },
	]), failedTool], (file) => {
		const events = readSessionLog(file, 20);
		expect(detectApiErrors(events)).toBe(false);
		expect(events[1]).toMatchObject({ event: "tool_call", tool: "bash", args: '{"command":"pwd"}' });
		expect(computeActivityHash(events)).toBe(computeActivityHash(readSessionLog(file, 20)));
		expect(computeActivityHash(events)).not.toBe(computeActivityHash(events.slice(0, 1)));
	});
});

it("drops a cut line and ignores entries outside the byte cap", () => {
	const recent = entry({ role: "user", content: "still here ✓" });
	const cutLineSuffix = assistant("error");
	const padding = "é".repeat(140_000);
	const fill = " ".repeat(256 * 1024 - Buffer.byteLength(`${cutLineSuffix}\n${recent}`));
	withSession([assistant("error"), `${padding}${fill}${cutLineSuffix}`, recent], (file) => {
		const events = readSessionLog(file, 20);
		expect(events).toEqual([{ ts: Date.parse("2026-01-01T00:00:00Z"), event: "message", role: "user", text: "still here ✓" }]);
	});
});

describe("agentSocketPath", () => {
	it("returns the conventional socket path", () => {
		const path = agentSocketPath("12345-abc");
		expect(path).toContain("12345-abc.sock");
		expect(path).toContain(".pi/agents");
	});
});
