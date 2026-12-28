// Disposable fixture only. No storage of tokens or trust assertions outside the SDK.
import { createClient, EventType, SyncState } from "matrix-js-sdk";
import { CryptoEvent, VerificationPhase, type VerificationRequest, type Verifier } from "matrix-js-sdk/lib/crypto-api/index.js";

type Identity = { userId: string; deviceId: string; ed25519: string; curve25519: string };
type Account = { userId: string; deviceId: string; accessToken: string; storageKey: number[] };
function requireThat(ok: unknown): asserts ok { if (!ok) throw Error("fixture gate"); }
async function wait<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
	const until = Date.now() + 30000;
	while (Date.now() < until) {
		const value = await check();
		if (value) return value;
		await new Promise(done => setTimeout(done, 150));
	}
	throw Error("fixture timeout");
}

async function start(account: Account, roomId: string, other: string) {
	const baseUrl = "https://sfu.fixture.invalid:8444";
	const { userId, deviceId, accessToken, storageKey } = account;
	const client = createClient({ baseUrl, userId, deviceId, accessToken, fetchFn: (url, init) => {
		const target = new URL(url instanceof Request ? url.url : String(url));
		requireThat(target.origin === baseUrl);
		if (target.pathname.includes("/send/")) requireThat(target.pathname.includes("/send/m.room.encrypted/"));
		return fetch(url, { ...init, redirect: "error" });
	} });
	const who = await client.whoami();
	requireThat(who.user_id === userId && who.device_id === deviceId);
	await client.initRustCrypto({ useIndexedDB: true, storageKey: new Uint8Array(storageKey), cryptoDatabasePrefix: "fixture-crypto" });
	const crypto = client.getCrypto()!;
	crypto.globalBlacklistUnverifiedDevices = true;
	let request: VerificationRequest | undefined, verifier: Verifier | undefined, verified: Promise<boolean> | undefined;
	client.on(CryptoEvent.VerificationRequestReceived, req => { if (!request && req.otherUserId === other) request = req; });
	await client.startClient({ initialSyncLimit: 20 });
	await wait(() => client.getSyncState() === SyncState.Syncing && client.getRoom(roomId));
	const room = client.getRoom(roomId)!;
	async function checkRoom() {
		requireThat(room.hasEncryptionStateEvent() && await crypto.isEncryptionEnabledInRoom(roomId));
		requireThat(room.currentState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm === "m.megolm.v1.aes-sha2");
		const members = room.getJoinedMembers().map(m => m.userId);
		requireThat(room.getJoinRule() === "invite" && members.length === 2 && members.includes(userId) && members.includes(other));
	}
	await checkRoom();
	let peer: Identity;
	async function checkDevice(expected: Identity) {
		const devices = (await crypto.getUserDeviceInfo([other], true)).get(other);
		if (!devices?.size) return false;
		const device = devices.get(expected.deviceId);
		requireThat(devices.size === 1 && expected.userId === other && device && device.getFingerprint() === expected.ed25519 && device.getIdentityKey() === expected.curve25519);
		return true;
	}
	async function trusted() {
		await checkRoom();
		requireThat(await checkDevice(peer));
		return (await crypto.getDeviceVerificationStatus(other, peer.deviceId))?.isVerified() === true;
	}
	const api = {
		async bind(expected: Identity) { peer = expected; await wait(() => checkDevice(peer)); return trusted(); },
		async initiate() {
			request = await crypto.requestDeviceVerification(other, peer.deviceId);
			requireThat(request.transactionId && request.otherUserId === other);
			return request.transactionId;
		},
		async accept(tx: string) {
			const req = await wait(() => request);
			requireThat(req.transactionId === tx && req.otherUserId === other && req.otherDeviceId === peer.deviceId && !req.isSelfVerification);
			await req.accept();
		},
		async compare(initiator: boolean) {
			const req = request!;
			if (initiator) await wait(() => req.phase === VerificationPhase.Ready);
			verifier = initiator ? await req.startVerification("m.sas.v1") : await wait(() => req.verifier);
			requireThat(req.otherUserId === other && req.otherDeviceId === peer.deviceId);
			verified = verifier.verify().then(() => true, () => false);
			const sas = await wait(() => verifier?.getShowSasCallbacks());
			requireThat(sas.sas.decimal?.length === 3);
			return sas.sas.decimal;
		},
		async confirm() {
			await verifier!.getShowSasCallbacks()!.confirm();
			requireThat(await verified);
			await wait(trusted);
		},
		async send(body: string) {
			requireThat(await trusted());
			const response = await client.sendTextMessage(roomId, body);
			const wire = await client.fetchRoomEvent(roomId, response.event_id);
			requireThat(wire.type === EventType.RoomMessageEncrypted && wire.content?.algorithm === "m.megolm.v1.aes-sha2");
			return response.event_id;
		},
		async receive(id: string, body: string) {
			requireThat(await trusted());
			const event = await wait(() => room.findEventById(id));
			await client.decryptEventIfNeeded(event);
			await wait(() => event.getContent().body === body);
			requireThat(event.getSender() === other && event.isEncrypted() && !event.isDecryptionFailure() &&
				event.getSenderKey() === peer.curve25519 && event.getClaimedEd25519Key() === peer.ed25519);
		},
		stop() { client.stopClient(); },
	};
	Object.assign(window, { fixture: api });
	return { userId, deviceId, ...await crypto.getOwnDeviceKeys() };
}
Object.assign(window, { start });
