import { isFederationAddress } from "./protocol.ts";

export interface FederationSendResult {
	readonly status: "accepted" | "unknown" | "rejected";
	readonly reference: string;
}

/** A transport validates private settings at setup. The tool gets only a bound destination. */
export interface FederationTransport {
	readonly name: string;
	bind(settings: unknown): FederationRoute;
}

export interface FederationRoute {
	readonly to: string;
	/** Opaque within this transport; one sender credential per directed route. */
	readonly credentialId: string;
	send(text: string, reference?: string): Promise<FederationSendResult>;
}

/** Only the extension supplies adapters. Configuration cannot load code or choose a fallback. */
export function bindFederationRoutes(values: unknown[], transports: readonly FederationTransport[]): FederationRoute[] {
	const credentials = new Set<string>();
	return values.map((value) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid federation route");
		const { transport = "ssh", ...settings } = value as Record<string, unknown>;
		const matches = transports.filter((adapter) => adapter.name === transport);
		const adapter = matches[0];
		if (!adapter || matches.length !== 1) throw new Error("unknown or ambiguous federation transport");
		const route = adapter.bind(settings);
		if (!isFederationAddress(route.to) || !route.credentialId) throw new Error("invalid federation destination");
		const key = JSON.stringify([adapter.name, route.credentialId]);
		if (credentials.has(key)) throw new Error("shared federation credential");
		credentials.add(key);
		return route;
	});
}
