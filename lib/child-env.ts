/**
 * Credential boundary for spawned child processes. AgentMail is also
 * lead-only; ordinary helpers don't inherit AGENTMAIL_API_KEY.
 *
 * Supporting agents do not inherit Matrix credentials, the sidebar token,
 * or their parent's reply capability. Filtering uses names, never values.
 *
 * Scope, stated exactly: this is not an OS boundary between same-UID
 * processes (a hostile child can still read /proc/<parent>/environ). The
 * claim is only that a helper is not handed these named credentials
 * by default. Callers may opt out (e.g. user-configured gate commands whose
 * environment must stay byte-for-byte unchanged), which is an explicit,
 * auditable choice — not the default.
 */

/** Credential/capability key names stripped from child environments by default. */
export const CHILD_CREDENTIAL_ENV_KEYS = [
	"MATRIX_ACCESS_TOKEN",
	"MATRIX_BOT_PASSWORD",
	"MATRIX_BOT_TOKEN",
	"MATRIX_RECOVERY_PASSPHRASE",
	"AGENTMAIL_API_KEY",
	"HUB_SIDEBAR_TOKEN",
	"PI_SUBAGENTS_PARENT_CHANNEL",
] as const;

/**
 * A fresh copy of `env` minus the named credential keys. Never mutates the
 * passed object (which may be the caller's own record or process.env).
 */
export function stripChildCredentials(
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const child: NodeJS.ProcessEnv = { ...env };
	for (const key of CHILD_CREDENTIAL_ENV_KEYS) delete child[key];
	return child;
}
