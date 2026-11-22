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
	let active: { inbox: AgentMailInbox; stop: () => void } | undefined;
	let status = "Not configured for this session";
	function stop() {
		active?.stop();
		active = undefined;
	}

	pi.on("session_start", (_event, ctx) => {
		stop();
		status = "Not configured for this session";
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
		const parsed = parseConfig(config);
		const key = process.env.AGENTMAIL_API_KEY;
		if (!parsed || !key || getChannels().has(CHANNEL)) {
			status = !parsed
				? "Invalid project agentmail settings"
				: !key
					? "AGENTMAIL_API_KEY was not injected"
					: "Channel already registered";
			ctx.ui.notify(`AgentMail: ${status}`, "warning");
			return;
		}
		const abort = new AbortController();
		const inbox = new AgentMailInbox(parsed, key, abort.signal);
		status = "Checking inbox";
		let timer: ReturnType<typeof setTimeout> | undefined;
		async function poll() {
			const next = await inbox.poll();
			if (abort.signal.aborted) return;
			status = next;
			ctx.ui.setStatus("pi-agentmail", `AgentMail: ${next}`);
			timer = setTimeout(() => void poll(), POLL_MS);
			timer.unref();
			if (inbox.pendingCount()) notifyChannel();
		}
		registerChannel(CHANNEL, inbox);
		active = {
			inbox,
			stop: () => {
				abort.abort();
				clearTimeout(timer);
				if (getChannels().get(CHANNEL) === inbox) unregisterChannel(CHANNEL);
			},
		};
		void poll();
	});
	pi.on("session_shutdown", stop);
	pi.registerCommand("agentmail", {
		description: "Show AgentMail inbox status (read-only)",
		handler: async (_args, ctx) => {
			ctx.ui.notify(
				`AgentMail: ${status}${active ? `; ${active.inbox.pendingCount()} waiting for message_read` : ""}`,
				"info",
			);
		},
	});
}
