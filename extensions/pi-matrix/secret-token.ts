/** Resolve a dedicated Matrix access token via `coas-secrets get <ref>`. */

import { execFileSync } from "node:child_process";

const SECRET_REF_RE = /^matrix-token(?:-[A-Za-z0-9][A-Za-z0-9._-]{0,113})?$/;
const ACCESS_TOKEN_RE = /^[\x21-\x7e]{8,1024}$/;

export const SECRETS_BIN_ENV = "COAS_SECRETS_BIN";
export const SECRETS_WRAPPER_ENV = "COAS_SECRETS_WRAPPER";

type SecretRunner = (bin: string, args: string[]) => string;

const defaultRunner: SecretRunner = (bin, args) =>
	execFileSync(bin, args, {
		encoding: "utf8",
		timeout: 15_000,
		maxBuffer: 64 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});

/** Resolve and validate a dedicated access token; never fall back to an inherited token. */
export function resolveSecretToken(
	reference: string,
	options: { env?: NodeJS.ProcessEnv; run?: SecretRunner } = {},
): string {
	if (typeof reference !== "string" || !SECRET_REF_RE.test(reference)) {
		throw new Error(
			"matrix.tokenSecret must be a Matrix token secret key name (matrix-token or matrix-token-<lead>)",
		);
	}
	const env = options.env ?? process.env;
	const bin = env[SECRETS_BIN_ENV]?.trim() || env[SECRETS_WRAPPER_ENV]?.trim() || "coas-secrets";
	let stdout: string;
	try {
		stdout = (options.run ?? defaultRunner)(bin, ["get", reference]);
	} catch {
		// Never interpolate upstream stderr or captured secret output.
		throw new Error(
			`matrix: could not read secret "${reference}" through the configured wrapper; refusing to fall back to an inherited token`,
		);
	}
	const token = stdout.replace(/\r?\n$/, "").trim();
	if (!ACCESS_TOKEN_RE.test(token)) {
		throw new Error(
			`matrix: secret "${reference}" did not contain a usable access token; refusing to fall back to an inherited token`,
		);
	}
	return token;
}
