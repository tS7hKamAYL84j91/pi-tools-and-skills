import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../lib/agent-registry.js";
import { createMaildirTransport } from "../../lib/transports/maildir.js";
import { NAMESPACE_OWNERS_FILE } from "../../extensions/pi-agent-hub/registry/namespace-ownership.js";
import { readVolatileRegistryRecords } from "../../extensions/pi-agent-hub/registry/registry-reader.js";

const paths = vi.hoisted(() => ({ registry: "" }));
vi.mock("../../lib/agent-registry.js", async (original) => ({
	...await original<typeof import("../../lib/agent-registry.js")>(),
	get REGISTRY_DIR() { return paths.registry; },
	ensureRegistryDir: () => {}, // mkdtemp creates the private registry before each test.
}));
beforeEach(() => { paths.registry = mkdtempSync(join(tmpdir(), "pi-soak-")); });
afterEach(() => { rmSync(paths.registry, { recursive: true, force: true }); });

function peer(i: number): AgentRecord {
	return { id: `peer-${i}`, name: `agent-${i}`, pid: process.pid, cwd: paths.registry,
		model: "fixture", startedAt: Date.now(), heartbeat: Date.now(), status: "running" };
}

it("delivers 100 distinct messages across ten isolated Maildirs and acknowledges each one", async () => {
	const transport = createMaildirTransport();
	const peers = Array.from({ length: 10 }, (_, i) => peer(i));
	for (const target of peers) {
		transport.init(target.id);
		for (const sender of peers) {
			const result = await transport.send(target, sender.name, `${sender.id}->${target.id}`);
			expect(result.accepted).toBe(true);
		}
	}
	for (const target of peers) {
		const messages = transport.receive(target.id);
		expect(messages.map((m) => m.text).sort()).toEqual(peers.map((p) => `${p.id}->${target.id}`).sort());
		for (const message of messages) transport.ack(target.id, message.id);
		expect(transport.pendingCount(target.id)).toBe(0);
		transport.cleanup(target.id);
		expect(existsSync(join(paths.registry, target.id))).toBe(false);
	}
});

it("retains unread and quarantined mail outside the routing namespace on shutdown", async () => {
	const transport = createMaildirTransport();
	const target = peer(0);
	const sent = await transport.send(target, "sender", "pending");
	const incoming = join(paths.registry, target.id, "inbox", "new");
	writeFileSync(join(incoming, "broken.json"), "{", { mode: 0o600 });
	expect(transport.receive(target.id)).toHaveLength(1);
	expect(transport.pendingCount(target.id)).toBe(1);
	expect(transport.skipDuringShutdown).toBe(true);
	transport.cleanup(target.id);
	const [archive] = readdirSync(paths.registry);
	if (!archive?.startsWith(".recovery-peer-0-")) throw new Error("Missing recovery archive");
	const saved = join(paths.registry, archive, "inbox", "new");
	expect(readdirSync(saved)).toContain(sent.reference);
	const bad = readdirSync(saved).find(file => file.endsWith(".bad"));
	if (!bad) throw new Error("Missing corrupt original");
	expect(readFileSync(join(saved, bad), "utf8")).toBe("{");
});

it("surfaces a failed Maildir acknowledgement and keeps the message retryable", async () => {
	const transport = createMaildirTransport();
	const target = peer(0);
	const sent = await transport.send(target, "sender", "pending");
	rmSync(join(paths.registry, target.id, "inbox", "cur"), { recursive: true });
	const reference = sent.reference;
	if (!reference) throw new Error("Missing reference");
	expect(() => transport.ack(target.id, reference)).toThrow();
	expect(transport.pendingCount(target.id)).toBe(1);
});

it("returns lead and helper records without reaping the durable ownership journal", () => {
	const records = [peer(0), peer(1), { ...peer(2), namespace: "agent-0" }];
	for (const record of records) {
		writeFileSync(join(paths.registry, `${record.id}.json`), JSON.stringify(record), { mode: 0o600 });
	}
	const journal = join(paths.registry, NAMESPACE_OWNERS_FILE);
	writeFileSync(journal, JSON.stringify({ version: 1, owners: [] }), { mode: 0o600 });
	expect(readVolatileRegistryRecords().sort((a, b) => a.id.localeCompare(b.id))).toEqual(records);
	expect(existsSync(journal)).toBe(true);
});
