import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import {
	PANOPTICON_PARENT_ID_ENV,
	PANOPTICON_SPAWN_NAME_ENV,
} from "../../lib/agent-registry.js";
import {
	getChannels,
	notifyChannel,
	registerChannel,
	unregisterChannel,
} from "../../lib/message-transport.js";
import { readPiSettingsKey } from "../../lib/pi-settings.js";
import { AgentMailInbox, parseConfig } from "./inbox.js";

const CHANNEL = "agentmail";
const POLL_MS = 60_000;

export default function agentMailExtension(pi: ExtensionAPI): void {
	const stops: (() => void)[] = [];
	const statuses = new Map<
		string,
		{ status: string; inbox?: AgentMailInbox }
	>();
	function stop() {
		for (const cleanup of stops.splice(0)) cleanup();
		statuses.clear();
	}
	pi.on("session_start", (_event, ctx) => {
		stop();
		if (
			ctx.mode !== "tui" ||
			process.env[PANOPTICON_PARENT_ID_ENV] ||
			process.env[PANOPTICON_SPAWN_NAME_ENV]
		)
			return;
		const config = readPiSettingsKey(
			CHANNEL,
			join(ctx.cwd, ".pi", "settings.json"),
		);
		if (config === undefined) return;
		const entries = Array.isArray(config) ? config : [config];
		const routes = new Map<
			string,
			NonNullable<ReturnType<typeof parseConfig>>
		>();
		function warn(reason: string) {
			statuses.set(CHANNEL, { status: reason });
			ctx.ui.notify(`AgentMail: ${reason}`, "warning");
		}
		if (entries.length < 1 || entries.length > 2)
			return warn(
				"AgentMail requires one or two correspondent settings blocks",
			);
		for (const entry of entries) {
			const parsed = parseConfig(entry);
			const primary = routes.get(CHANNEL);
			if (
				!parsed ||
				(primary &&
					(parsed.allowedSender === primary.allowedSender ||
						parsed.inboxId !== primary.inboxId))
			)
				return warn("Invalid project agentmail settings");
			const name = primary ? `${CHANNEL}/${parsed.allowedSender}` : CHANNEL;
			routes.set(name, parsed);
		}
		const key = process.env.AGENTMAIL_API_KEY;
		if (!key) return warn("AGENTMAIL_API_KEY was not injected");
		for (const name of routes.keys()) {
			if (getChannels().has(name)) return warn("Channel already registered");
		}
		for (const [name, parsed] of routes) {
			const abort = new AbortController();
			const inbox = new AgentMailInbox(parsed, key, abort.signal);
			const state = { status: "Checking inbox", inbox };
			statuses.set(name, state);
			let timer: ReturnType<typeof setTimeout> | undefined;
			async function poll() {
				const next = await inbox.poll();
				if (abort.signal.aborted) return;
				state.status = next;
				ctx.ui.setStatus(
					`pi-${name}`,
					`${name === CHANNEL ? "AgentMail" : name}: ${next}`,
				);
				timer = setTimeout(() => void poll(), POLL_MS);
				timer.unref();
				if (inbox.pendingCount()) notifyChannel();
			}
			registerChannel(name, inbox);
			stops.push(() => {
				abort.abort();
				clearTimeout(timer);
				if (getChannels().get(name) === inbox) unregisterChannel(name);
				ctx.ui.setStatus(`pi-${name}`, undefined);
			});
			void poll();
		}
	});
	pi.on("session_shutdown", stop);
	pi.registerCommand("agentmail", {
		description: "Show AgentMail inbox status (read-only)",
		handler: async (_args, ctx) => {
			ctx.ui.notify(
				[...statuses]
					.map(
						([name, { status, inbox }]) =>
							`${name === CHANNEL ? "AgentMail" : name}: ${status}${inbox ? `; ${inbox.pendingCount()} waiting for message_read` : ""}`,
					)
					.join("\n") || "AgentMail: Not configured for this session",
				"info",
			);
		},
	});
}
