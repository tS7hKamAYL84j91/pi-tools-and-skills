/**
 * Declared canonical-name resolution for COAS-managed agents.
 *
 * The office manifest renders `automationsProfile.panopticonName` into the
 * project `.pi/settings.json` at launch. That is trusted launch metadata —
 * unlike an LLM-chosen set_name — so it seeds the registry's canonical name
 * without depending on the model renaming itself.
 *
 * The declared name applies only to launcher-designated root agents (see
 * hasLauncherDesignation): spawned supporting agents carry
 * PI_PANOPTICON_SPAWN_NAME from the trusted spawner and must not claim the
 * project's lead label (a prefix is not authority), and an undesignated
 * process that merely shares the project directory never adopts the label
 * either — it registers as a plain agent.
 */

import { join } from "node:path";
import { readPiSettingsKey } from "../../../lib/pi-settings.js";
import { isValidAgentName } from "../../../lib/agent-registry.js";

/** Read the declared panopticon name from the project settings, if any. */
export function readDeclaredName(cwd: string): string | undefined {
	try {
		const profile = readPiSettingsKey(
			"automationsProfile",
			join(cwd, ".pi", "settings.json"),
		);
		if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
			return undefined;
		}
		const raw = (profile as Record<string, unknown>).panopticonName;
		if (typeof raw !== "string") return undefined;
		const name = raw.trim();
		return isValidAgentName(name) ? name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Launcher designation for root-agent processes — the CoAS launcher contract
 * (`gm-pi`, the office layout and `coas-restart-agent` export GM_AGENT_NAME,
 * falling back to ABBS_AGENT_NAME for the process they launch as a project's
 * root agent).
 *
 * A process that merely shares the project directory — an editor- or
 * fleet-hosted session in the same repo — reads the same rendered settings
 * without ever being designated. Only a designated process adopts the
 * project's declared panopticonName: an undesignated session never takes
 * the lead label (not for display, not for canonical or child-namespace
 * anchoring) and registers as a plain agent under its session or basename
 * name, so it can neither intercept routing to the lead's label nor flip
 * its durable ownership claim on each heartbeat (last writer wins per
 * label). Lead attribution then follows the launcher instead of /proc luck.
 *
 * Like the other launch-metadata env keys, designation is honest attribution,
 * not an isolation boundary: a same-UID process can always forge env keys.
 */
export function hasLauncherDesignation(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(env.GM_AGENT_NAME?.trim() || env.ABBS_AGENT_NAME?.trim());
}
