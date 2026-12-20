import { ClientEvent, createClient, EventType, type ReceivedToDeviceMessage } from "matrix-js-sdk";
import { expect, it, vi } from "vitest";
import { watchVerifiedRtcRemoteKey } from "../voice-keys.js";
import { fixtureJoin } from "../../../tests/matrix/voice-fixture.js";

const room = "!private:example.invalid";
const member = { userId: "@jim:example.invalid", deviceId: "PHONE", memberId: "call-member", slotId: "m.call#ROOM" };

function setup(target = member, age = 0) {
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
	watchVerifiedRtcRemoteKey(client, room, target, at - age, abort.signal, captured);
	const emit = (payload: ReceivedToDeviceMessage) => client.emit(ClientEvent.ReceivedToDeviceMessage, payload);
	return { client, captured, event, emit, abort, key };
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

function appleEmbedded(event: ReceivedToDeviceMessage, key: ReturnType<typeof fixtureJoin>["mediaKeys"]["remote"], sticky: boolean,
	target = member): ReceivedToDeviceMessage {
	return { ...event, message: { ...event.message,
		type: sticky ? "m.rtc.encryption_key" : EventType.CallEncryptionKeysPrefix,
		content: { room_id: room, member_id: target.memberId, media_key: key,
			member: { claimed_device_id: target.deviceId, ...(sticky ? {} : { id: target.memberId }) },
			...(sticky ? {} : { keys: key }),
		},
	} };
}

it.each([false, true])("accepts the pinned Apple embedded SDK 45.4 key envelope (sticky=%s)", (sticky) => {
	const { captured, event, emit, key } = setup();
	const frame = appleEmbedded(event, key, sticky);
	const decode = vi.spyOn(Buffer, "from");
	try {
		emit({ ...frame, encryptionInfo: null });
		emit({ ...frame, message: { ...frame.message, content: { ...frame.message.content, member_id: "other-call" } } });
		emit({ ...frame, message: { ...frame.message, content: { ...frame.message.content, keys: { ...key, index: key.index + 1 } } } });
		expect(decode).not.toHaveBeenCalledWith(key.key, "base64");
	} finally { decode.mockRestore(); }
	expect(captured).not.toHaveBeenCalled();
	emit(frame);
	expect(captured).toHaveBeenCalledExactlyOnceWith(key);
});

it("refuses a timestamp-less embedded key outside its call window or with a reusable device ID", () => {
	const stale = setup(member, 30_001);
	stale.emit(appleEmbedded(stale.event, stale.key, false));
	expect(stale.captured).not.toHaveBeenCalled();
	stale.abort.abort();
	for (const memberId of [member.deviceId, member.userId, `${member.userId}:${member.deviceId}`]) {
		const reusable = { ...member, memberId };
		const current = setup(reusable);
		current.emit(appleEmbedded(current.event, current.key, false, reusable));
		expect(current.captured).not.toHaveBeenCalled();
		current.abort.abort();
	}
});

it("rejects a replayed prior-call key on the same verified account/device", () => {
	const previous = { ...member, memberId: "previous-unique-call" };
	const first = setup(previous);
	const oldEnvelope = appleEmbedded(first.event, first.key, false, previous);
	first.emit(oldEnvelope);
	expect(first.captured).toHaveBeenCalledOnce();
	first.abort.abort();
	const next = vi.fn();
	const abort = new AbortController();
	watchVerifiedRtcRemoteKey(first.client, room, member, Date.now(), abort.signal, next);
	first.emit(oldEnvelope);
	expect(next).not.toHaveBeenCalled();
	first.emit(appleEmbedded(first.event, first.key, false));
	expect(next).toHaveBeenCalledExactlyOnceWith(first.key);
	abort.abort();
});

it("drops a verified late key when the owning call is cancelled", () => {
	const { abort, captured, event, emit } = setup();
	abort.abort();
	emit(event);
	expect(captured).not.toHaveBeenCalled();
});
