import { affirmative, spokenTask, type SpeechCheck } from "./spoken-work.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pinnedFetch, readResponse, verifyBackend, verifyBoundRoom } from "./private-binding.js";
import { isPlainObject } from "./primitives.js";
import type { MatrixConfig } from "./types.js";
import type { WorkPolicy, WorkResult, WorkScope } from "./voice-work.js";

// Only fixed read-only tasks. Never interpolate an ASR string into the owner prompt or receipt.
export function roomCheckWork(directory: string, config: MatrixConfig, current: () => boolean, pi?: ExtensionAPI, verifySpeech?: SpeechCheck): WorkPolicy {
	const { roomId, userId, privateBinding: pin, trustedSenders: [recipient] } = config;
	if (!pin || !roomId || !recipient || config.allowAnySender || config.trustedSenders.length !== 1 ||
		roomId === config.sharedRoomId || userId === recipient) throw new Error("Private binding required");
	const matches = (scope: WorkScope) => current() && scope.roomId === roomId && scope.bot === userId &&
		scope.operator === recipient && scope.deviceId === pin.deviceId && scope.backend === pin.backend;
	const request = /^request voice task[,:]? check (?:the |our )?private room membership[.!]?$/i;
	const delegate = /^request voice task[,:]? ask Q to check voice readiness[.!]?$/i;
	const message = "Please check voice readiness read-only and report any blocker to Gravitas. No live changes.";
	const roster = (text: string) => verifySpeech ? spokenTask(text) === "roster" : request.test(text);
	const readiness = (text: string) => verifySpeech ? spokenTask(text) === "readiness" : delegate.test(text);
	const confirmed = (text: string) => verifySpeech ? affirmative(text) : /^confirm voice task[.!]?$/i.test(text);
	let spoken: { generation: string; text: string; at: number; signal: AbortSignal; confirmation?: string } | undefined;
	let result: WorkResult | undefined;
	let pending: { id: string; session: string; prompt: string; started?: boolean; peek?: string; tool?: string; discovered?: boolean; accepted?: boolean } | undefined;
	pi?.on("before_agent_start", (event, ctx) => {
		if (pending && event.messageType === "user" && pending.prompt === event.prompt && current() &&
			pending.session === ctx.sessionManager.getSessionId()) pending.started = true;
	});
	pi?.on("tool_call", (event, ctx) => {
		if (!pending) return;
		if (!pending.started || pending.session !== ctx.sessionManager.getSessionId() || event.parentToolCallId)
			return { block: true, reason: "Not the verified delegation turn" };
		if (current() && !pending.peek && !pending.tool && event.toolName === "agent_peek" && !Object.keys(event.input).length) {
			pending.peek = event.toolCallId;
			return;
		}
		if (!current() || pending.tool || !pending.discovered || event.toolName !== "agent_send" ||
			event.input.correlationId !== pending.id || Object.keys(event.input).length !== 3 ||
			event.input.name !== "Q" || event.input.message !== message)
			return { block: true, reason: "Voice delegation scope mismatch" };
		pending.tool = event.toolCallId;
	});
	pi?.on("tool_result", (event, ctx) => {
		if (!pending?.started || !current() || pending.session !== ctx.sessionManager.getSessionId()) return;
		if (event.toolName === "agent_peek" && pending.peek && pending.peek === event.toolCallId) {
			const agents = isPlainObject(event.details) && event.details.agents;
			pending.discovered = !event.isError && Array.isArray(agents) &&
				agents.filter(a => isPlainObject(a) && a.registryName === "Q" && a.name === "Q").length === 1;
		}
		if (event.toolName !== "agent_send" || pending.tool !== event.toolCallId) return;
		const { id } = pending;
		const d = event.details;
		if (!event.isError && isPlainObject(d) && d.name === "Q" && d.correlationId === id &&
			d.messageLength === message.length && typeof d.immediate === "boolean" && !d.error) {
			result = { id, status: "submitted", text: "Agent Hub accepted the request for Q to check voice readiness. Q’s findings are not yet verified." };
			pending.accepted = true;
		}
	});
	pi?.on("agent_settled", (_, ctx) => {
		if (!pending?.started || pending.session !== ctx.sessionManager.getSessionId()) return;
		if (pending.accepted) { pending = undefined; return; }
		result = { id: pending.id, status: "failed", text: "Could not verify submission to Q. Check before retrying." };
		pending = undefined;
	});
	async function verify() {
		await verifyBackend(config.homeserver, pin!.backend);
		const who = await readResponse(await pinnedFetch(config, config.homeserver + "/_matrix/client/v3/account/whoami", {
			headers: { Authorization: "Bearer " + config.accessToken }, signal: AbortSignal.timeout(10000), cache: "no-store",
		}));
		if (!isPlainObject(who) || who.user_id !== userId || who.device_id !== pin!.deviceId || who.is_guest)
			throw new Error("Unexpected sender");
		const state = await verifyBoundRoom(config, roomId!);
		if (!Array.isArray(state) || state.some(e => e.type === "m.room.member" && e.content?.membership === "knock"))
			throw new Error("Unexpected member");
	}
	return {
		directory, verifySpeech,
		observeFinal(generation, text, signal) {
			const prior = spoken;
			spoken = undefined;
			if (signal.aborted || !current()) return;
			if (roster(text) || (pi && readiness(text))) spoken = { generation, text, signal, at: Date.now() };
			else if (prior && !prior.confirmation && prior.generation === generation && !prior.signal.aborted && confirmed(text))
				spoken = { ...prior, confirmation: text };
		},
		async review(proposal, signal) {
			const pair = spoken;
			spoken = undefined;
			if (!matches(proposal) || signal.aborted || !pair || pair.signal.aborted || pair.generation !== proposal.generation ||
				pair.text !== proposal.request || !pair.confirmation || pair.confirmation !== proposal.confirmation ||
				Date.now() - pair.at >= 60000) return;
			return { decision: "approved", workId: readiness(pair.text) ? "voice-acceptance:delegate" : "voice-acceptance:room-check", verified: { ...proposal, request: pair.text, confirmation: pair.confirmation } };
		},
		async dispatch(id, proposal) {
			if (!matches(proposal) || !confirmed(proposal.confirmation)) return;
			if (pi && readiness(proposal.request)) {
				const prompt = "Confirmed voice task: submit exactly this read-only request to Q. Use agent_peek first, then agent_send once with " +
						JSON.stringify({ name: "Q", message, correlationId: id }) +
						". Preserve existing approvals. No retries or other actions. A private receipt is handled separately.";
				pending = { id, prompt, session: proposal.sessionId };
				try {
					pi.sendUserMessage(prompt, { expandPromptTemplates: false });
				} catch {
					pending = undefined;
					result = { id, status: "failed", text: "Could not start the readiness request." };
				}
				return;
			}
			if (!roster(proposal.request)) return;
			try {
				await verify();
				result = { id, status: "completed", text: "Private room verified: only Jim and Gravitas are joined, with no pending invites or knocks." };
			} catch {
				result = { id, status: "failed", text: "Could not verify the private room membership." };
			}
		},
		async outcome(id) { return result?.id === id ? result : undefined; },
		async sendPrivate(scope, txnId, body) {
			if (!matches(scope) || !/^voice-[a-f0-9]{64}$/.test(txnId)) return;
			await verify();
			if (!matches(scope)) return;
			const url = config.homeserver + "/_matrix/client/v3/rooms/" + encodeURIComponent(roomId) +
				"/send/m.room.message/" + txnId;
			const ack = await readResponse(await pinnedFetch(config, url, {
				method: "PUT", signal: AbortSignal.timeout(10000),
				headers: { Authorization: "Bearer " + config.accessToken, "Content-Type": "application/json" },
				body: JSON.stringify({ msgtype: "m.text", body }),
			}));
			if (isPlainObject(ack) && typeof ack.event_id === "string" && /^\$\S{1,512}$/.test(ack.event_id))
				return { roomId, recipient, txnId, eventId: ack.event_id };
		},
	};
}
