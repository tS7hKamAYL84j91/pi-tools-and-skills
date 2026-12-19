import { createClient, MemoryStore, type MatrixClient } from "matrix-js-sdk";
import type { Logger } from "matrix-js-sdk/lib/logger.js";
import { isMatrixSuppressed } from "./config.js";
import type { RingPolicy, TrustedLocalRingBroker } from "./voice-ring.js";
import type { MatrixVoiceBootstrap } from "./voice-runtime.js";
import { matchesTrustedLocalSfu, type TrustedLocalSfuPolicy } from "./voice-stdio.js";

interface OwnedVoiceOptions {
	readonly enabled?: boolean;
	readonly owner: MatrixVoiceBootstrap["owner"];
	readonly policy: Omit<RingPolicy, "enabled" | "trustedLocalSfu"> & { readonly trustedLocalSfu: TrustedLocalSfuPolicy };
	readonly launch: NonNullable<ReturnType<MatrixVoiceBootstrap["getSession"]>>["launch"];
	readonly broker: TrustedLocalRingBroker;
	/** Supplied by the trusted launcher, for a dedicated call device only. Never read from room messages or Pi settings. */
	readonly device: { readonly homeserver: string; readonly deviceId: string; readonly accessToken: string };
}

const quiet: Logger & { log(): void } = {
	trace() {}, debug() {}, info() {}, warn() {}, error() {}, log() {}, getChild: () => quiet,
};

/**
 * @public
 * Prepare the separate owned SDK client before installing the opt-in Matrix extension.
 * The caller must supply the approved live broker and own shutdown of that authority.
 * This never joins rooms, enables encryption or modifies the normal text client.
 */
export async function prepareOwnedLocalMatrixVoice(
	options: OwnedVoiceOptions,
	create = createClient,
): Promise<{ bootstrap: MatrixVoiceBootstrap; close(): void } | undefined> {
	if (options.enabled !== true || isMatrixSuppressed() || typeof options.owner?.open !== "function" ||
		typeof options.broker?.issueTrustedLocalGrant !== "function") return;
	if (!options.device || !options.policy?.trustedLocalSfu || !Array.isArray(options.policy.trustedSenders) || !Array.isArray(options.launch?.args)) return;
	const { homeserver: origin, deviceId, accessToken } = options.device;
	const { owner } = options;
	const policy = Object.freeze({ ...options.policy, trustedSenders: Object.freeze([...options.policy.trustedSenders]),
		trustedLocalSfu: Object.freeze({ ...options.policy.trustedLocalSfu }) });
	const pin = policy.trustedLocalSfu;
	if (!matchesTrustedLocalSfu(pin.sfuUrl, pin) || !policy.roomId || policy.roomId === policy.sharedRoomId ||
		!policy.trustedSenders.includes(policy.operatorMxid) || policy.operatorMxid === policy.botMxid || !policy.operatorDeviceId?.trim() ||
		!deviceId || typeof accessToken !== "string" || !accessToken.trim()) return;
	const launch = Object.freeze({ executable: options.launch.executable, args: Object.freeze([...options.launch.args]),
		...(options.launch.env ? { env: Object.freeze({ ...options.launch.env }) } : {}) });
	const broker = Object.freeze({ issueTrustedLocalGrant: options.broker.issueTrustedLocalGrant.bind(options.broker) });
	let client: MatrixClient | undefined;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		try { client?.stopClient(); } catch { /* Never surface SDK credential or transport details. */ }
	};
	try {
		const homeserver = new URL(origin);
		if (homeserver.protocol !== "https:" || homeserver.username || homeserver.password || homeserver.search || homeserver.hash) return;
		client = create({ baseUrl: homeserver.href, accessToken, userId: policy.botMxid, deviceId,
			store: new MemoryStore(), logger: quiet, localTimeoutMs: 10_000 });
		const identity = await client.whoami();
		if (identity.user_id !== policy.botMxid || identity.device_id !== deviceId || client.getUserId() !== policy.botMxid || client.getDeviceId() !== deviceId) {
			close();
			return;
		}
		await client.startClient({ initialSyncLimit: 1, lazyLoadMembers: false });
		const sdk = client;
		return { bootstrap: { enabled: true, owner, getSession: () => closed ? undefined : { client: sdk, policy, broker, launch } }, close };
	} catch { close(); return; }
}
