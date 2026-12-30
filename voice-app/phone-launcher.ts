import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { normalizeVoiceModelPin, type VoiceModelPin } from "../lib/voice.ts";
import type { AuthenticatedSpeechPin } from "./matrix.ts";
import type { LiveProvider } from "./matrix-live.ts";
import { installMatrixVoiceOwner } from "./matrix-owner.ts";

interface ProviderBinding {
	participant: { node: string; script: string };
	liveProvider: LiveProvider;
}

export interface PhoneOwnerOptions extends ProviderBinding {
	workspace: string;
	sessionId: string;
	model: VoiceModelPin;
	homeserver: string;
	roomId: string;
	operatorMxid: string;
	operatorDeviceId: string;
	botMxid: string;
	voiceDeviceId: string;
	sfuUrl: string;
	leaseSocket: string;
	authenticatedSpeech: AuthenticatedSpeechPin;
	admission: { signal: AbortSignal; current(): boolean };
	readAuthorization(signal: AbortSignal): Promise<string | undefined>;
	brokerDrained(): Promise<boolean>;
	/** Expected SHA-256 digests of the pinned provider artifacts (node + script). */
	providerDigests: { node: string; script: string };
}

const absolutePinned = (p: string) =>
	isAbsolute(p) && normalize(p) === p && !p.includes("\0");

function requireDigest(file: string, expected: string) {
	const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
	if (actual !== expected)
		throw new Error(`Provider artifact digest mismatch: ${file}`);
}

/**
 * Private, provider-only TS owner launcher.
 * Explicitly picks the live provider transport: no pipeline, no piRequests,
 * no action tools and no --pi request route. Every gate is an injected pin and
 * is validated before the shared owner is registered; anything missing or
 * mismatched fails closed. Nothing is read from config, custody or the model.
 */
export function installPhoneVoiceOwner(
	pi: ExtensionAPI,
	options: PhoneOwnerOptions,
) {
	const {
		workspace,
		sessionId,
		model,
		homeserver,
		roomId,
		operatorMxid,
		operatorDeviceId,
		botMxid,
		voiceDeviceId,
		sfuUrl,
		leaseSocket,
		authenticatedSpeech,
		admission,
		participant,
		liveProvider,
		providerDigests,
		readAuthorization,
		brokerDrained,
	} = options;
	const pin = normalizeVoiceModelPin(model);
	if (!pin || workspace !== workspace.trim() || !sessionId.trim())
		throw new Error("Missing owner pins");
	if (
		!authenticatedSpeech ||
		authenticatedSpeech.policy !== "matrix-jim-v1" ||
		authenticatedSpeech.sessionId !== sessionId ||
		authenticatedSpeech.roomId !== roomId ||
		authenticatedSpeech.operatorMxid !== operatorMxid
	)
		throw new Error("Mismatched speech authority");
	if (typeof operatorDeviceId !== "string" || !operatorDeviceId.trim())
		throw new Error("Missing pinned caller device");
	if (
		!admission ||
		typeof admission.current !== "function" ||
		!admission.signal
	)
		throw new Error("Missing admission gate");
	for (const [key, path] of [
		["participant.node", participant.node],
		["participant.script", participant.script],
		["liveProvider.node", liveProvider.node],
		["liveProvider.script", liveProvider.script],
	] as const) {
		if (!absolutePinned(path)) throw new Error(`Invalid pinned ${key}`);
	}
	if (
		!participant.script.endsWith(".ts") ||
		!liveProvider.script.endsWith(".ts")
	)
		throw new Error("Provider requires TS artifacts");
	let server: URL | undefined;
	try {
		server = new URL(homeserver);
	} catch {
		/* fallthrough to protocol check */
	}
	if (!server || server.protocol !== "https:" || !/^wss:\/\//i.test(sfuUrl))
		throw new Error("Invalid voice protocol");
	requireDigest(liveProvider.node, providerDigests.node);
	requireDigest(liveProvider.script, providerDigests.script);
	return installMatrixVoiceOwner(pi, {
		workspace,
		sessionId,
		model: pin,
		homeserver,
		roomId,
		operatorMxid,
		operatorDeviceId,
		botMxid,
		voiceDeviceId,
		sfuUrl,
		leaseSocket,
		authenticatedSpeech,
		admission,
		participant,
		liveProvider,
		readAuthorization,
		brokerDrained,
	});
}
