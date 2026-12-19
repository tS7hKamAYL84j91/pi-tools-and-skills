import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MatrixClient } from "matrix-js-sdk";
import type { bindPiVoice } from "../../lib/voice.js";
import { isMatrixSuppressed } from "./config.js";
import type { bindPiMatrixVoice } from "./voice-host.js";
import type { RingBroker, RingPolicy } from "./voice-ring.js";

declare global {
	// Pi can load a fresh extension module on session replacement; no grant data lives here.
	var __pi_matrix_voice_reservations__: Map<string | object, object> | undefined;
}

/** Trusted launcher composition, never populated by Matrix messages or project settings. */
export interface MatrixVoiceBootstrap {
	readonly enabled?: boolean;
	readonly owner: Pick<ReturnType<typeof bindPiVoice>, "open">;
	prepareSession?(ctx: ExtensionContext, signal: AbortSignal): boolean | Promise<boolean>;
	getSession(cwd: string): {
		/** Borrowed call-device SDK client; launcher verifies the authenticated MXID/device and owns its crypto setup. */
		readonly client: MatrixClient;
		readonly policy: Omit<RingPolicy, "enabled">;
		readonly broker: RingBroker;
		readonly launch: Parameters<typeof bindPiMatrixVoice>[2];
	} | undefined;
}

/** Keep voice lifecycle and SDK failures separate from the existing text client. */
export function registerMatrixVoice(pi: Pick<ExtensionAPI, "on">, bootstrap: MatrixVoiceBootstrap): () => void {
	if (bootstrap.enabled !== true || typeof bootstrap.owner?.open !== "function") return () => {};
	globalThis.__pi_matrix_voice_reservations__ ??= new Map();
	const reservations = globalThis.__pi_matrix_voice_reservations__;
	let generation = 0;
	let disarmed = false;
	let dispose: (() => void) | undefined;
	const stop = () => {
		generation++;
		const release = dispose;
		dispose = undefined;
		try { release?.(); } catch { /* Voice cleanup cannot affect the text lifecycle. */ }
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
			const encryptedBroker = !policy.trustedLocalSfu && "issueGrant" in broker &&
				typeof broker.issueGrant === "function" && typeof broker.attestDevice === "function" ? broker : undefined;
			if (!localBroker && !encryptedBroker) return;
			const deviceId = client.getDeviceId();
			if (!deviceId || client.getUserId() !== policy.botMxid) return;
			const keys = [bootstrap.owner, JSON.stringify([policy.botMxid, deviceId])];
			const busy = () => keys.some((key) => reservations.has(key));
			// Reserve before issuing; registration replacement cannot settle an old issuer or leave.
			async function reserve<T extends { leave(): void | Promise<void> }>(signal: AbortSignal, issue: () => Promise<T | undefined>): Promise<T | undefined> {
				if (busy() || starting !== generation || signal.aborted) return;
				const held = {};
				for (const key of keys) reservations.set(key, held);
				const release = () => {
					for (const key of keys) if (reservations.get(key) === held) reservations.delete(key);
				};
				// A thrown issuer/leave leaves membership ownership unknown; do not unlock it.
				const grant = await issue();
				if (!grant) { release(); return; }
				// Even a late grant comes back to the old ring for owned cleanup.
				return { ...grant, async leave() { await grant.leave(); release(); } };
			}
			const guardedBroker: RingBroker | undefined = localBroker ? {
				issueTrustedLocalGrant: (binding, signal) => reserve(signal, () => localBroker.issueTrustedLocalGrant(binding, signal)),
			} : encryptedBroker ? {
				async attestDevice(ring, member, signal) {
					return !busy() && starting === generation && !signal.aborted && await encryptedBroker.attestDevice(ring, member, signal);
				},
				issueGrant: (caller, signal) => reserve(signal, () => encryptedBroker.issueGrant(caller, signal)),
			} : undefined;
			if (!guardedBroker) return;
			const voice = bindPiMatrixVoice(bootstrap.owner, {
				enabled: true, operatorMxid: policy.operatorMxid, trustedLocalSfu: policy.trustedLocalSfu, matrix: policy,
			}, launch);
			let ring: ReturnType<typeof attachMatrixRtcRingAdmission>;
			const arm = () => {
				if (starting !== generation || ring) return;
				try {
					if (ctx.isProjectTrusted() && (policy.trustedLocalSfu || typeof client.getCrypto()?.getEncryptionInfoForEvent === "function")) {
						ring = attachMatrixRtcRingAdmission(client, { ...policy, enabled: true }, guardedBroker, voice);
					}
				} catch { /* Never relay voice bootstrap failures or broker details to text. */ }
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
	return () => { disarmed = true; stop(); };
}
