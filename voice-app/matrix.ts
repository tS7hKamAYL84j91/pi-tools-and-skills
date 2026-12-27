import { createHash } from "node:crypto";
import type { PiOrigin, PiRequests } from "./matrix-requests.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MatrixClient } from "matrix-js-sdk";
import type { VoiceOwner } from "../lib/voice.ts";
import type { RingPolicy, RingStage, TrustedLocalRingBroker } from "../extensions/pi-matrix/voice-ring.ts";
import { attachMatrixPipeline } from "../extensions/pi-matrix/voice-pipeline.ts";
import { type LiveProvider, openLiveMedia } from "./matrix-live.ts";
import { openPipecatChild } from "../extensions/pi-matrix/voice-pipeline-child.ts";
import { matrixParticipant } from "../extensions/pi-matrix/voice-participant.ts";
import { reviewedTurnPort } from "../extensions/pi-voice/turn-port.ts";

/** Explicit, owner-supplied second pin; never a property of an inbound grant or frame. */
export interface AuthenticatedSpeechPin {
	readonly policy: "matrix-jim-v1";
	readonly operatorMxid: string;
	readonly roomId: string;
	readonly sessionId: string;
}

export type MatrixTransport =
	| { liveProvider: LiveProvider; participant: { node: string; script: string }; pipeline?: never }
	| { liveProvider?: never; participant: { python: string; script: string }; pipeline: { python: string; script: string; bundle: string } };

/** Owner composition only. Creating the stage neither subscribes to rings nor acquires a grant. */
export function stageMatrixVoice(pi: ExtensionAPI, options: {
	sessionId: string;
	owner: Pick<VoiceOwner, "open" | "isIdle">;
	pinModel?: boolean;
	piRequests?: PiRequests;
} & MatrixTransport) {
	const { sessionId, owner } = options;
	const pinModel = options.pinModel !== false;
	const handle = options.piRequests?.handle.bind(options.piRequests);
	const finalizeAction = options.piRequests?.finalizeAction;
	const cancel = options.piRequests?.cancel?.bind(options.piRequests);
	const provisional = options.piRequests?.handleProvisional?.bind(options.piRequests);
	if (handle && (!pinModel || !options.liveProvider)) throw new Error("Unpinned Pi request route");
	if (!!options.liveProvider !== ("node" in options.participant) || !!options.pipeline === !!options.liveProvider) {
		throw new Error("Mixed voice transports");
	}
	const pipeline = options.pipeline && Object.freeze({ ...options.pipeline });
	const live = options.liveProvider && Object.freeze({ ...options.liveProvider });
	const connect = matrixParticipant({ ...options.participant });
	const open = reviewedTurnPort(pi, { pinModel, followAppends: true });
	let ring: ReturnType<typeof attachMatrixPipeline>;
	let stopped = false;
	let retired = false;
	let armLifetime: AbortController | undefined;
	let unlisten: (() => void) | undefined;
	let unsettled = false;
	let lastRingStage: RingStage = "none";
	const noteStage = (value: RingStage) => {
		// Preserve target_absent / receipt_filtered when the ring observes the resulting undefined grant.
		if (value === "lease_denied" && (lastRingStage === "target_absent" || lastRingStage === "receipt_filtered")) return;
		lastRingStage = value;
	};
	let eligible = () => false;
	let idle = () => false;
	function stop() {
		stopped = true;
		armLifetime?.abort();
		unlisten?.(); unlisten = undefined;
		ring?.close();
		ring = undefined;
	}
	function disarm() { retired = true; stop(); }
	pi.on("session_shutdown", disarm);
	pi.on("session_before_tree", disarm);
	if (pinModel) pi.on("model_select", disarm);
	return {
		status() {
			return { armed: !!ring, ready: !unsettled && !!ring?.isReady() && idle() && owner.isIdle(),
				disarmed: stopped, leasePending: unsettled, mediaIdle: owner.isIdle(),
				safeToClose: stopped && owner.isIdle() && !unsettled, lastRingStage };
		},
		noteStage,
		stop,
		disarm,
		// Only the trusted composition root may supply a synced private SDK client and live authority.
		arm(ctx: ExtensionContext, client: MatrixClient, policy: RingPolicy, broker: TrustedLocalRingBroker,
			admission: { current(): boolean; signal: AbortSignal }, authenticatedSpeech?: AuthenticatedSpeechPin) {
			if (ring || retired || unsettled || !sessionId || !owner.isIdle() || !ctx.model || ctx.model.api === "pi-virtual") return false;
			const pin = authenticatedSpeech && Object.freeze({ ...authenticatedSpeech });
			if (live && !pin) return false;
			if (pin && (pin.policy !== "matrix-jim-v1" || pin.operatorMxid !== policy.operatorMxid ||
				pin.roomId !== policy.roomId || pin.sessionId !== sessionId)) return false;
			const { provider, id, baseUrl, api } = ctx.model;
			const workspace = ctx.cwd;
			const cycle = new AbortController();
			eligible = () => !retired && !cycle.signal.aborted && !admission.signal.aborted && admission.current() === true && ctx.cwd === workspace && ctx.isProjectTrusted() &&
				ctx.mode === "tui" && ctx.hasUI && !process.env.PI_PANOPTICON_PARENT_ID && ctx.sessionManager.getSessionId() === sessionId &&
				!!ctx.model && ctx.model.api !== "pi-virtual" &&
				(!pinModel || (ctx.model.provider === provider && ctx.model.id === id && ctx.model.api === api && ctx.model.baseUrl === baseUrl));
			idle = () => eligible() && ctx.isIdle() && !ctx.hasPendingMessages();
			if (!idle()) return false;
			// The ring serializes acquisition. Keep its origin pinned until the turn port takes over.
			let leaf: string | null | undefined;
			const sameOrigin = () => idle() && leaf !== undefined && ctx.sessionManager.getLeafId() === leaf;
			ring = attachMatrixPipeline(client, policy, {
				async issueTrustedLocalGrant(binding, signal) {
					if (!idle() || !owner.isIdle() || unsettled || signal.aborted) return;
					leaf = ctx.sessionManager.getLeafId();
					unsettled = true;
					const grant = await broker.issueTrustedLocalGrant(binding, signal);
					if (!grant) { unsettled = false; return; }
					const leave = async (confirmed?: boolean) => {
						await grant.leave(confirmed);
						if (confirmed === true) unsettled = false;
					};
					const canJoin = () => !signal.aborted && !grant.revoked.aborted && sameOrigin() && owner.isIdle();
					let usable = false;
					try { usable = canJoin(); }
					catch { /* A failed eligibility check must still release the acquired grant. */ }
					if (!usable) {
						await leave(true); // No lead membership yet. A failed release leaves ownership unresolved.
						return;
					}
					return { ...grant, canJoin, leave };
				},
			}, {
				owner: { open: launch => sameOrigin() && owner.isIdle() ? owner.open(launch) : undefined },
				connect,
				onStage: noteStage,
				open(route, output) {
					if (!sameOrigin()) throw new Error("Voice origin changed during connection");
					const authenticated = () => eligible() && route.authenticated();
					const authority = pin ? { current: () => authenticated() && !!route.caller.deviceId &&
						route.caller.operatorMxid === pin.operatorMxid && route.caller.roomId === pin.roomId &&
						ctx.sessionManager.getSessionId() === pin.sessionId } : undefined;
					if (live) {
						if (!authority) throw new Error("Missing live media authority");
						const onFailure = () => {
							noteStage("media_failed");
							ctx.ui.notify("Live voice unavailable or overloaded. Call stopped; text remains available.", "error");
						};
						const startupFailure = async () => {
							if (authority.current()) await output.failureCue?.();
							return false;
						};
						try {
							const bridge = openLiveMedia(live, {
								signal: route.signal, authenticated: authority.current, revoke: route.revoke, onFailure,
								finalize: handle && finalizeAction ? (turn, pcm, signal) => finalizeAction({ callId: route.id, turn, pcm, signal }) : undefined,
								request: handle && (async (req, interrupted, progress) => {
									if (!authority.current() || interrupted.aborted) throw new Error("Stale voice request");
									const requestId = createHash("sha256").update(JSON.stringify([sessionId, route.caller, req.turn])).digest("hex");
									const origin: PiOrigin = { ctx, sessionId, callId: route.id, requestId, current: authority.current,
										hangup: route.signal, interrupted, progress };
									if (cancel && req.kind === "request_action" && /^cancel\b/i.test(req.transcript.trim())) {
										return cancel(req, origin);
									}
									if (!ctx.isIdle() || ctx.hasPendingMessages()) return { status: "busy", text: "Pi is busy." };
									if (req.provisional) return provisional ? provisional(req, origin) : { status: "clarify", text: "Please repeat the full question." };
									return handle(req, origin);
								}),
							}, output);
							return { ...bridge, initialized: bridge.initialized.then(ok => ok || startupFailure()) };
						} catch {
							onFailure();
							return { initialized: startupFailure(), input: () => false, async close() {} };
						}
					}
					if (!pipeline) throw new Error("Missing local pipeline");
					const port = open(ctx, { sessionId, routeId: route.id, signal: route.signal, authenticated }, authority);
					try { return openPipecatChild(pipeline, route, output, port); }
					catch (error) { port.close(); throw error; }
				},
			});
			if (!ring) return false;
			stopped = false;
			lastRingStage = "none";
			armLifetime = cycle;
			admission.signal.addEventListener("abort", disarm, { once: true });
			unlisten = () => admission.signal.removeEventListener("abort", disarm);
			return true;
		},
	};
}
