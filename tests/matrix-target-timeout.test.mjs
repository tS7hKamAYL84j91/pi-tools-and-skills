import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { ClientEvent, EventType, RoomEvent, SyncState } from "matrix-js-sdk";
import { ringFixture } from "./matrix-ring-fixture.mjs";
const { createUnixTrustedLocalBroker, getUnixTrustedLocalTarget, hasPrivateVoiceLeaseSocket } = await import("../extensions/pi-matrix/voice-lease-client.ts");

async function until(check) {
	const deadline = performance.now() + 2500;
	while (!check() && performance.now() < deadline) await wait(1);
	assert(check(), "fixture did not settle");
}

for (const mode of ["13.3s target", "cancelled target", "expired proof"]) {
	test(`private Unix target: ${mode}`, { timeout: 22000 }, async t => {
		const f = await ringFixture();
		const dir = await mkdtemp(join(tmpdir(), "matrix-target-timeout-"));
		const path = join(dir, "u");
		const room = f.client.getRoom(f.policy.roomId);
		const requested = Promise.withResolvers(), reply = Promise.withResolvers();
		const counts = { targets: 0, consumes: 0, leaves: 0, open: 0 };
		let gone = false, settled = false, ring, clock, disconnectMedia;
		const stages = [];
		f.client.on(RoomEvent.Timeline, e => { if (e.getType() === EventType.RTCNotification) ring ??= e; });
		const server = createServer(async (req, res) => {
			try {
				if (req.method === "DELETE" && req.url === "/leases/fixture") {
					counts.leaves++;
					res.writeHead(204).end();
					return;
				}
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				const binding = JSON.parse(Buffer.concat(chunks).toString());
				if (req.url === "/target") {
					counts.targets++;
					res.on("close", () => { gone = true; });
					requested.resolve();
					await reply.promise;
					if (!res.destroyed) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
						type: "target", sessionId: "fixture-target-session", sfuUrl: f.policy.trustedLocalSfu.sfuUrl,
						sfuRoom: f.expected.sfuRoom, mediaPeer: binding.mediaPeer, leadMemberId: "@gravitas:example.invalid:VOICE",
						leadMediaPeer: f.expected.leadMediaPeer,
					}));
					return;
				}
				if (req.url !== "/leases") { res.writeHead(404).end(); return; }
				counts.consumes++;
				if (mode === "expired proof") {
					// Expire the ring while /leases is pending, but return a fresh receipt.
					const now = Date.now();
					clock = t.mock.method(Date, "now", () => now + 30_100);
				}
				const grant = await f.broker.issueTrustedLocalGrant(binding);
				res.writeHead(200, { "Content-Type": "application/x-ndjson" });
				res.write(`${JSON.stringify({ ...grant, type: "grant", leaseId: "fixture", receipt: {
					...grant.receipt, sessionId: "fixture-target-session",
				} })}\n`);
			} catch (err) { requested.reject(err); res.destroy(); }
		});
		let adapter;
		t.after(async () => {
			clock?.mock.restore(); t.mock.timers.reset(); reply.resolve(); f.proof.abort(); adapter?.close(); f.close();
			await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
			await rm(dir, { recursive: true, force: true });
		});
		await new Promise((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
		await chmod(path, 0o600);
		assert(await hasPrivateVoiceLeaseSocket(path), "use a private socket path under trusted ancestors");
		adapter = f.attachMatrixRtcRingAdmission(f.client, f.policy, { async issueTrustedLocalGrant(binding, signal) {
			try {
				const target = await getUnixTrustedLocalTarget(path, binding, signal);
				if (!target || signal.aborted) return;
				const grant = await createUnixTrustedLocalBroker(path, target).issueTrustedLocalGrant(binding, signal);
				return grant && { ...grant, target };
			} finally { settled = true; }
		} }, { accept(_caller, _join, disconnect) {
			counts.open++;
			disconnectMedia = disconnect;
			return { hangup() {} };
		} }, stage => stages.push(stage));
		assert(adapter);
		if (mode === "13.3s target") {
			t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
			t.mock.timers.tick(2);
		}
		await f.ring({ skipDelay: mode === "13.3s target" });
		await requested.promise;
		function duplicate(token) {
			f.client.emit(RoomEvent.Timeline, ring, room, false, false, { liveEvent: true, timeline: room.getLiveTimeline() });
			f.client.store.setSyncToken(token);
			f.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, { nextSyncToken: token, catchingUp: false });
		}
		if (mode === "13.3s target") {
			// The fixture installs classic membership directly in room state.
			await f.client.matrixRTC.getRoomSession(room)._onRTCSessionMemberUpdate();
			duplicate("during-target");
			t.mock.timers.tick(13_300);
			await wait(1);
			assert(!gone && !settled, `target closed unexpectedly: ${stages.join(",")}`);
			assert.equal(counts.consumes, 0);
			reply.resolve();
			await until(() => counts.open === 1);
			disconnectMedia(); // Keep the caller membership present to test replay after leave.
			await until(() => counts.leaves === 1 && adapter.isReady());
			duplicate("after-leave");
			await wait(5);
			assert.deepEqual(counts, { targets: 1, consumes: 1, leaves: 1, open: 1 });
		} else if (mode === "cancelled target") {
			f.leave();
			await until(() => gone && settled);
			reply.resolve();
			assert.deepEqual(counts, { targets: 1, consumes: 0, leaves: 0, open: 0 });
		} else {
			reply.resolve();
			await until(() => counts.leaves === 1).catch(() => assert.fail(JSON.stringify({ counts, gone, settled, stages })));
			assert.deepEqual(counts, { targets: 1, consumes: 1, leaves: 1, open: 0 });
		}
	});
}
