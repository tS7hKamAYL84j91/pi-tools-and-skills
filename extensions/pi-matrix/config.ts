/**
 * Matrix extension — config loader.
 *
 * Reads the `matrix` block from a project's .pi/settings.json and reads the
 * configured token environment variable. This package never writes secrets.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { PI_SETTINGS_PATH, readPiSettingsKey } from "../../lib/pi-settings.js";
import { DEFAULT_INGRESS, type MatrixConfig, type MatrixIngressConfig } from "./types.js";
import { resolveSecretToken } from "./secret-token.js";

const DEFAULT_STORAGE_ROOT = join(homedir(), ".pi", "agent", "matrix-sync");
const DEFAULT_ATTACHMENT_CACHE_PATH = join(homedir(), ".pi", "agent", "matrix-attachments");
const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_ALLOWED_MIME_PREFIXES = ["image/", "application/pdf", "text/", "audio/", "video/"];
/** A Matrix user id, used to validate per-agent mention identities. */
const MXID = /^@[^:\s]+:[^\s]+$/;
/** Logical mention names share the agent-name charset (no separators/prefixes). */
const MENTION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Sync state must be per room: several agents can share one Matrix account and
 * they must not overwrite each other's next_batch token.
 */
function defaultStoragePath(roomId: string | undefined, channelLabel: string): string {
	const scope = (roomId ?? channelLabel).replace(/[^A-Za-z0-9._-]+/g, "_");
	return join(DEFAULT_STORAGE_ROOT, scope);
}

/**
 * Whether this process must not open a Matrix channel at all.
 *
 * The human room belongs to the lead agent. A spawned subagent inherits the
 * lead's cwd and settings, and a fusion sidekick shares the lead's workspace;
 * neither may bind or answer in the lead's room. Identity here comes from
 * launch metadata (environment), never from a model-chosen name.
 */
export function isMatrixSuppressed(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.PI_MATRIX_DISABLED === "1" || env.PI_MATRIX_DISABLED?.toLowerCase() === "true") return true;
	return Boolean(env.PI_PANOPTICON_PARENT_ID);
}

interface RawMatrixSettings {
	homeserver?: unknown;
	userId?: unknown;
	roomId?: unknown;
	sharedRoomId?: unknown;
	mentionNames?: unknown;
	mentionAll?: unknown;
	mentionUserIds?: unknown;
	accessTokenEnv?: unknown;
	tokenSecret?: unknown;
	storagePath?: unknown;
	attachmentCachePath?: unknown;
	maxAttachmentBytes?: unknown;
	allowedMimePrefixes?: unknown;
	channelLabel?: unknown;
	trustedSenders?: unknown;
	allowAnySender?: unknown;
	ingress?: unknown;
}

function readMatrixSettings(path: string): RawMatrixSettings | null {
	const value = readPiSettingsKey("pi-matrix", path);
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as RawMatrixSettings)
		: null;
}

/**
 * Resolve the matrix config from settings + environment.
 * Returns null if no matrix block is configured.
 * Throws on validation errors.
 */
export function loadMatrixConfig(
	projectSettingsPath?: string,
): MatrixConfig | null {
	if (isMatrixSuppressed()) return null;
	const projectSettings = projectSettingsPath
		? readMatrixSettings(projectSettingsPath)
		: null;
	const globalSettings = readMatrixSettings(PI_SETTINGS_PATH);
	const raw = projectSettings ?? globalSettings;
	if (!raw) return null;

	const homeserver = requireString(raw.homeserver, "matrix.homeserver");
	const userId = requireString(raw.userId, "matrix.userId");
	const roomId = optionalString(raw.roomId);
	const sharedRoomId = optionalString(raw.sharedRoomId);
	const tokenSecret = optionalString(raw.tokenSecret);

	if (!userId.startsWith("@") || !userId.includes(":")) {
		throw new Error(
			`matrix.userId must be a Matrix MXID (e.g. "@agent-bot:matrix.org"); got "${userId}"`,
		);
	}
	if (roomId && !roomId.startsWith("!")) {
		throw new Error(
			`matrix.roomId must be a Matrix room ID (e.g. "!abc" or "!abc:matrix.org"); got "${roomId}"`,
		);
	}
	if (sharedRoomId && !sharedRoomId.startsWith("!")) {
		throw new Error(
			`matrix.sharedRoomId must be a Matrix room ID; got "${sharedRoomId}"`,
		);
	}
	if (sharedRoomId && sharedRoomId === roomId) {
		throw new Error(
			"matrix.sharedRoomId must differ from matrix.roomId (the private room stays private)",
		);
	}

	// A shared room without a mention gate would deliver every message to every
	// lead on this account. Fail closed instead.
	const mentionNames = Array.isArray(raw.mentionNames)
		? (raw.mentionNames as unknown[]).filter(
				(name): name is string => typeof name === "string" && MENTION_NAME.test(name.trim()),
			).map((name) => name.trim().toLowerCase())
		: [];
	if (sharedRoomId && mentionNames.length === 0) {
		throw new Error(
			"matrix.sharedRoomId requires matrix.mentionNames (the logical @mentions this agent answers); refusing an ungated shared room",
		);
	}
	const mentionAll = raw.mentionAll === undefined
		? true
		: requireBoolean(raw.mentionAll, "matrix.mentionAll");

	// Only explicit per-lead identities may be addressed by native pills.
	const mentionUserIds = Array.isArray(raw.mentionUserIds)
		? (raw.mentionUserIds as unknown[]).filter(
				(id): id is string => typeof id === "string" && MXID.test(id.trim()),
			).map((id) => id.trim())
		: [];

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
				`matrix: env var "${accessTokenEnv}" is not set. ` +
					`Provide it from your workspace runtime or secret manager before starting pi.`,
			);
		}
		accessToken = inherited;
	}

	const storagePath = expandHome(
		optionalString(raw.storagePath) ?? defaultStoragePath(roomId, optionalString(raw.channelLabel) ?? "matrix"),
	);
	const attachmentCachePath = expandHome(
		optionalString(raw.attachmentCachePath) ?? DEFAULT_ATTACHMENT_CACHE_PATH,
	);
	const maxAttachmentBytes = raw.maxAttachmentBytes === undefined
		? DEFAULT_MAX_ATTACHMENT_BYTES
		: requirePositiveInteger(raw.maxAttachmentBytes, "matrix.maxAttachmentBytes");
	const allowedMimePrefixes = Array.isArray(raw.allowedMimePrefixes)
		? (raw.allowedMimePrefixes as unknown[]).filter(
				(s): s is string => typeof s === "string" && s.length > 0,
			)
		: DEFAULT_ALLOWED_MIME_PREFIXES;
	const channelLabel = optionalString(raw.channelLabel) ?? "matrix";
	const trustedSenders = Array.isArray(raw.trustedSenders)
		? (raw.trustedSenders as unknown[]).filter(
				(s): s is string => typeof s === "string",
			)
		: [];
	const allowAnySender = raw.allowAnySender === undefined
		? false
		: requireBoolean(raw.allowAnySender, "matrix.allowAnySender");

	return {
		homeserver,
		userId,
		roomId,
		sharedRoomId,
		mentionNames,
		mentionAll,
		mentionUserIds,
		verifyIdentity,
		accessToken,
		storagePath,
		attachmentCachePath,
		maxAttachmentBytes,
		allowedMimePrefixes,
		channelLabel,
		trustedSenders,
		allowAnySender,
		ingress: resolveIngress(raw.ingress),
	};
}

/** Default for a trusted session with an unambiguous private binding. Never read a path from settings. */
export function matrixOutboxFor(config: MatrixConfig): MatrixConfig["outbox"] {
	const { homeserver, userId, roomId, sharedRoomId, allowAnySender, trustedSenders } = config;
	if (process.platform !== "linux" || !roomId || !/^![^\s/]{1,255}$/.test(roomId) ||
		roomId === sharedRoomId || allowAnySender || !MXID.test(userId)) return;
	const [recipient, ...others] = new Set(trustedSenders.filter(sender => sender !== userId));
	if (!recipient || others.length || !MXID.test(recipient)) return;
	const origin = URL.parse(homeserver);
	if (!origin || origin.protocol !== "https:" || origin.username || origin.password ||
		origin.pathname !== "/" || origin.search || origin.hash) return;
	const binding = createHash("sha256").update(JSON.stringify([origin.origin, userId, roomId, recipient])).digest("hex");
	return { directory: join(homedir(), ".pi", "agent", "matrix-outbox", binding), recipient };
}

function resolveIngress(raw: unknown): MatrixIngressConfig {
	if (raw === undefined || raw === null) return { ...DEFAULT_INGRESS };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("matrix config: ingress must be an object when provided");
	}
	const value = raw as Record<string, unknown>;
	return {
		maxBuffer: optionalPositiveInteger(value.maxBuffer, "matrix.ingress.maxBuffer") ?? DEFAULT_INGRESS.maxBuffer,
		globalBurstLimit: optionalPositiveInteger(value.globalBurstLimit, "matrix.ingress.globalBurstLimit") ?? DEFAULT_INGRESS.globalBurstLimit,
		perSenderBurstLimit: optionalPositiveInteger(value.perSenderBurstLimit, "matrix.ingress.perSenderBurstLimit") ?? DEFAULT_INGRESS.perSenderBurstLimit,
		rateWindowMs: optionalPositiveInteger(value.rateWindowMs, "matrix.ingress.rateWindowMs") ?? DEFAULT_INGRESS.rateWindowMs,
		overflowPolicy: optionalOverflowPolicy(value.overflowPolicy) ?? DEFAULT_INGRESS.overflowPolicy,
	};
}

function optionalPositiveInteger(value: unknown, fieldName: string): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new Error(`matrix config: ${fieldName} must be a positive integer when provided`);
	}
	return value;
}

function optionalOverflowPolicy(value: unknown): "drop-newest" | "drop-oldest" | undefined {
	if (value === undefined || value === null) return undefined;
	if (value !== "drop-newest" && value !== "drop-oldest") {
		throw new Error('matrix config: ingress.overflowPolicy must be "drop-newest" or "drop-oldest"');
	}
	return value;
}

function requireString(value: unknown, fieldName: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(
			`matrix config: ${fieldName} is required and must be a non-empty string`,
		);
	}
	return value;
}

function optionalString(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	return value;
}

function requirePositiveInteger(value: unknown, fieldName: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new Error(
			`matrix config: ${fieldName} must be a positive integer when provided`,
		);
	}
	return value;
}

function requireBoolean(value: unknown, fieldName: string): boolean {
	if (typeof value !== "boolean") {
		throw new Error(`matrix config: ${fieldName} must be a boolean when provided`);
	}
	return value;
}

function expandHome(path: string): string {
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	if (path === "~") return homedir();
	return path;
}
