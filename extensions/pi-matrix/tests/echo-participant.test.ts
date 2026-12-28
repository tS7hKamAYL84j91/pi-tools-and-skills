import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { echoParticipant, type EchoSdk } from "../echo-participant.js";

const join = { generation: randomUUID(), url: "wss://sfu.invalid", token: "offline", peer: "phone", lead: "owner",
	sfuRoom: "fixture", policy: "trusted-local-sfu" as const };

function fixture() {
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
			const publication = { sid: track.sid, track };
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
			clearQueue() { calls.push("clear"); }
			close() { calls.push("source"); }
		},
		AudioStream: class extends ReadableStream<Frame> {
			constructor() {
				super({ start(c) { c.enqueue(new Frame(Int16Array.from({ length: 320 }, (_, i) => i), 16000, 1, 320)); } });
			}
		},
	} as unknown as EchoSdk;
	return { sdk, calls, frames, room, pub, stats };
}

it("echoes a bounded 20ms mono frame after DTLS/SRTP; stops on peer drift and closes native resources", async () => {
	const f = fixture();
	const done = echoParticipant(join, f.sdk, 3, new AbortController().signal, Date.now() + 2000);
	await vi.waitFor(() => expect(f.frames).toHaveLength(2));
	expect(f.frames[0]?.every(sample => sample === 0)).toBe(true);
	expect(f.frames[1]).toHaveLength(960);
	expect(f.frames[1]?.slice(-6)).toEqual(Int16Array.of(318,318,318,319,319,319));
	f.room.emit("ParticipantConnected", { identity: "other" });
	expect(await done).toBe(false);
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
