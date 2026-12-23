import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { createDesktopVoiceClient } from "../voice-app/desktop-client.mjs";

const origin = "https://desktop.invalid", url = "wss://private.invalid";
const args = { origin, deviceId: "chosen", consent: true };
const events = Object.fromEntries(["TrackSubscribed", "TrackUnsubscribed", "TrackUnpublished", "ParticipantConnected",
	"ParticipantDisconnected", "Reconnecting", "SignalReconnecting", "Disconnected"].map(k => [k, k]));

function fixture() {
	const room = new EventEmitter();
	const track = { kind: "audio" };
	const peer = { identity: "spark", audioTrackPublications: new Map() };
	const pub = { trackSid: "voice", kind: "audio", source: "microphone", track,
		setSubscribed(on) { this.isSubscribed = on; if (on) room.emit(events.TrackSubscribed, track, pub, peer); } };
	peer.audioTrackPublications.set("voice", pub);
	const sink = { samples: [], drain() { this.samples.length = 0; }, attach(audio) { assert.equal(audio, track); this.samples.push(1, 2, 3); }, clear() { this.samples.length = 0; } };
	const mic = { stop() { this.stopped = true; }, mute() { this.muted = true; }, unmute() { this.muted = false; } };
	room.name = "private";
	room.remoteParticipants = new Map([[peer.identity, peer]]);
	room.localParticipant = {
		setTrackSubscriptionPermissions(all, allowed) { assert.equal(all, false); assert.equal(allowed[0].participantIdentity, peer.identity); this.restricted = true; },
		async publishTrack(local, options) { assert(this.restricted); assert.equal(options.source, "microphone"); this.published = local; },
	};
	room.connect = async (target, _, opts) => { assert.equal(target, url); assert.equal(opts.autoSubscribe, false); room.connected = true; };
	room.disconnect = () => { room.closed = true; };
	const sdk = { Room: class { constructor() { return room; } }, RoomEvent: events, Track: { Source: { Microphone: "microphone" } },
		async createLocalAudioTrack(opts) { assert.equal(opts.deviceId.exact, args.deviceId); assert.equal(opts.echoCancellation, true); return mic; } };
	const access = { url, room: room.name, peer: peer.identity, authorized: (turn, sid) => (turn === 1 && sid === "voice") || (turn === 2 && sid === "second"), audioOnly: true, expiresAt: Date.now() + 60000, token: "fixture" };
	const client = createDesktopVoiceClient({ sdk, approvedOrigin: origin, approvedUrl: url, roomName: room.name, peer: peer.identity,
		grant: async () => access, media: { createSink: () => sink } });
	return { client, access, room, track, peer, pub, mic, sdk, sink };
}

test("only the expected participant receives the selected mic; interrupt discards the synthetic render queue", async () => {
	const { client, room, pub, mic, sink, track, peer } = fixture();
	await client.connect(args);
	assert(!pub.isSubscribed);
	await client.play(1, "voice");
	assert.equal(room.localParticipant.published, mic);
	assert.equal(pub.isSubscribed, true);
	assert.equal(sink.samples.length, 3);
	await client.mute(); assert(mic.muted);
	await client.mute(false); assert(!mic.muted);
	await client.interrupt();
	room.emit(events.TrackSubscribed, track, pub, peer);
	assert.equal(pub.isSubscribed, false);
	assert.deepEqual(sink.samples, []);
	await assert.rejects(client.play(2, "voice"));
	const fresh = { ...pub, trackSid: "second", track: { kind: "audio" }, setSubscribed(on) {
		this.isSubscribed = on;
		if (on) {
			room.emit(events.TrackSubscribed, track, pub, peer);
			room.emit(events.TrackSubscribed, this.track, this, peer);
		}
	} };
	peer.audioTrackPublications.set(fresh.trackSid, fresh);
	sink.attach = audio => { assert.equal(audio, fresh.track); sink.samples.push(4); };
	await client.play(2, "second");
	assert.deepEqual(sink.samples, [4]);
	await client.stop();
	assert.deepEqual(sink.samples, []);
	assert(mic.stopped && room.closed);
	await assert.rejects(client.connect(args));
});

test("withheld turns need no track; two normal replies require fresh authorized publication and drain", async () => {
	const { client, room, pub, peer, sink, access } = fixture();
	access.authorized = (n, sid) => (n === 2 && sid === "voice") || (n === 4 && sid === "next");
	await client.connect(args);
	await assert.rejects(client.play(1, "voice"));
	await client.play(2, "voice");
	const gate = Promise.withResolvers();
	sink.drain = () => gate.promise;
	const done = client.complete(2);
	await assert.rejects(client.play(4, "next"));
	gate.resolve();
	assert.equal(await done, 2);
	room.emit(events.TrackUnpublished, pub, peer);
	const next = { ...pub, trackSid: "next", track: { kind: "audio" }, setSubscribed(on) {
		this.isSubscribed = on;
		if (on) room.emit(events.TrackSubscribed, this.track, this, peer);
	} };
	peer.audioTrackPublications.set(next.trackSid, next);
	sink.attach = audio => { assert.equal(audio, next.track); sink.samples.push(5); };
	await client.play(4, "next");
	await assert.rejects(client.complete(2));
	assert.deepEqual(sink.samples, [5]);
	assert.equal(await client.complete(4), 4);
	assert(!room.closed);
	assert(await client.stop());
});

test("hung sink cannot block microphone and room teardown or claim success", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { client, sink, room, mic } = fixture();
	await client.connect(args);
	await client.play(1, "voice");
	sink.clear = () => new Promise(() => {});
	const stopped = client.stop();
	assert(mic.stopped && room.closed);
	t.mock.timers.tick(1500);
	assert.equal(await stopped, false);
});

for (const fault of ["origin", "consent", "url", "expiry", "scope", "room", "participant", "extra", "sdk"]) {
	test(`rejects ${fault} without publishing or leaking SDK details`, async () => {
		const { client, access, room, peer } = fixture();
		const input = { ...args };
		if (fault === "origin") input.origin = "http://desktop.invalid";
		if (fault === "consent") input.consent = false;
		if (fault === "url") access.url = "wss://other.invalid";
		if (fault === "expiry") delete access.expiresAt;
		if (fault === "scope") access.audioOnly = false;
		if (fault === "room") delete room.name;
		if (fault === "participant") peer.identity = "other";
		if (fault === "extra") room.remoteParticipants.set("other", {});
		if (fault === "sdk") room.connect = async () => { throw new Error("private fixture"); };
		await assert.rejects(client.connect(input), { message: "Desktop voice unavailable" });
		assert(!room.localParticipant.published);
		assert(client.signal.aborted);
	});
}

for (const cancellation of ["stop", "expiry", "reconnecting"]) {
	test(`${cancellation} during device selection releases late mic`, async t => {
		if (cancellation === "expiry") t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const { client, room, mic, sdk, access, sink } = fixture();
		const gate = Promise.withResolvers();
		sdk.createLocalAudioTrack = () => gate.promise;
		if (cancellation === "expiry") access.expiresAt = Date.now() + 30;
		const pending = client.connect(args);
		await tick();
		if (cancellation === "stop") await client.stop();
		if (cancellation === "expiry") t.mock.timers.tick(50);
		if (cancellation === "reconnecting") room.emit(events.Reconnecting);
		gate.resolve(mic);
		await assert.rejects(pending);
		assert(room.closed && mic.stopped && !room.localParticipant.published);
		assert.deepEqual(sink.samples, []);
	});
}
