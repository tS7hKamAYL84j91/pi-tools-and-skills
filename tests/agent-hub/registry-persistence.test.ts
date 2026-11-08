/** File-backed registry lifecycle with disposable storage and no live reaping. */
import { mkdirSync, readdirSync } from "node:fs";
import { indexedCandidates, SCOPE_INDEX_DIR } from "../../lib/agent-scope-index.mjs";
import * as scopeIndex from "../../lib/agent-scope-index.mjs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Registry from "../../extensions/pi-agent-hub/registry/registry.js";
import * as paneMetadata from "../../extensions/pi-agent-hub/registry/zellij-pane.mjs";
import { makeAgentRecord, makeMockContext } from "./helpers.js";
import { flushRecord } from "../../extensions/pi-agent-hub/registry/registry-persistence.js";
vi.mock("../../extensions/pi-agent-hub/registry/registry-audit.js", () => ({ auditRegistryRelease: vi.fn() }));
vi.mock("../../extensions/pi-agent-hub/registry/declared-name.js", () => ({ readDeclaredName: () => undefined }));

const paths = vi.hoisted(() => ({ registry: "" }));
vi.mock("../../lib/agent-registry.js", async (original) => ({
	...await original<typeof import("../../lib/agent-registry.js")>(),
	get REGISTRY_DIR() { return paths.registry; },
	ensureRegistryDir: () => mkdirSync(paths.registry, { recursive: true, mode: 0o700 }),
	reapOrphanedMailboxes: () => ({ removed: 0 }),
}));
let registry: Registry;
beforeEach(async () => {
	for (const key of ["PI_PANOPTICON_NAMESPACE", "PI_PANOPTICON_SPAWN_NAME", "PI_PANOPTICON_PARENT_ID", "PI_PANOPTICON_VISIBILITY"]) vi.stubEnv(key, "");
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
	vi.unstubAllEnvs();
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

	it("publishes current scope hints on real register/rename/heartbeat and removes them on exit", () => {
		registry.register(makeMockContext() as unknown as ExtensionContext);
		const name = registry.getRecord()?.name ?? "";
		expect(indexedCandidates(paths.registry, name)?.files.map(f => f.filename)).toEqual([`${registry.selfId}.json`]);
		registry.readAllPeers(); // privacy checks must not churn ctime on every read
		expect(indexedCandidates(paths.registry, name)).not.toBeNull();
		expect(registry.setName("index-renamed", "programmatic")).toBe(true);
		expect(indexedCandidates(paths.registry, "index-renamed")?.files).toHaveLength(1);
		vi.advanceTimersByTime(5000);
		expect(indexedCandidates(paths.registry, registry.getRecord()?.name ?? "")?.files).toHaveLength(1);
		expect(readdirSync(join(paths.registry, SCOPE_INDEX_DIR))).toHaveLength(1);
		registry.unregister();
		expect(readdirSync(join(paths.registry, SCOPE_INDEX_DIR))).toEqual([]);
	});

	it("commits canonical updates even when advisory route calculation fails", async () => {
		registry.register(makeMockContext() as unknown as ExtensionContext);
		vi.spyOn(scopeIndex, "scopeIndexKey").mockImplementation(() => { throw new Error("index unavailable"); });
		registry.setStatus("running");
		expect(JSON.parse(await readFile(join(paths.registry, `${registry.selfId}.json`), "utf8")).status).toBe("running");
		expect(indexedCandidates(paths.registry, registry.getRecord()?.name ?? "")).toBeNull();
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

	it("removes only a reaped record's index markers through the real lifecycle reader", () => {
		registry.register(makeMockContext() as unknown as ExtensionContext);
		flushRecord(makeAgentRecord({ id: "dead-fixture", name: "dead-fixture", pid: 2147483647, namespace: "scope" }));
		expect(readdirSync(join(paths.registry, SCOPE_INDEX_DIR))).toHaveLength(2);
		expect(registry.readAllPeers().map(r => r.id)).toEqual([registry.selfId]);
		expect(readdirSync(join(paths.registry, SCOPE_INDEX_DIR))).toHaveLength(1);
		expect(indexedCandidates(paths.registry, "scope")?.files).toEqual([]);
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
