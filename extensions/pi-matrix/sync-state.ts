/** Atomic, private, symlink-safe Matrix sync-token persistence. */

import { lstat, mkdir, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../lib/file-persistence.js";
import type { SyncStateStore } from "./adapter.js";

export class FileSyncStateStore implements SyncStateStore {
	private readonly syncFile: string;
	private readonly quarantineFile: string;

	constructor(options: { storagePath: string; filename?: string }) {
		this.syncFile = join(options.storagePath, options.filename ?? "sync.json");
		this.quarantineFile = join(options.storagePath, "sync.corrupt.json");
	}

	async load(): Promise<string | null> {
		await this.rejectSymlink();
		try {
			const parsed = JSON.parse(await readFile(this.syncFile, "utf-8"));
			if (typeof parsed.nextBatch !== "string" || !parsed.nextBatch) {
				throw new Error("sync state missing nextBatch token");
			}
			return parsed.nextBatch;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			await rename(this.syncFile, this.quarantineFile).catch(() => {});
			return null;
		}
	}

	async save(token: string): Promise<void> {
		await this.rejectSymlink();
		await mkdir(dirname(this.syncFile), { recursive: true, mode: 0o700 });
		await writeFileAtomic(this.syncFile, JSON.stringify({ nextBatch: token }), { mode: 0o600 });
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
