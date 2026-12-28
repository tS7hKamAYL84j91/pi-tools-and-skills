/** Trusted wrapper entry, never selected by project settings or by the default extension. */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installMatrixExtension } from "./index.js";
import { bindConsult, type ConsultOwner } from "./live-consult.js";
import type { AuthorizeLive } from "./live-conversation.js";
import type { EchoOptions } from "./private-echo.js";

export interface EchoPins extends Pick<EchoOptions, "bot" | "operator" | "phone" | "roomId" | "sfuUrl" | "endpoint" | "trust"> {
	workspace: string;
	backend: string;
	deviceId: string;
	rtcRoot: string;
}

function native(root: string) {
	if (realpathSync(root) !== root) throw new Error("Expected canonical RTC path");
	const manifest = join(root, "package.json");
	const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
	if (digest(manifest) !== "e11c644749f9c82e654d1f0e915a58608fbeaad47e2475e09eedc26cd1e152af" ||
		digest(join(root, "package-lock.json")) !== "c4f0fa2b21c6b3300c462ab4864766f7e4a18aa02cc7c3b722a289e2afded4b7") {
		throw new Error("RTC lock mismatch");
	}
	const load = createRequire(manifest);
	for (const [name, version] of [["@livekit/rtc-node", "1.2.4"], ["@livekit/rtc-ffi-bindings", "0.18.0"]] as const) {
		const dir = join(root, "node_modules", name);
		if (!realpathSync(load.resolve(name)).startsWith(dir + sep) ||
			JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version !== version) throw new Error("RTC module mismatch");
	}
	const log = load(join(root, "node_modules/@livekit/rtc-node/dist/log.cjs")).log;
	log.level = "silent";
	if (log.level !== "silent") throw new Error("RTC logger unavailable");
	const sdk = load("@livekit/rtc-node");
	const dtlsConnected = load("@livekit/rtc-ffi-bindings").DtlsTransportState.DTLS_TRANSPORT_CONNECTED;
	if (dtlsConnected !== 2 || sdk.TrackKind.KIND_AUDIO !== 1 || sdk.TrackSource.SOURCE_MICROPHONE !== 2) throw new Error("RTC ABI mismatch");
	return { sdk, dtlsConnected };
}

export function installPrivateEcho(pi: ExtensionAPI, pins: EchoPins, status?: (stage: string) => void) {
	install(pi, pins, status);
}

export function installPrivateLive(pi: ExtensionAPI, pins: EchoPins, authorize: AuthorizeLive, status?: (stage: string) => void) {
	if (typeof authorize !== "function") return installMatrixExtension(pi);
	install(pi, pins, status, authorize);
}

export function installPrivateConsult(pi: ExtensionAPI, pins: EchoPins, authorize: AuthorizeLive,
	status: (stage: string) => void, origin: ConsultOwner) {
	if (!origin || typeof origin.current !== "function" || typeof authorize !== "function") return installMatrixExtension(pi);
	install(pi, pins, status, authorize, origin);
}

function install(pi: ExtensionAPI, pins: EchoPins, status?: (stage: string) => void, authorize?: AuthorizeLive, origin?: ConsultOwner) {
	const lifetime = new AbortController();
	const owner = Object.freeze({ ...pins });
	pi.on("session_shutdown", () => lifetime.abort());
	if (origin) {
		pi.on("session_tree", () => lifetime.abort());
		pi.on("model_select", () => lifetime.abort());
	}
	installMatrixExtension(pi, undefined, (ctx, config) => {
		try {
			if (lifetime.signal.aborted || ctx.cwd !== owner.workspace || ctx.mode !== "tui" || !ctx.hasUI ||
				owner.trust !== "private-synapse-account" || !config.privateBinding || config.privateBinding.backend !== owner.backend ||
				config.privateBinding.deviceId !== owner.deviceId || config.roomId !== owner.roomId || config.userId !== owner.bot ||
				config.trustedSenders.length !== 1 || config.trustedSenders[0] !== owner.operator ||
				owner.sfuUrl !== `wss://${new URL(config.homeserver).hostname}:8443`) return;
			const media = native(owner.rtcRoot);
			let live: EchoOptions["live"];
			if (authorize) {
				const load = createRequire(join(owner.rtcRoot, "package.json"));
				const dir = join(owner.rtcRoot, "node_modules/ws");
				if (!realpathSync(load.resolve("ws")).startsWith(dir + sep) || load("ws/package.json").version !== "8.23.2") return;
				const consult = origin && bindConsult(ctx, owner.workspace, origin, lifetime.signal);
				if (origin && !consult) return;
				live = { authorize, WebSocket: load("ws").WebSocket, status, consult };
			}
			return { ...owner, ...media, live, status(stage) {
				if (stage === "armed") ctx.ui.notify(live ? "Private conversation armed" : "Private audio echo armed", "info");
				status?.(stage);
			}, sessionId: ctx.sessionManager.getSessionId(),
				serverName: new URL(config.homeserver).hostname, signal: lifetime.signal };
		} catch {
			ctx.ui.notify("Echo unavailable: verify pinned native dependencies", "warning");
			return;
		}
	});
}
