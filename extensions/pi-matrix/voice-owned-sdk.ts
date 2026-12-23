import { createClient, MemoryStore, type MatrixClient } from "matrix-js-sdk";
import type { Logger } from "matrix-js-sdk/lib/logger.js";
import { isMatrixSuppressed } from "./config.js";
import { parseStrictHttpsOrigin } from "./primitives.js";
import type { RingPolicy, TrustedLocalRingBroker } from "./voice-ring.js";
import type { MatrixVoiceBootstrap } from "./voice-runtime.js";
import { matchesTrustedLocalSfu, type TrustedLocalSfuPolicy } from "./voice-stdio.js";

interface OwnedVoiceOptions {
	readonly enabled?: boolean;
	readonly signal?: AbortSignal;
	readonly owner: MatrixVoiceBootstrap["owner"];
	readonly policy: Omit<RingPolicy, "enabled" | "trustedLocalSfu"> & { readonly trustedLocalSfu: TrustedLocalSfuPolicy };
	readonly launch: NonNullable<ReturnType<MatrixVoiceBootstrap["getSession"]>>["launch"];
	readonly broker: TrustedLocalRingBroker;
	readonly device: { readonly homeserver: string; readonly deviceId: string; readonly accessToken: string };
}

const quiet: Logger & { log(): void } = {
	trace() {}, debug() {}, info() {}, warn() {}, error() {}, log() {}, getChild: () => quiet,
};

/** @public Prepare a dedicated owned call-device SDK client; never modifies the text client or joins rooms. */
export async function prepareOwnedLocalMatrixVoice(
	options: OwnedVoiceOptions,
	create = createClient,
): Promise<{ bootstrap: MatrixVoiceBootstrap; close(): void } | undefined> {
	if (options.enabled !== true || options.signal?.aborted || isMatrixSuppressed()
		|| typeof options.owner?.open !== "function" || typeof options.broker?.issueTrustedLocalGrant !== "function"
		|| !options.device || !options.policy?.trustedLocalSfu
		|| !Array.isArray(options.policy.trustedSenders) || !Array.isArray(options.launch?.args)) return;

	const { homeserver: origin, deviceId, accessToken } = options.device;
	const { owner, signal } = options;
	const policy = Object.freeze({
		...options.policy,
		trustedSenders: Object.freeze([...options.policy.trustedSenders]),
		trustedLocalSfu: Object.freeze({ ...options.policy.trustedLocalSfu }),
	});
	const homeserver = parseStrictHttpsOrigin(origin);
	if (!homeserver || !matchesTrustedLocalSfu(policy.trustedLocalSfu.sfuUrl, policy.trustedLocalSfu)
		|| !policy.roomId || policy.roomId === policy.sharedRoomId
		|| !policy.trustedSenders.includes(policy.operatorMxid) || policy.operatorMxid === policy.botMxid
		|| !deviceId || typeof accessToken !== "string" || !accessToken.trim()) return;

	const launch = Object.freeze({
		executable: options.launch.executable,
		args: Object.freeze([...options.launch.args]),
		audio: options.launch.audio,
		...(options.launch.env ? { env: Object.freeze({ ...options.launch.env }) } : {}),
	});
	const broker = Object.freeze({ issueTrustedLocalGrant: options.broker.issueTrustedLocalGrant.bind(options.broker) });

	let client: MatrixClient | undefined;
	const transport = new AbortController();
	const abortPrep = () => transport.abort();
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		transport.abort();
		try { client?.stopClient(); } catch { /* Suppress SDK credential/transport details. */ }
	};
	signal?.addEventListener("abort", abortPrep, { once: true });
	try {
		if (signal?.aborted) return;
		const fetchFn: typeof globalThis.fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input.toString());
			if (transport.signal.aborted || url.protocol !== "https:" || url.origin !== homeserver.origin || url.username || url.password) {
				throw new Error("Owned voice SDK request denied");
			}
			const reqSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
			return globalThis.fetch(input, {
				...init,
				redirect: "error",
				signal: reqSignal ? AbortSignal.any([reqSignal, transport.signal]) : transport.signal,
			});
		};
		client = create({
			baseUrl: homeserver.href, accessToken, userId: policy.botMxid, deviceId,
			store: new MemoryStore(), logger: quiet, localTimeoutMs: 10_000, fetchFn,
		});
		const id = await client.whoami();
		if (signal?.aborted || id.user_id !== policy.botMxid || id.device_id !== deviceId
			|| client.getUserId() !== policy.botMxid || client.getDeviceId() !== deviceId) { close(); return; }
		await client.startClient({ initialSyncLimit: 1, lazyLoadMembers: false });
		if (signal?.aborted) { close(); return; }
		const sdk = client;
		return {
			bootstrap: { enabled: true, owner, getSession: () => (closed ? undefined : { client: sdk, policy, broker, launch }) },
			close,
		};
	} catch { close(); return; } finally { signal?.removeEventListener("abort", abortPrep); }
}
