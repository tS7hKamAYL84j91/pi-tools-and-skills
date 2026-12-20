import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { startVoiceApp } from "../../lib/voice-app.ts";
import { checkBundle, localSpeech } from "../../lib/voice-local.ts";
import { reviewedVoiceBridge } from "./thread.ts";

/** @public Explicit owner binding only. Never installed by the default pi-voice entry. */
export function installReviewedVoice(pi: ExtensionAPI, options: { sessionId: string; bundle: string }) {
	const { sessionId, bundle } = options;
	if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("Missing originating session");
	const bridge = reviewedVoiceBridge(pi);
	let app: ReturnType<typeof startVoiceApp> | undefined;
	let pending: AbortController | undefined;
	pi.registerCommand("desktop-voice", {
		description: "Connect one verified desktop for reviewed voice turns; /desktop-voice stop ends capture",
		async handler(args, ctx) {
			const directory = args.trim();
			if (directory === "stop") { pending?.abort(); app?.stop(); return; }
			const origin = () => ctx.mode === "tui" && ctx.sessionManager.getSessionId() === sessionId;
			if (pending || (app && !app.isIdle()) || !origin() || !/^\/tmp\/pi-voice-[a-z0-9_]{8}$/.test(directory)) {
				ctx.ui.notify("Use the approved Pi session and a fresh desktop directory. Stop any open call first.", "warning");
				return;
			}
			const port = bridge(ctx);
			const attempt = new AbortController();
			pending = attempt;
			const signal = AbortSignal.any([attempt.signal, port.signal]);
			const current = () => origin() && port.current();
			const ready = () => !signal.aborted && current() && ctx.isIdle() && !ctx.hasPendingMessages();
			try {
				checkBundle(bundle);
				if (!ready() || !await ctx.ui.confirm("Connect microphone and speaker for this Pi conversation?",
					`Verify ${directory} and ${bundle}. Nearby speech is transcribed locally. Review each turn before sending; normal tools and approvals apply. Replies play aloud. /desktop-voice stop ends the call.`, { signal }) || !ready()) return;
				app = startVoiceApp(directory, { ...port, current, signal, speech: localSpeech(bundle) });
				ctx.ui.notify("Desktop voice armed. Review each transcript. /desktop-voice stop disconnects.");
			} catch {
				if (!signal.aborted) ctx.ui.notify("Desktop voice unavailable. Check the trusted bundle and fresh desktop link.", "warning");
			} finally { pending = undefined; }
		},
	});
}
