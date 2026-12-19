import { ClientEvent, createClient, EventType, type ReceivedToDeviceMessage } from "matrix-js-sdk";
import { expect, it, vi } from "vitest";
import { watchVerifiedRtcRemoteKey } from "../voice-keys.js";
import { fixtureJoin } from "./voice-fixture.js";

const room = "!private:example.invalid";
const member = { userId: "@jim:example.invalid", deviceId: "PHONE", memberId: "call-member", slotId: "m.call#ROOM" };

function setup() {
	const client = createClient({ baseUrl: "https://matrix.example.invalid", userId: "@bot:example.invalid", deviceId: "BOT" });
	const key = fixtureJoin().mediaKeys.remote;
	const at = Date.now();
	const event: ReceivedToDeviceMessage = {
		message: { type: EventType.CallEncryptionKeysPrefix, sender: member.userId, content: {
			room_id: room, member: { id: member.memberId, claimed_device_id: member.deviceId },
			session: { application: "m.call", call_id: "", scope: "m.room" }, keys: key, sent_ts: at,
		} },
		encryptionInfo: { senderVerified: true, sender: member.userId, senderDevice: member.deviceId, senderCurve25519KeyBase64: "fixture-public-identity" },
	};
	const captured = vi.fn();
	const abort = new AbortController();
	watchVerifiedRtcRemoteKey(client, room, member, at, abort.signal, captured);
	const emit = (payload: ReceivedToDeviceMessage) => client.emit(ClientEvent.ReceivedToDeviceMessage, payload);
	return { captured, event, emit, abort, key };
}

it("delivers only one fresh SDK-authenticated key for this verified device and exact room/member", () => {
	const { captured, event, emit, key } = setup();
	const { encryptionInfo } = event;
	if (!encryptionInfo) throw new Error("fixture proof missing");
	emit({ ...event, encryptionInfo: null });
	emit({ ...event, encryptionInfo: { ...encryptionInfo, senderVerified: false } });
	emit({ ...event, encryptionInfo: { ...encryptionInfo, senderDevice: "WEB" } });
	emit({ ...event, encryptionInfo: { ...encryptionInfo, sender: "@other:example.invalid" } });
	for (const content of [
		{ room_id: "!other:example.invalid" }, { member: { id: "other-membership", claimed_device_id: member.deviceId } },
		{ sent_ts: Date.now() - 30_001 }, { session: { application: "m.call", call_id: "other", scope: "m.room" } },
	]) emit({ ...event, message: { ...event.message, content: { ...event.message.content, ...content } } });
	expect(captured).not.toHaveBeenCalled();
	emit(event);
	emit(event);
	expect(captured).toHaveBeenCalledExactlyOnceWith(key);
});

it("drops a verified late key when the owning call is cancelled", () => {
	const { abort, captured, event, emit } = setup();
	abort.abort();
	emit(event);
	expect(captured).not.toHaveBeenCalled();
});
