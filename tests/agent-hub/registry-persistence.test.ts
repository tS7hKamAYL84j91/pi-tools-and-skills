/** File-backed registry lifecycle with disposable storage and no live reaping. */
import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Registry from "../../extensions/pi-agent-hub/registry/registry.js";
import * as paneMetadata from "../../extensions/pi-agent-hub/registry/zellij-pane.mjs";
import { makeAgentRecord, makeMockContext } from "./helpers.js";

const paths = vi.hoisted(() => ({ registry: "" }));
vi.mock("../../lib/agent-registry.js", async (original) => ({
	...await original<typeof import("../../lib/agent-registry.js")>(),
	get REGISTRY_DIR() { return paths.registry; },
	ensureRegistryDir: () => mkdirSync(paths.registry, { recursive: true, mode: 0o700 }),
	reapOrphanedMailboxes: () => ({ removed: 0 }),
}));
let registry: Registry;
beforeEach(async () => {
	paths.registry = await mkdtemp(join(tmpdir(), "pi-file-registry-"));
	vi.useFakeTimers();
	registry = new Registry(`${process.pid}-fixture`, () => "native-fixture");
});
afterEach(async () => {
	registry.unregister();
	// A declared panopticon name makes the heartbeat fire an async ownership
	// journal write; settle it before removing the directory or rm races it.
	await registry.awaitOwnershipWrite();
	vi.useRealTimers();
	vi.restoreAllMocks();
	await rm(paths.registry, { recursive: true, force: true });
});

describe("file-backed registry", () => {
	it("persists registration, status and heartbeat and removes its own record on shutdown", async () => {
		registry.register(makeMockContext() as unknown as ExtensionContext);
		const path = join(paths.registry, `${registry.selfId}.json`);
		const first = JSON.parse(await readFile(path, "utf8"));
		expect(first).toMatchObject({ id: registry.selfId, name: "native-fixture", pid: process.pid, status: "waiting" });
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		registry.setStatus("running");
		vi.advanceTimersByTime(5000);
		const current = JSON.parse(await readFile(path, "utf8"));
		expect(current.status).toBe("running");
		expect(current.heartbeat).toBeGreaterThan(first.heartbeat);
		registry.unregister();
		await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("refreshes optional self-reported pane metadata on registration and heartbeat", async () => {
		const capture = vi.spyOn(paneMetadata, "ownPaneIdentity").mockReturnValue({ sessionName: "fixture", paneId: 2 });
		registry.register(makeMockContext() as unknown as ExtensionContext);
		const path = join(paths.registry, `${registry.selfId}.json`);
		expect(JSON.parse(await readFile(path, "utf8")).zellij).toEqual({ sessionName: "fixture", paneId: 2 });
		capture.mockReturnValue({ sessionName: "fixture", paneId: 17 });
		vi.advanceTimersByTime(5000);
		expect(JSON.parse(await readFile(path, "utf8")).zellij.paneId).toBe(17);
		capture.mockReturnValue(undefined);
		vi.advanceTimersByTime(5000);
		expect(JSON.parse(await readFile(path, "utf8")).zellij).toBeUndefined();
	});

	it("publishes the current native branch cursor without guessing the last disk entry", async () => {
		let leaf = "current-leaf";
		const context = makeMockContext();
		context.sessionManager = { ...context.sessionManager, getLeafId: () => leaf } as typeof context.sessionManager;
		registry.register(context as unknown as ExtensionContext);
		const path = join(paths.registry, `${registry.selfId}.json`);
		const first = JSON.parse(await readFile(path, "utf8"));
		expect(first).toMatchObject({ sessionFile: "/tmp/s.jsonl", sessionLeafId: "current-leaf", sessionSnapshotAt: expect.any(Number) });
		leaf = "earlier-active-branch";
		vi.advanceTimersByTime(1);
		registry.flush();
		const next = JSON.parse(await readFile(path, "utf8"));
		expect(next.sessionLeafId).toBe(leaf);
		expect(next.sessionSnapshotAt).toBeGreaterThan(first.sessionSnapshotAt);
	});

	it("merges validated external peers with native disk records", () => {
		registry.register(makeMockContext() as unknown as ExtensionContext);
		const external = makeAgentRecord({ id: "ext-fixture", name: "outside", kind: "external", pid: 0 });
		registry.setExternalPeers([external]);
		expect(registry.readAllPeers().map((record) => record.id)).toEqual([external.id, registry.selfId]);
		registry.setExternalPeers([]);
		expect(registry.readAllPeers().map((record) => record.id)).toEqual([registry.selfId]);
	});
});
