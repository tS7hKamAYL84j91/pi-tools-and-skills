/** Persistent, secret-free scheduler slot reservation state. */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ConfinedStore } from "./confined-store.js";
import { assertSafeId } from "./automations-paths.js";
import type { AutomationsConfig } from "./automations-types.js";

type SlotStatus =
	| "reserved"
	| "approval_pending"
	| "rejected"
	| "deferred"
	| "admitted"
	| "host_called"
	| "host_call_returned"
	| "failed_pre_handoff"
	| "uncertain";

export interface SlotClaim {
	readonly taskId: string;
	readonly slotKey: string;
	readonly token: string;
}

export interface ScheduleSlotState {
	claim(schedule: { taskId: string }, key: string, now: Date): Promise<SlotClaim | undefined>;
	setApprovalPending(claim: SlotClaim, now: Date): Promise<boolean>;
	approve(claim: SlotClaim, now: Date): Promise<boolean>;
	admit(claim: SlotClaim, now: Date): Promise<boolean>;
	markHostCalled(claim: SlotClaim, now: Date): Promise<boolean>;
	markHostCallReturned(claim: SlotClaim, now: Date): Promise<boolean>;
	markFailedPreHandoff(claim: SlotClaim, now: Date): Promise<boolean>;
	markUncertain(claim: SlotClaim, now: Date): Promise<boolean>;
}

interface SlotRecord extends SlotClaim {
	readonly status: SlotStatus;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly attemptId?: string;
}

function slotPath(config: AutomationsConfig, taskId: string, slotKey: string): string {
	assertSafeId("task id", taskId);
	const encodedSlot = Buffer.from(slotKey).toString("base64url");
	return join(config.automationsHome, "schedule-runs", `${taskId}.slot-${encodedSlot}.json`);
}

async function storeFor(config: AutomationsConfig): Promise<ConfinedStore> {
	return await ConfinedStore.openRoot(config.automationsHome) ?? await ConfinedStore.createRoot(config.automationsHome);
}

function isSlotStatus(value: unknown): value is SlotStatus {
	return value === "reserved" || value === "approval_pending" || value === "rejected" || value === "deferred" ||
		value === "admitted" || value === "host_called" || value === "host_call_returned" ||
		value === "failed_pre_handoff" || value === "uncertain";
}

function parseRecord(raw: string, taskId?: string, slotKey?: string): SlotRecord | undefined {
	try {
		const value = JSON.parse(raw) as unknown;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const item = value as Record<string, unknown>;
		if ((taskId !== undefined && item.taskId !== taskId) || (slotKey !== undefined && item.slotKey !== slotKey) || typeof item.taskId !== "string" || typeof item.slotKey !== "string" || typeof item.token !== "string" || item.token.length < 16 ||
			!isSlotStatus(item.status) || typeof item.createdAt !== "string" || typeof item.updatedAt !== "string" ||
			Number.isNaN(Date.parse(item.createdAt)) || Number.isNaN(Date.parse(item.updatedAt))) return undefined;
		if (item.attemptId !== undefined && typeof item.attemptId !== "string") return undefined;
		// SAFETY: each field is validated above; the cast preserves the readonly domain shape.
		return item as unknown as SlotRecord;
	} catch {
		return undefined;
	}
}

async function readRecord(store: ConfinedStore, path: string, taskId?: string, slotKey?: string): Promise<SlotRecord | undefined> {
	const raw = await store.readOptionalFile(path);
	return raw === undefined ? undefined : parseRecord(raw, taskId, slotKey);
}

function indexPath(config: AutomationsConfig, taskId: string): string {
	assertSafeId("task id", taskId);
	return join(config.automationsHome, "schedule-runs", `.latest-${taskId}.json`);
}

// Under the task index lock. Import legacy receipts once, then sweep at most daily.
async function latestDelivered(store: ConfinedStore, config: AutomationsConfig, taskId: string, now: Date, delivered?: string): Promise<string> {
	const path = indexPath(config, taskId);
	const raw = await store.readOptionalFile(path);
	const index: unknown = raw === undefined ? { latest: "", swept: "" } : JSON.parse(raw);
	if (!index || typeof index !== "object" || !("latest" in index) || !("swept" in index)
		|| typeof index.latest !== "string" || typeof index.swept !== "string") throw new Error("Invalid schedule slot index");
	const day = now.toISOString().slice(0, 10);
	let latest: string = index.latest;
	if (delivered && delivered > latest) latest = delivered;
	if (index.swept >= day) {
		if (latest !== index.latest) await store.writePrivateFileAtomic(path, JSON.stringify({ latest, swept: index.swept }));
		return latest;
	}

	const root = join(config.automationsHome, "schedule-runs");
	const prefix = `${taskId}.slot-`;
	const expired: string[] = [];
	const cutoff = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 16);
	for (const entry of await store.readDirectory(root)) {
		if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith(".json")) continue;
		const encoded = entry.name.slice(prefix.length, -".json".length);
		const candidate = Buffer.from(encoded, "base64url").toString("utf8");
		if (Buffer.from(candidate).toString("base64url") !== encoded || (raw !== undefined && candidate >= cutoff)) continue;
		const file = join(root, entry.name);
		const record = await readRecord(store, file, taskId, candidate);
		if (!record) continue;
		if (record.status === "host_call_returned" && candidate > latest) latest = candidate;
		if (candidate < cutoff && ["host_call_returned", "failed_pre_handoff", "rejected"].includes(record.status)) expired.push(file);
	}
	// Persist the replay fence before deleting any receipt it replaces.
	await store.writePrivateFileAtomic(path, JSON.stringify({ latest, swept: day }));
	await store.removePrivateFiles(expired);
	return latest;
}

interface TransitionArgs {
	readonly config: AutomationsConfig;
	readonly claim: SlotClaim;
	readonly expected: SlotStatus | readonly SlotStatus[];
	readonly status: SlotStatus;
	readonly now: Date;
}

async function transition(args: TransitionArgs, maxRetries?: number): Promise<boolean> {
	const { config, claim, expected, status, now } = args;
	const store = await storeFor(config);
	const path = slotPath(config, claim.taskId, claim.slotKey);
	return store.withAdvisoryLock(indexPath(config, claim.taskId), async () => {
		const current = await readRecord(store, path, claim.taskId, claim.slotKey);
		const expectedStatuses = Array.isArray(expected) ? expected : [expected];
		if (!current || current.token !== claim.token || !expectedStatuses.includes(current.status)) return false;
		if (status === "host_call_returned") await latestDelivered(store, config, claim.taskId, new Date(current.createdAt), claim.slotKey);
		const next: SlotRecord = { ...current, status, updatedAt: now.toISOString() };
		await store.writePrivateFileAtomic(path, `${JSON.stringify(next)}\n`);
		return true;
	}, { maxRetries });
}

export function rejectSlot(config: AutomationsConfig, claim: SlotClaim, maxRetries?: number): Promise<boolean> {
	return transition({ config, claim, expected: "approval_pending", status: "rejected", now: new Date() }, maxRetries);
}

export function createScheduleSlotState(getConfig: () => AutomationsConfig | undefined): ScheduleSlotState {
	return {
		claim: (schedule, key, now) => {
			const config = getConfig();
			return config ? claimScheduleSlot(config, schedule.taskId, key, now) : Promise.resolve(undefined);
		},
		setApprovalPending: (claim, now) => {
			const config = getConfig();
			return config ? transition({ config, claim, expected: "reserved", status: "approval_pending", now }) : Promise.resolve(false);
		},
		approve: (claim, now) => {
			const config = getConfig();
			return config ? transition({ config, claim, expected: "approval_pending", status: "admitted", now }) : Promise.resolve(false);
		},
		admit: (claim, now) => {
			const config = getConfig();
			return config ? transition({ config, claim, expected: "reserved", status: "admitted", now }) : Promise.resolve(false);
		},
		markHostCalled: (claim, now) => {
			const config = getConfig();
			return config ? transition({ config, claim, expected: "admitted", status: "host_called", now }) : Promise.resolve(false);
		},
		markHostCallReturned: (claim, now) => {
			const config = getConfig();
			return config ? transition({ config, claim, expected: "host_called", status: "host_call_returned", now }) : Promise.resolve(false);
		},
		markFailedPreHandoff: (claim, now) => {
			const config = getConfig();
			return config ? transition({ config, claim, expected: ["reserved", "admitted"], status: "failed_pre_handoff", now }) : Promise.resolve(false);
		},
		markUncertain: (claim, now) => {
			const config = getConfig();
			return config ? transition({ config, claim, expected: ["admitted", "host_called"], status: "uncertain", now }) : Promise.resolve(false);
		},
	};
}

async function claimScheduleSlot(config: AutomationsConfig, taskId: string, slotKey: string, now: Date): Promise<SlotClaim | undefined> {
	const store = await storeFor(config);
	const path = slotPath(config, taskId, slotKey);
	await store.ensurePrivateDir(join(config.automationsHome, "schedule-runs"));
	return store.withAdvisoryLock(indexPath(config, taskId), async () => {
		if (await latestDelivered(store, config, taskId, now) >= slotKey) return undefined;
		const claim: SlotClaim = { taskId, slotKey, token: randomUUID() };
		const timestamp = now.toISOString();
		const record: SlotRecord = { ...claim, status: "reserved", createdAt: timestamp, updatedAt: timestamp };
		return await store.writePrivateFileExclusive(path, `${JSON.stringify(record)}\n`) ? claim : undefined;
	});
}
