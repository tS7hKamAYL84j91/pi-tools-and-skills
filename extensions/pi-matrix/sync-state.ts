/**
 * Persistent Matrix sync cursor and recent consumed-event IDs.
 * Writes are atomic. An unreadable or corrupt file is left in place rather than
 * triggering a fresh catch-up or overwriting the last checkpoint.
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import { MAX_SYNC_CONSUMED_IDS, MAX_SYNC_EVENT_ID_LENGTH, type MatrixSyncCheckpoint, type SyncStateStore } from "./adapter.js";

interface FileSyncStateOptions {
	storagePath: string;
	binding: readonly string[];
	filename?: string;
}

const SYNC_FILENAME = "sync.json";
const MAX_CURSOR_LENGTH = 8192;
const CORRUPT = "Matrix sync checkpoint is unreadable or corrupt; refusing to start without it";

function validCursor(token: unknown): token is string {
	return typeof token === "string" && token.length > 0 && token.length <= MAX_CURSOR_LENGTH;
}

function validIds(ids: unknown): ids is string[] {
	return Array.isArray(ids) && ids.length <= MAX_SYNC_CONSUMED_IDS && ids.every(id =>
		typeof id === "string" && id.length > 0 && id.length <= MAX_SYNC_EVENT_ID_LENGTH);
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class FileSyncStateStore implements SyncStateStore {
	private readonly syncFile: string;
	private readonly binding: string;

	constructor(options: FileSyncStateOptions) {
		this.syncFile = join(options.storagePath, options.filename ?? SYNC_FILENAME);
		this.binding = digest(options.binding);
	}

	async load(): Promise<MatrixSyncCheckpoint | null> {
		await this.rejectSymlink(this.syncFile);
		try {
			const file = JSON.parse(await readFile(this.syncFile, "utf-8"));
			if (!file || !validCursor(file.nextBatch)) throw new Error(CORRUPT);
			// Legacy token-only files are readable, but have no integrity or replay history.
			if (Object.keys(file).length === 1) return { nextBatch: file.nextBatch, consumedEventIds: [] };
			if (file.version !== 1 || file.binding !== this.binding || !validIds(file.consumedEventIds)) throw new Error(CORRUPT);
			const checkpoint = { nextBatch: file.nextBatch, consumedEventIds: file.consumedEventIds };
			if (file.integrity !== digest([this.binding, checkpoint.nextBatch, checkpoint.consumedEventIds])) throw new Error(CORRUPT);
			return checkpoint;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw new Error(CORRUPT);
		}
	}

	async save(checkpoint: MatrixSyncCheckpoint): Promise<void> {
		if (!validCursor(checkpoint.nextBatch) || !validIds(checkpoint.consumedEventIds)) throw new Error(CORRUPT);
		await this.rejectSymlink(this.syncFile);
		// writeFileAtomic creates missing parents from the umask, which is usually
		// world-readable; create this one private instead. An existing directory is
		// left exactly as the operator configured it.
		await mkdir(dirname(this.syncFile), { recursive: true, mode: 0o700 });
		const { nextBatch, consumedEventIds } = checkpoint;
		await writeFileAtomic(this.syncFile, JSON.stringify({ nextBatch, consumedEventIds, version: 1,
			binding: this.binding, integrity: digest([this.binding, nextBatch, consumedEventIds]) }), { mode: 0o600 });
	}

	async reset(): Promise<void> {
		await this.rejectSymlink(this.syncFile);
		try {
			await unlink(this.syncFile);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				throw err;
			}
		}
	}

	private async rejectSymlink(path: string): Promise<void> {
		const info = await lstat(path).catch(() => null);
		if (info?.isSymbolicLink()) {
			throw new Error(`sync state path ${path} is a symlink; refusing to read/write`);
		}
	}
}
