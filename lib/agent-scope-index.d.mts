import type { BigIntStats } from "node:fs";

export const SCOPE_INDEX_DIR: string;
export function scopeIndexKey(record: {
	id: string;
	pid: number;
	name?: unknown;
	declared_name?: unknown;
	namespace?: unknown;
	kind?: unknown;
}): string | null;
export function recordStamp(stat: BigIntStats): string | null;
export function publishScopeIndex(
	registry: string,
	filename: string,
	route: string | null,
	written: BigIntStats,
): boolean;
export function removeScopeIndex(registry: string, filename: string): void;
export function indexedCandidates(
	registry: string,
	scope: string,
): {
	files: Array<{ filename: string; stamp: string; route: string }>;
	unchanged(): boolean;
} | null;
