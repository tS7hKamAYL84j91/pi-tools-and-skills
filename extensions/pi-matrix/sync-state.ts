/**
 * Bound, integrity-checked Matrix sync cursor and consumed-event ID persistence.
 * Writes are atomic. Unreadable, corrupt, or mismatched checkpoints fail closed
 * without modifying or clearing the file.
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import {
	MAX_SYNC_CONSUMED_IDS,
	MAX_SYNC_EVENT_ID_LENGTH,
	type MatrixSyncCheckpoint,
	type SyncStateStore,
} from "./adapter.js";
import { isPlainObject } from "./primitives.js";

const MAX_CURSOR_LENGTH = 8192;
const CORRUPT = "Matrix sync checkpoint is unreadable or corrupt; refusing to start without it";

const validCursor = (v: unknown): v is string =>
	typeof v === "string" && v.length > 0 && v.length <= MAX_CURSOR_LENGTH;

const validIds = (v: unknown): v is string[] =>
	Array.isArray(v)
	&& v.length <= MAX_SYNC_CONSUMED_IDS
	&& v.every((id) => typeof id === "string" && id.length > 0 && id.length <= MAX_SYNC_EVENT_ID_LENGTH);

const digest = (value: unknown): string =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class FileSyncStateStore implements SyncStateStore {
	private readonly syncFile: string;
	private readonly binding: string;

	constructor(options: { storagePath: string; binding: readonly string[]; filename?: string }) {
		this.syncFile = join(options.storagePath, options.filename ?? "sync.json");
		this.binding = digest(options.binding);
	}

	async load(): Promise<MatrixSyncCheckpoint | null> {
		await this.rejectSymlink();
		try {
			const file = JSON.parse(await readFile(this.syncFile, "utf-8"));
			if (!isPlainObject(file) || !validCursor(file.nextBatch)) throw new Error(CORRUPT);
			// Legacy cursor-only files remain readable without integrity or prior-read history.
			if (Object.keys(file).length === 1) return { nextBatch: file.nextBatch, consumedEventIds: [] };
			if (file.version !== 1 || file.binding !== this.binding || !validIds(file.consumedEventIds)) {
				throw new Error(CORRUPT);
			}
			const checkpoint = { nextBatch: file.nextBatch, consumedEventIds: file.consumedEventIds };
			if (file.integrity !== digest([this.binding, checkpoint.nextBatch, checkpoint.consumedEventIds])) {
				throw new Error(CORRUPT);
			}
			return checkpoint;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw new Error(CORRUPT);
		}
	}

	async save(checkpoint: MatrixSyncCheckpoint): Promise<void> {
		if (!validCursor(checkpoint.nextBatch) || !validIds(checkpoint.consumedEventIds)) throw new Error(CORRUPT);
		await this.rejectSymlink();
		await mkdir(dirname(this.syncFile), { recursive: true, mode: 0o700 });
		const { nextBatch, consumedEventIds } = checkpoint;
		await writeFileAtomic(
			this.syncFile,
			JSON.stringify({
				nextBatch,
				consumedEventIds,
				version: 1,
				binding: this.binding,
				integrity: digest([this.binding, nextBatch, consumedEventIds]),
			}),
			{ mode: 0o600 },
		);
	}

	async reset(): Promise<void> {
		await this.rejectSymlink();
		try {
			await unlink(this.syncFile);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}

	private async rejectSymlink(): Promise<void> {
		const info = await lstat(this.syncFile).catch(() => null);
		if (info?.isSymbolicLink()) {
			throw new Error(`sync state path ${this.syncFile} is a symlink; refusing to read/write`);
		}
	}
}
