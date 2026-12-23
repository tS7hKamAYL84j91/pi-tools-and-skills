import { isAbsolute } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { continuousInput, type VoiceCallInput, type VoiceModelPin, type VoiceOwner } from "../../lib/voice.js";
import { bindPiVoice, type Speech, voiceRoute } from "./lib/session.js";
import { desktopAudio, localSpeech } from "./local.js";
import { connectDesktop } from "../../lib/voice-desktop.js";
import { desktopThread } from "./thread.js";

/** @public Trusted composition root: give Matrix only the returned owner's open capability. */
export function installVoiceExtension(pi: ExtensionAPI, options: {
	readonly speech: Speech | undefined; persona?: string; modelPin?: VoiceModelPin; desktop?: typeof desktopAudio; readonly talkLab?: boolean;
}): VoiceOwner {
	const owner = bindPiVoice(pi, { get speech() { return options.speech; }, persona: options.persona, modelPin: options.modelPin, enabled: true });
	const local = options.desktop;
	if (!local) return owner;
	let link: ReturnType<typeof connectDesktop> | undefined;
	let linked = false; // Never silently fall back to the host microphone after a link fails.
	let finish: AbortController | undefined;
	const bindThread = desktopThread(pi);
	let threadActive = false;
	let call: { hangup(): void } | undefined;
	let input: VoiceCallInput | undefined;
	let recording: AbortController | undefined;
	let turn = 0;
	let generation = 0;
	const stop = () => { generation++; call?.hangup(); };
	const disconnect = () => {
		stop();
		link?.close();
		link = undefined;
	};
	pi.on("session_shutdown", disconnect);
	pi.on("session_start", disconnect);
	pi.on("session_tree", disconnect);
	pi.registerCommand("voice", {
		description: "Desktop voice: connect <dir>, thread, finish, stop, status or lab-only talk",
		async handler(args, ctx) {
			const command = args.trim();
			if (command === "stop") { disconnect(); return; }
			if (command === "finish") { finish?.abort(); return; }
			if (command === "status") {
				const state = recording ? "Recording" : call ? "Desktop voice open" : !owner.isIdle() ? "Voice busy" :
					!linked ? "Voice idle" : link?.isReady() ? "Desktop connected" : "Desktop not ready";
				const timings = Object.entries(link?.timings ?? {}).map(([key, value]) => `${key}=${value}`);
				ctx.ui.notify([state, ...timings].join(" "));
				return;
			}
			const speech = options.speech;
			if (!speech) { ctx.ui.notify("Supply --voice-dir with an absolute engine directory.", "warning"); return; }
			if (command.startsWith("connect ")) {
				if (!ctx.hasUI || !ctx.isProjectTrusted() || process.env.PI_PANOPTICON_PARENT_ID || !owner.isIdle() || link) return;
				const attempt = ++generation;
				const dir = command.slice(8);
				if (!/^\/tmp\/pi-voice-[a-z0-9_]{8}$/.test(dir) ||
					!await ctx.ui.confirm("Use this desktop for microphone and playback?", `Match your SSH terminal: ${dir}`) ||
					generation !== attempt || !ctx.isProjectTrusted() || !owner.isIdle()) return;
				linked = true;
				try {
					link = connectDesktop(dir, () => { link = undefined; stop(); });
					ctx.ui.notify("Desktop link opened. Check /voice status, then /voice thread.");
				} catch { ctx.ui.notify("Desktop connection failed. Start a fresh desktop helper.", "warning"); }
				return;
			}
			const device = linked ? link : local;
			if (!device || (linked && !link?.isReady())) { ctx.ui.notify("Reconnect the desktop helper.", "warning"); return; }
			const continuous = command === "talk";
			if (continuous && (!options.talkLab || !link || speech.selection || pi.getActiveTools().length !== 0)) {
				ctx.ui.notify("Talk lab requires the desktop link, local engines and an already tool-free Pi session.", "warning");
				return;
			}
			const handoff = command === "thread" || continuous;
			if (threadActive || (handoff && (call || options.modelPin || !ctx.isIdle() || ctx.hasPendingMessages()))) {
				ctx.ui.notify("Thread voice requires an idle, unpinned desktop session. Use /voice stop to end an open call.", "warning");
				return;
			}
			if ((command && !handoff) || recording || !ctx.hasUI || !ctx.isProjectTrusted() || process.env.PI_PANOPTICON_PARENT_ID || !ctx.model) {
				ctx.ui.notify("Desktop voice unavailable. Use /voice, /voice thread, /voice status or /voice stop.", "warning");
				return;
			}
			if (!call) {
				const model = ctx.model;
				const route = voiceRoute(model);
				const attempt = ++generation;
				const selection = speech.selection;
				const sameSelection = () => options.speech?.selection === selection && (!selection || selection.current());
				const thread = handoff ? bindThread(ctx, sameSelection, continuous) : undefined;
				const question = continuous
					? `Lab: send all nearby speech as dialogue to ${model.provider}/${model.id} in this session without per-turn review? Stored in history; replies spoken aloud. /voice stop disconnects.`
					: thread ? "Record for this Pi conversation? Use /voice finish, then review before sending."
					: `Use /voice finish to end a recording. Send transcripts to ${model.provider}/${model.id}?`;
				if (!owner.isIdle() || !sameSelection() ||
					!await ctx.ui.confirm("Open desktop voice?", selection ? `${question}\n${selection.notice}` : question) ||
					!sameSelection() || generation !== attempt || !ctx.isProjectTrusted() || voiceRoute(ctx.model) !== route ||
					(thread && (!thread.sameRoute() || !ctx.isIdle() || ctx.hasPendingMessages()))) return;
				call = owner.open((hooks) => {
					input = hooks;
					threadActive = handoff;
					return {
						reply() { throw new Error("Desktop requires audio"); },
						play: (_id, pcm, signal) => device.play(pcm, signal),
						hangup() {
							call = undefined;
							threadActive = false;
							input = undefined;
							hooks.disconnected();
							if (recording) recording.abort();
							else {
								if (continuous) link?.close();
								hooks.released();
							}
						},
					};
				}, thread);
			}
			const hooks = input;
			if (continuous) {
				if (!link || !call || !hooks?.audio) { stop(); return; }
				try {
					link.stream(continuousInput(hooks, link), disconnect);
					ctx.ui.notify("Listening on the linked desktop. /voice stop to disconnect.");
				} catch { disconnect(); }
				return;
			}
			const id = ++turn;
			if (!call || !hooks?.audio || !hooks.start(id)) {
				stop();
				ctx.ui.notify("Voice unavailable. Check the trusted session, speech setup and model.", "warning");
				return;
			}
			const capture = new AbortController();
			recording = capture;
			finish = new AbortController();
			ctx.ui.notify("Recording. /voice finish to send for transcription, /voice stop to cancel (15 s limit).");
			void device.record(capture.signal, finish.signal).then((pcm) => {
				if (!capture.signal.aborted && !hooks.audio?.(id, pcm)) stop();
			}).catch(() => {
				if (!capture.signal.aborted) { stop(); ctx.ui.notify("Voice capture failed", "warning"); }
			}).finally(() => {
				recording = undefined;
				finish = undefined;
				if (capture.signal.aborted) hooks.released();
			});
		},
	});
	return owner;
}

export { desktopAudio, localSpeech };
export { selectSpeech } from "./providers.js";
export { installReviewedVoice } from "./reviewed.js";
export { installSpeakNext } from "./speak-next.js";

export default function voice(pi: ExtensionAPI) {
	pi.registerFlag("voice-dir", { type: "string", description: "Absolute operator-owned Whisper/Piper directory" });
	pi.registerFlag("voice-talk-lab", { type: "boolean", description: "Allow /voice talk only in an already tool-free session", default: false });
	installVoiceExtension(pi, {
		get talkLab() { return pi.getFlag("voice-talk-lab") === true; },
		get speech() {
			const dir = pi.getFlag("voice-dir");
			if (typeof dir !== "string" || !isAbsolute(dir)) return undefined;
			try { return localSpeech(dir); } catch { return undefined; }
		},
		desktop: desktopAudio,
	});
}
