/**
 * Peer resolution helpers for pi-agent-hub.
 *
 * Shared by messaging.ts and health.ts to eliminate duplication of
 * getSelfName(), resolvePeer(), peerNames(), and notFound().
 */

import type { AgentRecord } from "../types.js";
import { ok } from "../types.js";
import type { Registry } from "../types.js";
import { agentBaseName, agentDisplayName, findAgentByDisplayName } from "../../../lib/agent-names.js";
import { isReservedName, reservedNamesFor } from "./namespace-ownership.js";
import { visibleRecords } from "./visibility.js";
import type { FederatedPeerStatus } from "./federated-peers.js";

/** Get the current agent's display name (namespace-qualified for helpers). */
export function getSelfName(registry: Registry): string {
	const record = registry.getRecord();
	return record ? agentBaseName(record) : "unknown";
}

/** Resolve a peer agent by name (case-insensitive, excludes self). */
export function resolvePeer(registry: Registry, name: string): AgentRecord | undefined {
	const self = registry.getRecord();
	const allPeers = registry.readAllPeers();
	const records = visibleRecords(self, allPeers).filter(
		(record) => !self || record.id !== self.id,
	);
	const selector = name.replace(/^@/, "").trim().toLowerCase();
	const bound = registry.getExternalPeerId?.(selector);
	if (bound) {
		// A declared route never steals an online native claim or falls back to
		// a new external registration with the same display name.
		if ([self, ...allPeers].some((record) => record && record.kind !== "external" && (
			agentBaseName(record).toLowerCase() === selector ||
			(!record.namespace && record.declared_name?.toLowerCase() === selector)
		))) return undefined;
		return records.find((record) => record.kind === "external" && record.id === bound && agentBaseName(record).toLowerCase() === selector);
	}
	// A bare reserved lead label never resolves through the external manifest
	// alone, even when its native lead is offline and a name is available.
	if (selector && !selector.includes("/")) {
		const reserved = reservedNamesFor({
			selfId: registry.selfId ?? self?.id ?? "",
		});
		if (isReservedName(selector, reserved)) {
			return findAgentByDisplayName(
				records.filter((record) => !record.namespace && record.kind !== "external"),
				name,
			);
		}
	}
	return findAgentByDisplayName(records, name);
}

/** Comma-separated list of known peer names (excludes self). */
export function peerNames(registry: Registry): string {
	const self = registry.getRecord();
	const records = visibleRecords(self, registry.readAllPeers()).filter(
		(record) => !self || record.id !== self.id,
	);
	return records.map((record) => agentDisplayName(record, records)).join(", ") || "(none)";
}

/** Standard "not found" tool result with peer listing. */
export function notFound(registry: Registry, name: string) {
	return ok(
		`No agent named "${name}". Known peers: ${peerNames(registry)}`,
		{ name, error: "not_found" },
	);
}

function formatFederatedPeer(peer: FederatedPeerStatus) {
	const explanation = peer.availability === "collision" ? " (local route also claims this address; neither route is usable)"
		: peer.availability === "exact_address_required" ? " (use the exact qualified address shown)" : "";
	return `${peer.name}: ${peer.availability}${explanation}`;
}

export function inspectFederatedPeer(peer: FederatedPeerStatus) {
	return ok(`${formatFederatedPeer(peer)}. Federation reports delivery observations, not agent process health or session activity.`, { federated: [peer] });
}

export function formatFederatedPeers(peers: FederatedPeerStatus[]) {
	return `\n\nFederated routes (not process health):\n${peers.map((peer) => `  ${formatFederatedPeer(peer)}`).join("\n")}`;
}
