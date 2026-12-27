import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAbsolute, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SyncState } from "matrix-js-sdk";
import { createVoiceManager, matchesVoiceModelPin, normalizeVoiceModelPin, type VoiceModelPin } from "../lib/voice.ts";
import { checkBundle } from "../lib/voice-local.ts";
import { createUnixTrustedLocalBroker, getUnixTrustedLocalTarget, hasPrivateVoiceLeaseSocket } from "../extensions/pi-matrix/voice-lease-client.ts";
import { prepareOwnedLocalMatrixVoice } from "../extensions/pi-matrix/voice-owned-sdk.ts";
import { msc4195MediaPeer, type TrustedLocalRingBroker } from "../extensions/pi-matrix/voice-ring.ts";
import { reserveVoiceDevice } from "../extensions/pi-matrix/voice-runtime.ts";
import { matchesTrustedLocalSfu } from "../extensions/pi-matrix/voice-stdio.ts";
import { stageMatrixVoice, type AuthenticatedSpeechPin, type MatrixTransport } from "./matrix.ts";

type OwnerOptions = MatrixTransport & {
	workspace: string; sessionId: string; model?: VoiceModelPin;
	homeserver: string; roomId: string; operatorMxid: string;
	/** Optional additional pin. The issuer receipt must always match the exact live membership device. */
	operatorDeviceId?: string;
	authenticatedSpeech?: AuthenticatedSpeechPin;
	botMxid: string; voiceDeviceId: string; sfuUrl: string; leaseSocket: string;
	/** Private owner capabilities, never populated from settings, messages or model input. */
	admission: { signal: AbortSignal; current(): boolean };
	readAuthorization(signal: AbortSignal): Promise<string | undefined>;
	brokerDrained(): Promise<boolean>;
	/** Opt-in live-TS lease renewal: verify renew frames on the same socket and extend the media deadline. */
	renewableLease?: boolean;
}

/** Explicit private wrapper entry. Registration alone never contacts the broker, server or credential owner. */
export function installMatrixVoiceOwner(pi: ExtensionAPI, options: OwnerOptions) {
	const { workspace, sessionId, homeserver, roomId, operatorMxid, operatorDeviceId, botMxid, voiceDeviceId,
		sfuUrl, leaseSocket, admission, readAuthorization, brokerDrained } = options;
	const speech = options.authenticatedSpeech && Object.freeze({ ...options.authenticatedSpeech });
	if (speech && (speech.policy !== "matrix-jim-v1" || speech.sessionId !== sessionId ||
		speech.roomId !== roomId || speech.operatorMxid !== operatorMxid)) throw new Error("Mismatched speech authority");
	const { liveProvider, pipeline, participant } = options;
	// Opt-in renewal is live-TS only and must be pinned to an authenticated live transport at install.
	const renewableLease = options.renewableLease === true;
	if (renewableLease && (!liveProvider || !options.model)) throw new Error("Renewal requires pinned live transport");
	const launch = "node" in participant
		? { executable: participant.node, args: [participant.script] }
		: { executable: participant.python, args: ["-IB", participant.script] };
	if (liveProvider && !speech) throw new Error("Live media requires authenticated speech");
	const model = options.model === undefined ? undefined : normalizeVoiceModelPin(options.model);
	const leadMemberId = `${botMxid}:${voiceDeviceId}`;
	const leadMediaPeer = msc4195MediaPeer(botMxid, leadMemberId);
	const trustedLocalSfu = { sfuUrl, peerIdentity: "msc4195" as const };
	const server = new URL(homeserver);
	if ((options.model !== undefined && !model) || server.protocol !== "https:" || server.username || server.password || server.search || server.hash ||
		!leadMediaPeer || !matchesTrustedLocalSfu(sfuUrl, trustedLocalSfu) || !/^![^\s]+$/.test(roomId) ||
		![botMxid, operatorMxid].every(m => /^@[^:\s]+:[^\s]+$/.test(m)) || botMxid === operatorMxid ||
		![sessionId, voiceDeviceId].every(s => s?.trim()) || (operatorDeviceId !== undefined && !operatorDeviceId.trim()) ||
		![workspace, leaseSocket, launch.executable, participant.script,
			...(liveProvider ? [liveProvider.node, liveProvider.script] : [pipeline.python, pipeline.script, pipeline.bundle])]
			.every(p => isAbsolute(p) && normalize(p) === p && !p.includes("\0"))) throw new Error("Invalid owner pins");
	const manager = createVoiceManager();
	const owner = { isIdle: manager.isIdle, open: (launch: Parameters<typeof manager.open>[0]) => manager.open(launch, {
		current: () => true, reasoning: { close() {}, answer() { throw new Error("Lease only"); } },
	}) };
	const transport: MatrixTransport = options.liveProvider
		? { liveProvider: options.liveProvider, participant: options.participant }
		: { pipeline: options.pipeline, participant: options.participant };
	const stage = stageMatrixVoice(pi, { ...transport, sessionId, owner, pinModel: model !== undefined });
	const bundle = pipeline?.bundle;
	let lifetime: AbortController | undefined;
	let retired = false;
	let starting = false;
	let prepared: Awaited<ReturnType<typeof prepareOwnedLocalMatrixVoice>>;
	let release: (() => void) | undefined;
	const origin = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI && !process.env.PI_PANOPTICON_PARENT_ID &&
		ctx.cwd === workspace && ctx.sessionManager.getSessionId() === sessionId && ctx.isProjectTrusted() &&
		!!ctx.model && ctx.model.api !== "pi-virtual" && matchesVoiceModelPin(ctx.model, model);
	const stop = () => { lifetime?.abort(); stage.stop(); };
	const disarm = () => { retired = true; lifetime?.abort(); stage.disarm(); };
	const status = () => ({ ...stage.status(), starting, sdkOwned: !!prepared, authenticatedSpeech: !!speech,
		safeToClose: !starting && stage.status().safeToClose });
	async function unload() {
		stop();
		if (!status().safeToClose || (prepared && await brokerDrained() !== true)) return false;
		prepared?.close(); prepared = undefined;
		release?.(); release = undefined;
		return true;
	}
	admission.signal.addEventListener("abort", disarm, { once: true });
	pi.on("session_shutdown", disarm);
	pi.on("session_before_tree", disarm);
	if (model !== undefined) pi.on("model_select", disarm);
	async function start(ctx: ExtensionContext) {
		const attempt = new AbortController();
		const eligible = () => !retired && !attempt.signal.aborted && !admission.signal.aborted && admission.current() === true && origin(ctx);
		if (starting || prepared || release || !eligible() || !ctx.isIdle() || ctx.hasPendingMessages()) return false;
		starting = true;
		lifetime = attempt;
		const signal = AbortSignal.any([attempt.signal, admission.signal, AbortSignal.timeout(25000)]);
		const valid = () => !signal.aborted && eligible() && ctx.isIdle() && !ctx.hasPendingMessages();
		try {
			const confirmed = liveProvider
				? await ctx.ui.confirm("Arm live Matrix voice?", "Verified caller speech, including possible bystanders, goes to the external voice provider. Replies play aloud. No Pi tools or text are shared.", { signal })
				: speech
				? await ctx.ui.confirm("Arm authenticated Jim Matrix voice without per-turn review?",
					"While armed, verified calls from the pinned account in the private room submit speech as normal input to this Pi, including action requests. Not a sandbox: a verified microphone can capture bystanders or echo. Normal action-specific approvals still apply. Replies play aloud.", { signal })
				: await ctx.ui.confirm("Arm reviewed Matrix voice?", "Only the pinned private room and caller device. Review every transcript. Replies are spoken aloud. Normal Pi permissions apply.", { signal });
			if (!confirmed || !valid()) return false;
			if (!liveProvider) {
				if (!bundle) return false;
				checkBundle(bundle);
			}
			release = reserveVoiceDevice(owner, botMxid, voiceDeviceId);
			if (!release || !await hasPrivateVoiceLeaseSocket(leaseSocket) || !valid()) return false;
			const broker: TrustedLocalRingBroker = { async issueTrustedLocalGrant(binding, revoked) {
				stage.noteStage("target_requested");
				const target = await getUnixTrustedLocalTarget(leaseSocket, binding, revoked);
				if (!target) { stage.noteStage("target_absent"); return; }
				if (revoked.aborted || !eligible() || !ctx.isIdle() || ctx.hasPendingMessages() || !owner.isIdle() ||
					target.leadMemberId !== leadMemberId || target.leadMediaPeer !== leadMediaPeer || target.mediaPeer !== binding.mediaPeer ||
					!matchesTrustedLocalSfu(target.sfuUrl, { ...trustedLocalSfu, sfuRoom: target.sfuRoom })) {
					stage.noteStage("receipt_filtered");
					return;
				}
				const grant = await createUnixTrustedLocalBroker(leaseSocket, target, renewableLease).issueTrustedLocalGrant(binding, revoked);
				if (!grant) { stage.noteStage("lease_denied"); return; }
				return { ...grant, target };
			} };
			const accessToken = await readAuthorization(signal);
			if (!accessToken || !valid()) return false;
			prepared = await prepareOwnedLocalMatrixVoice({ enabled: true, signal, owner, broker,
				policy: { roomId, operatorMxid, operatorDeviceId, botMxid, trustedSenders: [operatorMxid], trustedLocalSfu },
				device: { homeserver, deviceId: voiceDeviceId, accessToken },
				launch,
			});
			const session = prepared?.bootstrap.getSession(workspace);
			if (!session) return false;
			while (valid() && (session.client.getSyncState() !== SyncState.Syncing || session.client.getSyncStateData()?.catchingUp !== false || !session.client.getRoom(roomId))) {
				await delay(100, undefined, { signal });
			}
			return valid() && stage.arm(ctx, session.client, { ...session.policy, enabled: true }, broker, admission, speech);
		} finally {
			starting = false;
			if (!stage.status().armed) {
				prepared?.close(); prepared = undefined;
				release?.(); release = undefined;
			}
		}
	}
	pi.registerCommand("matrix-voice", { description: "Pinned private voice: start, status, stop, unload", async handler(args, ctx) {
		try {
			const cmd = args.trim();
			if (cmd === "stop") stop();
			else if (cmd === "unload") { if (!await unload()) throw new Error(); }
			else if (cmd === "start") { if (!await start(ctx)) throw new Error(); }
			else if (cmd !== "status") throw new Error();
			ctx.ui.notify(JSON.stringify(status()));
		} catch { ctx.ui.notify("Voice unavailable or cleanup not verified. Check owner gates.", "warning"); }
	} });
	return { status, disarm, unload };
}
