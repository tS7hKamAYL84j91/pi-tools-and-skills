import { chmod, link, mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createUnixTrustedLocalBroker, getUnixTrustedLocalTarget } from "../voice-lease-client.js";
import type { TrustedLocalRingBroker } from "../voice-ring.js";

type Binding = Parameters<TrustedLocalRingBroker["issueTrustedLocalGrant"]>[0];
const binding: Binding = { roomId: "!fixture:example.invalid", senderMxid: "@jim:example.invalid", ringEventId: "$ring",
	membershipEventId: "$member", slotId: "m.call#ROOM", mediaPeer: "fixture-peer" };
let sequence = 0;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

function grantFor(request: Binding, liveUntil?: number) {
	const n = ++sequence;
	const verifiedAt = Date.now();
	const frame = { type: "grant", leaseId: `lease-${n}`,
		receipt: { ...request, sessionId: `fixture-server-session-${n}`, sfuRoom: "fixture-room", authenticatedDeviceId: "PHONE",
			verifiedAt, expiresAt: verifiedAt + 15_000 },
		join: { url: "wss://sfu.example.invalid/", sfuRoom: "fixture-room", policy: "trusted-local-sfu", peer: request.mediaPeer, token: "fixture-only" } };
	if (liveUntil !== undefined) Object.assign(frame, { liveUntil });
	return frame;
}

async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "matrix-lease-"));
	const path = join(dir, "lease.sock");
	const sent: Binding[] = [];
	const deletes: string[] = [];
	const streams: { res: ServerResponse; frame: ReturnType<typeof grantFor> }[] = [];
	const mode = { status: 200, leaveStatus: 204, liveUntil: Date.now() + 60_000 as number | undefined, change: (frame: ReturnType<typeof grantFor>): unknown => frame };
	const server = createServer(async (req, res) => {
		if (req.method === "DELETE") {
			deletes.push(req.url ?? "");
			res.writeHead(mode.leaveStatus).end();
			return;
		}
		if (req.method !== "POST" || (req.url !== "/leases" && req.url !== "/target")) { res.writeHead(404).end(); return; }
		const chunks: Buffer[] = [];
		for await (const bytes of req) chunks.push(Buffer.from(bytes));
		const request = JSON.parse(Buffer.concat(chunks).toString()) as Binding;
		if (req.url === "/target") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ...defaultTarget(request), sessionId: `fixture-server-session-${sequence + 1}` }));
			return;
		}
		sent.push(request);
		if (mode.status !== 200) { res.writeHead(mode.status).end(); return; }
		const frame = grantFor(request, mode.liveUntil);
		streams.push({ res, frame });
		res.writeHead(200, { "content-type": "application/x-ndjson" });
		const line = `${JSON.stringify(mode.change(frame))}\n`;
		res.write(line.slice(0, 11));
		res.write(line.slice(11));
	});
	cleanup.push(async () => {
		for (const { res } of streams) res.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
	await chmod(path, 0o600);
	return { path, mode, streams, sent, deletes, broker: createUnixTrustedLocalBroker(path) };
}

const issue = (broker: TrustedLocalRingBroker, observed = binding) => broker.issueTrustedLocalGrant(observed, new AbortController().signal);

const defaultTarget = (request: Binding) => ({
	type: "target", sessionId: "fixture-server-session-1", sfuUrl: "wss://sfu.example.invalid/",
	sfuRoom: "fixture-room", mediaPeer: request.mediaPeer, leadMemberId: "@lead:example.invalid", leadMediaPeer: "lead-peer",
});

async function targetFixture() {
	const dir = await mkdtemp(join(tmpdir(), "matrix-target-"));
	const path = join(dir, "target.sock");
	const sent: Binding[] = [];
	const mode = { status: 200, contentType: "application/json", oversize: false, change: (): unknown => defaultTarget(binding) };
	const server = createServer(async (req, res) => {
		if (req.url !== "/target" || req.method !== "POST") { res.writeHead(404).end(); return; }
		const chunks: Buffer[] = [];
		for await (const bytes of req) chunks.push(Buffer.from(bytes));
		const request = JSON.parse(Buffer.concat(chunks).toString()) as Binding;
		sent.push(request);
		if (mode.status !== 200) { res.writeHead(mode.status).end(); return; }
		if (mode.oversize) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(`{"type":"target","padding":"${"x".repeat(20 * 1024)}"}`);
			return;
		}
		res.writeHead(200, { "content-type": mode.contentType });
		res.end(JSON.stringify(mode.change()));
	});
	cleanup.push(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
	await chmod(path, 0o600);
	return { path, mode, sent };
}

it("sends only the observed binding; EOF aborts and an acknowledged owned leave permits the next lease", async () => {
	const f = await fixture();
	const observed = { ...binding, notAPartOfTheBinding: "fixture-only" };
	const grant = await issue(f.broker, observed);
	if (!grant) throw new Error("missing fixture grant");
	expect(f.sent).toEqual([binding]);
	expect(grant.receipt).toMatchObject(binding);
	expect(grant.join).toEqual(f.streams[0]?.frame.join);
	f.streams[0]?.res.destroy();
	await vi.waitFor(() => expect(grant.revoked.aborted).toBe(true), { interval: 1 });
	expect(await issue(f.broker)).toBeUndefined();
	await Promise.all([grant.leave(), grant.leave()]);
	expect(f.deletes).toEqual([`/leases/${f.streams[0]?.frame.leaseId}`]);
	const next = await issue(f.broker);
	if (!next) throw new Error("missing replacement fixture grant");
	await next.leave();
});

it("a wrong-call revocation frame fails closed only on its stream, never the other lease", async () => {
	const f = await fixture();
	const a = await issue(f.broker);
	const b = await issue(createUnixTrustedLocalBroker(f.path), { ...binding, mediaPeer: "other-peer" });
	const [first, second] = f.streams;
	if (!a || !b || !first || !second) throw new Error("missing fixture grants");
	first.res.write(`${JSON.stringify({ type: "revoke", leaseId: second.frame.leaseId, sessionId: second.frame.receipt.sessionId })}\n`);
	await vi.waitFor(() => expect(a.revoked.reason).toBe("invalid-control"), { interval: 1 });
	expect(b.revoked.aborted).toBe(false);
	await a.leave();
	expect(f.deletes).toEqual([`/leases/${first.frame.leaseId}`]);
	second.res.write(`${JSON.stringify({ type: "revoke", leaseId: second.frame.leaseId, sessionId: second.frame.receipt.sessionId })}\n`);
	await vi.waitFor(() => expect(b.revoked.reason).toBe("revoked"), { interval: 1 });
	await b.leave();
});

it.each(["malformed", "stale", "wrong binding", "wrong room", "replay lease", "replay nonce"])("rejects %s without releasing an unverified seat", async (kind) => {
	const f = await fixture();
	const first = await issue(f.broker);
	if (!first) throw new Error("missing fixture grant");
	const old = f.streams[0]?.frame;
	if (!old) throw new Error("missing fixture frame");
	await first.leave();
	f.mode.change = (frame) => {
		if (kind === "malformed") return { type: "grant" };
		if (kind === "stale") return { ...frame, receipt: { ...frame.receipt, expiresAt: Date.now() - 1 } };
		if (kind === "wrong binding") return { ...frame, receipt: { ...frame.receipt, ringEventId: "$other" } };
		if (kind === "wrong room") return { ...frame, join: { ...frame.join, sfuRoom: "other-room" } };
		if (kind === "replay lease") return { ...frame, leaseId: old.leaseId };
		return { ...frame, receipt: { ...frame.receipt, sessionId: old.receipt.sessionId } };
	};
	await expect(issue(f.broker)).rejects.toThrow("did not confirm denial or teardown");
	expect(await issue(f.broker)).toBeUndefined();
	expect(f.sent).toHaveLength(2);
	expect(f.deletes).toEqual([`/leases/${old.leaseId}`]);
});

it("refuses a second client's duplicate active lease ID even after the first receipt expires", async () => {
	const f = await fixture();
	const first = await issue(f.broker);
	const old = f.streams[0]?.frame;
	if (!first || !old) throw new Error("missing fixture grant");
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(first.receipt.expiresAt + 1);
		f.mode.change = (frame) => ({ ...frame, leaseId: old.leaseId });
		await expect(issue(createUnixTrustedLocalBroker(f.path), { ...binding, ringEventId: "$new-ring" })).rejects.toThrow("did not confirm denial or teardown");
		expect(f.deletes).toHaveLength(0);
		expect(first.revoked.aborted).toBe(false);
		await first.leave();
		expect(f.deletes).toEqual([`/leases/${old.leaseId}`]);
	} finally { vi.useRealTimers(); }
});

it("refuses a duplicate active lease through a second pathname for the same socket", async () => {
	const f = await fixture();
	const first = await issue(f.broker);
	const old = f.streams[0]?.frame;
	if (!first || !old) throw new Error("missing fixture grant");
	const alias = join(dirname(f.path), "lease-alias.sock");
	await link(f.path, alias);
	f.mode.change = (frame) => ({ ...frame, leaseId: old.leaseId });
	await expect(issue(createUnixTrustedLocalBroker(alias), { ...binding, ringEventId: "$alias-ring" })).rejects.toThrow("did not confirm denial or teardown");
	expect(f.deletes).toHaveLength(0);
	expect(first.revoked.aborted).toBe(false);
	await first.leave();
	expect(f.deletes).toEqual([`/leases/${old.leaseId}`]);
});

it("refuses a still-fresh receipt nonce replay through a newly constructed client after acknowledged leave", async () => {
	const f = await fixture();
	const first = await issue(f.broker);
	if (!first) throw new Error("missing fixture grant");
	await first.leave();
	f.mode.change = (frame) => ({ ...frame, receipt: { ...frame.receipt, sessionId: first.receipt.sessionId } });
	await expect(issue(createUnixTrustedLocalBroker(f.path), { ...binding, ringEventId: "$new-ring" })).rejects.toThrow("did not confirm denial or teardown");
	expect(f.deletes).toHaveLength(1);
});

it("a 403 means no seat; a failed teardown acknowledgement does not allow reuse", async () => {
	const f = await fixture();
	f.mode.status = 403;
	expect(await issue(f.broker)).toBeUndefined();
	f.mode.status = 200;
	const grant = await issue(f.broker);
	if (!grant) throw new Error("missing fixture grant");
	f.mode.leaveStatus = 409;
	await expect(grant.leave()).rejects.toThrow("teardown was not acknowledged");
	expect(grant.revoked.aborted).toBe(true);
	expect(await issue(f.broker)).toBeUndefined();
	expect(f.sent).toHaveLength(2);
});

it("refuses socket or parent permissions different from 0600 and 0700", async () => {
	const f = await fixture();
	await chmod(f.path, 0o622);
	expect(await issue(f.broker)).toBeUndefined();
	await chmod(f.path, 0o600);
	await chmod(dirname(f.path), 0o755);
	expect(await issue(f.broker)).toBeUndefined();
	expect(f.sent).toHaveLength(0);
});

it("target preflight sends only the sanitized binding and returns a read-only derived-identity target without a lease", async () => {
	const f = await targetFixture();
	const observed = { ...binding, notAPartOfTheBinding: "fixture-only" };
	const target = await getUnixTrustedLocalTarget(f.path, observed, new AbortController().signal);
	expect(f.sent).toEqual([binding]);
	const { type: _type, ...expected } = defaultTarget(binding);
	expect(target).toMatchObject(expected);
	expect(target?.socketIdentity).toBeTypeOf("string");
});

it.each(["wrong peer", "bad frame", "wrong type", "non-JSON", "bad status"])("target preflight rejects %s", async (kind) => {
	const f = await targetFixture();
	f.mode.change = () => {
		if (kind === "wrong peer") return { ...defaultTarget(binding), mediaPeer: "other-peer" };
		if (kind === "bad frame") return { ...defaultTarget(binding), sessionId: "short" };
		if (kind === "wrong type") return { type: "grant" };
		if (kind === "non-JSON") return null;
		return defaultTarget(binding);
	};
	if (kind === "non-JSON") f.mode.contentType = "text/plain";
	if (kind === "bad status") f.mode.status = 403;
	await expect(getUnixTrustedLocalTarget(f.path, binding, new AbortController().signal)).resolves.toBeUndefined();
});

it("target preflight returns undefined on an oversized response, never resolving a partial", async () => {
	const f = await targetFixture();
	f.mode.oversize = true;
	expect(await getUnixTrustedLocalTarget(f.path, binding, new AbortController().signal)).toBeUndefined();
});

it("target preflight honours abort without touching the socket", async () => {
	const abort = new AbortController();
	abort.abort();
	await expect(getUnixTrustedLocalTarget("/nonexistent.sock", binding, abort.signal)).resolves.toBeUndefined();
});

async function targetFor(path: string) {
	const result = await getUnixTrustedLocalTarget(path, binding, new AbortController().signal);
	if (!result) throw new Error("missing fixture target");
	return result;
}

it("rejects endpoint rotation before /leases, accepting the same socket and target", async () => {
	const f = await fixture();
	const target = await targetFor(f.path);
	const wrong = createUnixTrustedLocalBroker(f.path, { ...target, socketIdentity: "rotated:0" });
	expect(await issue(wrong)).toBeUndefined();
	expect(f.sent).toHaveLength(0);
	const grant = await issue(createUnixTrustedLocalBroker(f.path, target));
	expect(grant?.receipt.sessionId).toBe(target.sessionId);
	await grant?.leave();
});

it.each(["session", "room", "url"])("rejects a grant with a different target %s without deleting its claimed ID", async (field) => {
	const f = await fixture();
	const target = await targetFor(f.path);
	f.mode.change = (frame) => ({ ...frame,
		receipt: { ...frame.receipt, ...(field === "session" ? { sessionId: "another-preassigned-session" } : field === "room" ? { sfuRoom: "other-room" } : {}) },
		join: { ...frame.join, ...(field === "room" ? { sfuRoom: "other-room" } : field === "url" ? { url: "wss://other.example.invalid/" } : {}) },
	});
	const broker = createUnixTrustedLocalBroker(f.path, target);
	await expect(issue(broker)).rejects.toThrow("did not confirm denial or teardown");
	expect(await issue(broker)).toBeUndefined();
	expect(f.sent).toHaveLength(1);
	expect(f.deletes).toHaveLength(0);
});

it("dynamic socket-pinned requests require and expose a valid liveUntil", async () => {
	const rejectCase = async (liveUntil?: number) => {
		const f = await fixture();
		f.mode.liveUntil = liveUntil;
		const broker = createUnixTrustedLocalBroker(f.path, await targetFor(f.path));
		await expect(broker.issueTrustedLocalGrant(binding, new AbortController().signal)).rejects.toThrow("did not confirm");
	};
	await rejectCase(undefined);
	await rejectCase(Date.now() + 400_000);

	const f = await fixture();
	f.mode.liveUntil = Date.now() + 120_000;
	const ok = createUnixTrustedLocalBroker(f.path, await targetFor(f.path));
	const grant = await ok.issueTrustedLocalGrant(binding, new AbortController().signal);
	expect(grant?.liveUntil).toBeTypeOf("number");
	await grant?.leave();
});

it("legacy unpinned requests accept a grant without liveUntil", async () => {
	const f = await fixture();
	f.mode.liveUntil = undefined;
	const grant = await issue(f.broker);
	expect(grant).toBeTruthy();
	expect(grant?.liveUntil).toBeUndefined();
	await grant?.leave();
});

function renewFrame(stream: { frame: ReturnType<typeof grantFor> }, overrides: Record<string, unknown> = {}) {
	const { frame } = stream;
	return { type: "renew", leaseId: frame.leaseId, sessionId: frame.receipt.sessionId, sequence: 1, liveUntil: Date.now() + 20_000, ...overrides };
}

it.each([
	["extra field", (frame: ReturnType<typeof grantFor>, _base: number) => ({ ...renewFrame({ frame }), extra: true })],
	["wrong sequence", (frame: ReturnType<typeof grantFor>, _base: number) => ({ ...renewFrame({ frame }), sequence: 2 })],
	["non-extending", (frame: ReturnType<typeof grantFor>, base: number) => ({ ...renewFrame({ frame }), liveUntil: base })],
	["too far ahead", (frame: ReturnType<typeof grantFor>, _base: number) => ({ ...renewFrame({ frame }), liveUntil: Date.now() + 70_000 })],
	["beyond cap", (frame: ReturnType<typeof grantFor>, _base: number) => ({ ...renewFrame({ frame }), liveUntil: frame.receipt.verifiedAt + 600_001 })],
	["wrong lease", (frame: ReturnType<typeof grantFor>, _base: number) => ({ ...renewFrame({ frame }), leaseId: "other" })],
	["wrong session", (frame: ReturnType<typeof grantFor>, _base: number) => ({ ...renewFrame({ frame }), sessionId: "other-session" })],
] as const)("failed renewal %s revokes the renewable lease", async (_name, change) => {
	const f = await fixture();
	const t0 = Date.now();
	f.mode.liveUntil = t0 + 10_000;
	const grant = await issue(createUnixTrustedLocalBroker(f.path, undefined, true));
	if (!grant) throw new Error("missing fixture grant");
	const stream = f.streams[0];
	if (!stream) throw new Error("missing fixture stream");
	const base = grant.liveUntil ?? t0 + 10_000;
	const renew = change(stream.frame, base);
	stream.res.write(`${JSON.stringify(renew)}\n`);
	await vi.waitFor(() => expect(grant.revoked.reason).toBe("invalid-control"), { interval: 1 });
	expect(grant.revoked.aborted).toBe(true);
	await grant.leave();
});

it("renewable rejects an initial liveUntil beyond 60s", async () => {
	const f = await fixture();
	f.mode.liveUntil = Date.now() + 120_000;
	const broker = createUnixTrustedLocalBroker(f.path, undefined, true);
	await expect(issue(broker)).rejects.toThrow("did not confirm denial or teardown");
	expect(await issue(broker)).toBeUndefined();
});

it("non-renewable broker revokes on any renew frame", async () => {
	const f = await fixture();
	const grant = await issue(f.broker);
	if (!grant) throw new Error("missing fixture grant");
	const stream = f.streams[0];
	if (!stream) throw new Error("missing fixture stream");
	stream.res.write(`${JSON.stringify(renewFrame(stream))}\n`);
	await vi.waitFor(() => expect(grant.revoked.reason).toBe("invalid-control"), { interval: 1 });
	await grant.leave();
});

it("currentDeadline survives {...grant} spreads and reflects renewed deadlines while liveUntil snapshots", async () => {
	const f = await fixture();
	const t0 = Date.now();
	f.mode.liveUntil = t0 + 10_000;
	const grant = await issue(createUnixTrustedLocalBroker(f.path, undefined, true));
	if (!grant) throw new Error("missing fixture grant");
	const spread = { ...grant };
	const stream = f.streams[0];
	if (!stream) throw new Error("missing fixture stream");
	expect(spread.currentDeadline?.()).toBe(t0 + 10_000);
	stream.res.write(`${JSON.stringify(renewFrame(stream, { sequence: 1, liveUntil: t0 + 20_000 }))}\n`);
	await vi.waitFor(() => expect(spread.currentDeadline?.()).toBe(t0 + 20_000), { interval: 1 });
	expect(spread.liveUntil).toBe(t0 + 10_000);
	await grant.leave();
});

it("extends to exactly 600s but not a millisecond beyond, even inside the sliding window", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const f = await fixture();
		const t0 = Date.now();
		f.mode.liveUntil = t0 + 60_000;
		const grant = await issue(createUnixTrustedLocalBroker(f.path, undefined, true));
		if (!grant) throw new Error("missing fixture grant");
		const stream = f.streams[0]!;
		for (let sequence = 1; sequence <= 18; sequence++) {
			vi.setSystemTime(t0 + sequence * 30_000);
			const liveUntil = Date.now() + 60_000;
			stream.res.write(JSON.stringify(renewFrame(stream, { sequence, liveUntil })) + "\n");
			await vi.waitFor(() => expect(grant.currentDeadline?.()).toBe(liveUntil), { interval: 1 });
		}
		vi.setSystemTime(t0 + 570_000);
		stream.res.write(JSON.stringify(renewFrame(stream, { sequence: 19, liveUntil: t0 + 600_001 })) + "\n");
		await vi.waitFor(() => expect(grant.revoked.reason).toBe("invalid-control"), { interval: 1 });
		await grant.leave();
	} finally { vi.useRealTimers(); }
});

it.each([0, 12_345, 29_999])("opt-in setup %ims: rolling issuer deadline never exceeds ten minutes from actual ready", async setup => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const f = await fixture();
		const t0 = Date.now();
		f.mode.liveUntil = t0 + 60_000;
		const grant = await issue(createUnixTrustedLocalBroker(f.path, undefined, true, true, true));
		if (!grant) throw Error("Missing grant");
		expect(grant.currentDeadline?.()).toBe(t0 + 30_000);
		vi.setSystemTime(t0 + setup);
		expect(grant.mediaReady?.()).toBe(true);
		expect(grant.mediaReady?.()).toBe(false);
		const stream = f.streams[0]!;
		for (let sequence = 1; sequence <= 19; sequence++) {
			vi.setSystemTime(t0 + sequence * 30_000);
			const liveUntil = Date.now() + 60_000;
			stream.res.write(JSON.stringify(renewFrame(stream, { sequence, liveUntil })) + "\n");
			await vi.waitFor(() => expect(grant.currentDeadline?.()).toBe(Math.min(t0 + setup + 600_000, liveUntil)), { interval: 1 });
		}
		vi.setSystemTime(t0 + 580_000);
		stream.res.write(JSON.stringify(renewFrame(stream, { sequence: 20, liveUntil: t0 + 630_001 })) + "\n");
		await vi.waitFor(() => expect(grant.revoked.reason).toBe("invalid-control"), { interval: 1 });
		await grant.leave();
	} finally { vi.useRealTimers(); }
});

it("setup allowance never revives a late or unrefreshed grant", async () => {
	const f = await fixture();
	expect(() => createUnixTrustedLocalBroker(f.path, undefined, true, false, true)).toThrow(/requires/);
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const t0 = Date.now();
		f.mode.liveUntil = t0 + 60_000;
		const grant = await issue(createUnixTrustedLocalBroker(f.path, undefined, true, true, true));
		vi.setSystemTime(t0 + 30_001);
		expect(grant?.mediaReady?.()).toBe(false);
		expect(grant?.currentDeadline?.()).toBeLessThan(Date.now());
		await grant?.leave();
	} finally { vi.useRealTimers(); }
});

it("refresh is bound to the lease and separately sequenced, never extends its deadline", async () => {
	const f = await fixture();
	f.mode.liveUntil = Date.now() + 30_000;
	const grant = await issue(createUnixTrustedLocalBroker(f.path, undefined, true, true));
	const stream = f.streams[0]!;
	const attest = vi.fn();
	grant?.onRefresh?.(attest);
	const { leaseId, receipt } = stream.frame;
	const frame = { type: "refresh", leaseId, sessionId: receipt.sessionId, sequence: 1, role: "caller",
		previousEventId: "$original", eventId: "$replacement", createdTs: Date.now(), expiresAt: Date.now() + 600_000 };
	stream.res.write(JSON.stringify(frame) + "\n");
	await vi.waitFor(() => expect(attest).toHaveBeenCalledTimes(1));
	expect(grant?.currentDeadline?.()).toBe(f.mode.liveUntil);
	stream.res.write(JSON.stringify(frame) + "\n");
	await vi.waitFor(() => expect(grant?.revoked.reason).toBe("invalid-control"));
	await grant?.leave();
});

it("renew after current expiry revokes", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const f = await fixture();
		const t0 = Date.now();
		f.mode.liveUntil = t0 + 10_000;
		const grant = await issue(createUnixTrustedLocalBroker(f.path, undefined, true));
		if (!grant) throw new Error("missing fixture grant");
		vi.setSystemTime(t0 + 15_000);
		const stream = f.streams[0];
		if (!stream) throw new Error("missing fixture stream");
		stream.res.write(`${JSON.stringify(renewFrame(stream, { liveUntil: t0 + 20_000 }))}\n`);
		await vi.waitFor(() => expect(grant.revoked.reason).toBe("invalid-control"), { interval: 1 });
		await grant.leave();
	} finally { vi.useRealTimers(); }
});
