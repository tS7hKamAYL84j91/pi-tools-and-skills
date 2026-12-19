import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isMatrixSuppressed } from "./config.js";
import { createPiVoiceAnswer } from "./voice-answer.js";
import type { MatrixConfig } from "./types.js";
import { openVoiceStdio, type VoiceJoin } from "./voice-stdio.js";

/**
 * @public
 * Trusted in-process bootstrap only. The broker authenticates the MatrixRTC
 * call/device/room and binds its LiveKit peer before calling accept. This is
 * deliberately not registered as a command, model tool, or Matrix text handler.
 */
export function bindPiMatrixVoice(
	pi: Pick<ExtensionAPI, "on">,
	options: {
		readonly enabled?: boolean;
		readonly operatorMxid: string;
		readonly matrix: Pick<MatrixConfig, "roomId" | "sharedRoomId" | "trustedSenders">;
	},
	launch: Parameters<typeof openVoiceStdio>[0],
	openBackend = openVoiceStdio,
) {
	let context: ExtensionContext | undefined;
	let active: { hangup(): void } | undefined;
	let revoked = false;
	let answering = false;
	const reset = () => {
		context = undefined;
		active?.hangup();
	};
	pi.on("session_start", (_event, ctx) => {
		reset();
		if (!revoked && options.enabled === true && !isMatrixSuppressed() && ctx.isProjectTrusted()) context = ctx;
	});
	pi.on("session_shutdown", reset);

	return {
		accept(peer: { roomId: string; senderMxid: string }, join: VoiceJoin): { hangup(): void } | undefined {
			const ctx = context;
			if (active || answering || options.enabled !== true || !ctx?.model || ctx.model.api === "pi-virtual" ||
				!ctx.isProjectTrusted() || isMatrixSuppressed()) return;
			const { operatorMxid, matrix } = options;
			if (!matrix.roomId || peer.roomId !== matrix.roomId || peer.roomId === matrix.sharedRoomId ||
				peer.senderMxid !== operatorMxid || !/^@[^:\s]+:[^\s]+$/.test(operatorMxid) || !matrix.trustedSenders.includes(operatorMxid)) return;
			const answer = createPiVoiceAnswer(ctx);
			let queued: { id: number; transcript: string; signal: AbortSignal } | undefined;
			let running = false;
			let closed = false;
			const drain = async () => {
				if (running) return;
				running = true;
				while (queued && !closed) {
					const { id, transcript, signal } = queued;
					queued = undefined;
					if (signal.aborted) continue;
					answering = true;
					const reply = await answer.answer(transcript, signal).catch(() => "");
					answering = false;
					if (!closed && !signal.aborted && reply) backend?.reply(id, reply);
				}
				running = false;
			};
			let backend: ReturnType<typeof openVoiceStdio>;
			const lease = { hangup() { if (!closed) backend?.hangup(); } };
			active = lease;
			backend = openBackend(launch, join, {
				turn(id, transcript, signal) {
					if (closed) return;
					queued = { id, transcript, signal };
					void drain();
				},
				closed() {
					if (closed) return;
					closed = true;
					queued = undefined;
					answer.close();
				},
				reaped() {
					if (active === lease) active = undefined;
				},
			});
			if (!backend) {
				answer.close();
				active = undefined;
				return;
			}
			return closed ? undefined : lease;
		},
		close() {
			revoked = true;
			reset();
		},
	};
}
