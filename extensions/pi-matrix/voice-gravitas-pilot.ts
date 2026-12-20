import { isAbsolute, normalize } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesVoiceModelPin, type VoiceModelPin, type VoiceOwner } from "../../lib/voice.js";
import { isMatrixSuppressed } from "./config.js";
import { createUnixTrustedLocalBroker, getUnixTrustedLocalTarget, hasPrivateVoiceLeaseSocket } from "./voice-lease-client.js";
import { prepareOwnedLocalMatrixVoice } from "./voice-owned-sdk.js";
import { msc4195MediaPeer } from "./voice-ring.js";
import { hasMatrixVoiceDeviceReservation, registerMatrixVoice } from "./voice-runtime.js";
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
	readonly bindVoice: (pi: Pick<ExtensionAPI, "on">, options: { enabled: true; persona: string; modelPin: VoiceModelPin }) => VoiceOwner;
	readonly enabled?: boolean;
	readonly role: "gravitas";
	readonly workspace: string;
	readonly homeserver: string;
	readonly botMxid: string;
	readonly voiceDeviceId: string;
	readonly operatorMxid: string;
	readonly roomId: string;
	readonly sfuUrl: string;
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
 * Explicit one-active-lease pilot for a trusted Gravitas call-only Pi launcher. No
 * text registration, autojoin, settings changes, or implicit model route.
 */
export function registerGravitasVoicePilot(pi: Pick<ExtensionAPI, "on">, options: GravitasVoicePilotOptions) {
	if (options.enabled !== true || options.role !== "gravitas" || isMatrixSuppressed() || typeof options.readAuthorization !== "function") return;
	const { workspace, homeserver, botMxid, voiceDeviceId, operatorMxid, roomId, sfuUrl, leaseSocket, child } = options;
	const modelPin = GRAVITAS_PILOT_MODEL;
	const pin = Object.freeze({ sfuUrl, peerIdentity: "msc4195" as const });
	const leadMemberId = `${botMxid}:${voiceDeviceId}`;
	const leadMediaPeer = msc4195MediaPeer(botMxid, leadMemberId);
	if (!child || ![workspace, leaseSocket, child.python, child.participant, child.asr, child.voice].every(absolute) ||
		!matchesTrustedLocalSfu(sfuUrl, pin) || !/^![^\s]+$/.test(roomId) || ![botMxid, operatorMxid].every((id) => /^@[^:\s]+:[^\s]+$/.test(id)) ||
		botMxid === operatorMxid || !voiceDeviceId?.trim() || !leadMediaPeer) return;
	try {
		const origin = new URL(homeserver);
		if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash) return;
	} catch { return; }

	const readAuthorization = options.readAuthorization.bind(options);
	const launch = { executable: child.python, args: ["-B", child.participant, "--asr", child.asr, "--voice", child.voice, "--url", sfuUrl],
		env: { OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" } };
	const owner = options.bindVoice(pi, { enabled: true, persona: "You are Gravitas, Jim’s thinking partner.", modelPin });
	const lifetime = new AbortController();
	let authorizedContext: ExtensionContext | undefined;
	let startup: Promise<Prepared> | undefined;
	let prepared: Prepared;
	let startingSdk = false;
	let leaseUnsettled = false;
	const eligible = (ctx: ExtensionContext): boolean => {
		try {
			return !lifetime.signal.aborted && ctx.cwd === workspace && ctx.isProjectTrusted() && matchesVoiceModelPin(ctx.model, modelPin);
		} catch { return false; }
	};
	const rings = registerMatrixVoice(pi, {
		enabled: true,
		owner,
		async prepareSession(ctx, sessionSignal) {
			authorizedContext = eligible(ctx) ? ctx : undefined;
			if (!authorizedContext || sessionSignal.aborted) return false;
			const signal = AbortSignal.any([lifetime.signal, sessionSignal]);
			startup ??= (async () => {
				startingSdk = true;
				if (!await hasPrivateVoiceLeaseSocket(leaseSocket) || signal.aborted || authorizedContext !== ctx || !eligible(ctx)) return;
				const accessToken = await readAuthorization(signal);
				if (!accessToken || signal.aborted || authorizedContext !== ctx || !eligible(ctx)) return;
				prepared = await prepareOwnedLocalMatrixVoice({
					enabled: true, signal, owner, launch,
					device: { homeserver, deviceId: voiceDeviceId, accessToken },
					policy: { roomId, operatorMxid, botMxid, trustedSenders: [operatorMxid], trustedLocalSfu: pin },
					broker: { async issueTrustedLocalGrant(binding, signal) {
						const context = authorizedContext;
						if (!context || !eligible(context) || signal.aborted || leaseUnsettled || !owner.isIdle()) return;
						leaseUnsettled = true;
						const target = await getUnixTrustedLocalTarget(leaseSocket, binding, signal).finally(() => { leaseUnsettled = false; });
						if (!target || !eligible(context) || authorizedContext !== context || signal.aborted || !owner.isIdle() ||
							target.leadMemberId !== leadMemberId || target.leadMediaPeer !== leadMediaPeer ||
							!matchesTrustedLocalSfu(target.sfuUrl, { ...pin, sfuRoom: target.sfuRoom })) return;
						const local = createUnixTrustedLocalBroker(leaseSocket, target);
						// An exception while consuming or leaving leaves ownership uncertain.
						leaseUnsettled = true;
						const grant = await local.issueTrustedLocalGrant(binding, signal);
						if (!grant) { leaseUnsettled = false; return; }
						let leaving: Promise<void> | undefined;
						return { ...grant, target, leave(leadLeft) {
							leaving ??= Promise.resolve().then(() => grant.leave()).then(() => {
								if (leadLeft === true) leaseUnsettled = false;
							});
							return leaving;
						} };
					} },
				});
				return prepared;
			})().catch(() => undefined).finally(() => { startingSdk = false; });
			return Boolean(await startup) && !signal.aborted && authorizedContext === ctx && eligible(ctx);
		},
		getSession: (cwd) => cwd === workspace && !lifetime.signal.aborted ? prepared?.bootstrap.getSession(cwd) : undefined,
	});
	const disarm = () => {
		if (lifetime.signal.aborted) return;
		lifetime.abort();
		authorizedContext = undefined;
		rings.disarm();
		owner.close();
	};
	const safeToClose = () => lifetime.signal.aborted && !startingSdk && !leaseUnsettled && owner.isIdle() &&
		!hasMatrixVoiceDeviceReservation(botMxid, voiceDeviceId);
	return {
		disarm,
		status() {
			return { ready: !leaseUnsettled && owner.isIdle() && !!authorizedContext && eligible(authorizedContext) && rings.isReady(),
				disarmed: lifetime.signal.aborted, safeToClose: safeToClose() };
		},
		/** Invoke only after Q independently confirms the owned grant/SFU lease drained. */
		async closeAfterBrokerDrain() {
			disarm();
			if (!safeToClose()) return false;
			prepared?.close();
			return true;
		},
	};
}
