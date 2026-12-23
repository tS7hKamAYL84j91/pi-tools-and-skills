/** Dispatch and failure telemetry for one scheduled run. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readSchedule, withScheduleLock } from "./schedules.js";
import { isoUtc } from "./store-paths.js";
import { eligibleSession, runOncePerMinute, type RunOnceMetrics } from "./scheduler-run-once.js";
import type { RunExecutor, RunExecutionResult } from "./scheduler-run-queue.js";
import type { SlotClaim } from "./scheduler-slot-state.js";
import type { AutomationsConfig, ScheduleEntry } from "./types.js";

interface ScheduledRunDispatchContext {
	readonly pi: ExtensionAPI;
	readonly config: AutomationsConfig;
	readonly metrics: RunOnceMetrics;
	readonly canDispatch: () => boolean;
	readonly registerActiveRun: (runId: string, startedAt: string, approvalRequestId?: string) => void;
	readonly incrementAwaitingApproval: () => void;
}

async function dispatchScheduledRun(
	ctx: ScheduledRunDispatchContext,
	schedule: ScheduleEntry,
	now: Date,
	admit: () => Promise<boolean>,
	markApprovalPending: () => Promise<boolean>,
	claim?: SlotClaim,
): Promise<RunExecutionResult> {
	try {
		// The schedule may have changed while this run waited for the mutation lock.
		const current = await readSchedule(ctx.config, schedule.taskId);
		if (!current.enabled || current.taskId !== schedule.taskId || current.createdAt !== schedule.createdAt || current.cronExpr !== schedule.cronExpr) {
			return { outcome: "no-send", handoff: "not-started" };
		}
		const result = await runOncePerMinute({
			pi: ctx.pi,
			config: ctx.config,
			schedule: current,
			now,
			canDispatch: ctx.canDispatch,
			registerActiveRun: ctx.registerActiveRun,
			admit,
			markApprovalPending,
			claimToken: claim?.token,
			slotKey: claim?.slotKey,
		}, ctx.metrics);
		if (result.approvalRequestId && !result.queued) ctx.incrementAwaitingApproval();
		return { outcome: result.outcome, handoff: result.handoff, parked: result.reason === "awaiting_approval" };
	} catch (error) {
		ctx.metrics.failedCount++;
		ctx.metrics.lastFailedAt = isoUtc();
		ctx.metrics.lastTaskId = schedule.taskId;
		ctx.metrics.lastError = (error as Error).message;
		return { outcome: "failed", handoff: "unknown" };
	}
}

interface RunExecutorDeps {
	readonly pi: ExtensionAPI;
	readonly metrics: RunOnceMetrics;
	readonly workAccepting: () => boolean;
	readonly track: (work: Promise<unknown>) => void;
	readonly config: () => AutomationsConfig | undefined;
	readonly registerActiveRun: (taskId: string) => (runId: string, startedAt: string, approvalRequestId?: string) => void;
	readonly incrementAwaitingApproval: () => void;
}

/** Builds the run-queue executor: resolve current config, then dispatch one run. */
export function createRunExecutor(deps: RunExecutorDeps): RunExecutor {
	return {
		eligible: async (schedule) => {
			const config = deps.config();
			if (!config || !deps.workAccepting()) return false;
			return Boolean(await eligibleSession(deps.pi, config, schedule, deps.metrics));
		},
		execute: (schedule, now, admit, markApprovalPending, claim) => {
			const config = deps.config();
			if (!config) return Promise.resolve(undefined);
			return withScheduleLock(config, schedule.taskId, () => dispatchScheduledRun({
				pi: deps.pi,
				config,
				metrics: deps.metrics,
				canDispatch: deps.workAccepting,
				registerActiveRun: deps.registerActiveRun(schedule.taskId),
				incrementAwaitingApproval: deps.incrementAwaitingApproval,
			}, schedule, now, admit ?? (() => Promise.resolve(true)), markApprovalPending ?? (() => Promise.resolve(false)), claim));
		},
		track: work => deps.track(work.catch((error: unknown) => {
			deps.metrics.failedCount++;
			deps.metrics.lastFailedAt = isoUtc();
			deps.metrics.lastError = (error as Error).message;
		})),
	};
}