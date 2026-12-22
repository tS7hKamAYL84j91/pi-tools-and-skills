import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { agentBaseName } from "../../../lib/agent-names.js";
import { assertPrivateFileForRead } from "../../../lib/private-local-mode.js";
import { acknowledgeFederatedMessage, countFederatedMessages, parseInboundFederationRoute, readFederatedMessages } from "../federation/mailbox.js";
import { hasFields, isFederationAddress, isFederationReference, isFederationText } from "../../../lib/transports/federation/protocol.js";
import { bindFederationRoutes, type FederationTransport } from "../../../lib/transports/federation/transport.js";
import type { AgentRecord, ChannelMessage, Registry } from "../types.js";

export const FEDERATION_CONFIG_ENV = "PI_AGENT_HUB_FEDERATION_CONFIG";
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_ROUTES = 32;
const MAX_RETRY_REFERENCES = 64;
const STALE_MS = 5 * 60_000;

function loadConfig(path: string, transports: readonly FederationTransport[]) {
	if (!isAbsolute(path)) throw new Error("expected absolute federation config path");
	assertPrivateFileForRead(path);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let data: unknown;
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_CONFIG_BYTES) {
			throw new Error("expected bounded private federation config file");
		}
		const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
		const size = readSync(fd, bytes);
		if (size > MAX_CONFIG_BYTES || size !== stat.size) throw new Error("invalid federation config length");
		data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
	} finally {
		closeSync(fd);
	}
	if (!hasFields(data, ["self", "outbound", "inbound"]) || !isFederationAddress(data.self) ||
		!Array.isArray(data.outbound) || data.outbound.length > MAX_ROUTES ||
		!Array.isArray(data.inbound) || data.inbound.length > MAX_ROUTES) throw new Error("invalid federation config");
	const slash = data.self.indexOf("/");
	const host = data.self.slice(0, slash);
	const name = data.self.slice(slash + 1);
	const outbound = bindFederationRoutes(data.outbound, transports);
	const inbound = data.inbound.map(parseInboundFederationRoute);
	if (outbound.some((route) => route.to.split("/")[0] === host) ||
		new Set(outbound.map((route) => route.to)).size !== outbound.length ||
		inbound.some((route) => route.to !== data.self) ||
		new Set(inbound.map((route) => route.from)).size !== inbound.length ||
		new Set(inbound.map((route) => route.mailboxPath)).size !== inbound.length) throw new Error("conflicting federation routes");
	return { name, outbound, inbound };
}

function matchesRoot(record: Readonly<AgentRecord> | undefined, name: string): record is Readonly<AgentRecord> {
	// Match the local registry's case-insensitive ASCII names; wire addresses stay canonical.
	return record !== undefined && record.kind !== "external" && /^[A-Za-z0-9-]+$/.test(record.name) &&
		record.name.toLowerCase() === name && !record.parentId && !record.namespace && record.visibility !== "scoped";
}

/** An extension-local view; never inserts a federated address into the native registry. */
export function loadFederatedPeers(path: string, registry: Registry, transports: readonly FederationTransport[]) {
	const { name, outbound, inbound } = loadConfig(path, transports);
	const initial = registry.getRecord();
	if (!matchesRoot(initial, name)) throw new Error("federation config does not match this native root");
	const id = initial.id;
	const observations = new Map<string, { availability: "reachable" | "unconfirmed"; observedAt: number }>();
	const retryable = new Map<string, { address: string; digest: string }>();
	let reading = false;

	function active() {
		const self = registry.getRecord();
		return matchesRoot(self, name) && self.id === id;
	}

	function collides(address: string, records: AgentRecord[]) {
		return Boolean(registry.getExternalPeerId?.(address) || records.some((record) =>
			agentBaseName(record).toLowerCase() === address ||
			(record.namespace && record.spawn_name && `${record.namespace}/${record.spawn_name}`.toLowerCase() === address)));
	}

	function status(address: string, records: AgentRecord[]) {
		if (collides(address, records)) return { name: address, availability: "collision" } as const;
		const observed = observations.get(address);
		if (!observed) return { name: address, availability: "unknown" } as const;
		return { name: address, ...observed, availability: Date.now() - observed.observedAt >= STALE_MS ? "stale" as const : observed.availability };
	}

	const addresses = new Set([...outbound.map((route) => route.to), ...inbound.map((route) => route.from)]);
	function configuredTarget(selector: string) {
		const normalized = selector.replace(/^@/, "").trim().toLowerCase();
		return addresses.has(normalized) ? normalized : undefined;
	}

	return {
		hasTarget(selector: string) { return !!configuredTarget(selector); },
		list(records: AgentRecord[]) {
			return active() ? outbound.map((route) => status(route.to, records)) : [];
		},
		inspect(selector: string, records: AgentRecord[]) {
			const address = configuredTarget(selector);
			if (!address) return undefined;
			if (selector !== address) return { name: address, availability: "exact_address_required" } as const;
			if (!active()) return { name: address, availability: "inactive" } as const;
			const observation = status(address, records);
			return observation.availability === "unknown" && !outbound.some((route) => route.to === address)
				? { name: address, availability: "inbound_only" } as const : observation;
		},
		async send(selector: string, text: string, hasMetadata = false, retryReference?: string) {
			const address = configuredTarget(selector);
			if (!address) return undefined;
			if (selector !== address) return { error: "Use the exact qualified federated address." };
			if (!active()) return { error: "Federation is inactive for the current local identity." };
			if (collides(address, registry.readAllPeers())) return { error: "Federated address conflicts with a local route; neither route was used." };
			const route = outbound.find((candidate) => candidate.to === address);
			if (!route) return { error: "No outbound federation route for this address." };
			if (hasMetadata) return { error: "Federation currently supports text only; omit type, inReplyTo, and correlationId." };
			if (!isFederationText(text)) return { error: "Federated text must be nonempty and at most 4 KiB in UTF-8." };
			const digest = createHash("sha256").update(JSON.stringify(text)).digest("hex");
			if (retryReference !== undefined) {
				const prior = retryable.get(retryReference);
				if (!isFederationReference(retryReference) || prior?.address !== address || prior.digest !== digest) {
					return { error: "Retry requires an unconfirmed reference from this session and the same exact address and text." };
				}
				retryable.delete(retryReference);
			}
			const result = retryReference === undefined ? await route.send(text) : await route.send(text, retryReference);
			if (result.status === "unknown" || (result.status === "rejected" && retryReference !== undefined)) {
				retryable.set(retryReference ?? result.reference, { address, digest });
				if (retryable.size > MAX_RETRY_REFERENCES) {
					const oldest = retryable.keys().next().value;
					if (oldest !== undefined) retryable.delete(oldest);
				}
			}
			if (result.status !== "rejected") observations.set(address, {
				availability: result.status === "accepted" ? "reachable" : "unconfirmed",
				observedAt: Date.now(),
			});
			return { result };
		},
		pendingCount() {
			return active() ? inbound.reduce((count, route) => {
				try { return count + countFederatedMessages(route); } catch { return count; }
			}, 0) : 0;
		},
		async read(): Promise<ChannelMessage[]> {
			if (reading || !active()) return [];
			reading = true;
			const messages: ChannelMessage[] = [];
			try {
				for (const route of inbound) {
					if (!active()) break;
					let unread: ReturnType<typeof readFederatedMessages>;
					try { unread = readFederatedMessages(route); } catch { continue; }
					for (const { reference, text, ts } of unread) {
						if (!active()) break;
						const message: ChannelMessage = { channel: "agent-federation", id: reference, from: route.from, text, ts };
						try { await acknowledgeFederatedMessage(route, reference); } catch { message.acknowledgementUnconfirmed = true; }
						messages.push(message);
					}
				}
				return messages;
			} finally {
				reading = false;
			}
		},
	};
}

export type FederatedPeers = ReturnType<typeof loadFederatedPeers>;
export type GetFederatedPeers = () => FederatedPeers | undefined;
export type FederatedPeerStatus = NonNullable<ReturnType<FederatedPeers["inspect"]>>;
