/**
 * Shared configuration type for Messaging.
 */
import type { MessageTransport } from "../../../lib/message-transport.js";

export interface MessagingConfig {
	/** Transport for point-to-point sends (agent_send, /send). */
	send: MessageTransport;
	/** Transport for broadcast (agent_broadcast). */
	broadcast: MessageTransport;
	/** Called for each inbound agent-channel message (e.g. completion-signal parsing). */
	onMessage?: (text: string) => void;
	/**
	 * Channels whose mail may steer a running turn (e.g. a human chat channel).
	 * Empty by default: mail that arrives mid-run waits for the idle boundary, as
	 * it always has. A host opts in only for channels where latency matters to a
	 * person, so agent-to-agent mail cannot redirect unrelated autonomous work.
	 */
	busySteerChannels?: readonly string[];
}
