import { ClientEvent, EventType, type MatrixClient, type ReceivedToDeviceMessage } from "matrix-js-sdk";
import type { CallMembership } from "matrix-js-sdk/lib/matrixrtc/index.js";
import { cleanMediaKey, type VoiceMediaKey } from "./voice-stdio.js";

const STICKY_KEY_EVENT = "m.rtc.encryption_key";
const KEY_WINDOW_MS = 30_000;

/**
 * @public
 * One verified remote sender key for a caller's current, independently admitted
 * membership. This does not authenticate the ring event or its LiveKit peer.
 * The broker must cancel the watch on any membership or call change and ensure
 * a timestamp-less message is bound to a fresh, unique membership instance.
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
		const sticky = message.type === STICKY_KEY_EVENT;
		if (signal.aborted || (!sticky && message.type !== EventType.CallEncryptionKeysPrefix) || encryptionInfo?.senderVerified !== true ||
			encryptionInfo.sender !== userId || encryptionInfo.senderDevice !== deviceId || message.sender !== userId) return;
		const { content } = message;
		if (!content || content.room_id !== roomId || content.member?.claimed_device_id !== deviceId) return;
		const now = Date.now();
		if (now < notBefore || now - notBefore >= KEY_WINDOW_MS) return;
		const modern = sticky || content.member_id !== undefined || content.media_key !== undefined;
		if (content.session !== undefined && (content.session?.application !== "m.call" || content.session.call_id !== "" ||
			content.session.scope !== "m.room")) return;
		const sent = content.sent_ts;
		if (sent !== undefined && (typeof sent !== "number" || !Number.isFinite(sent) || sent < notBefore || sent > now)) return;
		if (modern) {
			// JS SDK 45.4 has no sent_ts. Reject known reusable IDs; unique call membership is broker evidence.
			if (content.member_id !== memberId || memberId === deviceId || memberId === userId || memberId === `${userId}:${deviceId}` ||
				(content.member.id !== undefined && content.member.id !== memberId)) return;
			if (content.keys !== undefined && (!content.keys || content.keys.index !== content.media_key?.index ||
				content.keys.key !== content.media_key?.key)) return;
		} else if (!content.session || content.member.id !== memberId || sent === undefined) return;
		const key = cleanMediaKey(modern ? content.media_key : content.keys, false);
		if (!key) return;
		close();
		try { onKey(key); } catch { /* Never propagate key-bearing broker errors into SDK sync. */ }
	};
	client.on(ClientEvent.ReceivedToDeviceMessage, receive);
	signal.addEventListener("abort", close, { once: true });
	return close;
}
