import { expect, it, vi } from "vitest";
import { voiceActivity } from "../../lib/voice-activity.js";

function tone(hz: number, rate = 16000, samples = 320, level = 2400) {
	const data = Buffer.alloc(samples * 2);
	for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(level * Math.sin(2 * Math.PI * hz * i / rate)), i * 2);
	return data;
}

function fixture() {
	const events = { onset: vi.fn(), interrupt: vi.fn(), ended: vi.fn(), resume: vi.fn(), rawUtterance: vi.fn() };
	const detector = voiceActivity(events);
	let time = 0;
	const feed = (frames: number, data = Buffer.alloc(640), playing = false) => {
		for (let i = 0; i < frames; i++) {
			time += 20;
			detector.frame(data, playing, time);
		}
	};
	return { ...events, feed, detector };
}

it("never offers the forced 15-second cutoff or its continuation as a complete utterance", () => {
	const f = fixture();
	f.feed(750, tone(250));
	f.feed(7);
	f.feed(18, tone(250));
	f.feed(45);
	expect(f.ended).toHaveBeenCalledTimes(2);
	expect(f.rawUtterance).not.toHaveBeenCalled();
	f.feed(20, tone(310));
	f.feed(45);
	expect(f.rawUtterance).toHaveBeenCalledOnce();
});

it("ignores noise and clicks, preserves an internal pause and commits just one utterance after silence", () => {
	const f = fixture();
	f.feed(25, tone(100, 16000, 320, 80));
	f.feed(1, tone(400));
	f.feed(12);
	expect(f.interrupt).not.toHaveBeenCalled();
	f.feed(20, tone(250));
	f.feed(19);
	f.feed(20, tone(350));
	f.feed(41);
	expect(f.ended).not.toHaveBeenCalled();
	f.feed(2);
	expect(f.interrupt).toHaveBeenCalledOnce();
	expect(f.ended).toHaveBeenCalledOnce();
	expect(f.ended.mock.calls[0]?.[0].length).toBeLessThanOrEqual(480000);
	expect(f.ended.mock.calls[0]?.[1]).toBe((25 + 1 + 12 + 20 + 19 + 20) * 20);
});

it("pauses on onset, resumes a brief backchannel, but commits a sustained interruption", () => {
	const f = fixture();
	f.feed(2, tone(350), true);
	expect(f.onset).toHaveBeenCalledWith(0);
	f.feed(5, tone(350), true);
	f.feed(10);
	expect(f.resume).toHaveBeenCalledOnce();
	expect(f.interrupt).not.toHaveBeenCalled();
	f.feed(14, tone(450), true);
	expect(f.interrupt).toHaveBeenCalledOnce();
	f.feed(50);
	expect(f.ended).toHaveBeenCalledOnce();
	expect(f.resume).toHaveBeenCalledOnce();
});

it("rejects delayed scaled playback but still admits a different speaker and expires the reference", () => {
	const f = fixture();
	f.detector.reference(tone(350, 22050, 882));
	f.feed(4);
	f.feed(8, tone(350, 16000, 320, 1100), true);
	expect(f.onset).not.toHaveBeenCalled();
	f.feed(15, tone(650), true);
	expect(f.interrupt).toHaveBeenCalledOnce();
	f.feed(50);
	f.feed(7, tone(350));
	expect(f.interrupt).toHaveBeenCalledTimes(2);
});

it("bounds continuous speech to the existing 15-second safety limit", () => {
	const f = fixture();
	f.feed(750, tone(250));
	expect(f.ended.mock.calls[0]?.[0].length).toBe(480000);
	expect(() => f.detector.frame(Buffer.alloc(2), false, 0)).toThrow("Invalid microphone frame");
});
