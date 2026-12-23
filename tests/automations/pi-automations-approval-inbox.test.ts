import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { describe, expect, it, afterEach, vi } from "vitest";
import { join } from "node:path";
import { appendRunHistory, loadRunHistory } from "../../extensions/pi-automations/scheduler-run-state.js";
import { approveAgentApproval, resumeAgentApproval } from "../../lib/automations-approval-inbox.js";
import { minuteKey } from "../../extensions/pi-automations/scheduler-util.js";
import { tmpdir } from "node:os";
import { PiScheduler } from "../../extensions/pi-automations/pi-scheduler.js";
import { approveApproval, countAwaitingApprovals, deferApproval, listApprovalArtifacts, parkApproval, readApprovalArtifact, rejectApproval } from "../../extensions/pi-automations/approval-inbox.js";
import { ConfinedStore } from "../../lib/confined-store.js";
import { registerAutomationsApprovalTools } from "../../extensions/pi-automations/tools-approval.js";
import { PANOPTICON_SPAWN_NAME_ENV } from "../../lib/agent-registry.js";
import type { ToolResult } from "../../lib/tool-result.js";

const homes: string[] = [];

const AUTOMATIONS_WORKSPACE_ID_ENV = "AUTOMATIONS_WORKSPACE_ID";
const PANOPTICON_SCOPE_ENV = "PI_PANOPTICON_SCOPE";

interface Deferred {
	readonly promise: Promise<void>;
	resolve(): void;
}

function deferred(): Deferred {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise?.() };
}

function delay(durationMs: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, durationMs));
}

interface RegisteredApprovalTool {
	readonly name: string;
	execute(
		id: string,
		params: { readonly requestId: string; readonly cwd?: string },
		signal: AbortSignal,
		onUpdate: () => void,
		ctx: { readonly cwd: string },
	): Promise<ToolResult>;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
	delete process.env.PI_PRINCIPAL;
	delete process.env[AUTOMATIONS_WORKSPACE_ID_ENV];
	delete process.env[PANOPTICON_SCOPE_ENV];
	delete process.env[PANOPTICON_SPAWN_NAME_ENV];
});

describe("Automations approval inbox", () => {
	it.each([
		{ hub: true, spent: true }, { hub: true, spent: false },
		{ hub: false, spent: true }, { hub: false, spent: false },
	])("parks durably and enforces budget at approval (hub: $hub, already spent: $spent)", async ({ hub, spent }) => {
		const home = join(tmpdir(), `pi-automations-approval-${process.pid}-${Date.now()}`);
		homes.push(home);
		const schedules = join(home, "schedules");
		await mkdir(schedules, { recursive: true });
		const promptPath = join(schedules, "gated.prompt");
		await writeFile(promptPath, "Run gated work.\n", "utf8");
		await writeFile(join(schedules, "gated.env"), [
			"RUN_BUDGET=1",
			"TASK_ID=gated",
			"TASK_NAME=Gated",
			"ROOM_ID=general",
			"WORKSPACE_ID=room-a",
			"CRON_EXPR=0 9 * * 1",
			`PROMPT_FILE=${promptPath}`,
			"APPROVAL_REQUIRED=1",
			"ENABLED=1",
			"",
		].join("\n"));
		process.env.AUTOMATIONS_WORKSPACE_ID = "room-a";
		delete process.env[PANOPTICON_SCOPE_ENV];
		delete process.env[PANOPTICON_SPAWN_NAME_ENV];
		const calls: string[] = [];
		const pi = { sendUserMessage(message: string) { calls.push(message); }, getSessionName() { return undefined; } };
		const scheduler = new PiScheduler(pi as never);
		await scheduler.reconcile({ automationsHome: home });
		const reads = vi.spyOn(ConfinedStore.prototype, "readOptionalFile");
		await scheduler.tick(new Date("2026-01-05T09:00:00"));
		await scheduler.flush();
		expect(reads.mock.calls.filter(([path]) => path.includes("gated.slot-"))).toHaveLength(1);
		reads.mockRestore();
		const artifacts = await listApprovalArtifacts({ automationsHome: home });
		expect(artifacts).toHaveLength(1);
		const requestId = artifacts[0]?.requestId;
		if (!requestId) throw new Error("approval artifact was not created");
		const artifact = await readApprovalArtifact({ automationsHome: home }, requestId);
		expect(artifact?.status).toBe("awaiting-approval");
		expect(requestId).toContain(`-${artifact?.runId}`);
		expect(scheduler.snapshot().awaitingApprovalCount).toBe(1);
		expect(calls).toHaveLength(0);
		expect(scheduler.snapshot().queued).toBe(0);
		expect(await readFile(join(home, "schedule-runs", "awaiting-approval", `${requestId}.json`), "utf8")).toContain("awaiting-approval");
		process.env.PI_PRINCIPAL = "1";
		const approve = hub ? approveAgentApproval : approveApproval;
		expect((await approve({ automationsHome: home }, requestId)).status).toBe("approved");
		if (spent) await appendRunHistory({ automationsHome: home }, "gated", { runId: "other", outcome: "queued", startedAt: new Date().toISOString() });
		const resume = () => hub ? resumeAgentApproval(pi as never, { automationsHome: home }, requestId) : scheduler.resumeApprovedRun({ automationsHome: home }, requestId);
		expect(await resume()).toBe(!spent);
		const history = await loadRunHistory({ automationsHome: home }, "gated");
		expect(history?.queuedCount).toBe(1);
		expect(history?.entries.at(-1)?.outcome).toBe(spent ? "skipped-budget" : "queued");
		if (spent) {
			expect(calls).toHaveLength(0);
			await scheduler.stop();
			return;
		}
		expect(calls).toHaveLength(1);
		const slotPath = join(home, "schedule-runs", `gated.slot-${Buffer.from(minuteKey(new Date("2026-01-05T09:00:00Z"))).toString("base64url")}.json`);
		expect(JSON.parse(await readFile(slotPath, "utf8")).status).toBe("host_call_returned");
		expect(await resume()).toBe(false);
		if (hub) {
			await scheduler.stop();
			return;
		}
		await scheduler.handleAgentEnd([{ role: "user", content: calls[0] }, { role: "assistant", content: "DONE: gated work." }]);
		expect((await readApprovalArtifact({ automationsHome: home }, requestId))?.status).toBe("completed");
		expect(scheduler.snapshot().awaitingApprovalCount).toBe(0);
		await scheduler.stop();
	});

	it("marks an ambiguous approval-resumed send uncertain without replay", async () => {
		const home = join(tmpdir(), `pi-automations-approval-uncertain-${process.pid}-${Date.now()}`);
		homes.push(home);
		const schedules = join(home, "schedules");
		await mkdir(schedules, { recursive: true });
		const promptPath = join(schedules, "gated.prompt");
		await writeFile(promptPath, "Run gated work.\n", "utf8");
		await writeFile(join(schedules, "gated.env"), [
			"TASK_ID=gated",
			"TASK_NAME=Gated",
			"ROOM_ID=general",
			"WORKSPACE_ID=room-a",
			"CRON_EXPR=0 9 * * 1",
			`PROMPT_FILE=${promptPath}`,
			"APPROVAL_REQUIRED=1",
			"ENABLED=1",
			"",
		].join("\n"));
		process.env.AUTOMATIONS_WORKSPACE_ID = "room-a";
		const scheduler = new PiScheduler({ sendUserMessage() { throw new Error("ambiguous host failure"); }, getSessionName() { return undefined; } } as never);
		await scheduler.reconcile({ automationsHome: home });
		await scheduler.tick(new Date("2026-01-05T09:00:00Z"));
		await scheduler.flush();
		const requestId = (await listApprovalArtifacts({ automationsHome: home }))[0]?.requestId;
		if (!requestId) throw new Error("approval artifact was not created");
		process.env.PI_PRINCIPAL = "1";
		await approveApproval({ automationsHome: home }, requestId);
		expect(await scheduler.resumeApprovedRun({ automationsHome: home }, requestId)).toBe(false);
		const slotPath = join(home, "schedule-runs", `gated.slot-${Buffer.from(minuteKey(new Date("2026-01-05T09:00:00Z"))).toString("base64url")}.json`);
		expect(JSON.parse(await readFile(slotPath, "utf8")).status).toBe("uncertain");
		expect(await scheduler.resumeApprovedRun({ automationsHome: home }, requestId)).toBe(false);
		await scheduler.stop();
	});

	it("never lists a terminal artifact the same call just pruned", async () => {
		const project = join(tmpdir(), `pi-automations-approval-prune-${process.pid}-${Date.now()}`);
		homes.push(project);
		const home = join(project, ".pi", "automations");
		const inbox = join(home, "schedule-runs", "awaiting-approval");
		await mkdir(inbox, { recursive: true });
		const old = new Date(Date.now() - 400 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
		const artifact = {
			version: 1,
			requestId: "expired-request",
			taskId: "task",
			runId: "run-1",
			claimToken: "0123456789abcdef0123",
			status: "rejected",
			prompt: "old",
			createdAt: old,
			updatedAt: old,
		};
		await writeFile(join(inbox, "expired-request.json"), `${JSON.stringify(artifact, null, 2)}\n`, "utf8");

		// Inside the newest-N window but past the age cutoff: deleted by retention,
		// so it must not come back in the same response either.
		expect(await listApprovalArtifacts({ automationsHome: home })).toEqual([]);
		expect(existsSync(join(inbox, "expired-request.json"))).toBe(false);
	});

	it("keeps a deferred approval decidable and counts it until it is decided", async () => {
		const project = join(tmpdir(), `pi-automations-approval-defer-${process.pid}-${Date.now()}`);
		homes.push(project);
		const home = join(project, ".pi", "automations");
		await mkdir(join(home, "workspace"), { recursive: true });
		await parkApproval({ config: { automationsHome: home }, taskId: "task", runId: "run", prompt: "prompt", requestId: "request" });
		process.env.PI_PRINCIPAL = "1";

		expect((await deferApproval({ automationsHome: home }, "request")).status).toBe("deferred");
		// Deferred means "not now": it stays pending and can still be decided.
		expect(await countAwaitingApprovals({ automationsHome: home })).toBe(1);
		const approved = await approveApproval({ automationsHome: home }, "request");
		expect(approved.status).toBe("approved");
		expect((await readApprovalArtifact({ automationsHome: home }, "request"))?.status).toBe("approved");
		expect(await countAwaitingApprovals({ automationsHome: home })).toBe(0);

		// Re-decision after a decision that already committed is a no-op, not a rewrite.
		expect((await rejectApproval({ automationsHome: home }, "request")).status).toBe("approved");
		expect((await readApprovalArtifact({ automationsHome: home }, "request"))?.status).toBe("approved");
	});

	it("returns a failed tool result when an approved run cannot resume", async () => {
		const project = join(tmpdir(), `pi-automations-approval-tool-${process.pid}-${Date.now()}`);
		homes.push(project);
		const home = join(project, ".pi", "automations");
		await mkdir(join(home, "workspace"), { recursive: true });
		await parkApproval({ config: { automationsHome: home }, taskId: "task", runId: "run", prompt: "prompt", requestId: "request" });
		process.env.PI_PRINCIPAL = "1";
		const tools = new Map<string, RegisteredApprovalTool>();
		const resumeApprovedRun = vi.fn(async () => false);
		registerAutomationsApprovalTools({
			registerTool(definition: RegisteredApprovalTool) {
				tools.set(definition.name, definition);
			},
		} as never, resumeApprovedRun);
		const approve = tools.get("automations_approval_approve");
		if (!approve) throw new Error("approval tool was not registered");

		const result = await approve.execute(
			"tool-call",
			{ requestId: "request", cwd: project },
			new AbortController().signal,
			() => {},
			{ cwd: process.cwd() },
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("could not be resumed");
		expect(resumeApprovedRun).toHaveBeenCalledOnce();
		expect((await readApprovalArtifact({ automationsHome: home }, "request"))?.status).toBe("approved");
	});

	it("keeps concurrent approve and reject results consistent with the final decision", async () => {
		const home = join(tmpdir(), `pi-automations-approval-decision-${process.pid}-${Date.now()}`);
		homes.push(home);
		await parkApproval({ config: { automationsHome: home }, taskId: "task", runId: "run", prompt: "prompt", requestId: "request" });
		process.env.PI_PRINCIPAL = "1";

		const results = await Promise.all([
			approveApproval({ automationsHome: home }, "request"),
			rejectApproval({ automationsHome: home }, "request"),
		]);
		const final = await readApprovalArtifact({ automationsHome: home }, "request");
		expect(final?.status === "approved" || final?.status === "rejected").toBe(true);
		expect(results.map((result) => result.status)).toEqual([final?.status, final?.status]);
		expect(existsSync(join(home, "schedule-runs", "awaiting-approval", "request.json.lock"))).toBe(false);
	});

	it("serializes concurrent reject and approve decisions before dispatch", async () => {
		const project = join(tmpdir(), `pi-automations-approval-race-${process.pid}-${Date.now()}`);
		homes.push(project);
		const home = join(project, ".pi", "automations");
		await mkdir(join(home, "workspace"), { recursive: true });
		await parkApproval({ config: { automationsHome: home }, taskId: "task", runId: "run", prompt: "prompt", requestId: "request" });
		process.env.PI_PRINCIPAL = "1";

		const rejectWriteStarted = deferred();
		const releaseRejectWrite = deferred();
		const originalWrite = ConfinedStore.prototype.writePrivateFileAtomic;
		let heldReject = false;
		vi.spyOn(ConfinedStore.prototype, "writePrivateFileAtomic").mockImplementation(async function(this: ConfinedStore, path, content) {
			const artifact = JSON.parse(content) as { readonly status?: unknown };
			if (artifact.status === "rejected" && !heldReject) {
				heldReject = true;
				rejectWriteStarted.resolve();
				await releaseRejectWrite.promise;
			}
			await originalWrite.call(this, path, content);
		});

		const tools = new Map<string, RegisteredApprovalTool>();
		const resumeApprovedRun = vi.fn(async () => true);
		registerAutomationsApprovalTools({
			registerTool(definition: RegisteredApprovalTool) {
				tools.set(definition.name, definition);
			},
		} as never, resumeApprovedRun);
		const reject = tools.get("automations_approval_reject");
		const approve = tools.get("automations_approval_approve");
		if (!reject || !approve) throw new Error("approval tools were not registered");
		const signal = new AbortController().signal;
		const context = { cwd: process.cwd() };

		const rejectPending = reject.execute("reject", { requestId: "request", cwd: project }, signal, () => {}, context);
		await rejectWriteStarted.promise;
		const approvePending = approve.execute("approve", { requestId: "request", cwd: project }, signal, () => {}, context);
		const approveState = await Promise.race([
			approvePending.then(() => "resolved" as const),
			delay(100).then(() => "blocked" as const),
		]);
		expect(approveState).toBe("blocked");
		expect(resumeApprovedRun).not.toHaveBeenCalled();

		releaseRejectWrite.resolve();
		await Promise.all([rejectPending, approvePending]);
		expect((await readApprovalArtifact({ automationsHome: home }, "request"))?.status).toBe("rejected");
		expect(resumeApprovedRun).not.toHaveBeenCalled();
	});

	it("requires principal authority for approval decisions", async () => {
		const home = join(tmpdir(), `pi-automations-approval-principal-${process.pid}-${Date.now()}`);
		homes.push(home);
		await mkdir(home, { recursive: true });
		await parkApproval({ config: { automationsHome: home }, taskId: "task", runId: "run", prompt: "prompt", requestId: "request" });
		await expect(approveApproval({ automationsHome: home }, "request")).rejects.toThrow(/principal authority/);
		process.env.PI_PRINCIPAL = "1";
		expect((await approveApproval({ automationsHome: home }, "request")).status).toBe("approved");
	});
});
