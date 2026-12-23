/** Approval integration for scheduled runs. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimApproval, readApprovalArtifact, writeApprovalArtifact } from "./approval-inbox.js";
import { saveRunState } from "./scheduler-run-state.js";
import { isoUtc } from "./store-paths.js";
import type { AutomationsConfig, ScheduleEntry } from "./types.js";

// Keep the heuristic aligned with real mutating actions. Require the literal `git`
// verb for push/commit/merge so read-only phrases like "commit deltas" or
// "git log" do not false-positive.
const SENSITIVE_SCHEDULE_PATTERN = /\b(send\s+(?:an?\s+)?(?:email|message|request)|git\s+(?:push|commit|merge)|(?:access|read|use|retrieve)\s+(?:the\s+)?(?:secret|credential|token|password)|repo(?:sitory)?\s+mutation)\b/i;

export function requiresPrincipalApproval(schedule: ScheduleEntry, prompt: string): boolean {
	return schedule.approvalRequired === true || SENSITIVE_SCHEDULE_PATTERN.test(prompt);
}

interface ApprovalGateResult {
	approvalRequestId: string | undefined;
	approved: boolean;
	parked: boolean;
}

export async function openApprovalGate(
	args: {
		pi: ExtensionAPI;
		config: AutomationsConfig;
		schedule: ScheduleEntry;
		runId: string;
		prompt: string;
		now: Date;
		claimToken?: string;
		slotKey?: string;
	},
): Promise<ApprovalGateResult> {
	const approvalRequestId = `${args.schedule.taskId}-${args.runId}`;
	// Publish the decision artifact last: an immediate rejection must not be overwritten.
	const startedAt = isoUtc(args.now);
	await saveRunState(args.config, args.schedule.taskId, {
		taskId: args.schedule.taskId,
		runId: args.runId,
		requestId: approvalRequestId,
		status: "awaiting-approval",
		startedAt,
		lastUpdatedAt: startedAt,
	});
	const gate = await claimApproval({
		config: args.config,
		required: true,
		requestId: approvalRequestId,
		taskId: args.schedule.taskId,
		runId: args.runId,
		prompt: args.prompt,
		claimToken: args.claimToken,
		slotKey: args.slotKey,
	});
	if (gate.parked) {
		return { approvalRequestId, approved: false, parked: true };
	}
	if (!gate.approved) {
		return { approvalRequestId, approved: false, parked: false };
	}
	return { approvalRequestId, approved: true, parked: false };
}

export async function finalizeApproval(
	config: AutomationsConfig,
	approvalRequestId: string | undefined,
	status: "complete" | "interrupted",
): Promise<void> {
	if (!approvalRequestId) return;
	const approval = await readApprovalArtifact(config, approvalRequestId);
	if (approval?.status === "approved") {
		await writeApprovalArtifact(config, {
			...approval,
			status: status === "complete" ? "completed" : "deferred",
			updatedAt: isoUtc(),
		});
	}
}
