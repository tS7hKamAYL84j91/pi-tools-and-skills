/** State compatibility and fail-closed restart behavior. */
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DirectMaildirBackend } from "../fleet-mcp/backend.js";
import { inboxPaths } from "../lib/transports/maildir.js";
import { parseFleetConfig } from "../fleet-mcp/config.js";
import { FleetGateway } from "../fleet-mcp/gateway.js";
import { FleetStateStore } from "../fleet-mcp/state-store.js";

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "fleet-state-"));
	const config = parseFleetConfig({ workspaceAlias: "test", workspaceRoot: join(root, "workspace"), mailboxRoot: join(root, "mail"), stateDir: join(root, "state"), principal: "alpha" });
	const gateway = new FleetGateway(config);
	await gateway.init();
	return { root, config, gateway, statePath: join(config.stateDir, "state.json") };
}

describe("Fleet state compatibility", () => {
	it("migrates version 1 receipts and acknowledgements to the existing registration generation", async () => {
		const { root, config, gateway, statePath } = await fixture();
		try {
			const a = await gateway.register("test", "alpha");
			const beta = gateway.forPrincipal("beta");
			const b = await beta.register("test", "beta");
			const receipt = await gateway.send("test", b.agent_id, "synthetic", "old-key");
			await beta.ack("test", [receipt.message_id]);
			await writeFile(statePath, JSON.stringify({
				version: 1,
				registrations: [{ principal: "alpha", agentId: a.agent_id, displayName: "alpha" }, { principal: "beta", agentId: b.agent_id, displayName: "beta" }],
				idempotency: [{ principalKey: JSON.stringify(["alpha", "old-key"]), fingerprint: JSON.stringify([b.agent_id, "synthetic", null]), receipt }],
				acknowledged: [{ principal: "beta", messageIds: [receipt.message_id] }], unregistered: [],
			}));
			const restarted = new FleetGateway(config);
			await restarted.init();
			expect(await restarted.send("test", b.agent_id, "synthetic", "old-key")).toEqual(receipt);
			const restartedBeta = restarted.forPrincipal("beta");
			expect(await restartedBeta.ack("test", [receipt.message_id])).toEqual([{ message_id: receipt.message_id, acknowledged: true }]);
			await restartedBeta.unregister("test", b.agent_id);
			await restartedBeta.register("test", "beta");
			expect(await restartedBeta.ack("test", [receipt.message_id])).toEqual([{ message_id: receipt.message_id, acknowledged: false }]);
			expect(JSON.parse(await readFile(statePath, "utf8")).version).toBe(2);
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	it("preserves concurrent registrations from independent state stores", async () => {
		const { root, config, gateway } = await fixture();
		try {
			const other = new FleetGateway({ ...config, principal: "beta" });
			await other.init();
			const [alpha, beta] = await Promise.all([gateway.register("test", "alpha"), other.register("test", "beta")]);
			const restarted = new FleetGateway(config);
			await restarted.init();
			expect(await restarted.status("test")).toMatchObject({ own_identity: alpha.agent_id });
			expect(await restarted.forPrincipal("beta").status("test")).toMatchObject({ own_identity: beta.agent_id });
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	it.each([
		{ broadcast: false, pruned: false }, { broadcast: true, pruned: false },
		{ broadcast: false, pruned: true }, { broadcast: true, pruned: true },
	])("does not publish twice after receipt persistence fails ($broadcast, $pruned)", async ({ broadcast, pruned }) => {
		const { root, config, statePath } = await fixture();
		try {
			const backend = new DirectMaildirBackend(config);
			const sender = new FleetGateway(config, { backend });
			await sender.init();
			await sender.register("test", "alpha");
			const receiver = sender.forPrincipal("beta");
			const { agent_id: id } = await receiver.register("test", "beta");
			const deliver = backend.send.bind(backend);
			const backup = `${statePath}.bak`;
			const send = vi.spyOn(backend, "send").mockImplementationOnce(async (...args) => {
				const receipt = await deliver(...args);
				await rename(statePath, backup);
				await mkdir(statePath);
				return receipt;
			});
			const attempt = (gateway: FleetGateway) => broadcast
				? gateway.broadcast("test", "synthetic", "once")
				: gateway.send("test", id, "synthetic", "once");
			await expect(attempt(sender)).rejects.toThrow();
			await rm(statePath, { recursive: true });
			await rename(backup, statePath);
			const messages = await receiver.inbox("test");
			expect(messages).toHaveLength(1);
			const [args] = send.mock.calls;
			if (!args) throw new Error("expected a published message");
			const [, recipient, , , reference] = args;
			expect(messages[0]).toMatchObject({ message_id: reference });
			expect(await receiver.ack("test", [reference])).toEqual([{ message_id: reference, acknowledged: true }]);
			if (pruned) await rm(join(inboxPaths(id, recipient.mailboxPath).cur, reference));

			const restarted = new FleetGateway(config, { backend });
			await restarted.init();
			if (broadcast) {
				expect(await attempt(restarted)).toMatchObject(pruned
					? { state: "partial", results: [{ error: { code: "DELIVERY_UNCERTAIN", retryable: false } }] }
					: { state: "complete", results: [{ receipt: { message_id: reference } }] });
			} else if (pruned) {
				await expect(attempt(restarted)).rejects.toMatchObject({ code: "DELIVERY_UNCERTAIN", retryable: false });
			} else {
				expect(await attempt(restarted)).toMatchObject({ message_id: reference });
			}
			expect(await receiver.inbox("test")).toEqual([]);
			expect(send).toHaveBeenCalledTimes(1);
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	it("rejects state symlinks without reading or replacing their target", async () => {
		const { root, config, statePath } = await fixture();
		try {
			const target = join(root, "unrelated.json");
			await writeFile(target, "unrelated content", { mode: 0o600 });
			await symlink(target, statePath);
			await expect(new FleetGateway(config).init()).rejects.toMatchObject({ code: "INTERNAL" });
			expect(await readFile(target, "utf8")).toBe("unrelated content");
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	it("rejects permissive state directories without changing permissions", async () => {
		const { root, config } = await fixture();
		try {
			await chmod(config.stateDir, 0o755);
			await expect(new FleetGateway(config).init()).rejects.toMatchObject({ code: "INTERNAL" });
			expect((await stat(config.stateDir)).mode & 0o777).toBe(0o755);
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	it.each(["not-json", '{"version":999}'])("preserves unreadable or unsupported state without resetting ownership", async (content) => {
		const { root, config, statePath } = await fixture();
		try {
			await writeFile(statePath, content, { mode: 0o600 });
			await expect(new FleetGateway(config).init()).rejects.toMatchObject({ code: "INTERNAL" });
			expect(await readFile(statePath, "utf8")).toBe(content);
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	it("prunes oldest idempotency, broadcast, and acknowledgement entries to configured limits", async () => {
		const { root, config, statePath } = await fixture();
		try {
			const store = new FleetStateStore(config.stateDir, { maxIdempotency: 2, maxBroadcasts: 2, maxAckPerOwner: 2 });
			await store.init();
			await store.update((state) => {
				for (const key of ["k1", "k2", "k3"]) {
					state.idempotency.set(key, { fingerprint: key, receipt: { message_id: key, accepted_at: 1, state: "accepted" } });
					state.broadcasts.set(key, { fingerprint: key, targets: [], results: [] });
				}
				state.acknowledged.set("alpha", new Set(["m1", "m2", "m3"]));
			});
			const disk = JSON.parse(await readFile(statePath, "utf8")) as {
				idempotency: Array<{ principalKey: string }>;
				broadcasts: Array<{ key: string }>;
				acknowledged: Array<{ messageIds: string[] }>;
			};
			expect(disk.idempotency.map((e) => e.principalKey)).toEqual(["k2", "k3"]);
			expect(disk.broadcasts.map((e) => e.key)).toEqual(["k2", "k3"]);
			expect(disk.acknowledged[0]?.messageIds).toEqual(["m2", "m3"]);
		} finally { await rm(root, { recursive: true, force: true }); }
	});
});
