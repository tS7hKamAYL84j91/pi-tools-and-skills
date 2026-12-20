// Offline self-check for real attachMatrixRtcRingAdmission over the trusted-local-sfu
// dynamic MSC4195 path. No credentials, no network, no real devices; the fixture is
// synthetic in-memory only.
import assert from "node:assert/strict";
import test from "node:test";
import { ringFixture } from "./matrix-ring-fixture.mjs";

async function until(predicate, ms = 5000) {
	const start = Date.now();
	while (Date.now() - start < ms) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail(`fixture did not reach expected state within ${ms}ms`);
}

test("positive trusted-local MSC4195 ring is admitted then revokes/leaves on proof abort", async () => {
	const f = await ringFixture();
	const accepts = [];
	let hangups = 0;
	const accept = (caller, join, invalidate, readyBy, sfuRoom) => {
		accepts.push({ caller, join, invalidate, readyBy, sfuRoom });
		return { hangup: () => { hangups++; } };
	};
	const adapter = f.attachMatrixRtcRingAdmission(f.client, f.policy, f.broker, { accept });
	assert.ok(adapter, "admission should attach for the trusted-local policy");

	await f.ring();
	await until(() => accepts.length === 1);

	const { caller, join, invalidate, readyBy, sfuRoom } = accepts[0];
	assert.equal(caller.roomId, f.expected.roomId);
	assert.equal(caller.senderMxid, f.expected.senderMxid);
	assert.equal(caller.deviceId, f.expected.deviceId);
	assert.equal(caller.mediaPeer, f.expected.mediaPeer);
	assert.equal(join.policy, "trusted-local-sfu");
	assert.equal(join.url, f.policy.trustedLocalSfu.sfuUrl);
	assert.equal(join.sfuRoom, f.expected.sfuRoom);
	assert.equal(sfuRoom, f.expected.sfuRoom);
	assert.equal(typeof readyBy, "number");
	assert.ok(readyBy > Date.now());
	assert.equal(typeof invalidate, "function");
	assert.equal(f.count.leaves, 0);

	// Revoke the issued grant: admission must hang up the accepted call and release it.
	f.proof.abort();
	await until(() => f.count.leaves >= 1);
	assert.equal(hangups, 1);
	f.close();
});

test("wrong-device attestation is denied and the grant is relinquished", async () => {
	const f = await ringFixture({ attestedDevice: "WRONG" });
	let accepts = 0;
	const accept = () => { accepts++; return { hangup: () => {} }; };
	const adapter = f.attachMatrixRtcRingAdmission(f.client, f.policy, f.broker, { accept });
	assert.ok(adapter);

	await f.ring();
	await until(() => f.count.leaves >= 1);
	assert.equal(accepts, 0, "wrong-device ring must never reach accept");
	f.close();
});
