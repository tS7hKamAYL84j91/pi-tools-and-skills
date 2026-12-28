/** Matrix extension — config loader (settings + environment/secret store). */

import { privatePin } from "./private-binding.js";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { PI_SETTINGS_PATH, readPiSettingsKey } from "../../lib/pi-settings.js";
import { isMxid, isPlainObject, parseStrictHttpsOrigin } from "./primitives.js";
import { resolveSecretToken } from "./secret-token.js";
import { DEFAULT_INGRESS, type MatrixConfig, type MatrixIngressConfig } from "./types.js";

const DEFAULT_STORAGE_ROOT = join(homedir(), ".pi", "agent", "matrix-sync");
const DEFAULT_ATTACHMENT_CACHE_PATH = join(homedir(), ".pi", "agent", "matrix-attachments");
const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_ALLOWED_MIME_PREFIXES = ["image/", "application/pdf", "text/", "audio/", "video/"];
const MENTION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function defaultStoragePath(roomId: string | undefined, channelLabel: string): string {
	const scope = (roomId ?? channelLabel).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+$/, "");
	return join(DEFAULT_STORAGE_ROOT, scope || "matrix");
}

/** True when this process must not open a Matrix connection (subagent or explicit disable). */
export function isMatrixSuppressed(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_MATRIX_DISABLED === "1"
		|| env.PI_MATRIX_DISABLED?.toLowerCase() === "true"
		|| Boolean(env.PI_PANOPTICON_PARENT_ID);
}

const readSettings = (path: string): Record<string, unknown> | null => {
	const value = readPiSettingsKey("pi-matrix", path);
	return isPlainObject(value) ? value : null;
};

const optionalString = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function requireString(v: unknown, field: string): string {
	if (typeof v !== "string" || !v) throw new Error(`matrix config: ${field} is required and must be a non-empty string`);
	return v;
}

function requireBool(v: unknown, field: string, fallback: boolean): boolean {
	if (v === undefined) return fallback;
	if (typeof v !== "boolean") throw new Error(`matrix config: ${field} must be a boolean when provided`);
	return v;
}

function positiveInt(v: unknown, field: string, fallback: number): number {
	if (v === undefined || v === null) return fallback;
	if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
		throw new Error(`matrix config: ${field} must be a positive integer when provided`);
	}
	return v;
}

function stringArray(v: unknown, filter?: (s: string) => boolean, map?: (s: string) => string): string[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const items = v.filter((x): x is string => typeof x === "string" && (!filter || filter(x)));
	return map ? items.map(map) : items;
}

const expandHome = (p: string): string =>
	p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;

function resolveIngress(raw: unknown): MatrixIngressConfig {
	if (raw === undefined || raw === null) return { ...DEFAULT_INGRESS };
	if (!isPlainObject(raw)) throw new Error("matrix config: ingress must be an object when provided");
	const op = raw.overflowPolicy;
	if (op !== undefined && op !== null && op !== "drop-newest" && op !== "drop-oldest") {
		throw new Error('matrix config: ingress.overflowPolicy must be "drop-newest" or "drop-oldest"');
	}
	return {
		maxBuffer: positiveInt(raw.maxBuffer, "matrix.ingress.maxBuffer", DEFAULT_INGRESS.maxBuffer),
		globalBurstLimit: positiveInt(raw.globalBurstLimit, "matrix.ingress.globalBurstLimit", DEFAULT_INGRESS.globalBurstLimit),
		perSenderBurstLimit: positiveInt(raw.perSenderBurstLimit, "matrix.ingress.perSenderBurstLimit", DEFAULT_INGRESS.perSenderBurstLimit),
		rateWindowMs: positiveInt(raw.rateWindowMs, "matrix.ingress.rateWindowMs", DEFAULT_INGRESS.rateWindowMs),
		overflowPolicy: (op ?? DEFAULT_INGRESS.overflowPolicy) as "drop-newest" | "drop-oldest",
	};
}

/** Resolve Matrix config from settings + env/secret store. Returns null if unconfigured or suppressed. */
export function loadMatrixConfig(projectSettingsPath?: string): MatrixConfig | null {
	if (isMatrixSuppressed()) return null;
	const expected = process.env.PI_MATRIX_PRIVATE_BINDING_SHA256;
	const project = projectSettingsPath ? readSettings(projectSettingsPath) : null;
	if (expected !== undefined && (!project?.privateBinding || !/^[a-f0-9]{64}$/.test(expected) ||
		createHash("sha256").update(JSON.stringify(project)).digest("hex") !== expected)) {
		throw new Error("Matrix private project binding missing or changed; refusing fallback");
	}
	const raw = project ?? readSettings(PI_SETTINGS_PATH);
	if (!raw) return null;

	const homeserver = requireString(raw.homeserver, "matrix.homeserver");
	const userId = requireString(raw.userId, "matrix.userId");
	const roomId = optionalString(raw.roomId);
	const sharedRoomId = optionalString(raw.sharedRoomId);
	const tokenSecret = optionalString(raw.tokenSecret);

	if (!userId.startsWith("@") || !userId.includes(":")) {
		throw new Error(`matrix.userId must be a Matrix MXID (e.g. "@agent-bot:matrix.org"); got "${userId}"`);
	}
	if (roomId && !roomId.startsWith("!")) {
		throw new Error(`matrix.roomId must be a Matrix room ID (e.g. "!abc" or "!abc:matrix.org"); got "${roomId}"`);
	}
	if (sharedRoomId && !sharedRoomId.startsWith("!")) {
		throw new Error(`matrix.sharedRoomId must be a Matrix room ID; got "${sharedRoomId}"`);
	}
	if (sharedRoomId && sharedRoomId === roomId) {
		throw new Error("matrix.sharedRoomId must differ from matrix.roomId (the private room stays private)");
	}

	const mentionNames = stringArray(raw.mentionNames, (s) => MENTION_NAME_RE.test(s.trim()), (s) => s.trim().toLowerCase()) ?? [];
	if (sharedRoomId && mentionNames.length === 0) {
		throw new Error(
			"matrix.sharedRoomId requires matrix.mentionNames (the logical @mentions this agent answers); refusing an ungated shared room",
		);
	}
	const mentionAll = requireBool(raw.mentionAll, "matrix.mentionAll", true);
	const mentionUserIds = stringArray(raw.mentionUserIds, (s) => isMxid(s.trim()), (s) => s.trim()) ?? [];

	const trustedSenders = stringArray(raw.trustedSenders) ?? [];
	const allowAnySender = requireBool(raw.allowAnySender, "matrix.allowAnySender", false);
	const privateBinding = raw.privateBinding === undefined ? undefined : privatePin(raw.privateBinding, homeserver, userId, roomId, trustedSenders, sharedRoomId);
	if (privateBinding && (!expected || !tokenSecret || raw.accessTokenEnv !== undefined || allowAnySender ||
		(sharedRoomId && (typeof raw.mentionAll !== "boolean" || mentionNames.includes("all") ||
			(raw.mentionUserIds !== undefined && (!Array.isArray(raw.mentionUserIds) || raw.mentionUserIds.some(id => id !== userId))))) ||
		!Array.isArray(raw.trustedSenders) || raw.trustedSenders.length !== 1)) {
		throw new Error("Matrix private binding requires a dedicated tokenSecret and one private room");
	}
	let accessToken: string;
	let verifyIdentity = false;
	if (tokenSecret) {
		accessToken = resolveSecretToken(tokenSecret);
		verifyIdentity = true;
	} else {
		const accessTokenEnv = requireString(raw.accessTokenEnv, "matrix.accessTokenEnv");
		const inherited = process.env[accessTokenEnv];
		if (!inherited) {
			throw new Error(
				`matrix: env var "${accessTokenEnv}" is not set. Provide it from your workspace runtime or secret manager before starting pi.`,
			);
		}
		accessToken = inherited;
	}

	const channelLabel = optionalString(raw.channelLabel) ?? "matrix";
	const scope = privateBinding ? createHash("sha256").update(JSON.stringify([privateBinding, homeserver, userId, roomId, trustedSenders, ...(sharedRoomId ? [sharedRoomId] : [])])).digest("hex") : "";
	const storagePath = expandHome(optionalString(raw.storagePath) ?? defaultStoragePath(roomId, channelLabel));
	const attachmentCachePath = expandHome(optionalString(raw.attachmentCachePath) ?? DEFAULT_ATTACHMENT_CACHE_PATH);
	return {
		homeserver,
		privateBinding,
		userId,
		roomId,
		sharedRoomId,
		mentionNames,
		mentionAll,
		mentionUserIds,
		verifyIdentity,
		accessToken,
		storagePath: scope ? join(storagePath, scope) : storagePath,
		attachmentCachePath: scope ? join(attachmentCachePath, scope) : attachmentCachePath,
		maxAttachmentBytes: positiveInt(raw.maxAttachmentBytes, "matrix.maxAttachmentBytes", DEFAULT_MAX_ATTACHMENT_BYTES),
		allowedMimePrefixes: stringArray(raw.allowedMimePrefixes, (s) => s.length > 0) ?? DEFAULT_ALLOWED_MIME_PREFIXES,
		channelLabel,
		trustedSenders,
		allowAnySender,
		ingress: resolveIngress(raw.ingress),
	};
}

/** Deterministic private outbox path for a trusted single-recipient Linux binding; never read from settings. */
export function matrixOutboxFor(config: MatrixConfig): MatrixConfig["outbox"] {
	const { homeserver, userId, roomId, sharedRoomId, allowAnySender, trustedSenders } = config;
	if (
		process.platform !== "linux"
		|| !roomId
		|| !/^![^\s/]{1,255}$/.test(roomId)
		|| roomId === sharedRoomId
		|| allowAnySender
		|| !isMxid(userId)
	) return;
	const [recipient, ...others] = new Set(trustedSenders.filter((sender) => sender !== userId));
	if (!recipient || others.length || !isMxid(recipient)) return;
	const origin = parseStrictHttpsOrigin(homeserver);
	if (!origin || origin.pathname !== "/") return;
	const binding = createHash("sha256").update(JSON.stringify([origin.origin, userId, roomId, recipient, ...(config.privateBinding ? [config.privateBinding] : [])])).digest("hex");
	return { directory: join(homedir(), ".pi", "agent", "matrix-outbox", binding), recipient };
}
