/** Watch lifecycle, batching and metadata-only host notifications. */
import { watch } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildFirewatchUpdate, describeDirectoryChild, describeWatchedFiles, type FirewatchUpdate } from "./file-metadata.js";
import type { FileWatchConfig, WatchedFileDescription, WatcherRuntimeState, WatchFactory } from "./types.js";

export { buildFirewatchUpdate, describeWatchedFiles } from "./file-metadata.js";

/** Aggregate cap across debounce timers and retained batch paths. */
const MAX_PENDING_PATHS = 256;
export function createRuntimeState(): WatcherRuntimeState {
	return { watchers: [], timers: new Map(), batchTimer: undefined, batchWindowStart: undefined, batchChanges: new Map(), files: [], config: undefined, eventCount: 0, overflowEvents: 0 };
}

export function renderStatus(config: FileWatchConfig, files: readonly WatchedFileDescription[], state: WatcherRuntimeState): string {
	return `File watch: ${files.filter((file) => file.status === "watching").length}/${config.watch.length} watching, events=${state.eventCount}`;
}

export function formatWatchList(files: readonly WatchedFileDescription[]): string {
	if (files.length === 0) return "No file watch files configured.";
	return files.map((file) => `- ${file.status}: ${file.configuredPath}${file.isDirectory ? " (dir)" : ""}${file.external ? " (external)" : ""}${file.symlink ? " (symlink)" : ""}${file.error ? ` — ${file.error}` : ""}`).join("\n");
}

interface FirewatchBatch {
	window_start: string;
	window_end: string;
	changes: FirewatchUpdate[];
	overflow_events?: number;
}

export function formatChangeMessage(update: FirewatchUpdate): string {
	const lines = [
		"firewatch_update",
		`path: ${update.path}`,
		`event: ${update.event}`,
	];
	if (update.hash) {
		lines.push(`hash: ${update.hash}`);
	}
	if (update.byte_size != null) {
		lines.push(`byte_size: ${update.byte_size}`);
	}
	if (update.mtime) {
		lines.push(`mtime: ${update.mtime}`);
	}
	if (update.target) {
		lines.push(`target: ${update.target}`);
	}
	return lines.join("\n");
}

function formatBatchMessage(batch: FirewatchBatch): string {
	return [
		"firewatch_batch",
		`window_start: ${batch.window_start}`,
		`window_end: ${batch.window_end}`,
		`changes: ${batch.changes.length}`,
		...(batch.overflow_events ? [`overflow_events: ${batch.overflow_events} (pending path limit; events omitted)`] : []),
		...batch.changes.map((change) => `- ${change.path} event=${change.event} change_count=${change.change_count ?? 1}`),
	].join("\n");
}

function resetBatch(state: WatcherRuntimeState): void {
	if (state.batchTimer) clearTimeout(state.batchTimer);
	state.batchTimer = undefined;
	state.batchWindowStart = undefined;
	state.batchChanges.clear();
	state.overflowEvents = 0;
}

export function stopFileWatch(state: WatcherRuntimeState): void {
	for (const timer of state.timers.values()) clearTimeout(timer);
	state.timers.clear();
	resetBatch(state);
	for (const watcher of state.watchers) watcher.close();
	state.watchers = [];
}

function sendBatchUpdate(pi: ExtensionAPI, state: WatcherRuntimeState): void {
	const { config } = state;
	if (!config || (state.batchChanges.size === 0 && state.overflowEvents === 0)) return;
	const windowStart = state.batchWindowStart ?? Date.now();
	const changes = [...state.batchChanges.values()].map((entry) => ({
		...buildFirewatchUpdate(entry.file, entry.eventType, config.maxBytes),
		change_count: entry.changeCount,
	}));
	const batch: FirewatchBatch = {
		window_start: new Date(windowStart).toISOString(),
		window_end: new Date().toISOString(),
		changes,
		...(state.overflowEvents ? { overflow_events: state.overflowEvents } : {}),
	};
	resetBatch(state);
	state.eventCount += changes.length;
	pi.sendMessage({ customType: "firewatch_batch", content: formatBatchMessage(batch), display: false, details: batch }, { triggerTurn: config.triggerTurn });
}

function canQueuePath(state: WatcherRuntimeState, path: string): boolean {
	if (state.timers.has(path) || state.batchChanges.has(path)) return true;
	let pending = state.timers.size;
	for (const retainedPath of state.batchChanges.keys()) {
		if (!state.timers.has(retainedPath)) pending++;
	}
	return pending < MAX_PENDING_PATHS;
}

function enqueueUpdate(pi: ExtensionAPI, state: WatcherRuntimeState, file: WatchedFileDescription, eventType: string, debounce: boolean): void {
	const { config } = state;
	const path = file.realPath;
	if (!config || file.status !== "watching" || !path) return;
	if (!canQueuePath(state, path)) {
		state.overflowEvents = Math.min(Number.MAX_SAFE_INTEGER, state.overflowEvents + 1);
	} else if (debounce) {
		const existing = state.timers.get(path);
		if (existing) clearTimeout(existing);
		state.timers.set(path, setTimeout(() => {
			state.timers.delete(path);
			queueBatchUpdate(pi, state, file, eventType);
		}, config.debounceMs));
		return;
	} else {
		const existing = state.batchChanges.get(path);
		state.batchChanges.set(path, { file, eventType, changeCount: (existing?.changeCount ?? 0) + 1 });
	}
	state.batchWindowStart ??= Date.now();
	state.batchTimer ??= setTimeout(() => sendBatchUpdate(pi, state), config.batchWindowMs);
}

export function queueBatchUpdate(pi: ExtensionAPI, state: WatcherRuntimeState, file: WatchedFileDescription, eventType: string): void {
	enqueueUpdate(pi, state, file, eventType, false);
}

export function startFileWatch(pi: ExtensionAPI, ctx: ExtensionContext, config: FileWatchConfig, state: WatcherRuntimeState): WatchedFileDescription[] {
	stopFileWatch(state);
	state.config = config;
	state.files = describeWatchedFiles(ctx.cwd, config);

	function subscribe(path: string, onEvent: Parameters<WatchFactory>[1]): void {
		state.watchers.push((state.watchFactory ?? watch)(path, onEvent));
	}

	function watchEntry(path: string, onEvent: (event: string) => void): void {
		const name = path.split(/[\\/]/).pop();
		if (!name) return;
		subscribe(dirname(path), (event, filename) => {
			if (!filename || filename.toString() === name) onEvent(event);
		});
	}

	function schedule(file: WatchedFileDescription, event: string): void {
		enqueueUpdate(pi, state, file, event, true);
	}

	for (const file of state.files) {
		if (file.status !== "watching" || !file.realPath) continue;
		if (file.isDirectory) {
			// Discover direct children from events only; never list the directory.
			subscribe(file.realPath, (event, filename) => {
				if (!filename) return;
				const child = describeDirectoryChild(file, filename.toString());
				if (child) schedule(child, event);
			});
			continue;
		}
		watchEntry(file.realPath, (event) => schedule(file, event));
		if (file.symlink && config.followSymlinks) {
			watchEntry(file.absolutePath, (event) => {
				const restarted = startFileWatch(pi, ctx, config, state);
				const replacement = restarted.find((entry) => entry.configuredPath === file.configuredPath);
				if (replacement) schedule(replacement, event);
			});
		}
	}
	return state.files;
}
