import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reviewedVoiceBridge } from "../extensions/pi-voice/thread.ts";

export interface PiRequest {
	provisional?: true;
	turn: number; seq: number; kind: "consult" | "request_action"; transcript: string; interpretation: string;
}
export interface PiOrigin {
	ctx: ExtensionContext; sessionId: string; callId: string; requestId: string;
	current(): boolean; hangup: AbortSignal; interrupted: AbortSignal; progress(text: string): void;
}
export type ActionFinalizer = (utterance: { callId: string; turn: number; pcm: Buffer; signal: AbortSignal }) => Promise<string | undefined>;
export interface PiRequests {
	finalizeAction?: ActionFinalizer;
	flush?(): Promise<void>;
	/** Separate capability so a legacy handler cannot mistake unfinished ASR for final input. */
	handleProvisional?(request: PiRequest, origin: PiOrigin): Promise<{ status: string; text: string }>;
	cancel?(request: PiRequest, origin: PiOrigin): Promise<{ status: string; text: string }>;
	handle(request: PiRequest, origin: PiOrigin): Promise<{ status: string; text: string }>;
}
export const plainVoiceText = (text: unknown, limit: number): text is string =>
	typeof text === "string" && text.length <= limit && !!text.trim() && !/[\p{Cc}\p{Cf}]/u.test(text);

/** No new transport. The private launcher supplies its existing, ACK-verifying sender. */
export function createPiVoiceCallbacks(pi: ExtensionAPI, pin: {
	sessionId: string; workspace: string; roomId: string; operatorMxid: string;
	current(): boolean;
	/** Trusted launcher verifies final caller ASR, routine scope and existing approvals, never model interpretation. */
	authorizeTranscript(transcript: string, kind: PiRequest["kind"], origin: PiOrigin): Promise<boolean>;
	/** Must independently verify the complete caller utterance. No provisional actions. */
	verifyConsult?(transcript: string, origin: PiOrigin): Promise<boolean>;
	/** Read-only owner query. Never send a consult through the action-capable Pi prompt. */
	consult?(transcript: string, origin: PiOrigin, signal: AbortSignal): Promise<string | undefined>;
	/** Only independently verified, shareable outcomes may leave the originating Pi. */
	shareOutcome(id: string, reply: string, origin: PiOrigin): Promise<{ status: string; text: string } | undefined>;
	send(room: string, caller: string, txnId: string, text: string): Promise<boolean>;
}) {
	const { sessionId, workspace, roomId, operatorMxid, current, send, authorizeTranscript, consult, shareOutcome } = pin;
	const bind = reviewedVoiceBridge(pi, { followAppends: true });
	const approvals = new WeakMap<PiOrigin, string>();
	const trusted = (o: PiOrigin) => current() && o.current() && !o.hangup.aborted && !o.interrupted.aborted &&
		o.ctx.isProjectTrusted() && o.ctx.mode === "tui" && o.ctx.hasUI && o.ctx.cwd === workspace &&
		o.sessionId === sessionId && o.ctx.sessionManager.getSessionId() === sessionId;
	const key = (r: PiRequest, o: PiOrigin) => JSON.stringify([o.requestId, r.kind, r.transcript, r.provisional]);
	return {
		async authorize(req: PiRequest, origin: PiOrigin) {
			if (!trusted(origin) || !plainVoiceText(req.transcript, 2048)) return false;
			const approved = key(req, origin);
			approvals.delete(origin);
			if (req.provisional !== undefined && (req.kind !== "consult" || req.provisional !== true ||
				!/^(?:please\s+)?ask\s+pi(?:e)?\b/i.test(req.transcript.trim()) || await pin.verifyConsult?.(req.transcript, origin) !== true || !trusted(origin))) return false;
			const yes = await authorizeTranscript(req.transcript, req.kind, origin);
			if (yes !== true || !trusted(origin) || approved !== key(req, origin)) return false;
			approvals.set(origin, approved);
			return true;
		},
		async dispatch(req: PiRequest, origin: PiOrigin, work: { id: string; signal: AbortSignal; progress(text: string): void }) {
			const { ctx } = origin;
			const allowed = approvals.get(origin) === key(req, origin);
			approvals.delete(origin);
			if (!allowed || !trusted(origin) || work.signal.aborted) return { status: "denied", text: "Not approved." };
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return { status: "busy", text: "Pi is busy." };
			if (req.kind === "consult") {
				if (!consult) return { status: "denied", text: "No read-only consultation route." };
				const answer = await consult(req.transcript, origin, AbortSignal.any([origin.hangup, origin.interrupted, work.signal]));
				if (!trusted(origin) || work.signal.aborted || !plainVoiceText(answer, 1024)) return { status: "clarify", text: "No shareable answer." };
				return { status: "completed", text: answer };
			}
			// Provider interpretation is never an instruction. Normal originating Pi approval gates remain in force.
			const active = () => current() && ctx.isProjectTrusted() && ctx.sessionManager.getSessionId() === sessionId && !work.signal.aborted;
			const port = bind(ctx, active, { current: active });
			try {
				work.progress("Pi is working on the request.");
				const reply = await port.reasoning.answer(`Respond with a brief voice-safe outcome only. Do not disclose private context. Normal permissions and approvals apply. Caller transcript:\n${req.transcript}`, work.signal);
				if (!reply || !port.current()) return { status: "unknown", text: "Pi outcome unconfirmed." };
				// A model reply alone is neither proof of an action nor permission to disclose conversation content.
				const result = await shareOutcome(work.id, reply, origin);
				return port.current() && result && plainVoiceText(result.status, 32) && plainVoiceText(result.text, 1024)
					? { status: result.status, text: result.text } : { status: "unknown", text: "Check the originating Pi for the outcome." };
			} finally { port.reasoning.close(); }
		},
		async sendPrivate(txnId: string, text: string) {
			if (!current() || !roomId || !operatorMxid || !plainVoiceText(txnId, 255) || !plainVoiceText(text, 1024)) return false;
			return await send(roomId, operatorMxid, txnId, text) === true;
		},
	};
}
