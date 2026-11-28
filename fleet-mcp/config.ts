import { isAbsolute, resolve } from "node:path";
import { parseHttpPrincipals, type HttpPrincipal } from "./auth.js";

export interface FleetLimits {
	pageSize: number;
	maxTextBytes: number;
	maxAckIds: number;
}

/** Operator-approved root session; PID pinning permits reload, not process replacement. */
export interface NativeSessionBinding {
	pid: number;
	sessionFile: string;
	cwd: string;
	visibility: "global";
}

export interface FleetConfig {
	transport: "stdio" | "http" | "both";
	workspaceAlias: string;
	workspaceRoot: string;
	mailboxRoot: string;
	stateDir: string;
	listenHost: string;
	listenPort: number;
	mcpPath: string;
	bearerToken?: string;
	httpPrincipals?: HttpPrincipal[];
	/** Real native reference identity; absent means no native access. */
	nativeAgentId?: string;
	nativeSession?: NativeSessionBinding;
	/** Operator-declared stdio route; does not borrow another agent's visibility. */
	nativeWorkspaceScope?: string;
	/** Exact pre-registered external mailbox, provisioned by the stdio operator. */
	boundExternalId?: string;
	principal: string;
	limits: FleetLimits;
}

const CONFIG_KEYS = new Set([
	"transport",
	"workspaceAlias",
	"workspaceRoot",
	"mailboxRoot",
	"stateDir",
	"listenHost",
	"listenPort",
	"mcpPath",
	"bearerToken",
	"httpPrincipals",
	"nativeAgentId",
	"nativeSession",
	"nativeWorkspaceScope",
	"boundExternalId",
	"principal",
	"limits",
]);
const LIMIT_KEYS = new Set(["pageSize", "maxTextBytes", "maxAckIds"]);

function objectRecord(value: unknown, name: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid ${name}`);
	}
	return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid ${name}`);
	return value;
}

function positiveInteger(value: unknown, fallback: number, name: string, maximum?: number): number {
	const resolved = value === undefined ? fallback : value;
	if (
		typeof resolved !== "number" ||
		!Number.isInteger(resolved) ||
		resolved <= 0 ||
		(maximum !== undefined && resolved > maximum)
	) {
		throw new Error(`Invalid ${name}`);
	}
	return resolved;
}

function absolutePath(value: unknown, name: string): string {
	const path = requiredString(value, name);
	if (!isAbsolute(path)) throw new Error(`${name} must be absolute`);
	return resolve(path);
}

function parseNativeSession(value: unknown): NativeSessionBinding | undefined {
	if (value === undefined) return undefined;
	const raw = objectRecord(value, "nativeSession");
	if (Object.keys(raw).some((key) => !["pid", "sessionFile", "cwd", "visibility"].includes(key)) || raw.visibility !== "global") {
		throw new Error("Invalid nativeSession");
	}
	return {
		pid: positiveInteger(raw.pid, 0, "nativeSession.pid"),
		sessionFile: absolutePath(raw.sessionFile, "nativeSession.sessionFile"),
		cwd: absolutePath(raw.cwd, "nativeSession.cwd"),
		visibility: "global",
	};
}

export function parseFleetConfig(input: unknown): FleetConfig {
	const raw = objectRecord(input, "fleet configuration");
	for (const key of Object.keys(raw)) {
		if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown configuration property: ${key}`);
	}

	const transport = raw.transport ?? "stdio";
	if (transport !== "stdio" && transport !== "http" && transport !== "both") {
		throw new Error("Invalid transport");
	}

	const listenHost = raw.listenHost === undefined ? "127.0.0.1" : requiredString(raw.listenHost, "listenHost");
	if (transport !== "stdio" && listenHost !== "127.0.0.1") {
		throw new Error("HTTP must bind to loopback");
	}

	const bearerToken = raw.bearerToken;
	const httpPrincipals = parseHttpPrincipals(raw.httpPrincipals);
	if (httpPrincipals && (bearerToken !== undefined || transport === "stdio")) throw new Error("Ambiguous HTTP authentication configuration");
	if (transport !== "stdio" && !httpPrincipals && (typeof bearerToken !== "string" || bearerToken.length < 16)) {
		throw new Error("HTTP bearerToken is required and must contain at least 16 characters");
	}

	const mcpPath = raw.mcpPath === undefined ? "/mcp" : requiredString(raw.mcpPath, "mcpPath");
	if (!mcpPath.startsWith("/") || mcpPath.includes("?")) throw new Error("Invalid mcpPath");

	const nativeAgentId = raw.nativeAgentId === undefined ? undefined : requiredString(raw.nativeAgentId, "nativeAgentId");
	if (nativeAgentId && (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(nativeAgentId) || nativeAgentId.startsWith("ext-"))) throw new Error("Invalid nativeAgentId");
	const nativeSession = parseNativeSession(raw.nativeSession);
	const nativeWorkspaceScope = raw.nativeWorkspaceScope === undefined ? undefined : requiredString(raw.nativeWorkspaceScope, "nativeWorkspaceScope");
	if (nativeWorkspaceScope !== undefined && (transport !== "stdio" || !/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(nativeWorkspaceScope) || nativeWorkspaceScope.includes(".."))) {
		throw new Error("nativeWorkspaceScope requires stdio and a canonical workspace scope");
	}
	if ([nativeAgentId, nativeSession, nativeWorkspaceScope].filter(Boolean).length > 1) throw new Error("Ambiguous native visibility configuration");
	const boundExternalId = raw.boundExternalId === undefined ? undefined : requiredString(raw.boundExternalId, "boundExternalId");
	if (boundExternalId !== undefined && (transport !== "stdio" || nativeAgentId || nativeSession || !/^ext-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(boundExternalId))) {
		throw new Error("boundExternalId requires an external UUID and stdio without a native reference");
	}
	const limits = raw.limits === undefined ? {} : objectRecord(raw.limits, "limits");
	for (const key of Object.keys(limits)) {
		if (!LIMIT_KEYS.has(key)) throw new Error(`Unknown limit: ${key}`);
	}

	return {
		transport,
		workspaceAlias: requiredString(raw.workspaceAlias, "workspaceAlias"),
		workspaceRoot: absolutePath(raw.workspaceRoot, "workspaceRoot"),
		mailboxRoot: absolutePath(raw.mailboxRoot, "mailboxRoot"),
		stateDir: absolutePath(raw.stateDir, "stateDir"),
		listenHost,
		listenPort: positiveInteger(raw.listenPort, 8787, "listenPort", 65_535),
		mcpPath,
		bearerToken: typeof bearerToken === "string" ? bearerToken : undefined,
		...(httpPrincipals ? { httpPrincipals } : {}),
		...(nativeAgentId ? { nativeAgentId } : {}),
		...(nativeSession ? { nativeSession } : {}),
		...(nativeWorkspaceScope ? { nativeWorkspaceScope } : {}),
		...(boundExternalId ? { boundExternalId } : {}),
		principal: raw.principal === undefined ? "local-stdio" : requiredString(raw.principal, "principal"),
		limits: {
			pageSize: positiveInteger(limits.pageSize, 20, "pageSize", 100),
			maxTextBytes: positiveInteger(limits.maxTextBytes, 32_768, "maxTextBytes"),
			maxAckIds: positiveInteger(limits.maxAckIds, 100, "maxAckIds", 100),
		},
	};
}
