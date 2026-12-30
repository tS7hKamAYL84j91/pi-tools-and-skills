/**
 * Shared configuration type for Messaging.
 */
import type { MessageTransport } from "../../../lib/message-transport.js";
import type { GetFederatedPeers } from "../registry/federated-peers.js";

export interface MessagingConfig {
	/** Transport for point-to-point sends (agent_send, /send). */
	send: MessageTransport;
	/** Transport for broadcast (agent_broadcast). */
	broadcast: MessageTransport;
	federation?: GetFederatedPeers;
	/** Refresh operator external routes before checking a federated /send for collisions. */
	refreshExternalPeers?: (cwd: string) => Promise<void>;
	/** Called for each inbound agent-channel message (e.g. completion-signal parsing). */
	onMessage?: (text: string) => void;
}
