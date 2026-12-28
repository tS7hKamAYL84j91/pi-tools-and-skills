import { DeviceId, DeviceLists, OlmMachine, RequestType, UserId, VerificationMethod, type ToDeviceRequest } from "@matrix-org/matrix-sdk-crypto-wasm";
import { expect, test } from "vitest";
import { VerificationPhase } from "matrix-js-sdk/lib/crypto-api/index.js";
import { conflict, requestGate } from "./matrix-peer/sas.ts";

test("only the original request with the exact Ready responder may reach SAS", () => {
	const peer = { userId: "@bob:offline.invalid", deviceId: "BOB" };
	const pending = { initiatedByMe: true, otherUserId: peer.userId, transactionId: "tx", pending: true,
		phase: VerificationPhase.Requested, otherDeviceId: undefined };
	expect(requestGate(pending, peer)).toBeUndefined();
	expect(requestGate({ ...pending, otherDeviceId: "OTHER" }, peer)).toBe("sas-wrong-device");
	const ready = { ...pending, phase: VerificationPhase.Ready };
	expect(requestGate(ready, peer, "tx")).toBe("sas-missing-device");
	expect(requestGate({ ...ready, otherDeviceId: "OTHER" }, peer, "tx")).toBe("sas-wrong-device");
	expect(requestGate({ ...ready, otherDeviceId: "BOB" }, peer, "stale")).toBe("sas-transaction");
	expect(requestGate({ ...ready, otherDeviceId: "BOB" }, peer, "tx")).toBeUndefined();
	expect(conflict([pending])).toBe(true);
	expect(conflict([pending], "tx")).toBe(false);
	expect(conflict([pending, { ...pending, transactionId: "another" }], "tx")).toBe(true);
	expect(conflict([{ ...pending, transactionId: "another" }], "tx")).toBe(true);
});

// Synthetic transport only. The installed SDK creates and handles both sides of the request.
test("to-device verification pins the target on send, but the responder is reported only at Ready", async () => {
	const alice = "@alice:offline.invalid", bob = "@bob:offline.invalid";
	const a = await OlmMachine.initialize(new UserId(alice), new DeviceId("ALICE"));
	const b = await OlmMachine.initialize(new UserId(bob), new DeviceId("BOB"));
	async function learn(local: OlmMachine, remote: OlmMachine, user: string, device: string) {
		const upload = (await remote.outgoingRequests()).find(r => r.type === RequestType.KeysUpload)!;
		const query = local.queryKeysForUsers([new UserId(user)]);
		const keys = JSON.parse(upload.body).device_keys;
		await local.markRequestAsSent(query.id, query.type, JSON.stringify({ device_keys: { [user]: { [device]: keys } }, failures: {} }));
	}
	async function deliver(receiver: OlmMachine, message: ToDeviceRequest, sender: string, user: string, device: string) {
		const { messages } = JSON.parse(message.body);
		expect(Object.keys(messages[user])).toEqual([device]);
		await receiver.receiveSyncChanges(JSON.stringify([{ type: message.event_type, sender, content: messages[user][device] }]), new DeviceLists(), new Map());
	}
	try {
		await learn(a, b, bob, "BOB");
		await learn(b, a, alice, "ALICE");
		const target = await a.getDevice(new UserId(bob), new DeviceId("BOB"));
		const [request, send] = target!.requestVerification([VerificationMethod.SasV1]);
		await a.markRequestAsSent(send.id, send.type, "{}");
		expect(request.weStarted()).toBe(true);
		expect(request.otherDeviceId).toBeUndefined();
		await deliver(b, send, alice, bob, "BOB");
		const incoming = b.getVerificationRequest(new UserId(alice), request.flowId)!;
		expect(incoming.otherDeviceId?.toString()).toBe("ALICE");
		await deliver(a, incoming.acceptWithMethods([VerificationMethod.SasV1]) as ToDeviceRequest, bob, alice, "ALICE");
		expect(request.isReady()).toBe(true);
		expect(request.otherDeviceId?.toString()).toBe("BOB");
	} finally { a.close(); b.close(); }
});
