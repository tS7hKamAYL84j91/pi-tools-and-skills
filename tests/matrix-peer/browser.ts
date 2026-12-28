// Disposable fixture only. No storage of tokens or trust assertions outside the SDK.
import { conflict, requestGate } from "./sas.ts";
import { EventType, Method, SyncState } from "matrix-js-sdk";
import { bindEncryptedRoom, identityPin, matchesDevice, openEncryptedDevice, UnverifiedPeer } from "../../extensions/pi-matrix/encrypted-room.ts";
import { CryptoEvent, DecryptionFailureCode, EventShieldColour, EventShieldReason, VerificationPhase, type VerificationRequest, type Verifier } from "matrix-js-sdk/lib/crypto-api/index.js";

type Identity = { userId: string; deviceId: string; ed25519: string; curve25519: string };
type Account = { userId: string; deviceId: string; accessToken: string; storageKey: number[] };
function requireThat(ok: unknown): asserts ok { if (!ok) throw Error("fixture gate"); }
async function wait<T>(check: () => T | Promise<T>, timeout = 30000): Promise<NonNullable<T>> {
	const until = Date.now() + timeout;
	while (Date.now() < until) {
		const value = await check();
		if (value) return value;
		await new Promise(done => setTimeout(done, 150));
	}
	throw Error("fixture timeout");
}

const samples = [["m.image", "image/png"], ["m.audio", "audio/ogg; codecs=opus"], ["m.video", "video/mp4"], ["m.file", "application/pdf"]] as const;
const sample = (n: number) => Uint8Array.from({ length: 65536 + n }, (_, i) => (i * 17 + n) & 255);
async function start(account: Account, roomId: string, other: string, expected?: string) {
	const { client, identity } = await openEncryptedDevice({ enabled: true, roomId, baseUrl: "https://sfu.fixture.invalid:8444",
		login: { ...account, storageKey: new Uint8Array(account.storageKey) }, storagePrefix: "fixture-crypto",
		...(expected === undefined ? { enroll: true as const } : { enroll: false as const, expected }) });
	const { userId } = identity;
	const crypto = client.getCrypto()!;
	let request: VerificationRequest | undefined, verifier: Verifier | undefined, verified: Promise<boolean> | undefined;
	client.on(CryptoEvent.VerificationRequestReceived, req => { if (!request && req.otherUserId === other) request = req; });
	await client.startClient({ initialSyncLimit: 64 });
	await wait(() => client.getSyncState() === SyncState.Syncing && client.getSyncStateData()?.catchingUp === false && client.getRoom(roomId));
	const room = client.getRoom(roomId)!;
	async function checkRoom() {
		requireThat(room.hasEncryptionStateEvent() && await crypto.isEncryptionEnabledInRoom(roomId));
		requireThat(room.currentState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm === "m.megolm.v1.aes-sha2");
		const members = room.getJoinedMembers().map(m => m.userId);
		requireThat(room.getJoinRule() === "invite" && members.length === 2 && members.includes(userId) && members.includes(other));
	}
	await checkRoom();
	let peer: Identity;
	let transaction: string | undefined, sasGate = "sas-preflight";
	function checkRequest(req: VerificationRequest, tx?: string) {
		const failure = requestGate(req, peer, tx);
		if (failure) { sasGate = failure; throw Error("verification refused"); }
		sasGate = "sas-conflict";
		const outstanding = crypto.getVerificationRequestsToDeviceInProgress(other).map(r => r.transactionId === req.transactionId ? req : r);
		requireThat(!conflict(outstanding, req.transactionId) &&
			!crypto.findVerificationRequestDMInProgress(roomId, other)?.pending);
	}
	let channel: ReturnType<typeof bindEncryptedRoom>;
	let baseline: Set<string | undefined> | undefined;
	async function trusted() {
		await checkRoom();
		requireThat(await matchesDevice(client, peer));
		return (await crypto.getDeviceVerificationStatus(other, peer.deviceId))?.isVerified() === true;
	}
	const api = {
		async visibleDevice() {
			// The Client-Server devices endpoint excludes Synapse's reserved signing-key rows.
			const { devices } = await client.getDevices();
			return devices.length === 1 && devices[0]?.device_id === account.deviceId;
		},
		async unsignedExtra(original: Identity, extra: Identity) {
			requireThat(original.userId === other && extra.userId === other && original.deviceId !== extra.deviceId);
			await wait(async () => {
				const devices = (await crypto.getUserDeviceInfo([other], true)).get(other);
				if (devices?.size !== 2) return false;
				for (const pin of [original, extra]) {
					const device = devices.get(pin.deviceId);
					requireThat(device?.getIdentityKey() === pin.curve25519 && device.getFingerprint() === pin.ed25519);
				}
				return true;
			});
			const owner = await crypto.getDeviceVerificationStatus(other, original.deviceId);
			const unsigned = await crypto.getDeviceVerificationStatus(other, extra.deviceId);
			requireThat(owner?.signedByOwner && owner.crossSigningVerified && owner.isVerified());
			requireThat(unsigned && !unsigned.isVerified() && !unsigned.signedByOwner && !unsigned.crossSigningVerified);
			channel ??= bindEncryptedRoom(client, roomId, identity, original, 1024 * 1024);
			return api.blocked();
		},
		async unsignedSelf(original: Identity, expected: Identity) {
			const devices = (await client.getDevices()).devices;
			requireThat(devices.length === 2 && [original, identity].every(p => devices.some(d => d.device_id === p.deviceId)));
			requireThat(expected.userId === other && await matchesDevice(client, expected));
			channel = bindEncryptedRoom(client, roomId, identity, expected, 1024 * 1024);
			return api.blocked();
		},
		async bind(expected: Identity) {
			requireThat(expected.userId === other);
			peer = expected;
			await wait(() => matchesDevice(client, peer));
			channel = bindEncryptedRoom(client, roomId, identity, peer, 1024 * 1024);
			return trusted();
		},
		async blocked() {
			try { await channel.sendText("must not transmit"); return false; } catch (error) { return error instanceof UnverifiedPeer; }
		},
		async checkEmpty() {
			// Never invoke first-time bootstrap with an existing remote, local or backed-up identity.
			requireThat(!await crypto.userHasCrossSigningKeys(userId, true) && !await client.secretStorage.hasKey());
			const status = await crypto.getCrossSigningStatus();
			requireThat(!status.publicKeysOnDevice && !status.privateKeysInSecretStorage &&
				!Object.values(status.privateKeysCachedLocally).some(Boolean));
			const server = await client.http.authedRequest<Record<string, Record<string, unknown>>>(Method.Post, "/keys/query", undefined, { device_keys: { [userId]: [] } });
			requireThat(!Object.keys(server.failures ?? {}).length && server.device_keys?.[userId] &&
				Object.keys(server.device_keys[userId]).length === 1 && Object.hasOwn(server.device_keys[userId], account.deviceId));
			for (const section of ["master_keys", "self_signing_keys", "user_signing_keys"]) requireThat(!Object.hasOwn(server[section] ?? {}, userId));
		},
		async bootstrap() {
			await api.checkEmpty();
			await crypto.bootstrapCrossSigning({});
			await wait(async () => await crypto.isCrossSigningReady() &&
				(await crypto.getDeviceVerificationStatus(userId, account.deviceId))?.signedByOwner === true);
		},
		async checkOwner() {
			requireThat(await crypto.isCrossSigningReady() && (await crypto.getDeviceVerificationStatus(userId, account.deviceId))?.signedByOwner === true);
		},
		async waitSigned() {
			await wait(async () => await crypto.userHasCrossSigningKeys(other, true) &&
				(await crypto.getDeviceVerificationStatus(other, peer.deviceId))?.signedByOwner === true);
		},
		async strictTrust() {
			await wait(async () => {
				const device = await crypto.getDeviceVerificationStatus(other, peer.deviceId);
				return device?.signedByOwner && device.crossSigningVerified && (await crypto.getUserVerificationStatus(other)).isVerified();
			});
			await channel.guard();
		},
		sasGate: () => sasGate,
		async initiate() {
			sasGate = "sas-pending";
			requireThat(!request?.pending && !conflict(crypto.getVerificationRequestsToDeviceInProgress(other)) &&
				!crypto.findVerificationRequestDMInProgress(roomId, other)?.pending);
			sasGate = "sas-sdk-request";
			request = await crypto.requestDeviceVerification(other, peer.deviceId);
			checkRequest(request);
			transaction = request.transactionId;
			sasGate = "sas-await-ready";
			return transaction;
		},
		async accept(tx: string) {
			const req = await wait(() => request);
			requireThat(req.transactionId === tx && req.otherUserId === other && req.otherDeviceId === peer.deviceId && !req.isSelfVerification);
			await req.accept();
		},
		async compare(initiator: boolean, preferEmoji = false) {
			const req = request!;
			if (initiator) {
				await wait(() => { requireThat(req.pending); return req.phase === VerificationPhase.Ready; });
				requireThat(transaction);
				checkRequest(req, transaction);
			}
			sasGate = "sas-ready-pin";
			requireThat(req.otherUserId === other && req.otherDeviceId === peer.deviceId && await matchesDevice(client, peer));
			sasGate = "sas-start";
			verifier = initiator ? await req.startVerification("m.sas.v1") : await wait(() => req.verifier);
			requireThat(req.otherUserId === other && req.otherDeviceId === peer.deviceId);
			verified = verifier.verify().then(() => true, () => false);
			sasGate = "sas-display";
			const sas = await wait(() => verifier?.getShowSasCallbacks());
			if (preferEmoji && sas.sas.emoji?.length === 7) return sas.sas.emoji.map(pair => pair[0]);
			requireThat(sas.sas.decimal?.length === 3);
			return sas.sas.decimal;
		},
		async confirm() {
			if (transaction) checkRequest(request!, transaction);
			sasGate = "sas-confirm";
			requireThat(request?.pending && request.otherUserId === other && request.otherDeviceId === peer.deviceId && await matchesDevice(client, peer));
			await verifier!.getShowSasCallbacks()!.confirm();
			requireThat(await verified);
			await wait(trusted);
		},
		async armCheck() {
			await channel.guard();
			baseline = new Set(room.getLiveTimeline().getEvents().map(e => e.getId()));
		},
		async checkMessage(replayId?: string) {
			requireThat(replayId || baseline);
			const event = await wait(() => replayId ? room.findEventById(replayId) : room.getLiveTimeline().getEvents().find(e =>
				!baseline!.has(e.getId()) && e.getSender() === other && e.isEncrypted() && e.getType() === EventType.RoomMessage &&
				e.getContent().msgtype === "m.text" && /^PI-CHECK [0-9a-f]{32}$/.test(e.getContent().body ?? "")));
			const id = event.getId();
			requireThat(id && (replayId || Math.abs(Date.now() - event.getTs()) < 30000));
			const message = await channel.receive(id);
			requireThat(message.msgtype === "m.text" && /^PI-CHECK [0-9a-f]{32}$/.test(message.body));
			return { id, text: message.body };
		},
		async checkMedia(kind: "image" | "voice") {
			requireThat(baseline);
			const event = await wait(() => room.getLiveTimeline().getEvents().find(e => !baseline!.has(e.getId()) &&
				e.getSender() === other && e.isEncrypted() && e.getType() === EventType.RoomMessage &&
				e.getContent().msgtype === (kind === "image" ? "m.image" : "m.audio")), 60000);
			const id = event.getId();
			requireThat(id && Math.abs(Date.now() - event.getTs()) < 60000);
			const { bytes } = await channel.receive(id);
			requireThat(bytes && bytes.length > 24);
			if (kind === "image") {
				const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
				requireThat(header.getUint32(0) === 0x89504e47 && header.getUint32(16) === 96 && header.getUint32(20) === 64);
				const bitmap = await createImageBitmap(new Blob([bytes.slice()], { type: "image/png" }));
				requireThat(bitmap.width === 96 && bitmap.height === 64);
				const canvas = new OffscreenCanvas(96, 64).getContext("2d")!;
				canvas.drawImage(bitmap, 0, 0); bitmap.close();
				const pixels = canvas.getImageData(0, 0, 96, 64).data;
				requireThat(pixels[3] === 255 && pixels.every((v, i) => v === pixels[i % 4]));
				return { id, rgb: Array.from(pixels.slice(0, 3)) };
			}
			requireThat(bytes.length <= 256000 && new TextDecoder().decode(bytes.subarray(0, 4)) === "OggS");
			const audio = await new OfflineAudioContext(1, 16000, 16000).decodeAudioData(bytes.slice().buffer);
			requireThat(audio.sampleRate === 16000 && audio.numberOfChannels === 1 && audio.duration <= 10);
			const pcm = Int16Array.from(audio.getChannelData(0), v => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
			return { id, pcm: Array.from(pcm) };
		},
		async replayCheck(id: string, kind: "text" | "image" | "voice") {
			const expected = { text: "m.text", image: "m.image", voice: "m.audio" }[kind];
			const event = await wait(() => room.findEventById(id));
			requireThat(event.getSender() === other && event.getRoomId() === roomId && event.isEncrypted());
			await client.decryptEventIfNeeded(event);
			requireThat(!event.isDecryptionFailure() && event.getContent().msgtype === expected);
			await channel.guard();
			return event.getId();
		},
		async replyCheck(text: string) {
			requireThat(/^PI-(ACK [0-9a-f]{32}|IMAGE (red|green|blue)|VOICE (24|25))$/.test(text));
			const event = await client.fetchRoomEvent(roomId, await channel.sendText(text));
			requireThat(event.type === EventType.RoomMessageEncrypted && event.content?.algorithm === "m.megolm.v1.aes-sha2");
		},
		async send(index: number) {
			const item = samples[index];
			const id = item ? await channel.sendMedia(sample(index), item[0], "fixture", item[1]) : await channel.sendText("fixture-" + index);
			const wire = await client.fetchRoomEvent(roomId, id);
			requireThat(wire.type === EventType.RoomMessageEncrypted && wire.content?.algorithm === "m.megolm.v1.aes-sha2");
			return id;
		},
		async diagnose(id: string) {
			const event = await wait(() => room.findEventById(id));
			const ciphertext = event.isEncrypted() && event.getWireContent().algorithm === "m.megolm.v1.aes-sha2";
			requireThat(ciphertext && event.getSender() === other && event.getRoomId() === roomId);
			await client.decryptEventIfNeeded(event);
			const shield = await crypto.getEncryptionInfoForEvent(event);
			const failure = event.decryptionFailureReason;
			const admitted = await channel.receive(id).then(r => r.body === "fixture--1", () => false);
			return { ciphertext, admitted, trusted: await trusted(), guard: await channel.guard().then(() => true, () => false),
				decrypted: !!event.getClearContent() && !event.isDecryptionFailure(), bodyMatches: event.getOriginalContent().body === "fixture--1",
				missingSession: failure === DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
				withheld: failure === DecryptionFailureCode.MEGOLM_KEY_WITHHELD || failure === DecryptionFailureCode.MEGOLM_KEY_WITHHELD_FOR_UNVERIFIED_DEVICE,
				curveMatches: event.getSenderKey() === peer.curve25519, signingMatches: event.getClaimedEd25519Key() === peer.ed25519,
				shieldClear: shield?.shieldColour === EventShieldColour.NONE, unsigned: shield?.shieldReason === EventShieldReason.UNSIGNED_DEVICE,
				unverifiedIdentity: shield?.shieldReason === EventShieldReason.UNVERIFIED_IDENTITY,
				remote: event.status === null, original: !event.isRedacted() && !event.isRelation("m.replace") };
		},
		async receive(id: string, index: number) {
			const event = await wait(() => room.findEventById(id));
			await client.decryptEventIfNeeded(event);
			await wait(() => event.getType() === EventType.RoomMessage);
			const result = await channel.receive(id);
			const item = samples[index];
			if (item) {
				const expected = sample(index);
				requireThat(result.msgtype === item[0] && result.bytes?.length === expected.length && result.bytes.every((v,i) => v === expected[i]));
			} else requireThat(result.msgtype === "m.text" && result.body === "fixture-" + index && !result.bytes);
		},
		stop() { client.stopClient(); },
	};
	Object.assign(window, { fixture: api });
	return { identity, pin: await identityPin(identity) };
}
Object.assign(window, { start });
