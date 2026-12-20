import type { VoiceJoin } from "../../extensions/pi-matrix/voice-stdio.js";

export function fixtureJoin(peer = "fixture-peer"): VoiceJoin {
	return {
		url: "wss://media.example.invalid", token: "fixture-only", peer,
		mediaKeys: {
			local: { index: 0, key: Buffer.alloc(16, 1).toString("base64") },
			remote: { index: 4, key: Buffer.alloc(16, 2).toString("base64") },
		},
	};
}
