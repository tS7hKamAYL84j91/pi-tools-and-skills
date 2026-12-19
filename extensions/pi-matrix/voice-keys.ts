import { ClientEvent, EventType, type MatrixClient, type ReceivedToDeviceMessage } from "matrix-js-sdk";
import type { CallMembership } from "matrix-js-sdk/lib/matrixrtc/index.js";
import { cleanMediaKey, type VoiceMediaKey } from "./voice-stdio.js";

/**
 * @public
 * One verified remote sender key for a caller's current, independently admitted
 * membership. This does not authenticate the ring event or its LiveKit peer.
 * The broker must cancel the watch on any membership or call change.
 */
export function watchVerifiedRtcRemoteKey(
	client: Pick<MatrixClient, "on" | "off">,
	roomId: string,
	membership: Pick<CallMembership, "userId" | "deviceId" | "memberId" | "slotId">,
	notBefore: number,
	signal: AbortSignal,
	onKey: (key: VoiceMediaKey) => void,
): () => void {
	const { userId, deviceId, memberId, slotId } = membership;
	if (signal.aborted || slotId !== "m.call#ROOM" || !roomId || !userId || !deviceId || !memberId || !Number.isFinite(notBefore)) return () => {};
	const close = () => {
		client.off(ClientEvent.ReceivedToDeviceMessage, receive);
		signal.removeEventListener("abort", close);
	};
	const receive = ({ message, encryptionInfo }: ReceivedToDeviceMessage) => {
		if (signal.aborted || message.type !== EventType.CallEncryptionKeysPrefix || encryptionInfo?.senderVerified !== true ||
			encryptionInfo.sender !== userId || encryptionInfo.senderDevice !== deviceId || message.sender !== userId) return;
		const { content } = message;
		if (!content || content.room_id !== roomId || content.member?.id !== memberId || content.member?.claimed_device_id !== deviceId ||
			content.session?.application !== "m.call" || content.session.call_id !== "" || content.session.scope !== "m.room") return;
		const now = Date.now();
		if (typeof content.sent_ts !== "number" || !Number.isFinite(content.sent_ts) || content.sent_ts > now ||
			content.sent_ts < Math.max(notBefore, now - 30_000)) return;
		const key = cleanMediaKey(content.keys, false);
		if (!key) return;
		close();
		try { onKey(key); } catch { /* Never propagate key-bearing broker errors into SDK sync. */ }
	};
	client.on(ClientEvent.ReceivedToDeviceMessage, receive);
	signal.addEventListener("abort", close, { once: true });
	return close;
}
