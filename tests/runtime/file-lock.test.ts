import { access, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withAdvisoryLock } from "../../lib/file-lock.js";

let tempDir = "";
let targetPath = "";

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "pi-file-lock-"));
	targetPath = join(tempDir, "state.json");
});

afterEach(async () => {
	await rm(tempDir, { recursive: true, force: true });
});

function ownerMetadata(ownerId: string, pid = 999_999_999): string {
	return `${JSON.stringify({
		pid,
		createdAt: new Date(0).toISOString(),
		ownerId,
	})}\n`;
}

describe("withAdvisoryLock fail-closed ownership", () => {
	it("reports the original agent, held time and local PID visibility without removing the lock", async () => {
		const now = Date.now();
		const date = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const metadata = JSON.stringify({ pid: process.pid, ownerId: "fixture", agentName: "team/runner", createdAt: new Date(now - 720000).toISOString() });
			await writeFile(`${targetPath}.lock`, metadata);
			await expect(withAdvisoryLock(targetPath, async () => {}, { maxRetries: 0 }))
				.rejects.toThrow(`pid ${process.pid} (agent team/runner; held 720s; PID visible; owner fixture)`);
			expect(await readFile(`${targetPath}.lock`, "utf8")).toBe(metadata);
		} finally { date.mockRestore(); }
	});

	it("does not echo unsafe labels, owner IDs or future ages", async () => {
		const metadata = JSON.stringify({ pid: process.pid, ownerId: "bad\nowner", agentName: "bad\u001b[31m", createdAt: "2999-01-01" });
		await writeFile(`${targetPath}.lock`, metadata);
		await expect(withAdvisoryLock(targetPath, async () => {}, { maxRetries: 0 }))
			.rejects.toThrow("agent unknown; held unknown; PID visible; owner unknown");
	});

	it("never steals an existing lock", async () => {
		const lockPath = `${targetPath}.lock`;
		await writeFile(lockPath, ownerMetadata("stale-owner"), "utf8");
		const old = new Date(Date.now() - 60 * 60_000);
		await utimes(lockPath, old, old);

		await expect(
			withAdvisoryLock(targetPath, async () => {}, { maxRetries: 0 }),
		).rejects.toThrow(/lock is held by pid 999999999 \(agent unknown; held \d+s; PID (not visible|unknown); owner stale-owner\)/);
		expect(await readFile(lockPath, "utf8")).toBe(ownerMetadata("stale-owner"));
	});

	it("keeps aged malformed lock metadata", async () => {
		const lockPath = `${targetPath}.lock`;
		await writeFile(lockPath, "not-json", "utf8");
		const old = new Date(Date.now() - 60 * 60_000);
		await utimes(lockPath, old, old);

		await expect(
			withAdvisoryLock(targetPath, async () => {}, { maxRetries: 0 }),
		).rejects.toThrow("lock is held");
		expect(await readFile(lockPath, "utf8")).toBe("not-json");
	});

	it("rejects and preserves a symlinked lock path", async () => {
		const authority = join(tempDir, "foreign-lock");
		await writeFile(authority, ownerMetadata("foreign-owner"), "utf8");
		await symlink(authority, `${targetPath}.lock`);

		await expect(
			withAdvisoryLock(targetPath, async () => {}, { maxRetries: 0 }),
		).rejects.toThrow(/symlink/);
		expect(await readFile(authority, "utf8")).toBe(ownerMetadata("foreign-owner"));
	});

	it("rejects non-regular and oversized lock metadata", async () => {
		const lockPath = `${targetPath}.lock`;
		await mkdir(lockPath);
		await expect(
			withAdvisoryLock(targetPath, async () => {}, { maxRetries: 0 }),
		).rejects.toThrow(/not a regular file/);

		await rm(lockPath, { recursive: true });
		await writeFile(lockPath, "x".repeat(4_097), "utf8");
		await expect(
			withAdvisoryLock(targetPath, async () => {}, { maxRetries: 0 }),
		).rejects.toThrow(/exceeds 4096 bytes/);
		expect((await readFile(lockPath)).byteLength).toBe(4_097);
	});

	it("does not release a changed inode or owner", async () => {
		const lockPath = `${targetPath}.lock`;
		await withAdvisoryLock(targetPath, async () => {
			await rm(lockPath);
			await writeFile(lockPath, ownerMetadata("replacement-owner"), "utf8");
		});
		expect(await readFile(lockPath, "utf8")).toBe(ownerMetadata("replacement-owner"));

		await rm(lockPath);
		await withAdvisoryLock(targetPath, async () => {
			await writeFile(lockPath, ownerMetadata("changed-owner", process.pid), "utf8");
		});
		expect(await readFile(lockPath, "utf8")).toBe(ownerMetadata("changed-owner", process.pid));
	});

	it("releases its unchanged lock", async () => {
		await withAdvisoryLock(targetPath, async () => {});
		await expect(access(`${targetPath}.lock`)).rejects.toThrow();
	});
});
