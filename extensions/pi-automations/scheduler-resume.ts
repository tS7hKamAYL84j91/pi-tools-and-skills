/** Scheduler-local tracking around the shared approval delivery transaction. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resumeAgentApproval } from "../../lib/automations-approval-inbox.js";
import { readSchedule } from "./schedules.js";
import { isoUtc } from "./store-paths.js";
import type { AutomationsConfig } from "./types.js";

interface ActiveScheduledRun {
	readonly taskId: string;
	readonly runId: string;
	readonly startedAt: string;
	readonly approvalRequestId?: string;
}

export interface ResumeContext {
	pi: ExtensionAPI;
	workAccepting: () => boolean;
	metrics: {
		queuedCount: number;
		lastQueuedAt?: string;
		lastTaskId?: string;
		failedCount: number;
		lastFailedAt?: string;
		lastError?: string;
	};
	activeScheduledRuns: Map<string, ActiveScheduledRun>;
	decrementAwaitingApproval: () => void;
}

export async function resumeApprovedRunTracked(ctx: ResumeContext, config: AutomationsConfig, requestId: string): Promise<boolean> {
	const queued = await resumeAgentApproval(ctx.pi, config, requestId, {
		canDispatch: ctx.workAccepting,
		readSchedule: taskId => readSchedule(config, taskId),
		started: ({ taskId, runId, startedAt }) => {
			ctx.decrementAwaitingApproval();
			ctx.activeScheduledRuns.set(runId, { taskId, runId, startedAt, approvalRequestId: requestId });
			ctx.metrics.lastTaskId = taskId;
		},
		failed: ({ runId }, error) => {
			ctx.activeScheduledRuns.delete(runId);
			ctx.metrics.failedCount++;
			ctx.metrics.lastFailedAt = isoUtc();
			ctx.metrics.lastError = (error as Error).message;
		},
	});
	if (queued) {
		ctx.metrics.queuedCount++;
		ctx.metrics.lastQueuedAt = isoUtc();
	}
	return queued;
}
