/** Matrix extension — shared leaf types (no sibling imports). */

export interface MatrixIngressConfig {
	maxBuffer?: number;
	globalBurstLimit?: number;
	perSenderBurstLimit?: number;
	rateWindowMs?: number;
	overflowPolicy?: "drop-newest" | "drop-oldest";
}

export const DEFAULT_INGRESS: Readonly<Required<MatrixIngressConfig>> = {
	maxBuffer: 200,
	globalBurstLimit: 1000,
	perSenderBurstLimit: 100,
	rateWindowMs: 10_000,
	overflowPolicy: "drop-newest",
};

export interface MatrixConfig {
	homeserver: string;
	userId: string;
	roomId?: string;
	sharedRoomId?: string;
	mentionNames?: string[];
	mentionAll?: boolean;
	mentionUserIds?: string[];
	verifyIdentity?: boolean;
	privateBinding?: { backend: string; deviceId: string; sharedMembers?: string[] };
	accessToken: string;
	storagePath: string;
	attachmentCachePath: string;
	maxAttachmentBytes: number;
	allowedMimePrefixes: string[];
	channelLabel: string;
	trustedSenders: string[];
	allowAnySender: boolean;
	/** Derived for trusted sessions with one eligible private binding; not an operator setting. */
	outbox?: { directory: string; recipient: string };
	ingress: MatrixIngressConfig;
}
