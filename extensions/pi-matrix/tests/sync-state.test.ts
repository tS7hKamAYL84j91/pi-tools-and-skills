/** Tests for bound, integrity-checked FileSyncStateStore. */

import { createHash } from "node:crypto";
import fs, { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FileSyncStateStore } from "../sync-state.js";

const binding = ["https://example.org", "@bot:example.org", "!room:example.org", ""];
const sample = { nextBatch: "opaque $ cursor / +", consumedEventIds: ["$read"] };

describe("FileSyncStateStore", () => {
	it("returns null when no sync state exists", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			expect(await store.load()).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("persists and loads an opaque cursor with consumed IDs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			await store.save(sample);
			expect(await store.load()).toEqual(sample);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("accepts a release-written v1 bound checkpoint verbatim", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			const bindingDigest = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
			const integrity = createHash("sha256")
				.update(JSON.stringify([bindingDigest, sample.nextBatch, sample.consumedEventIds]))
				.digest("hex");
			fs.writeFileSync(
				join(dir, "sync.json"),
				JSON.stringify({
					nextBatch: sample.nextBatch,
					consumedEventIds: sample.consumedEventIds,
					version: 1,
					binding: bindingDigest,
					integrity,
				}),
			);
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			expect(await store.load()).toEqual(sample);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads a legacy cursor-only file without claiming integrity or prior reads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			fs.writeFileSync(join(dir, "sync.json"), JSON.stringify({ nextBatch: sample.nextBatch }));
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			expect(await store.load()).toEqual({ nextBatch: sample.nextBatch, consumedEventIds: [] });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails closed on corruption or tampering without clearing or replacing the checkpoint", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			const path = join(dir, "sync.json");
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			await store.save(sample);
			const saved = fs.readFileSync(path, "utf-8");
			const edited = JSON.stringify({ ...JSON.parse(saved), nextBatch: "a different valid-shaped string" });
			for (const corrupt of ["not json", '{"nextBatch":""}', edited]) {
				fs.writeFileSync(path, corrupt);
				await expect(store.load()).rejects.toThrow("checkpoint is unreadable or corrupt");
				expect(fs.readFileSync(path, "utf-8")).toBe(corrupt);
			}
			fs.writeFileSync(path, saved);
			expect(await store.load()).toEqual(sample);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses a checkpoint from a different server, account, or room", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			const original = new FileSyncStateStore({ storagePath: dir, binding });
			await original.save(sample);
			for (const foreign of [
				["https://other.invalid", ...binding.slice(1)],
				[binding[0] ?? "", "@other:example.org", ...binding.slice(2)],
				[...binding.slice(0, 2), "!other:example.org", ""],
				[...binding.slice(0, 3), "!shared:example.org"],
			]) {
				await expect(new FileSyncStateStore({ storagePath: dir, binding: foreign }).load()).rejects.toThrow("checkpoint");
			}
			expect(await original.load()).toEqual(sample);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects symlinked sync state paths", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		const otherDir = mkdtempSync(join(tmpdir(), "matrix-sync-other-"));
		try {
			fs.writeFileSync(join(otherDir, "sync.json"), '{"nextBatch":"tok"}', "utf-8");
			symlinkSync(join(otherDir, "sync.json"), join(dir, "sync.json"));
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			await expect(store.load()).rejects.toThrow("symlink");
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(otherDir, { recursive: true, force: true });
		}
	});

	it("creates the storage directory private instead of inheriting the umask", async () => {
		const parent = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		const storagePath = join(parent, "nested", "state");
		try {
			const store = new FileSyncStateStore({ storagePath, binding });
			await store.save(sample);
			expect(fs.statSync(storagePath).mode & 0o777).toBe(0o700);
			expect(await store.load()).toEqual(sample);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	it("leaves an operator-configured storage directory mode untouched", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			fs.chmodSync(dir, 0o750);
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			await store.save(sample);
			expect(fs.statSync(dir).mode & 0o777).toBe(0o750);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resets persisted sync state and ignores missing files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-sync-test-"));
		try {
			const store = new FileSyncStateStore({ storagePath: dir, binding });
			await expect(store.reset()).resolves.toBeUndefined();
			await store.save(sample);
			await store.reset();
			expect(await store.load()).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
