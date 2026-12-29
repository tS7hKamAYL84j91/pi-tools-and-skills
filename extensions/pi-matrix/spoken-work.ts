/** Only these two effects have an existing private-room policy. Never infer intent from a substring. */
export const proposals = {
	roster: "Shall I check who is in our private room?",
	readiness: "Shall I ask Q to check voice readiness?",
};
export type SpeechCheck = (input: { generation: string; pcm: Buffer; expected: string; signal: AbortSignal; life: AbortSignal }) => Promise<boolean>;

function words(text: string) {
	return text.trim().toLowerCase().replace(/[.!?]$/, "").replace(/[,]/g, " ").replace(/\s+/g, " ");
}
export function spokenTask(text: string) {
	const value = words(text).replace(/^(?:(?:can|could|would) you |please |request voice task )/, "").replace(/ please$/, "");
	if (/^check (?:who (?:is in|has joined) (?:the|our) private room|(?:the |our )?private room membership)$/.test(value) ||
		/^(?:who is|who's) in (?:the|our) private room$/.test(value)) return "roster";
	if (/^ask (?:q|queue|cue) to check (?:voice readiness|if voice is ready)$/.test(value)) return "readiness";
}
export function affirmative(text: string) {
	return !text.trim().endsWith("?") && /^(?:yes|yes please|yes please go ahead|please go ahead|go ahead|go on then|please do|confirm voice task)$/.test(words(text));
}

// A second local recogniser checks a bounded, complete mic segment. Silence alone never authorises work.
export function spokenWork(verify: SpeechCheck, generation: string, life: AbortSignal) {
	const audio = new Int16Array(16000 * 10);
	let length = 0, voiced = 0, quiet = 0, spoiled = false, lastSpeech = 0;
	let expected = "", output = "", played = false, armed = false, complete = false;
	let revision = 0;
	function clearAudio() {
		audio.fill(0, 0, length);
		length = voiced = quiet = lastSpeech = 0;
		spoiled = false;
		revision++;
	}
	function reset() {
		clearAudio();
		expected = output = "";
		played = armed = complete = false;
	}
	return {
		reset,
		expect(text: string) {
			reset();
			expected = words(text);
		},
		content(content: Record<string, unknown>) {
			if (!expected || armed) return;
			if (content.inputTranscription) spoiled = true;
			const transcript = content.outputTranscription as { text?: unknown } | undefined;
			if (typeof transcript?.text === "string" && output.length < 256) output += transcript.text;
			const turn = content.modelTurn as { parts?: { inlineData?: { data?: unknown } }[] } | undefined;
			if (Array.isArray(turn?.parts) && turn.parts.some(p => typeof p?.inlineData?.data === "string" && p.inlineData.data.length)) played = true;
			if (content.turnComplete === true) {
				complete = played && words(output) === expected && !spoiled;
			}
		},
		playout() {
			if (expected && complete && !spoiled && !armed) {
				armed = true;
				clearAudio();
			}
		},
		mic(frame: Int16Array) {
			if (frame.length !== 320) { spoiled = true; revision++; return; }
			let energy = 0;
			for (const sample of frame) energy += sample * sample;
			const speech = energy > frame.length * 180 ** 2;
			if (expected && !armed) {
				if (speech) spoiled = true;
				return;
			}
			if (speech) {
				if (quiet >= 25 && voiced) spoiled = true;
				revision++;
				lastSpeech = Date.now();
				voiced++;
				quiet = 0;
			} else if (voiced) quiet++;
			if (!voiced || quiet > 50) return;
			if (length + frame.length > audio.length) { spoiled = true; return; }
			audio.set(frame, length);
			length += frame.length;
		},
		ready: () => spoiled || (voiced >= 4 && quiet >= 20),
		async check(text: string, confirmation: boolean, signal: AbortSignal) {
			const before = revision;
			const valid = () => !life.aborted && !signal.aborted && before === revision && !spoiled && voiced >= 4 && quiet >= 20 && Date.now() - lastSpeech < 4000 &&
				(confirmation ? armed && !!expected : !expected);
			if (!valid() || !(confirmation ? affirmative(text) : spokenTask(text))) return false;
			const copy = Buffer.from(audio.slice(0, length).buffer);
			try {
				const expected = words(text).replace(/\bwho's\b/g, "who is");
				return await verify({ generation, pcm: copy, expected, signal, life }) === true && valid();
			} finally {
				copy.fill(0);
				if (before === revision) reset();
			}
		},
	};
}
