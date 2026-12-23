/** Deterministic tests for ADR-044 spawn-don't-await scheduled runs with startup catchup. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as slots from "../../lib/automations-slot-state.js";
import { rejectAgentApproval } from "../../lib/automations-approval-inbox.js";
import { listApprovalArtifacts, rejectApproval, writeApprovalArtifact } from "../../extensions/pi-automations/approval-inbox.js";
import { PiScheduler } from "../../extensions/pi-automations/pi-scheduler.js";
import { SchedulerRunQueue } from "../../extensions/pi-automations/scheduler-run-queue.js";
import { PANOPTICON_SPAWN_NAME_ENV } from "../../lib/agent-registry.js";

interface SentPrompt {
	message: string;
	options?: unknown;
}

const AUTOMATIONS_WORKSPACE_ID_ENV = "AUTOMATIONS_WORKSPACE_ID";
const PANOPTICON_SCOPE_ENV = "PI_PANOPTICON_SCOPE";
const tempDirs: string[] = [];

function makePi(sessionName?: string): { sendUserMessage: (message: string, options?: unknown) => void; getSessionName: () => string | undefined; sent: SentPrompt[] } {
	const sent: SentPrompt[] = [];
	return {
		sendUserMessage(message: string, options?: unknown) {
			sent.push({ message, options });
		},
		getSessionName() {
			return sessionName;
		},
		get sent() {
			return sent;
		},
	};
}

function writeSchedule(automationsHome: string, taskId: string, workspaceId: string, cron: string, approvalRequired = false, continuation = false): void {
	const schedulesDir = join(automationsHome, "schedules");
	const promptPath = join(schedulesDir, `${taskId}.prompt`);
	mkdirSync(schedulesDir, { recursive: true });
	writeFileSync(promptPath, `Run ${taskId}.\n`, "utf8");
	const lines = [
		`TASK_ID=${taskId}`,
		`TASK_NAME=${taskId}`,
		"ROOM_ID=general",
		`WORKSPACE_ID=${workspaceId}`,
		`CRON_EXPR=${cron}`,
		`PROMPT_FILE=${promptPath}`,
		"ENABLED=1",
	];
	if (continuation) lines.push("CONTINUATION=1");
	if (approvalRequired) lines.push("APPROVAL_REQUIRED=1");
	lines.push("");
	writeFileSync(join(schedulesDir, `${taskId}.env`), lines.join("\n"), "utf8");
}

describe("PiScheduler spawn-don't-await + catchup", () => {
	const previousEnv: Record<string, string | undefined> = {
		[AUTOMATIONS_WORKSPACE_ID_ENV]: process.env[AUTOMATIONS_WORKSPACE_ID_ENV],
		PI_PRINCIPAL: process.env.PI_PRINCIPAL,
		[PANOPTICON_SCOPE_ENV]: process.env[PANOPTICON_SCOPE_ENV],
		[PANOPTICON_SPAWN_NAME_ENV]: process.env[PANOPTICON_SPAWN_NAME_ENV],
	};

	beforeEach(() => {
		delete process.env[AUTOMATIONS_WORKSPACE_ID_ENV];
		delete process.env.PI_PRINCIPAL;
		delete process.env[PANOPTICON_SCOPE_ENV];
		delete process.env[PANOPTICON_SPAWN_NAME_ENV];
		vi.useFakeTimers();
	});

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
		for (const [key, value] of Object.entries(previousEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		vi.useRealTimers();
	});

	function makeAutomationsHome(): string {
		const dir = `${tmpdir()}/pi-automations-spawn-${process.pid}-${Date.now()}`;
		mkdirSync(dir, { recursive: true });
		tempDirs.push(dir);
		return dir;
	}

	it("forgets settled attempts without an explicit flush", async () => {
		const queue = new SchedulerRunQueue();
		const schedule = { taskId: "task", taskName: "Task", roomId: "room", workspaceId: "workspace", cronExpr: "* * * * *", enabled: true, promptFile: "prompt" };
		const executor = { track: vi.fn(), execute: vi.fn().mockResolvedValue(false).mockRejectedValueOnce(new Error("fixture")) };
		await expect(queue.spawn(schedule, "first", new Date(), executor)).rejects.toThrow("fixture");
		await queue.spawn(schedule, "second", new Date(), executor);
		expect(queue.spawnedRuns).toBe(0);
	});

	it("a parked approval does not delay a sibling due schedule", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		process.env.PI_PRINCIPAL = "1";
		const automationsHome = makeAutomationsHome();
		const pi = makePi();
		writeSchedule(automationsHome, "approval-task", "room-a", "0 9 * * 1", true);
		writeSchedule(automationsHome, "sibling-task", "room-a", "0 9 * * 1");

		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile({ automationsHome });
		await scheduler.tick(new Date("2026-01-05T09:00:00"));
		expect(scheduler.snapshot().spawnedRuns).toBeGreaterThan(0);
		await scheduler.flush();

		expect(pi.sent.length).toBe(1);
		expect(pi.sent[0]?.message).toContain("sibling-task");
	});

	it("records a spawned run exactly once and clears it after flush", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		const automationsHome = makeAutomationsHome();
		const pi = makePi();
		writeSchedule(automationsHome, "slow-task", "room-a", "0 9 * * 1");

		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile({ automationsHome });
		await scheduler.tick(new Date("2026-01-05T09:00:00"));

		// Exactly once: the run is spawned during the tick and not re-fired on a second pass.
		await scheduler.flush();
		await scheduler.tick(new Date("2026-01-05T09:00:00"));
		await scheduler.flush();
		expect(pi.sent.length).toBe(1);

		// Eventually: snapshot reflects the run after flush completes.
		const snapshot = scheduler.snapshot();
		expect(snapshot.activeRuns).toBe(0);
		expect(snapshot.spawnedRuns).toBe(0);
		expect(snapshot.queued).toBe(1);
	});

	it("includes the current minute once, not minutes before creation, and isolates bad cron", async () => {
		process.env.AUTOMATIONS_WORKSPACE_ID = "room-a";
		const now = new Date("2026-01-05T09:00:30");
		vi.setSystemTime(now);
		const automationsHome = makeAutomationsHome();
		writeSchedule(automationsHome, "bad", "room-a", "99 8 * * *");
		writeSchedule(automationsHome, "new", "room-a", "0 8 * * *");
		appendFileSync(join(automationsHome, "schedules", "new.env"), `CREATED_AT=${new Date("2026-01-05T08:45:00").toISOString()}\n`);
		writeSchedule(automationsHome, "due", "room-a", "0 9 * * *");
		const pi = makePi();
		const scheduler = new PiScheduler(pi as never);
		await scheduler.start({ automationsHome });
		await scheduler.flush();
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]?.message).toContain("due");
		await scheduler.tick(now);
		await scheduler.flush();
		expect(pi.sent).toHaveLength(1);
		expect(scheduler.snapshot().lastError).toContain("schedule bad");
		await scheduler.stop();
	});

	it.each(["hub", "scheduler"])("timestamps catchup at startup, retires %s rejections and resumes after three pending skips", async (surface) => {
		process.env.AUTOMATIONS_WORKSPACE_ID = "room-a";
		process.env.PI_PRINCIPAL = "1";
		const now = new Date("2026-01-05T23:55:00");
		vi.setSystemTime(now);
		const automationsHome = makeAutomationsHome();
		const config = { automationsHome };
		writeSchedule(automationsHome, "daily", "room-a", "0 9 * * *", true);
		const scheduler = new PiScheduler(makePi() as never);
		await scheduler.start(config);
		await scheduler.flush();
		const [pending] = await listApprovalArtifacts(config);
		if (!pending?.slotKey) throw new Error("expected parked run");
		const slot = join(automationsHome, "schedule-runs", `daily.slot-${Buffer.from(pending.slotKey).toString("base64url")}.json`);
		expect(JSON.parse(readFileSync(slot, "utf8")).createdAt).toBe(now.toISOString());
		for (const day of [6, 7, 8]) {
			const tick = new Date(2026, 0, day, 9);
			vi.setSystemTime(tick);
			await scheduler.tick(tick);
			await scheduler.flush();
		}
		if (surface === "hub") await rejectAgentApproval(config, pending.requestId);
		else await rejectApproval(config, pending.requestId);
		expect(JSON.parse(readFileSync(slot, "utf8")).status).toBe("rejected");
		vi.setSystemTime(new Date(2026, 0, 9, 9));
		await scheduler.tick(new Date());
		await scheduler.flush();
		expect(existsSync(slot)).toBe(false);
		expect((await listApprovalArtifacts(config)).filter(a => a.status === "awaiting-approval")).toHaveLength(1);
		await scheduler.stop();
	});

	it.each(["busy", "turnover"])("retains expired rejection evidence during lock %s without blocking another due task", async (mode) => {
		process.env.AUTOMATIONS_WORKSPACE_ID = "room-a";
		vi.setSystemTime(new Date("2026-01-05T09:00:00"));
		const automationsHome = makeAutomationsHome();
		const config = { automationsHome };
		writeSchedule(automationsHome, "due", "room-a", "0 9 * * *");
		const old = new Date(0).toISOString();
		await writeApprovalArtifact(config, {
			version: 1, requestId: "blocked-old", runId: "old", taskId: "blocked", status: "rejected",
			createdAt: old, updatedAt: old, prompt: "fixture", slotKey: "2025-01-05T09:00", claimToken: "fixture-token-12345",
		});
		const dir = join(automationsHome, "schedule-runs");
		const lock = join(dir, ".latest-blocked.json.lock");
		const slot = join(dir, `blocked.slot-${Buffer.from("2025-01-05T09:00").toString("base64url")}.json`);
		writeFileSync(slot, JSON.stringify({
			taskId: "blocked", slotKey: "2025-01-05T09:00", token: "fixture-token-12345",
			status: "approval_pending", createdAt: old, updatedAt: old,
		}));
		const repair = vi.spyOn(slots, "rejectSlot");
		if (mode === "turnover") repair.mockRejectedValue(new Error("Unsafe advisory lock changed during inspection"));
		else writeFileSync(lock, JSON.stringify({ pid: 999999999, ownerId: "dead", createdAt: old }));
		const pi = makePi();
		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile(config);
		await scheduler.tick(new Date());
		await scheduler.flush();
		expect(pi.sent).toHaveLength(1);
		const artifact = join(dir, "awaiting-approval", "blocked-old.json");
		expect(existsSync(artifact)).toBe(true);
		expect(scheduler.snapshot().lastError).toContain("Deferred rejection cleanup for blocked");
		expect(JSON.parse(readFileSync(slot, "utf8")).status).toBe("approval_pending");
		repair.mockRestore();
		if (mode === "busy") rmSync(lock);
		await listApprovalArtifacts(config);
		expect(JSON.parse(readFileSync(slot, "utf8")).status).toBe("rejected");
		expect(existsSync(artifact)).toBe(false);
		await scheduler.stop();
	});

	it("start() catchup fires a missed run immediately", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		vi.setSystemTime("2026-01-06T09:00:00Z");
		const automationsHome = makeAutomationsHome();
		const pi = makePi();
		writeSchedule(automationsHome, "catchup-task", "room-a", "0 9 * * 1");

		const scheduler = new PiScheduler(pi as never);
		await scheduler.start({ automationsHome });
		await scheduler.flush();

		expect(pi.sent.length).toBe(1);
		expect(pi.sent[0]?.message).toContain("catchup-task");
		await scheduler.stop();
	});

	it("does not replay a catchup slot after a scheduler restart", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		vi.setSystemTime("2026-01-06T09:00:00Z");
		const automationsHome = makeAutomationsHome();
		writeSchedule(automationsHome, "restart-task", "room-a", "0 9 * * 1");

		const firstPi = makePi();
		const firstScheduler = new PiScheduler(firstPi as never);
		await firstScheduler.start({ automationsHome });
		await firstScheduler.flush();
		await firstScheduler.stop();

		const secondPi = makePi();
		const secondScheduler = new PiScheduler(secondPi as never);
		await secondScheduler.start({ automationsHome });
		await secondScheduler.flush();
		await secondScheduler.stop();

		expect(firstPi.sent).toHaveLength(1);
		expect(secondPi.sent).toHaveLength(0);
	});

	it("deduplicates each task independently during one catchup", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		vi.setSystemTime("2026-01-06T09:00:00Z");
		const automationsHome = makeAutomationsHome();
		writeSchedule(automationsHome, "first-task", "room-a", "0 9 * * 1");
		writeSchedule(automationsHome, "second-task", "room-a", "0 9 * * 1");

		const pi = makePi();
		const scheduler = new PiScheduler(pi as never);
		await scheduler.start({ automationsHome });
		await scheduler.flush();
		await scheduler.tick(new Date("2026-01-06T09:00:00Z"));
		await scheduler.flush();
		await scheduler.stop();

		expect(pi.sent).toHaveLength(2);
		expect(pi.sent.map((sent) => sent.message)).toEqual(expect.arrayContaining([
			expect.stringContaining("first-task"),
			expect.stringContaining("second-task"),
		]));
	});

	it("does not replace a genuinely missed slot with a clock-edge duplicate", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		const automationsHome = makeAutomationsHome();
		const pi = makePi();
		writeSchedule(automationsHome, "edge-task", "room-a", "0 9 * * 1");
		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile({ automationsHome });

		await scheduler.tick(new Date("2026-01-05T09:00:59.999Z"));
		await scheduler.flush();
		await scheduler.tick(new Date("2026-01-05T09:01:00.001Z"));
		await scheduler.flush();
		await scheduler.stop();

		expect(pi.sent).toHaveLength(1);
	});

	it("ignores an out-of-order older tick after a newer slot was delivered", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		const automationsHome = makeAutomationsHome();
		const pi = makePi();
		writeSchedule(automationsHome, "ordered-task", "room-a", "* * * * *");
		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile({ automationsHome });

		await scheduler.tick(new Date("2026-01-05T09:01:00Z"));
		await scheduler.flush();
		await scheduler.tick(new Date("2026-01-05T09:00:00Z"));
		await scheduler.flush();
		await scheduler.stop();

		expect(pi.sent).toHaveLength(1);
	});

	it("catchup prevents duplicate fire on the first tick", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		const automationsHome = makeAutomationsHome();
		const pi = makePi();
		writeSchedule(automationsHome, "once-task", "room-a", "0 9 * * 1");

		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile({ automationsHome });
		await scheduler.tick(new Date("2026-01-05T09:00:00"));
		await scheduler.flush();
		await scheduler.tick(new Date("2026-01-05T09:00:00"));
		await scheduler.flush();

		expect(pi.sent.length).toBe(1);
	});

	it("spawned run completes after tick returns", async () => {
		process.env[AUTOMATIONS_WORKSPACE_ID_ENV] = "room-a";
		const automationsHome = makeAutomationsHome();
		const pi = makePi();
		writeSchedule(automationsHome, "after-tick", "room-a", "0 9 * * 1");

		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile({ automationsHome });

		const tickPromise = scheduler.tick(new Date("2026-01-05T09:00:00"));
		expect(pi.sent.length).toBe(0);
		await tickPromise;
		await scheduler.flush();
		expect(pi.sent.length).toBe(1);
	});
});
