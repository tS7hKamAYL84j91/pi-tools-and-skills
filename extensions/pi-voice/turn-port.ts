import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_VOICE_TRANSCRIPT } from "../../lib/voice.ts";
import { reviewedVoiceBridge, type MatrixAuthority } from "./thread.ts";

type Turn = { callId: string; turnId: number };
type Route = { sessionId: string; routeId: string; authenticated(): boolean; signal: AbortSignal };

/** Trusted owner supplies the route capability, never the media peer. Register once per Pi. */
export function reviewedTurnPort(pi: ExtensionAPI, options: { pinModel?: boolean; followAppends?: boolean } = {}) {
	const bridge = reviewedVoiceBridge(pi, options);
	let occupied = false;
	return (ctx: ExtensionContext, route: Route, authority?: MatrixAuthority) => {
		const { sessionId, routeId, signal } = route;
		const admitted = () => !signal.aborted && ctx.mode === "tui" && ctx.sessionManager.getSessionId() === sessionId && route.authenticated();
		const port = bridge(ctx, admitted, authority);
		if (occupied || !sessionId || !routeId || !port.current() || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Voice route unavailable");
		const origin = { sessionId, routeId, leaf: ctx.sessionManager.getLeafId(), callId: randomUUID() };
		const owner = new AbortController();
		const lifetime = AbortSignal.any([owner.signal, signal, port.signal]);
		let id = 0;
		let active: AbortController | undefined;
		let state: "listening" | "review" | "reply" | "delivered" | "local-drained" | "discarded" = "discarded";
		let settled = Promise.resolve();
		let checkpoint: (() => boolean) | undefined;
		occupied = true;
		lifetime.addEventListener("abort", () => {
			active?.abort();
			port.reasoning.close();
			occupied = false;
		}, { once: true });
		const current = (turn: Turn) => !lifetime.aborted && turn.callId === origin.callId && turn.turnId === id && port.current();
		return {
			origin: Object.freeze(origin), signal: lifetime,
			current: () => !lifetime.aborted && port.current(),
			close: () => owner.abort(),
			start(turn: Turn) {
				if (!current({ callId: turn.callId, turnId: id }) || turn.turnId !== id + 1) return false;
				active?.abort();
				active = new AbortController();
				id = turn.turnId;
				checkpoint = options.followAppends ? port.reasoning.checkpoint() : undefined;
				state = "listening";
				return true;
			},
			async review(turn: Turn, transcript: string) {
				if (!current(turn) || !active || state !== "listening" || typeof transcript !== "string" ||
					!transcript.trim() || transcript.length > MAX_VOICE_TRANSCRIPT) return;
				const generation = active;
				const stillSameTurn = checkpoint;
				const { callId, turnId } = turn;
				state = "review";
				// Interrupt only delivery. A submitted Pi turn still owns settlement and its branch update.
				const work = settled.then(async () => {
					if (generation.signal.aborted || !current({ callId, turnId }) || stillSameTurn?.() === false) return;
					let text: string;
					try { text = await port.reasoning.answer(transcript, generation.signal); }
					catch (error) { if (generation.signal.aborted) return; throw error; }
					if (generation.signal.aborted || !current({ callId, turnId })) return;
					state = text ? "reply" : "discarded";
					return text ? { callId, turnId, approval: "approved" as const, text } : undefined;
				});
				settled = work.then(() => {}, () => owner.abort());
				return work;
			},
			delivery(turn: Turn, status: "delivered" | "local-drained" | "discarded") {
				if (!current(turn) || state !== "reply" || (status !== "delivered" && status !== "local-drained" && status !== "discarded")) return false;
				state = status;
				return true;
			},
		};
	};
}
