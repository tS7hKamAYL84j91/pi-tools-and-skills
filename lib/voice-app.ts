import { connectDesktop } from "./voice-desktop.ts";
import { continuousInput, createVoiceManager, type VoiceReasoning, type VoiceSpeech } from "./voice.ts";

/** One admitted desktop. The caller supplies trusted, call-scoped adapters, never a prompt from argv. */
export function startVoiceApp(directory: string, ports: {
	speech: VoiceSpeech;
	reasoning: VoiceReasoning;
	current(): boolean;
	signal?: AbortSignal;
}) {
	ports.signal?.throwIfAborted();
	const manager = createVoiceManager();
	let endpoint!: ReturnType<typeof connectDesktop>;
	const call = manager.open(input => {
		const link = connectDesktop(directory, () => {
			ports.signal?.removeEventListener("abort", manager.hangup);
			input.released();
		}, () => {
			if (!ports.current()) return manager.hangup();
			link.stream(continuousInput(input, link), manager.hangup);
		});
		endpoint = link;
		return {
			reply() { throw new Error("Desktop requires audio"); },
			play: (_id, pcm, signal) => link.play(pcm, signal),
			hangup: link.close,
		};
	}, ports);
	if (!call) throw new Error("Desktop voice unavailable");
	ports.signal?.addEventListener("abort", manager.hangup, { once: true });
	return { stop: call.hangup, isIdle: manager.isIdle, timings: endpoint.timings };
}
