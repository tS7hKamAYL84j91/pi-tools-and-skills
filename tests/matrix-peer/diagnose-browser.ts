// Disposable profile copy, no Matrix transport, sync, enrollment or Pi session.
import { createClient, MatrixEvent, EventType, type IEvent } from "matrix-js-sdk";
import { EventShieldColour } from "matrix-js-sdk/lib/crypto-api/index.js";
import { decryptMedia } from "../../extensions/pi-matrix/encrypted-media.ts";
import type { DevicePin } from "../../extensions/pi-matrix/encrypted-room.ts";
import { decodeVoice } from "./voice-sample.ts";

function check(ok: unknown): asserts ok { if (!ok) throw Error(); }
async function diagnose(input: { self: DevicePin; peer: DevicePin; storageKey: number[]; event: IEvent; roomId: string; mediaServer: string; mediaId: string; cipherBase64: string }) {
	const { self, peer, storageKey, roomId } = input;
	const client = createClient({ baseUrl: "https://sfu.fixture.invalid:8444", userId: self.userId, deviceId: self.deviceId,
		fetchFn: async () => { throw Error("offline"); } });
	let gate = "profile";
	try {
		await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: "fixture-crypto", storageKey: Uint8Array.from(storageKey) });
		const api = client.getCrypto()!;
		gate = "identity";
		const own = await api.getOwnDeviceKeys();
		check(own.ed25519 === self.ed25519 && own.curve25519 === self.curve25519);
		const status = await api.getDeviceVerificationStatus(peer.userId, peer.deviceId);
		check(status?.isVerified() && status.signedByOwner && status.crossSigningVerified && (await api.getUserVerificationStatus(peer.userId)).isVerified());
		gate = "ciphertext";
		const event = new MatrixEvent(input.event);
		check(event.isEncrypted() && !event.isRedacted() && event.getRoomId() === roomId && event.getSender() === peer.userId &&
			event.getWireContent().algorithm === "m.megolm.v1.aes-sha2");
		gate = "decryption";
		await client.decryptEventIfNeeded(event);
		check(!event.isDecryptionFailure() && event.getType() === EventType.RoomMessage && !event.isRelation("m.replace"));
		gate = "sender";
		check(event.getSenderKey() === peer.curve25519 && event.getClaimedEd25519Key() === peer.ed25519 &&
			(await api.getEncryptionInfoForEvent(event))?.shieldColour === EventShieldColour.NONE);
		const content = event.getOriginalContent();
		check(content.msgtype === "m.audio");
		gate = "attachment";
		const bytes = await decryptMedia(content, 256000, async (server, id) => {
			check(server === input.mediaServer && id === input.mediaId);
			return new Response(Uint8Array.from(atob(input.cipherBase64), c => c.charCodeAt(0)));
		}, AbortSignal.timeout(5000));
		gate = "decode";
		return { pcm: await decodeVoice(bytes) };
	} catch { return { gate }; }
	finally { client.stopClient(); }
}
Object.assign(window, { diagnose });
