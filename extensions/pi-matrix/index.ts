/** Matrix extension — lifecycle, channel registration, prompt hint, and /matrix command. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { notifyChannel, registerChannel, unregisterChannel } from "../../lib/message-transport.js";
import { MatrixBridgeClient } from "./client.js";
import { loadMatrixConfig, matrixOutboxFor } from "./config.js";
import { MatrixJsSdkAdapter } from "./js-sdk-adapter.js";
import {
	classifyMatrixConfigError,
	type MatrixConnectionState,
	matrixDiagnosticSummary,
	matrixStatusText,
	sanitizeMatrixError,
} from "./status.js";
import { FileSyncStateStore } from "./sync-state.js";
import { MatrixTransport } from "./transport.js";
import type { MatrixConfig } from "./types.js";
import { type MatrixVoiceBootstrap, registerMatrixVoice } from "./voice-runtime.js";

const emitMessage = (ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error") =>
	ctx.hasUI ? ctx.ui.notify(msg, level) : console.log(msg);

/** @public Opt-in launcher API; keeps the call SDK off the ordinary text path. */
export async function loadMatrixVoice() {
	const [{ registerGravitasVoicePilot }, { watchVerifiedRtcRemoteKey }] = await Promise.all([
		import("./voice-gravitas-pilot.js"), import("./voice-keys.js"),
	]);
	return { registerGravitasVoicePilot, watchVerifiedRtcRemoteKey };
}

/** Compose with an independently authenticated voice device; the default extension is text-only. */
export function installMatrixExtension(pi: ExtensionAPI, voice?: MatrixVoiceBootstrap, echo?: (ctx: ExtensionContext, config: MatrixConfig) => import("./private-echo.js").EchoOptions | undefined): void {
	createMatrixInstaller(voice, echo)(pi);
}

/** Only the trusted call host retains this installer across a same-workspace session replacement. */
export function createMatrixInstaller(voice?: MatrixVoiceBootstrap, echo?: Parameters<typeof installMatrixExtension>[2],
	keep?: (ctx: ExtensionContext) => boolean) {
	let expiry: ReturnType<typeof setTimeout> | undefined;
	let closing: Promise<void> | undefined;

	let config: MatrixConfig | null = null;
	let client: MatrixBridgeClient | null = null;
	let transport: MatrixTransport | null = null;
	let ctx: ExtensionContext | null = null;
	let lastError: string | null = null;
	let state: MatrixConnectionState = "not_configured";
	let label = "matrix";
	let generation = 0;

	const effectiveState = (): MatrixConnectionState =>
		client && state !== "connecting" && state !== "error" ? (client.isConnected() ? "connected" : "disconnected") : state;

	const diagnosticInput = () => ({ config, state: effectiveState(), unreadCount: transport?.pendingCount("") ?? 0, lastError });
	const updateStatus = () => { ctx?.ui.setStatus("pi-matrix", matrixStatusText(diagnosticInput())); };
	const stopSafely = (target: MatrixBridgeClient | null) => target ? target.stop().catch(() => {}) : Promise.resolve();

	async function start(c: ExtensionContext) {
		if (closing) await closing;
		if (expiry) {
			clearTimeout(expiry);
			expiry = undefined;
			if (keep?.(c) && client && transport && config && c.isProjectTrusted()) {
				try {
					const next = loadMatrixConfig(join(c.cwd, ".pi", "settings.json"));
					if (next) next.outbox = matrixOutboxFor(next);
					if (isDeepStrictEqual(config, next)) {
						ctx = c;
						registerChannel(label, transport);
						if (transport.pendingCount("")) notifyChannel();
						return updateStatus();
					}
				} catch { /* Reopen through the normal configuration checks. */ }
			}
		}
		const gen = ++generation;
		const [prevClient, prevTransport, prevLabel] = [client, transport, label];
		client = transport = null;
		if (prevTransport) unregisterChannel(prevLabel);
		await stopSafely(prevClient);
		if (gen !== generation) return;

		ctx = c; config = null; lastError = null; state = "not_configured";
		let loaded: MatrixConfig | null;
		try {
			loaded = loadMatrixConfig(join(c.cwd, ".pi", "settings.json"));
			if (loaded) loaded.outbox = c.isProjectTrusted?.() ? matrixOutboxFor(loaded) : undefined;
			config = loaded;
			label = loaded?.channelLabel ?? "matrix";
		} catch (err) {
			lastError = sanitizeMatrixError(err instanceof Error ? err.message : String(err));
			state = classifyMatrixConfigError(lastError ?? "");
			emitMessage(c, `matrix: ${lastError}`, "warning");
			return updateStatus();
		}
		if (!loaded) return updateStatus();
		if (loaded.allowAnySender) {
			emitMessage(c, "matrix: allowAnySender is enabled; accepting messages from any Matrix sender (dev/test override)", "warning");
		}

		const activeLabel = label;
		state = "connecting";
		updateStatus();

		let activeTransport: MatrixTransport | null = null;
		const activeClient = new MatrixBridgeClient(
			loaded,
			new MatrixJsSdkAdapter(
				new FileSyncStateStore({
					storagePath: loaded.storagePath,
					binding: [loaded.homeserver, loaded.userId, loaded.roomId ?? "", loaded.sharedRoomId ?? ""],
				}),
				{ canPersistCursor: () => (activeTransport?.pendingCount("") ?? 0) === 0,
					echo: !voice && echo && c.isProjectTrusted?.() ? echo(c, loaded) : undefined },
			),
		);
		activeTransport = new MatrixTransport(
			activeClient, activeLabel, loaded.ingress,
			(msg) => { if (gen === generation && ctx) emitMessage(ctx, msg, "warning"); },
			() => {
				if (gen !== generation) return;
				updateStatus();
				if (activeTransport?.pendingCount("")) notifyChannel();
			},
		);
		client = activeClient;
		transport = activeTransport;
		registerChannel(activeLabel, activeTransport);

		try {
			await activeClient.start(
				(msg) => { if (gen === generation) { activeTransport?.pushInbound(msg); notifyChannel(); updateStatus(); } },
				(msg, level) => { if (gen === generation && ctx) emitMessage(ctx, `matrix: ${sanitizeMatrixError(msg) ?? msg}`, level); },
				(connected) => { if (gen === generation) { state = connected ? "connected" : "disconnected"; updateStatus(); } },
			);
			if (gen !== generation) return void await stopSafely(activeClient);
			state = activeClient.isConnected() ? "connected" : "disconnected";
		} catch (err) {
			if (gen !== generation) return void await stopSafely(activeClient);
			lastError = sanitizeMatrixError(err instanceof Error ? err.message : String(err));
			state = "error";
			emitMessage(c, `matrix: failed to connect — ${lastError}`, "error");
			unregisterChannel(activeLabel);
			await stopSafely(activeClient);
			if (gen !== generation) return;
			client = transport = null;
		}
		updateStatus();
	}

	async function stop() {
		expiry = undefined;
		generation++;
		const [prevClient, prevLabel] = [client, label];
		client = transport = config = ctx = null;
		state = "not_configured";
		unregisterChannel(prevLabel);
		if (prevClient) await prevClient.stop();
	}

	return function register(pi: ExtensionAPI) {
		if (voice) registerMatrixVoice(pi, voice);
		pi.on("session_start", (_event, c) => start(c));
		pi.on("session_shutdown", async event => {
			if (keep && ctx && keep(ctx) && transport && state === "connected" &&
				["new", "resume", "fork"].includes(event.reason)) {
				ctx = null;
				unregisterChannel(label);
				// A failed replacement must not leave an orphan client.
				expiry = setTimeout(() => { closing = stop(); void closing.catch(() => {}); }, 15000);
				return;
			}
			await stop();
		});

		pi.on("before_agent_start", async (event) => {
			if (!config || !client) return;
			const hint =
				`You have a messaging channel to the human via "${label}". When new messages arrive, ` +
				`you'll be notified with a count. Call message_read to fetch them. Matrix attachments may include ` +
				`local file paths; use read on image/PDF/file paths when needed, never execute attachments. ` +
				`Reply via message_send. Keep replies concise — the human reads on a phone.`;
			event.systemPromptOptions.sections["message-channel"] = hint + (config.outbox
				? ` To send a Matrix attachment, stage the intended file in ${config.outbox.directory} and pass its filename as attachment to message_send.`
				: "");
		});

		pi.registerCommand("matrix", {
			description: "Show Matrix diagnostic summary and recovery action",
			handler: async (_args, c) => {
				const input = diagnosticInput();
				const summary = matrixDiagnosticSummary(input);
				const outbox = config?.outbox;
				emitMessage(
					c,
					outbox ? `${summary}\nOutbound attachment directory: ${outbox.directory}` : summary,
					input.state === "connected" ? "info" : "warning",
				);
			},
		});
	};
}

export default function (pi: ExtensionAPI): void { installMatrixExtension(pi); }
