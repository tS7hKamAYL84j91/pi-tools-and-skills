/** Watch lifecycle, batching and metadata-only host notifications. */
import { watch } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildFirewatchUpdate, describeDirectoryChild, describeWatchedFiles, type FirewatchUpdate } from "./file-metadata.js";
import type { FileWatchConfig, WatchedFileDescription, WatcherRuntimeState } from "./types.js";

export { buildFirewatchUpdate, describeWatchedFiles } from "./file-metadata.js";

/** Aggregate cap across debounce timers and retained batch paths. */
const MAX_PENDING_PATHS = 256;
export function createRuntimeState(): WatcherRuntimeState {
	return { fileWatchers: new Map(), timers: new Map(), batchTimer: undefined, batchWindowStart: undefined, batchChanges: new Map(), files: [], config: undefined, eventCount: 0, overflowEvents: 0 };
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

export function stopFileWatch(state: WatcherRuntimeState): void {
	for (const timer of state.timers.values()) clearTimeout(timer.handle);
	state.timers.clear();
	if (state.batchTimer) {
		clearTimeout(state.batchTimer);
	}
	state.batchTimer = undefined;
	state.batchWindowStart = undefined;
	state.batchChanges.clear();
	state.overflowEvents = 0;
	for (const handles of state.fileWatchers.values()) for (const handle of handles) handle.close();
	state.fileWatchers.clear();
}

function sendBatchUpdate(pi: ExtensionAPI, state: WatcherRuntimeState): void {
	state.batchTimer = undefined;
	if (!state.config || (state.batchChanges.size === 0 && state.overflowEvents === 0)) {
		state.batchWindowStart = undefined;
		return;
	}
	const windowStart = state.batchWindowStart ?? Date.now();
	const changes = [...state.batchChanges.values()].map((entry) => ({
		...buildFirewatchUpdate(entry.file, entry.eventType, state.config?.maxBytes),
		change_count: entry.changeCount,
	}));
	const batch: FirewatchBatch = {
		window_start: new Date(windowStart).toISOString(),
		window_end: new Date().toISOString(),
		changes,
		...(state.overflowEvents ? { overflow_events: state.overflowEvents } : {}),
	};
	state.overflowEvents = 0;
	state.batchChanges.clear();
	state.batchWindowStart = undefined;
	state.eventCount += changes.length;
	pi.sendMessage({ customType: "firewatch_batch", content: formatBatchMessage(batch), display: false, details: batch }, { triggerTurn: state.config.triggerTurn });
}

function admitPath(pi: ExtensionAPI, state: WatcherRuntimeState, path: string): boolean {
	if (state.timers.has(path) || state.batchChanges.has(path)) return true;
	if (new Set([...state.timers.keys(), ...state.batchChanges.keys()]).size < MAX_PENDING_PATHS) return true;
	state.overflowEvents = Math.min(Number.MAX_SAFE_INTEGER, state.overflowEvents + 1);
	startBatchTimer(pi, state);
	return false;
}

function startBatchTimer(pi: ExtensionAPI, state: WatcherRuntimeState): void {
	if (!state.config) return;
	state.batchWindowStart ??= Date.now();
	state.batchTimer ??= setTimeout(() => sendBatchUpdate(pi, state), state.config.batchWindowMs);
}

export function queueBatchUpdate(pi: ExtensionAPI, state: WatcherRuntimeState, file: WatchedFileDescription, eventType: string): void {
	if (!state.config || file.status !== "watching" || !file.realPath) return;
	if (!admitPath(pi, state, file.realPath)) return;
	const existing = state.batchChanges.get(file.realPath);
	state.batchChanges.set(file.realPath, {
		file,
		eventType,
		changeCount: (existing?.changeCount ?? 0) + 1,
	});
	startBatchTimer(pi, state);
}

function scheduleFileUpdate(pi: ExtensionAPI, state: WatcherRuntimeState, file: WatchedFileDescription, eventType: string): void {
	if (!state.config || file.status !== "watching" || !file.realPath) return;
	if (!admitPath(pi, state, file.realPath)) return;
	const existing = state.timers.get(file.realPath);
	if (existing) clearTimeout(existing.handle);
	const handle = setTimeout(() => {
		if (file.realPath) state.timers.delete(file.realPath);
		queueBatchUpdate(pi, state, file, eventType);
	}, state.config.debounceMs);
	state.timers.set(file.realPath, { handle, configuredPath: file.configuredPath });
}

function sameWatchedName(filename: string | Buffer | null, watchedName: string): boolean {
	return !filename || filename.toString() === watchedName;
}

interface RestartFileWatchArgs {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly config: FileWatchConfig;
	readonly state: WatcherRuntimeState;
	readonly configuredPath: string;
	readonly event: string;
}

function restartFileWatch(args: RestartFileWatchArgs): void {
	// Targeted restart: re-resolve only the retargeted file and rebuild its
	// watchers, preserving unrelated queued timers and batch events.
	const index = args.state.files.findIndex((entry) => entry.configuredPath === args.configuredPath);
	if (index < 0) return;
	const [file] = describeWatchedFiles(args.ctx.cwd, { ...args.config, watch: [args.configuredPath] });
	if (!file) return;
	const previous = args.state.files[index]?.realPath;
	if (previous && previous !== file.realPath) {
		const timer = args.state.timers.get(previous);
		if (timer?.configuredPath === args.configuredPath) {
			clearTimeout(timer.handle);
			args.state.timers.delete(previous);
		}
		if (args.state.batchChanges.get(previous)?.file.configuredPath === args.configuredPath) {
			args.state.batchChanges.delete(previous);
		}
	}
	args.state.files[index] = file;
	for (const handle of args.state.fileWatchers.get(args.configuredPath) ?? []) handle.close();
	args.state.fileWatchers.delete(args.configuredPath);
	watchFile(args.pi, args.ctx, args.config, args.state, file);
	scheduleFileUpdate(args.pi, args.state, file, args.event);
}

function watchFile(pi: ExtensionAPI, ctx: ExtensionContext, config: FileWatchConfig, state: WatcherRuntimeState, file: WatchedFileDescription): void {
	if (file.status !== "watching" || !file.realPath) return;
	const addWatcher = (dir: string, listener: (event: string, filename: string | Buffer | null) => void) => {
		const handle = (state.watchFactory ?? watch)(dir, listener);
		let handles = state.fileWatchers.get(file.configuredPath);
		if (!handles) {
			handles = [];
			state.fileWatchers.set(file.configuredPath, handles);
		}
		handles.push(handle);
	};
	if (file.isDirectory) {
		// Non-recursive directory watch: child events are mapped to per-file
		// entries through the same debounce/batch pipeline. No listing or scan.
		addWatcher(file.realPath, (event, filename) => {
			if (!filename) return;
			const child = describeDirectoryChild(file, filename.toString());
			if (child) scheduleFileUpdate(pi, state, child, event);
		});
		return;
	}
	const targetName = file.realPath.split(/[\\/]/).pop();
	if (targetName) {
		addWatcher(dirname(file.realPath), (event, filename) => {
			if (sameWatchedName(filename, targetName)) scheduleFileUpdate(pi, state, file, event);
		});
	}
	if (file.symlink && config.followSymlinks) {
		const linkName = file.absolutePath.split(/[\\/]/).pop();
		if (linkName) {
			addWatcher(dirname(file.absolutePath), (event, filename) => {
				if (sameWatchedName(filename, linkName)) restartFileWatch({ pi, ctx, config, state, configuredPath: file.configuredPath, event });
			});
		}
	}
}

export function startFileWatch(pi: ExtensionAPI, ctx: ExtensionContext, config: FileWatchConfig, state: WatcherRuntimeState): WatchedFileDescription[] {
	stopFileWatch(state);
	state.config = config;
	state.files = describeWatchedFiles(ctx.cwd, config);
	for (const file of state.files) watchFile(pi, ctx, config, state, file);
	return state.files;
}
