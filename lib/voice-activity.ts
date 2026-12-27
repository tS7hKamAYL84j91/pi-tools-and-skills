/** 20 ms S16LE microphone frames, 40 ms speaker chunks. */
export const MIC_BYTES = 640;
export const SPEAKER_BYTES = 1764;

// Compare with recent playback at several delays and gains. Reject only a
// strong match; this is echo suppression, not acoustic echo cancellation.
export function echoReference() {
	const history = new Float32Array(16_000 / 2);
	const samples = new Float32Array(80);
	let age = Infinity;
	return {
		push(pcm: Buffer, rate: 22050 | 48000 = 22050) {
			const n = Math.floor(pcm.length * 16000 / (2 * rate));
			history.copyWithin(0, n);
			for (let i = 0; i < n; i++) history[history.length - n + i] = pcm.readInt16LE(2 * Math.floor(i * rate / 16000));
			age = 0;
		},
		matches(pcm: Buffer, loud: boolean) {
			if (++age > 25 || !loud) return false;
			let mean = 0;
			for (let i = 0; i < 80; i++) {
				const sample = pcm.readInt16LE(i * 8);
				samples[i] = sample;
				mean += sample / 80;
			}
			let power = 0;
			for (let i = 0; i < 80; i++) {
				const sample = (samples[i] ?? 0) - mean;
				samples[i] = sample;
				power += sample * sample;
			}
			if (power < 80) return false;
			for (let offset = history.length - 320; offset >= 0; offset -= 2) {
				let dot = 0;
				let reference = 0;
				for (let i = 0; i < 320; i += 4) {
					const sample = history[offset + i] ?? 0;
					dot += sample * (samples[i / 4] ?? 0);
					reference += sample * sample;
				}
				if (reference && dot * dot > 0.75 * reference * power) return true;
			}
			return false;
		},
	};
}

/** Silence hangover gives short phrases and speakers who pause more time. */
export function voiceActivity(events: {
	onset(at: number): void;
	resume(): void;
	interrupt(): void;
	ended(pcm: Buffer, at: number): void;
	stream?(pcm: Buffer): void;
	rawUtterance?(pcm: Buffer): void;
}) {
	const echo = echoReference();
	let noise = 80;
	let voiced = 0;
	let first = 0;
	let last = 0;
	let quiet = 0;
	let confirmed = false;
	let pausing = false;
	let overlapping = false;
	const frames: Buffer[] = [];
	const raw = events.rawUtterance ? [] as Buffer[] : undefined;
	let continuation = false, silence = 0;
	function reset() {
		voiced = quiet = 0;
		confirmed = pausing = overlapping = false;
		frames.length = 0;
		if (raw) raw.length = 0;
	}
	return {
		reference: echo.push,
		reset,
		frame(pcm: Buffer, playing: boolean, at: number) {
			if (pcm.length !== MIC_BYTES) throw new Error("Invalid microphone frame");
			let energy = 0;
			for (let i = 0; i < MIC_BYTES; i += 2) energy += pcm.readInt16LE(i) ** 2;
			const rms = Math.sqrt(energy / 320);
			const loud = rms > Math.max(350, noise * 3);
			const reflected = echo.matches(pcm, loud);
			if (!loud && !voiced) noise = 0.96 * noise + 0.04 * rms;
			if (continuation) {
				if (loud && !reflected) silence = 0;
				else if (++silence >= 42 && !confirmed) continuation = false;
			}
			const frame = reflected ? Buffer.alloc(MIC_BYTES) : pcm;
			frames.push(frame);
			raw?.push(pcm);
			if (loud && !reflected) {
				if (quiet >= 10 && confirmed) pausing = true;
				quiet = 0;
				if (!voiced) first = at - 20;
				last = at;
				voiced++;
				if (voiced === 2 && playing) { overlapping = true; events.onset(first); }
				if (!confirmed && voiced >= (overlapping ? 14 : 4)) {
					confirmed = true;
					events.interrupt();
					// Replay pre-roll once; the current frame is emitted below.
					if (events.stream) for (const frame of frames.slice(0, -1)) events.stream(frame);
				}
			} else if (!voiced) {
				if (frames.length > 6) { frames.shift(); raw?.shift(); }
			} else if (++quiet >= 9 && !confirmed) {
				if (overlapping) events.resume();
				reset();
			}
			if (confirmed) events.stream?.(frame);
			if (frames.length >= 750 || (confirmed && quiet >= (pausing || voiced < 28 ? 42 : 27))) {
				if (confirmed && raw && !continuation && frames.length < 750) events.rawUtterance?.(Buffer.concat(raw));
				if (frames.length >= 750) { continuation = true; silence = 0; }
				else if (silence >= 42) continuation = false;
				if (confirmed) events.ended(Buffer.concat(frames), last);
				else if (overlapping) events.resume();
				reset();
			}
		},
	};
}
