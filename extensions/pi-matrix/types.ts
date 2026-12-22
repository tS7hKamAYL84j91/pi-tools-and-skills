/**
 * Matrix extension — shared types.
 */

/** Configurable inbound message policy. */
export interface MatrixIngressConfig {
	/** Maximum in-memory inbound messages before overflow drops begin. */
	maxBuffer?: number;
	/** Maximum messages accepted across all senders within rateWindowMs. */
	globalBurstLimit?: number;
	/** Maximum messages accepted from one sender within rateWindowMs. */
	perSenderBurstLimit?: number;
	/** Sliding window duration in milliseconds for burst limits. */
	rateWindowMs?: number;
	/** Whether a full buffer evicts the oldest message or rejects the newest. */
	overflowPolicy?: "drop-newest" | "drop-oldest";
}

export const DEFAULT_INGRESS: Readonly<Required<MatrixIngressConfig>> = {
	maxBuffer: 200,
	globalBurstLimit: 1000,
	perSenderBurstLimit: 100,
	rateWindowMs: 10_000,
	overflowPolicy: "drop-newest",
};

/** Resolved configuration for the matrix extension. */
export interface MatrixConfig {
	/** Homeserver base URL */
	homeserver: string;
	/** Bot's full MXID */
	userId: string;
	/** Optional primary room for replies. If unset, replies go to the latest inbound DM/room. */
	roomId?: string;
	/**
	 * Optional shared room (several agents on this account). Messages from it are
	 * delivered only when they mention this agent's declared names, so an
	 * unmentioned message cannot notify, queue or wake this agent.
	 */
	sharedRoomId?: string;
	/**
	 * Launcher-declared logical mention names for this agent (never a model name).
	 * The loader requires a non-empty list whenever `sharedRoomId` is set; an
	 * absent list therefore drops every shared-room message (fail closed).
	 */
	mentionNames?: string[];
	/** Whether the shared room accepts `@all` as "everyone" (default true). */
	mentionAll?: boolean;
	/** Explicit own MXIDs for exact native mention matching; absent means none. */
	mentionUserIds?: string[];
	/** Require whoami == userId before starting sync or joining rooms. */
	verifyIdentity?: boolean;
	/** Bearer access token (resolved from env or the secret store at runtime) */
	accessToken: string;
	/** Filesystem path for sync state storage */
	storagePath: string;
	/** Filesystem path for downloaded Matrix attachments */
	attachmentCachePath: string;
	/** Maximum Matrix attachment size to download, in bytes */
	maxAttachmentBytes: number;
	/** Allowed MIME prefixes/classes. Empty means no MIME filtering. */
	allowedMimePrefixes: string[];
	/** Label used in message attribution, e.g. "matrix" */
	channelLabel: string;
	/** MXIDs allowed to send messages to the agent. Empty = deny by default. */
	trustedSenders: string[];
	/** Explicit dev/test escape hatch for accepting any Matrix sender. */
	allowAnySender: boolean;
	/** Derived for trusted sessions with one eligible private binding; not an operator setting. */
	outbox?: { directory: string; recipient: string };
	/** Optional inbound rate/buffer policy. Defaults are applied when omitted. */
	ingress: MatrixIngressConfig;
}
