import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isMatrixSuppressed } from "../extensions/pi-matrix/config.ts";
import { matchesVoiceModelPin, normalizeVoiceModelPin } from "../lib/voice.ts";
import { openActions } from "./gemini/actions.ts";
import { installMatrixVoiceOwner } from "./matrix-owner.ts";
import { createPiVoiceCallbacks, type ActionFinalizer, type PiOrigin, type PiRequest } from "./matrix-requests.ts";

type Binding = Omit<Parameters<typeof createPiVoiceCallbacks>[1], "sessionId" | "workspace" | "roomId" | "operatorMxid" | "current">;
type Options = Omit<Parameters<typeof installMatrixVoiceOwner>[1], "piRequests" | "pipeline" | "participant" | "liveProvider"> & {
	participant: { node: string; script: string };
	liveProvider: import("./matrix-live.ts").LiveProvider;
};

/** Private composition only. The launcher owns approval, read-only lookup, scoped cancellation and Matrix ACKs. */
export function installPiVoiceOwner(pi: ExtensionAPI, options: Options, policy: Binding & {
	directory: string;
	finalizeAction?: ActionFinalizer;
	requestCancel?(id: string, origin: PiOrigin): Promise<boolean>;
	reconcile?(id: string): Promise<{ status: string; text: string } | undefined>;
}) {
	const { sessionId, workspace, roomId, operatorMxid, admission } = options;
	const { directory, requestCancel, reconcile } = policy;
	const model = options.model && normalizeVoiceModelPin(options.model);
	if (!model || !options.authenticatedSpeech) throw new Error("Missing Pi owner pins");
	let retired = false, context: ExtensionContext | undefined;
	pi.on("session_start", (_event, ctx) => { context = ctx; });
	const current = () => !retired && !admission.signal.aborted && admission.current() === true && !isMatrixSuppressed() &&
		context?.mode === "tui" && context.hasUI && context.isProjectTrusted() && context.cwd === workspace &&
		context.sessionManager.getSessionId() === sessionId && matchesVoiceModelPin(context.model, model);
	const callbacks = createPiVoiceCallbacks(pi, { ...policy, sessionId, workspace, roomId, operatorMxid, current });
	let tasks: ReturnType<typeof openActions<PiOrigin>> | undefined;
	const ledger = () => tasks ??= openActions<PiOrigin>({ ...callbacks, directory, sessionId, reconcile,
		authorizeCancel: async (id, origin) => !!requestCancel && current() && origin.current() && await requestCancel(id, origin) === true });
	const owner = installMatrixVoiceOwner(pi, { ...options, piRequests: {
		finalizeAction: policy.finalizeAction,
		async flush() { if (current()) await ledger().flush(); },
		async handleProvisional(request, origin) {
			if (!policy.verifyConsult || !request.provisional || !current() || !origin.current()) return { status: "clarify", text: "Please repeat the full question." };
			return ledger().handle(request, origin);
		},
		async cancel(request, origin) {
			if (!current() || !tasks || request.kind !== "request_action" || request.provisional !== undefined ||
				!/^cancel the current voice task[.!]?$/i.test(request.transcript.trim())) return { status: "denied", text: "Cancellation not authorized." };
			return tasks.cancelCurrent(origin, () => callbacks.authorize(request, origin));
		},
		async handle(request: PiRequest, origin: PiOrigin) {
			if (!current() || !origin.current()) return { status: "denied", text: "Voice authority lost." };
			return ledger().handle(request, origin);
		},
	} });
	function retire() { retired = true; tasks?.close(); }
	pi.on("session_shutdown", retire);
	pi.on("session_before_tree", retire);
	pi.on("model_select", retire);
	admission.signal.addEventListener("abort", retire, { once: true });
	return { ...owner, disarm() { owner.disarm(); retire(); }, async unload() {
		if (!await owner.unload()) return false;
		if (!tasks) return true;
		if (current()) await tasks.flush();
		if (!tasks.close()) return false;
		tasks = undefined;
		return true;
	} };
}
