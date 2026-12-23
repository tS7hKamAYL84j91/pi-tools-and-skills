/** Continuation run-state persistence for the pi-automations pi-scheduler. */

import type { ScheduleRunHistory, ScheduleRunOutcome } from "../../lib/automations-run-state.js";
import { loadRunState as loadSharedRunState, saveRunState as saveSharedRunState } from "../../lib/automations-run-state.js";
export { appendRunHistory, loadRunHistory, type ScheduleRunHistoryEntry, type ScheduleRunOutcome } from "../../lib/automations-run-state.js";
import type { ScheduleRunState } from "../../lib/automations-run-state.js";
import type { AutomationsConfig, ScheduleEntry } from "./types.js";

export type { ScheduleRunState } from "../../lib/automations-run-state.js";

export async function loadRunState(config: AutomationsConfig, taskId: string): Promise<ScheduleRunState | undefined> {
	try {
		return await loadSharedRunState(config, taskId);
	} catch (error: unknown) {
		if (error instanceof Error) throw normalizeAutomationsStoreError(error);
		throw error;
	}
}

export async function saveRunState(config: AutomationsConfig, taskId: string, state: ScheduleRunState): Promise<void> {
	try {
		await saveSharedRunState(config, taskId, state);
	} catch (error: unknown) {
		if (error instanceof Error) throw normalizeAutomationsStoreError(error);
		throw error;
	}
}

function normalizeAutomationsStoreError(error: Error): Error {
	if (error.message.includes("Refusing symlinked path component")) {
		return new Error(error.message.replace("Refusing symlinked path component", "Refusing symlinked Automations path component"));
	}
	if (error.message.includes("Refusing symlinked root")) {
		return new Error(error.message.replace("Refusing symlinked root", "Refusing symlinked Automations root"));
	}
	return error;
}

const STALE_DAYS = 7;
const MAX_SUMMARY_CHARS = 500;
const MAX_NEXT_ACTION_CHARS = 200;
const MAX_INJECTED_CHARS = 750;
export function countRecentOutcomes(history: ScheduleRunHistory, outcome: ScheduleRunOutcome, lookback: number): number {
	let count = 0;
	for (let i = history.entries.length - 1; i >= 0 && count < lookback; i--) {
		if (history.entries[i]?.outcome === outcome) count++;
		else break;
	}
	return count;
}

export interface PriorSummary {
	readonly runId: string;
	readonly text: string;
	readonly stale: boolean;
}

export async function readPriorSummary(
	config: AutomationsConfig,
	schedule: ScheduleEntry,
	now: Date,
): Promise<PriorSummary | undefined> {
	if (!schedule.continuation) return undefined;
	const state = await loadRunState(config, schedule.taskId);
	if (!state || state.status !== "complete" || !state.summary) return undefined;

	const nowMs = now.getTime();
	const completedMs = state.completedAt ? Date.parse(state.completedAt) : Number.NaN;
	const stale = Number.isNaN(completedMs) || (nowMs - completedMs) / 86_400_000 > STALE_DAYS;

	const base = stale
		? `Prior run summary may be stale. Last completed: ${state.completedAt ?? "unknown"}.`
		: `Prior run (${state.runId}) summary:`;
	const summary = state.summary.slice(0, MAX_SUMMARY_CHARS);
	const nextAction = state.nextAction?.slice(0, MAX_NEXT_ACTION_CHARS);
	const parts = [base, summary];
	if (nextAction) parts.push(`Next action: ${nextAction}`);
	const text = parts.join("\n").slice(0, MAX_INJECTED_CHARS);
	return { runId: state.runId, text, stale };
}

export async function countContinuationReady(config: AutomationsConfig, schedules: ScheduleEntry[]): Promise<number> {
	let ready = 0;
	for (const schedule of schedules) {
		if (!schedule.continuation) continue;
		const state = await loadRunState(config, schedule.taskId);
		if (state?.status === "complete" && state.summary) ready++;
	}
	return ready;
}
