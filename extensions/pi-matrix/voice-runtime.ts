import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MatrixClient } from "matrix-js-sdk";
import type { VoiceOwner } from "../../lib/voice.js";
import { isMatrixSuppressed } from "./config.js";
import type { bindPiMatrixVoice } from "./voice-host.js";
import type { RingBroker, RingPolicy } from "./voice-ring.js";

declare global {
	var __pi_matrix_voice_reservations__: Map<string | object, object> | undefined;
}

export interface MatrixVoiceBootstrap {
	readonly enabled?: boolean;
	readonly owner: Pick<VoiceOwner, "open">;
	prepareSession?(ctx: ExtensionContext, signal: AbortSignal): boolean | Promise<boolean>;
	getSession(cwd: string): {
		readonly client: MatrixClient;
		readonly policy: Omit<RingPolicy, "enabled">;
		readonly broker: RingBroker;
		readonly launch: Parameters<typeof bindPiMatrixVoice>[2];
	} | undefined;
}

const deviceKey = (mxid: string, device: string) => JSON.stringify([mxid, device]);
function getReservations() {
	globalThis.__pi_matrix_voice_reservations__ ??= new Map();
	return globalThis.__pi_matrix_voice_reservations__;
}

/** Exclusive owner/device reservation shared across Pi session reloads and launchers. */
export function reserveVoiceDevice(owner: object, mxid: string, device: string) {
	const map = getReservations();
	const keys = [owner, deviceKey(mxid, device)];
	if (keys.some((k) => map.has(k))) return;
	const held = {};
	for (const k of keys) map.set(k, held);
	return () => { for (const k of keys) if (map.get(k) === held) map.delete(k); };
}

export const hasMatrixVoiceDeviceReservation = (mxid: string, device: string): boolean =>
	globalThis.__pi_matrix_voice_reservations__?.has(deviceKey(mxid, device)) ?? false;

/** Keep voice lifecycle and SDK failures isolated from the ordinary text client. */
export function registerMatrixVoice(pi: Pick<ExtensionAPI, "on">, bootstrap: MatrixVoiceBootstrap) {
	if (bootstrap.enabled !== true || typeof bootstrap.owner?.open !== "function") {
		return { disarm() {}, isReady: () => false };
	}
	getReservations();
	let generation = 0;
	let disarmed = false;
	let dispose: (() => void) | undefined;
	let ready: (() => boolean) | undefined;

	const stop = () => {
		generation++;
		ready = undefined;
		const release = dispose;
		dispose = undefined;
		try { release?.(); } catch { /* Voice cleanup cannot disturb text lifecycle. */ }
	};

	pi.on("session_start", async (_event, ctx) => {
		stop();
		if (disarmed || bootstrap.enabled !== true || isMatrixSuppressed() || !ctx.isProjectTrusted()) return;
		const starting = generation;
		const preparation = new AbortController();
		dispose = () => preparation.abort();
		try {
			const [{ ClientEvent }, { bindPiMatrixVoice }, { attachMatrixRtcRingAdmission }] = await Promise.all([
				import("matrix-js-sdk"), import("./voice-host.js"), import("./voice-ring.js"),
			]);
			if (starting !== generation || !ctx.isProjectTrusted()) return;
			if (bootstrap.prepareSession && !await bootstrap.prepareSession(ctx, preparation.signal)) return;
			if (starting !== generation || !ctx.isProjectTrusted()) return;
			const session = bootstrap.getSession(ctx.cwd);
			if (!session || starting !== generation) return;

			const { client, policy, broker, launch } = session;
			const localBroker = policy.trustedLocalSfu && "issueTrustedLocalGrant" in broker && typeof broker.issueTrustedLocalGrant === "function" ? broker : undefined;
			const encryptedBroker = !policy.trustedLocalSfu && "issueGrant" in broker && typeof broker.issueGrant === "function" && typeof broker.attestDevice === "function" ? broker : undefined;
			const rawDeviceId = client.getDeviceId();
			if ((!localBroker && !encryptedBroker) || !rawDeviceId || client.getUserId() !== policy.botMxid) return;
			const deviceId: string = rawDeviceId;

			const busy = () => getReservations().has(bootstrap.owner) || hasMatrixVoiceDeviceReservation(policy.botMxid, deviceId);

			async function reserve<T extends { leave(leadLeft?: boolean): void | Promise<void> }>(
				signal: AbortSignal,
				issue: () => Promise<T | undefined>,
			): Promise<T | undefined> {
				if (starting !== generation || signal.aborted) return;
				const release = reserveVoiceDevice(bootstrap.owner, policy.botMxid, deviceId);
				if (!release) return;
				const grant = await issue();
				if (!grant) { release(); return; }
				let leaving: Promise<void> | undefined;
				return {
					...grant,
					leave(leadLeft?: boolean) {
						leaving ??= Promise.resolve().then(() => grant.leave(leadLeft)).then(() => { if (leadLeft !== false) release(); });
						return leaving;
					},
				};
			}

			const guardedBroker: RingBroker = localBroker
				? { issueTrustedLocalGrant: (binding, signal) => reserve(signal, () => localBroker.issueTrustedLocalGrant(binding, signal)) }
				: {
					attestDevice: async (ring, member, signal) =>
						!busy() && starting === generation && !signal.aborted && await (encryptedBroker as NonNullable<typeof encryptedBroker>).attestDevice(ring, member, signal),
					issueGrant: (caller, signal) => reserve(signal, () => (encryptedBroker as NonNullable<typeof encryptedBroker>).issueGrant(caller, signal)),
				};

			const voice = bindPiMatrixVoice(bootstrap.owner, {
				enabled: true, operatorMxid: policy.operatorMxid, trustedLocalSfu: policy.trustedLocalSfu, matrix: policy,
			}, launch);
			let ring: ReturnType<typeof attachMatrixRtcRingAdmission>;
			const arm = () => {
				if (starting !== generation || ring) return;
				try {
					if (ctx.isProjectTrusted() && (policy.trustedLocalSfu || typeof client.getCrypto()?.getEncryptionInfoForEvent === "function")) {
						ring = attachMatrixRtcRingAdmission(client, { ...policy, enabled: true }, guardedBroker, voice);
						ready = () => !busy() && ring?.isReady() === true;
					}
				} catch { /* Never relay voice bootstrap failures to text. */ }
			};
			dispose = () => {
				preparation.abort();
				client.off(ClientEvent.Sync, arm);
				try { ring?.close(); } finally { voice.close(); }
			};
			client.on(ClientEvent.Sync, arm);
			arm();
		} catch { if (starting === generation) stop(); }
	});

	pi.on("session_shutdown", stop);
	return {
		disarm() { disarmed = true; stop(); },
		isReady() { try { return ready?.() === true; } catch { return false; } },
	};
}
