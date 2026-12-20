import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { MAX_VOICE_REPLY, type VoiceReasoning } from "../lib/voice.ts";
import { checkBundle, localSpeech } from "../lib/voice-local.ts";
import type { startVoiceApp } from "./index.ts";

// A delayed paste must never become the next turn's answer. No commands or Pi API here.
async function reviewedReply(ui: ReturnType<typeof createInterface>, text: string, signal: AbortSignal, code: string) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
	const safe = JSON.stringify(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
	console.error(`Review untrusted speech: ${safe}\nManually send only approved text to your existing Pi. Paste one plain reply prefixed by the code and a space. Blank cancels.`);
	while (!deadline.aborted) {
		let line: string;
		try { line = await ui.question(`Reply [${code}]: `, { signal: deadline }); }
		catch (error) { if (deadline.aborted) break; throw error; }
		if (!line.trim()) break;
		const reply = line.slice(code.length + 1).trim();
		if (line.startsWith(code + " ") && reply && reply.length <= MAX_VOICE_REPLY && !/[\p{Cc}\p{Cf}]/u.test(line)) return reply;
		console.error("Ignored stale or invalid reply.");
	}
	return "";
}

export async function launchLocal(start: typeof startVoiceApp, bundle: string, directory: string, mode: "--local-readback" | "--reviewed" | "--pi-local") {
	if (!process.stdin.isTTY || !process.stderr.isTTY || !/^\/tmp\/pi-voice-[a-z0-9_]{8}$/.test(directory)) throw new Error("Interactive desktop required");
	checkBundle(bundle);
	const reviewed = mode === "--reviewed";
	const prefix = randomBytes(6).toString("hex");
	let turn = 0;
	const backend = mode === "--pi-local" ? await import("./pi-local.ts") : undefined;
	const action = backend ? `automatically send transcripts to isolated, tool-free Pi with local ${backend.VOICE_MODEL} for this call only and speak replies`
		: reviewed ? "display transcripts here and speak manually pasted replies" : "speak transcripts back";
	const ui = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
	const owner = new AbortController();
	const stop = () => owner.abort();
	ui.once("close", stop);
	let pi: VoiceReasoning | undefined;
	try {
		const answer = await ui.question(`Use ${bundle} to transcribe nearby speech and ${action} on ${directory}? Use headphones. Type LISTEN: `,
			{ signal: AbortSignal.any([owner.signal, AbortSignal.timeout(60_000)]) });
		if (answer !== "LISTEN") { ui.close(); return; }
		pi = await backend?.createPiVoice();
		start(directory, {
			speech: localSpeech(bundle), signal: owner.signal, current: () => !owner.signal.aborted,
			reasoning: {
				async answer(text, signal, deliver) {
					if (pi) return pi.answer(text, signal, deliver);
					const reply = reviewed ? await reviewedReply(ui, text, signal, prefix + (++turn).toString(16).padStart(2, "0")) : text;
					if (reply && !signal.aborted) await deliver(reply);
				},
				close() {
					pi?.close();
					process.off("SIGINT", stop);
					process.off("SIGTERM", stop);
					process.off("SIGHUP", stop);
					if (!owner.signal.aborted) {
						console.error("Desktop voice link or engine stopped.");
						process.exitCode = 1;
					}
					ui.close();
				},
			},
		});
	} catch (error) { pi?.close(); ui.close(); throw error; }
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	process.once("SIGHUP", stop);
	console.error(`${pi ? "Isolated voice Pi" : reviewed ? "Manual review" : "Local read-back"} armed. Ctrl-C to stop.`);
}
