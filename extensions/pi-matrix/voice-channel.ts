import { randomUUID } from "node:crypto";
import { getChannels, notifyChannel, registerChannel, unregisterChannel, type InboundMessage, type MessageTransport } from "../../lib/message-transport.js";
import { createCallTranscript, unsafeSpeech } from "./call-transcript.js";
import type { BackgroundResult } from "./consult-turn.js";
import { isPlainObject } from "./primitives.js";

const name = "message_gravitas";
export const lumenSetup = { tools: [{ functionDeclarations: [{ name,
	description: "Send a message to Gravitas via Agent Hub. A reply arrives later in this call.",
	parameters: { type: "OBJECT", properties: { message: { type: "STRING" } }, required: ["message"] },
}] }] };

// Use the same Agent Hub transport and acknowledgement as Matrix, without a second inbox service.
export function lumenMailbox(valid: () => boolean, lifetime: AbortSignal, status: (stage: string) => void) {
	const inbox = new Map<string, InboundMessage>();
	const mailbox: MessageTransport = {
		skipDuringShutdown: true,
		init() {}, prune() {}, cleanup() { inbox.clear(); },
		pendingCount: () => valid() ? inbox.size : 0,
		receive: (_agent, _path, limit) => valid() ? [...inbox.values()].slice(0, limit) : [],
		ack(_agent, id) { if (inbox.delete(id)) status("consult_hub_transcript_read"); },
		async send() { return { accepted: false, immediate: false, error: "Use the live Lumen reply address." }; },
	};
	if (lifetime.aborted || getChannels().has("lumen")) return;
	registerChannel("lumen", mailbox);
	lifetime.addEventListener("abort", () => {
		if (getChannels().get("lumen") === mailbox) unregisterChannel("lumen");
		inbox.clear();
	}, { once: true });
	return (text: string) => {
		if (!valid() || getChannels().get("lumen") !== mailbox) return;
		if (inbox.size >= 8) { status("consult_unavailable"); return; }
		const id = randomUUID();
		inbox.set(id, { id, from: "Lumen (call ended)", type: "notification", text, ts: Date.now() });
		status("consult_hub_transcript");
		notifyChannel();
	};
}

// One address per call. A delayed reply cannot land on a later call.
export function voiceChannel(life: AbortSignal, current: () => boolean, send: (value: object) => void,
	queue: BackgroundResult, status: (stage: string) => void, post: (text: string) => void) {
	const transcript = createCallTranscript(512, true);
	let switched = false;
	const channel = `lumen/${randomUUID()}`;
	const requests = new Map<string, InboundMessage>();
	const read = new Set<string>();
	const sending = new Map<string, AbortController>();
	const seen = new Set<string>();
	const active = () => !switched && !life.aborted && getChannels().get(channel) === transport && current();
	let delivery = Promise.resolve();
	const transport: MessageTransport = {
		skipDuringShutdown: true,
		init() {}, prune() {}, cleanup: clear,
		pendingCount: () => active() ? requests.size : 0,
		receive: (_agent, _path, limit) => active() ? [...requests.values()].slice(0, limit) : [],
		ack(_agent, id) {
			if (active() && requests.delete(id)) { read.add(id); status("consult_hub_read"); }
		},
		async send(_peer, _from, reply) {
			const id = read.values().next().value;
			if (!id || !active() || !reply.trim() || reply.length > 768 || unsafeSpeech(reply))
				return { accepted: false, immediate: false, error: "Voice reply unavailable or unsafe" };
			read.delete(id);
			const controller = new AbortController();
			sending.set(id, controller);
			status("consult_hub_replied");
			delivery = delivery.then(async () => {
				if (!controller.signal.aborted && active() && await queue({ kind: "answer", text: reply.trim() }, controller.signal, active))
					status("consult_text_sent");
			}).catch(() => status("consult_unavailable")).finally(() => { sending.delete(id); });
			return { accepted: true, immediate: false, reference: id };
		},
	};
	function clear() {
		const unread = requests.size;
		requests.clear();
		read.clear();
		for (const controller of sending.values()) controller.abort();
		sending.clear();
		if (getChannels().get(channel) === transport) unregisterChannel(channel);
		if (unread) notifyChannel();
	}
	life.addEventListener("abort", () => {
		clear();
		const text = transcript.report();
		transcript.clear();
		if (text && !switched) { try { post(text); } catch { status("consult_unavailable"); } }
	}, { once: true });
	function publish(id: string, text: string) {
		if (switched || life.aborted || !current()) return false;
		if (!getChannels().has(channel)) registerChannel(channel, transport);
		if (!active()) return false;
		requests.set(id, { id, from: "Lumen (private voice)", type: "request", text, ts: Date.now() });
		try { notifyChannel(); status("consult_hub_queued"); return true; }
		catch { requests.delete(id); return false; }
	}
	return {
		ownerChanged() { clear(); switched = true; transcript.clear(); },
		busy: () => requests.size > 0,
		resultBlocked: () => false,
		serverContent(content: Record<string, unknown>) { if (!switched && current()) transcript.content(content); },
		interrupt() {},
		content: (_content: object) => true,
		mic(samples: Int16Array) {
			let energy = 0;
			for (const sample of samples) energy += sample * sample;
			return energy > samples.length * 350 ** 2;
		},
		tool(event: Record<string, unknown>) {
			if (life.aborted || "serverContent" in event || "setupComplete" in event) return false;
			const cancellation = event.toolCallCancellation;
			if (isPlainObject(cancellation) && Array.isArray(cancellation.ids) && !event.toolCall) {
				for (const id of cancellation.ids) { requests.delete(id); read.delete(id); sending.get(id)?.abort(); }
				notifyChannel();
				return true;
			}
			const t = event.toolCall;
			if (!isPlainObject(t) || !Array.isArray(t.functionCalls) || t.functionCalls.length !== 1) return false;
			const call = t.functionCalls[0];
			if (!isPlainObject(call) || call.name !== name || typeof call.id !== "string" ||
				!/^[-A-Za-z0-9_.:]{1,256}$/.test(call.id) || !isPlainObject(call.args) ||
				Object.keys(call.args).length !== 1 || typeof call.args.message !== "string") return false;
			const id = call.id, text = call.args.message.trim();
			if (seen.has(id)) return true;
			if (seen.size >= 64) return false;
			seen.add(id);
			const accepted = !!text && !unsafeSpeech(text) && publish(id, text);
			send({ toolResponse: { functionResponses: [{ id, name, response: { status: accepted ? "queued" : "unavailable" } }] } });
			return true;
		},
	};
}
