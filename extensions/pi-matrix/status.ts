/** Matrix status text, diagnostic summary, and secret/ANSI error sanitisation. */

import type { MatrixConfig } from "./types.js";

export type MatrixConnectionState =
	| "not_configured"
	| "token_unavailable"
	| "connecting"
	| "connected"
	| "disconnected"
	| "error";

interface MatrixDiagnosticInput {
	config: MatrixConfig | null;
	state: MatrixConnectionState;
	unreadCount: number;
	lastError?: string | null;
}

const SECRET_PATTERNS = [
	/syt_[A-Za-z0-9._=-]+/g,
	/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi,
	/(access[_ -]?token["':=\s]+)[^\s,"']+/gi,
];

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const OSC_RE = new RegExp(`${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`, "g");
const CSI_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const CTRL_RE = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`, "g");

const CONNECTION_LABELS: Record<MatrixConnectionState, string> = {
	not_configured: "not configured",
	token_unavailable: "token unavailable",
	connecting: "connecting",
	connected: "connected",
	disconnected: "disconnected",
	error: "connection failed",
};

const STATUS_LABELS: Record<MatrixConnectionState, string> = {
	not_configured: "not configured",
	token_unavailable: "token unavailable",
	connecting: "connecting",
	connected: "connected",
	disconnected: "disconnected",
	error: "error",
};

const RECOVERY_HINTS: Record<Exclude<MatrixConnectionState, "connected">, string> = {
	not_configured: "add a pi-matrix block to .pi/settings.json, set the token env var, then run /reload",
	token_unavailable: "set the configured Matrix token environment variable, then run /reload",
	connecting: "wait for sync; if it stalls, verify homeserver, network, and credentials, then run /reload",
	disconnected: "run /reload to restart the Matrix client; if it repeats, verify homeserver and credentials",
	error: "fix the reported Matrix error, then run /reload to reconnect",
};

/** Remove secrets and terminal control sequences before displaying an SDK error. */
export function sanitizeMatrixError(message: string | null | undefined): string | null {
	if (!message) return null;
	let out = message;
	for (const re of SECRET_PATTERNS) {
		out = out.replace(re, (_m: string, prefix?: string) => `${prefix ?? ""}[redacted]`);
	}
	out = out.replace(OSC_RE, "").replace(CSI_RE, "").replace(CTRL_RE, " ").trim();
	return out.length <= 500 ? out : `${out.slice(0, 499)}…`;
}

export const classifyMatrixConfigError = (message: string): MatrixConnectionState =>
	/env var "[^"]+" is not set/.test(message) ? "token_unavailable" : "error";

export function matrixStatusText(input: MatrixDiagnosticInput): string {
	const showUnread = input.state === "connected" || input.state === "disconnected";
	const unread = showUnread && input.unreadCount > 0 ? ` msg:${input.unreadCount}` : "";
	return `pi-matrix: ${STATUS_LABELS[input.state]}${unread}`;
}

export function matrixDiagnosticSummary(input: MatrixDiagnosticInput): string {
	const { config, state, unreadCount } = input;
	const room = config?.roomId && config.sharedRoomId
		? `${config.roomId} (shared: ${config.sharedRoomId})`
		: config?.roomId ?? config?.sharedRoomId ?? "DM/latest inbound room";
	const policy = !config
		? "unavailable until config loads"
		: config.allowAnySender
			? "any sender (explicit dev/test override)"
			: config.trustedSenders.length > 0
				? `${config.trustedSenders.length} trusted sender(s)`
				: "deny all senders";
	const recovery = state === "connected"
		? unreadCount > 0 ? "call message_read to fetch unread messages" : "no action needed"
		: RECOVERY_HINTS[state];
	return [
		"Matrix diagnostic summary",
		`- configured: ${config || state !== "not_configured" ? "yes" : "no"}`,
		`- connection: ${CONNECTION_LABELS[state]}`,
		`- room: ${room}`,
		`- sender policy: ${policy}`,
		`- unread: ${unreadCount}`,
		`- last error: ${sanitizeMatrixError(input.lastError) ?? "none"}`,
		`- recovery: ${recovery}`,
	].join("\n");
}
