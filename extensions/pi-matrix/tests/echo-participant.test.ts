import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { echoParticipant, type EchoSdk } from "../echo-participant.js";

const join = { generation: randomUUID(), url: "wss://sfu.invalid", token: "offline", peer: "phone", lead: "owner",
	sfuRoom: "fixture", policy: "trusted-local-sfu" as const };

function fixture(options: { listener?: Promise<void>; empty?: boolean } = {}) {
	const calls: string[] = [];
	const frames: Int16Array[] = [];
	class Frame {
		constructor(readonly data: Int16Array, readonly sampleRate: number, readonly channels: number, readonly samplesPerChannel: number) {}
	}
	class Mic { sid = "mic"; kind = 1; }
	const mic = new Mic();
	const pub = { sid: "mic", kind: 1, source: 2, subscribed: false, track: undefined as Mic | undefined,
		setSubscribed() {
			queueMicrotask(() => {
				pub.subscribed = true;
				pub.track = mic;
				room.emit("TrackSubscribed", mic, pub, peer);
			});
		},
	};
	const peer = { identity: "phone", sid: "remote", trackPublications: new Map([["mic", pub]]) };
	const output = { sid: "output", close() { calls.push("track"); } };
	const local = { sid: "local", identity: "owner", trackPublications: new Map(),
		async publishTrack(track: typeof output) {
			const publication = { sid: track.sid, track, async waitForSubscription() { await options.listener; } };
			this.trackPublications.set(track.sid, publication);
			return publication;
		},
	};
	const stats = [{ stats: { case: "transport", value: { rtc: { id: "t" }, transport: { dtlsState: 3, srtpCipher: "fixture" } } } },
		...["inboundRtp", "outboundRtp"].map(direction => ({ stats: { case: direction, value: { stream: { transportId: "t" } } } }))];
	const room = Object.assign(new EventEmitter(), {
		name: join.sfuRoom, serverUrl: join.url, isRecording: false, connectionState: 1,
		remoteParticipants: new Map([["phone", peer]]), localParticipant: local,
		async connect(_url: string, _jwt: string, options: object) { expect(options).toMatchObject({ autoSubscribe: false }); },
		async disconnect() { calls.push("disconnect"); },
		async getSid() { return "room"; },
		async getRtcStats() { return { publisherStats: stats, subscriberStats: stats }; },
	});
	const sdk = {
		Room: vi.fn(function () { return room; }),
		RoomEvent: new Proxy({}, { get: (_, key) => key }),
		TrackKind: { KIND_AUDIO: 1 }, TrackSource: { SOURCE_MICROPHONE: 2 }, ConnectionState: { CONN_CONNECTED: 1 },
		RemoteAudioTrack: Mic, LocalAudioTrack: { createAudioTrack: () => output }, TrackPublishOptions: class {},
		AudioFrame: Frame, AudioSource: class {
			async captureFrame(frame: Frame) { frames.push(frame.data); }
			async waitForPlayout() {}
			clearQueue() { calls.push("clear"); }
			close() { calls.push("source"); }
		},
		AudioStream: class extends ReadableStream<Frame> {
			constructor() {
				super({ start(c) { if (!options.empty) c.enqueue(new Frame(Int16Array.from({ length: 320 }, (_, i) => i), 16000, 1, 320)); } });
			}
		},
	} as unknown as EchoSdk;
	return { sdk, calls, frames, room, pub, stats, peer };
}

it("starts Live only after both subscriptions and transport proof, never echoes or forwards after drift, and redials fresh", async () => {
	const sockets: Wire[] = [];
	class Wire extends EventEmitter {
		bufferedAmount = 0;
		sent: string[] = [];
		constructor() { super(); sockets.push(this); }
		send(text: string) { this.sent.push(text); }
		terminate = vi.fn(() => { this.emit("close"); });
	}
	const authorize = vi.fn(async () => ({ apiKey: "fixture", expiresAt: Date.now() + 640000 }));
	const live = { WebSocket: Wire, authorize };
	const timeout = vi.fn();
	const denied = fixture();
	denied.stats.length = 0;
	expect(await echoParticipant(join, denied.sdk, 3, new AbortController().signal, Date.now() + 100,
		undefined, timeout, undefined, live)).toBe(false);
	expect(authorize).not.toHaveBeenCalled();
	for (const n of [0, 1]) {
		let subscribed!: () => void;
		const f = fixture({ listener: new Promise(resolve => { subscribed = resolve; }) });
		const ready = vi.fn();
		const done = echoParticipant({ ...join, generation: randomUUID() }, f.sdk, 3, new AbortController().signal,
			Date.now() + 12000, ready, undefined, undefined, live);
		await vi.waitFor(() => expect(f.frames).toHaveLength(1));
		expect(sockets).toHaveLength(n);
		subscribed();
		await vi.waitFor(() => expect(sockets).toHaveLength(n + 1));
		const socket = sockets[n];
		if (!socket) throw new Error("missing fixture socket");
		socket.emit("open");
		expect(socket.sent).toHaveLength(1);
		expect(ready).not.toHaveBeenCalled();
		socket.emit("message", Buffer.from(JSON.stringify({ setupComplete: {} })));
		await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
		expect(ready).toHaveBeenCalledOnce();
		expect(f.frames).toHaveLength(7); // silence + readiness cue, no local echo
		f.room.emit("ParticipantConnected", { identity: "stranger" });
		expect(socket.terminate).toHaveBeenCalledOnce();
		expect(await done).toBe(false);
		expect(f.calls).toContain("disconnect");
	}
	expect(authorize).toHaveBeenCalledTimes(2);
});

it("echoes a bounded 20ms mono frame after DTLS/SRTP; stops on peer drift and closes native resources", async () => {
	const f = fixture();
	const timeout = vi.fn();
	const done = echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 2000, undefined, timeout);
	await vi.waitFor(() => expect(f.frames).toHaveLength(2));
	expect(f.frames[0]?.every(sample => sample === 0)).toBe(true);
	expect(f.frames[1]).toHaveLength(960);
	expect(f.frames[1]?.slice(-6)).toEqual(Int16Array.of(318,318,318,319,319,319));
	f.room.emit("ParticipantConnected", { identity: "other" });
	expect(await done).toBe(false);
	expect(f.calls).toEqual(["clear", "disconnect", "track", "source"]);
	expect(timeout).not.toHaveBeenCalled();
});

it("reports readiness but no timeout on a successful stream and normal hangup", async () => {
	const f = fixture();
	const stop = new AbortController();
	const ready = vi.fn(), timeout = vi.fn();
	const done = echoParticipant(join, f.sdk, 3, stop.signal, Date.now() + 12000, ready, timeout);
	await vi.waitFor(() => expect(f.frames).toHaveLength(2));
	stop.abort();
	expect(await done).toBe(true);
	expect(ready).toHaveBeenCalledOnce();
	expect(timeout).not.toHaveBeenCalled();
});

it.each([
	"wait_connect", "wait_room_sid", "wait_peer", "wait_mic", "wait_subscribe", "wait_publish", "wait_silence", "wait_stats",
	"wait_listener", "wait_frame", "wait_capture", "wait_both", "wait_both_dtls", ...["tx", "rx"].flatMap(side => ["dtls", "cipher", "rtp", "link", "other_list"].map(gap => `wait_${side}_${gap}`)),
])("reports only %s at the unchanged deadline", async phase => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	const f = fixture({ listener: phase === "wait_listener" ? held : undefined, empty: phase === "wait_frame" });
	const timeout = vi.fn(() => { throw new Error("sink failed"); });
	const ready = vi.fn();
	try {
		switch (phase) {
			case "wait_connect": f.room.connect = () => held; break;
			case "wait_room_sid": f.room.getSid = async () => { await held; return "room"; }; break;
			case "wait_peer": f.room.remoteParticipants.clear(); break;
			case "wait_mic": f.peer.trackPublications.clear(); break;
			case "wait_subscribe": f.pub.setSubscribed = () => {}; break;
			case "wait_publish": f.room.localParticipant.publishTrack = async () => { await held; throw new Error(); }; break;
			case "wait_silence": f.sdk.AudioSource.prototype.captureFrame = () => held; break;
			case "wait_capture": f.sdk.AudioSource.prototype.captureFrame = async (frame: { data: Int16Array }) => {
				if (frame.data.some(sample => sample !== 0)) await held;
			}; break;
			case "wait_frame":
			case "wait_listener": break;
			case "wait_stats": f.room.getRtcStats = async () => { await held; throw new Error(); }; break;
			case "wait_both": f.stats.splice(1); break;
			case "wait_both_dtls": f.stats.length = 0; break;
			default: {
				const tx = phase.startsWith("wait_tx_");
				const selected = structuredClone(f.stats);
				const other = f.stats.filter(item => item.stats.case !== (tx ? "outboundRtp" : "inboundRtp"));
				const value = selected[0]?.stats.value;
				if (!value || !("transport" in value)) throw new Error("Missing fixture transport");
				if (phase.endsWith("_dtls")) selected.shift();
				if (phase.endsWith("_cipher")) value.transport.srtpCipher = "";
				if (phase.endsWith("_link")) value.rtc.id = "unlinked";
				if (phase.endsWith("_rtp") || phase.endsWith("_other_list")) selected.splice(tx ? 2 : 1, 1);
				const opposite = phase.endsWith("_other_list") ? f.stats : other;
				f.room.getRtcStats = async () => ({ publisherStats: tx ? selected : opposite, subscriberStats: tx ? opposite : selected });
			}
		}
		const done = echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 15000, ready, timeout);
		await vi.advanceTimersByTimeAsync(11999);
		expect(timeout).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		release();
		expect(await done).toBe(false);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(phase);
		expect(ready).not.toHaveBeenCalled();
		expect(f.calls).toContain("disconnect");
	} finally { release(); vi.useRealTimers(); }
});

it.each(["published", "missed event", "wrong source", "extra participant"])("handles a microphone offered after the return track: %s", async scenario => {
	const f = fixture();
	f.peer.trackPublications.clear();
	const stop = new AbortController();
	const ready = vi.fn(), evidence = vi.fn();
	const subscribe = vi.spyOn(f.pub, "setSubscribed");
	const done = echoParticipant(join, f.sdk, 3, stop.signal, Date.now() + 12000, ready, undefined, evidence);
	await vi.waitFor(() => expect(f.frames).toHaveLength(1));
	expect(f.frames[0]?.every(sample => sample === 0)).toBe(true);
	expect(ready).not.toHaveBeenCalled();
	if (scenario === "extra participant") f.room.remoteParticipants.set("other", { ...f.peer, identity: "other" });
	if (scenario === "wrong source") f.pub.source = 4;
	f.peer.trackPublications.set("mic", f.pub);
	if (scenario === "published") f.room.emit("TrackPublished", f.pub, f.peer);
	if (scenario === "wrong source" || scenario === "extra participant") {
		expect(await done).toBe(false);
		expect(subscribe).not.toHaveBeenCalled();
		expect(ready).not.toHaveBeenCalled();
		return;
	}
	await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
	expect(subscribe).toHaveBeenCalledExactlyOnceWith(true);
	expect(evidence.mock.calls).toEqual(scenario === "missed event" ? [["mic_reconciled"]] : []);
	expect(f.frames).toHaveLength(2);
	stop.abort();
	expect(await done).toBe(true);
});

it.each(["wait_publish", "wait_silence", "map only"])("preserves late mic evidence during %s", async stage => {
	const f = fixture();
	f.peer.trackPublications.clear();
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	const publish = f.room.localParticipant.publishTrack;
	if (stage === "wait_publish") f.room.localParticipant.publishTrack = async track => { await held; return publish.call(f.room.localParticipant, track); };
	else f.sdk.AudioSource.prototype.captureFrame = () => held;
	const stop = new AbortController();
	const timeout = vi.fn(), evidence = vi.fn(), ready = vi.fn();
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	try {
		const done = echoParticipant(join, f.sdk, 3, stop.signal, Date.now() + 15000, ready, timeout, evidence);
		await vi.advanceTimersByTimeAsync(1);
		f.peer.trackPublications.set("mic", f.pub);
		if (stage === "map only") {
			release();
			await vi.advanceTimersByTimeAsync(100);
			expect(evidence).toHaveBeenCalledExactlyOnceWith("mic_reconciled");
			expect(ready).toHaveBeenCalledOnce();
			stop.abort();
			expect(await done).toBe(true);
		} else {
			f.room.emit("TrackPublished", f.pub, f.peer);
			await vi.advanceTimersByTimeAsync(11999);
			expect(f.pub.subscribed).toBe(true);
			expect(timeout).toHaveBeenCalledExactlyOnceWith(stage);
			release();
			expect(await done).toBe(false);
		}
	} finally { release(); vi.useRealTimers(); }
});

it("keeps audio private while listener confirmation is pending and rejects peer replacement", async () => {
	let release!: () => void;
	const f = fixture({ listener: new Promise(resolve => { release = resolve; }) });
	const ready = vi.fn();
	const done = echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 12000, ready);
	await vi.waitFor(() => expect(f.frames).toHaveLength(1));
	f.room.remoteParticipants.set("phone", { ...f.peer, sid: "replacement" });
	release();
	expect(await done).toBe(false);
	expect(f.frames).toHaveLength(1);
	expect(ready).not.toHaveBeenCalled();
});

it.each([["Reconnecting", "drop_reconnect"], ["Reconnected", "drop_reconnect"], ["ParticipantDisconnected", "drop_peer"],
	["TrackUnsubscribed", "drop_track"], ["Disconnected", "drop_connection"]])("retires on %s and starts a separate participant without reusing the stream", async (event, stage) => {
	const f = fixture();
	const ready = vi.fn(), evidence = vi.fn();
	const done = echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 12000, ready, undefined, evidence);
	await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
	f.room.emit(event);
	f.room.emit("Reconnected");
	expect(await done).toBe(false);
	expect(evidence).toHaveBeenCalledExactlyOnceWith(stage);
	expect(f.calls).toEqual(["clear", "disconnect", "track", "source"]);
	const next = fixture();
	const stop = new AbortController();
	const second = echoParticipant({ ...join, generation: randomUUID() }, next.sdk, 3, stop.signal, Date.now() + 12000, ready);
	await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(2));
	expect(next.frames).toHaveLength(2);
	stop.abort();
	expect(await second).toBe(true);
});

it.each(["drop_read", "drop_capture", "drop_guard"])("reports only the first post-ready %s and stops echo", async stage => {
	const f = fixture();
	let stream!: ReadableStreamDefaultController<{data: Int16Array; sampleRate: number; channels: number; samplesPerChannel: number}>;
	const frame = { data: new Int16Array(320), sampleRate: 16000, channels: 1, samplesPerChannel: 320 };
	f.sdk.AudioStream = class extends ReadableStream<typeof frame> {
		constructor() { super({ start(c) { stream = c; c.enqueue(frame); } }); }
	};
	const ready = vi.fn(), evidence = vi.fn();
	const done = echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 12000, ready, undefined, evidence);
	await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
	if (stage === "drop_read") stream.close();
	else {
		if (stage === "drop_capture") f.sdk.AudioSource.prototype.captureFrame = async () => { throw new Error("fixture"); };
		else f.peer.sid = "changed";
		stream.enqueue(frame);
	}
	expect(await done).toBe(false);
	expect(evidence).toHaveBeenCalledExactlyOnceWith(stage);
	expect(f.frames).toHaveLength(2);
});

it.each(["TrackUnpublished", "TrackUnsubscribed", "ParticipantDisconnected", "LocalTrackUnpublished", "TrackSubscriptionFailed", "replacement"])(
	"only the exact post-ready remote track or peer can indicate departure: %s", async event => {
		const f = fixture();
		const ready = vi.fn(), evidence = vi.fn();
		const done = echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 12000, ready, undefined, evidence);
		await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
		if (event === "TrackUnsubscribed") f.room.emit(event, f.pub.track, f.pub, f.peer);
		else if (event === "ParticipantDisconnected") f.room.emit(event, f.peer);
		else if (event === "replacement") f.room.emit("TrackUnpublished", { ...f.pub }, f.peer);
		else f.room.emit(event, f.pub, f.peer);
		expect(await done).toBe(false);
		const remote = ["TrackUnpublished", "TrackUnsubscribed", "ParticipantDisconnected"].includes(event);
		expect(evidence.mock.calls).toEqual([[event === "ParticipantDisconnected" ? "drop_peer" : "drop_track", ...(remote ? [true] : [])]]);
		expect(f.calls).toEqual(["clear", "disconnect", "track", "source"]);
	});

it("disconnects again when a stalled native connection completes after cancellation", async () => {
	const f = fixture();
	const stop = new AbortController();
	let release!: () => void;
	f.room.connect = () => new Promise<void>(resolve => { release = resolve; });
	vi.useFakeTimers();
	try {
		const done = echoParticipant(join, f.sdk, 3, stop.signal, Date.now() + 10000);
		stop.abort();
		// Native cleanup uses node:timers/promises; wait for its real deadline.
		await expect(done).rejects.toThrow("Unconfirmed media teardown");
		expect(f.calls).toEqual(["disconnect"]);
		release();
		await Promise.resolve();
		expect(f.calls).toEqual(["disconnect", "disconnect"]);
	} finally { vi.useRealTimers(); }
});

it.each(["recording", "video", "wrong room", "no DTLS"])("does not echo on %s", async reason => {
	const f = fixture();
	if (reason === "recording") f.room.isRecording = true;
	if (reason === "video") f.pub.kind = 4;
	if (reason === "wrong room") f.room.name = "other";
	if (reason === "no DTLS") f.stats.length = 0;
	expect(await echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 100)).toBe(false);
	expect(f.frames.every(frame => frame.every(sample => sample === 0))).toBe(true);
	expect(f.calls).toContain("disconnect");
});
