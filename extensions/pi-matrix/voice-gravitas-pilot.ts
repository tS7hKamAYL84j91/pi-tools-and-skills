import { isAbsolute, normalize } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindPiVoice, matchesVoiceModelPin, type VoiceModelPin } from "../../lib/voice.js";
import { isMatrixSuppressed } from "./config.js";
import { createUnixTrustedLocalBroker, hasPrivateVoiceLeaseSocket } from "./voice-lease-client.js";
import { prepareOwnedLocalMatrixVoice } from "./voice-owned-sdk.js";
import { registerMatrixVoice } from "./voice-runtime.js";
import { matchesTrustedLocalSfu } from "./voice-stdio.js";

type Prepared = Awaited<ReturnType<typeof prepareOwnedLocalMatrixVoice>>;

/** Exact operator-approved text-only model route for this pilot, not a global default. */
export const GRAVITAS_PILOT_MODEL: Readonly<VoiceModelPin> = Object.freeze({
	provider: "openai-codex",
	api: "openai-codex-responses",
	id: "gpt-6.3-astra",
	baseUrl: "https://chatgpt.com/backend-api",
	requestUrl: "https://chatgpt.com/backend-api/codex/responses",
});

interface GravitasVoicePilotOptions {
	readonly enabled?: boolean;
	readonly role: "gravitas";
	readonly workspace: string;
	readonly homeserver: string;
	readonly botMxid: string;
	readonly voiceDeviceId: string;
	readonly operatorMxid: string;
	readonly handsetDeviceId: string;
	readonly roomId: string;
	readonly sfuUrl: string;
	readonly sfuRoom: string;
	readonly leaseSocket: string;
	readonly child: { readonly python: string; readonly participant: string; readonly asr: string; readonly voice: string };
	/** Owner custody only; no fallback to project settings or inherited authorization. */
	readAuthorization(signal: AbortSignal): Promise<string | undefined>;
}

function absolute(value: string): boolean {
	return typeof value === "string" && isAbsolute(value) && normalize(value) === value && !value.includes("\0");
}

/**
 * @public
 * Explicit one-lease pilot for a trusted Gravitas call-only Pi launcher. No
 * text registration, autojoin, settings changes, or implicit model route.
 */
export function registerGravitasVoicePilot(pi: Pick<ExtensionAPI, "on">, options: GravitasVoicePilotOptions) {
	if (options.enabled !== true || options.role !== "gravitas" || isMatrixSuppressed() || typeof options.readAuthorization !== "function") return;
	const { workspace, homeserver, botMxid, voiceDeviceId, operatorMxid, handsetDeviceId, roomId, sfuUrl, sfuRoom, leaseSocket, child } = options;
	const modelPin = GRAVITAS_PILOT_MODEL;
	const pin = Object.freeze({ sfuUrl, sfuRoom, peerIdentity: "msc4195" as const });
	if (!child || ![workspace, leaseSocket, child.python, child.participant, child.asr, child.voice].every(absolute) ||
		!matchesTrustedLocalSfu(sfuUrl, pin) || !/^![^\s]+$/.test(roomId) || ![botMxid, operatorMxid].every((id) => /^@[^:\s]+:[^\s]+$/.test(id)) ||
		botMxid === operatorMxid || !voiceDeviceId?.trim() || !handsetDeviceId?.trim()) return;
	try {
		const origin = new URL(homeserver);
		if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash) return;
	} catch { return; }

	const readAuthorization = options.readAuthorization.bind(options);
	const launch = { executable: child.python, args: ["-B", child.participant, "--asr", child.asr, "--voice", child.voice, "--url", sfuUrl],
		env: { OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" } };
	const owner = bindPiVoice(pi, { enabled: true, persona: "You are Gravitas, Jim’s thinking partner.", modelPin });
	const local = createUnixTrustedLocalBroker(leaseSocket);
	const lifetime = new AbortController();
	let authorizedContext: ExtensionContext | undefined;
	let startup: Promise<Prepared> | undefined;
	let prepared: Prepared;
	let used = false;
	const eligible = (ctx: ExtensionContext): boolean => {
		try {
			return !lifetime.signal.aborted && ctx.cwd === workspace && ctx.isProjectTrusted() && matchesVoiceModelPin(ctx.model, modelPin);
		} catch { return false; }
	};
	const stopRings = registerMatrixVoice(pi, {
		enabled: true,
		owner,
		async prepareSession(ctx, sessionSignal) {
			authorizedContext = eligible(ctx) ? ctx : undefined;
			if (!authorizedContext || used || sessionSignal.aborted) return false;
			const signal = AbortSignal.any([lifetime.signal, sessionSignal]);
			startup ??= (async () => {
				if (!await hasPrivateVoiceLeaseSocket(leaseSocket) || signal.aborted || authorizedContext !== ctx || !eligible(ctx)) return;
				const accessToken = await readAuthorization(signal);
				if (!accessToken || signal.aborted || authorizedContext !== ctx || !eligible(ctx)) return;
				prepared = await prepareOwnedLocalMatrixVoice({
					enabled: true, signal, owner, launch,
					device: { homeserver, deviceId: voiceDeviceId, accessToken },
					policy: { roomId, operatorMxid, operatorDeviceId: handsetDeviceId, botMxid, trustedSenders: [operatorMxid], trustedLocalSfu: pin },
					broker: { async issueTrustedLocalGrant(binding, signal) {
						if (used || !authorizedContext || !eligible(authorizedContext)) return;
						const grant = await local.issueTrustedLocalGrant(binding, signal);
						if (grant) used = true;
						return grant;
					} },
				});
				return prepared;
			})().catch(() => undefined);
			return Boolean(await startup) && !signal.aborted && authorizedContext === ctx && eligible(ctx);
		},
		getSession: (cwd) => cwd === workspace && !lifetime.signal.aborted ? prepared?.bootstrap.getSession(cwd) : undefined,
	});
	const disarm = () => {
		lifetime.abort();
		authorizedContext = undefined;
		stopRings();
		owner.close();
	};
	return {
		disarm,
		/** Invoke only after Q confirms the owned grant/SFU lease drained. */
		async closeAfterBrokerDrain() {
			disarm();
			(await startup)?.close();
		},
	};
}
