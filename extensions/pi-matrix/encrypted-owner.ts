/** Trusted Node owner only. No browser import, credential cache, login or enrollment fallback. */
import { execFileSync } from "node:child_process";
import { isAbsolute, normalize } from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolveSecretToken, SECRETS_BIN_ENV } from "./secret-token.ts";

export interface EncryptedLoginBinding {
	readonly wrapper: string;
	/** Explicit non-secret environment for the trusted wrapper; never inherit the Pi environment. */
	readonly wrapperEnv: NodeJS.ProcessEnv;
	readonly alias: string;
	readonly userId: string;
	readonly deviceId: string;
}

/** Write a single device's login to its already-owned private child stdin, then close the pipe. */
export async function sendEncryptedLogin(binding: EncryptedLoginBinding, stdin: Writable): Promise<void> {
	let key: Buffer | undefined, frame: Buffer | undefined;
	try {
		const { wrapper, alias, userId, deviceId } = binding;
		if (!isAbsolute(wrapper) || normalize(wrapper) !== wrapper || wrapper.trim() !== wrapper || wrapper.includes("\0") ||
			typeof userId !== "string" || !/^@[^\s:]+:[^\s]+$/.test(userId) || userId.length > 255 ||
			typeof deviceId !== "string" || !/^[!-~]{1,255}$/.test(deviceId) || typeof alias !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(alias) ||
			stdin === process.stdout || stdin === process.stderr || !stdin.writable) throw Error();
		const { COAS_SECRET_BACKEND, COAS_SECRETS_NAMESPACE, HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = binding.wrapperEnv;
		if (COAS_SECRET_BACKEND !== "keyring" || !COAS_SECRETS_NAMESPACE || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(COAS_SECRETS_NAMESPACE) ||
			!HOME || !isAbsolute(HOME) || !XDG_RUNTIME_DIR || !isAbsolute(XDG_RUNTIME_DIR) ||
			!DBUS_SESSION_BUS_ADDRESS || !/^unix:path=\/[^;\s]+$/.test(DBUS_SESSION_BUS_ADDRESS)) throw Error();
		const env = { PATH: "/usr/bin:/bin", COAS_SECRET_BACKEND, COAS_SECRETS_NAMESPACE, HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS };
		const run = (bin: string, args: string[]) => {
			const value = execFileSync(bin, args, { env, timeout: 15000, maxBuffer: 2048, stdio: ["ignore", "pipe", "ignore"] });
			try {
				const line = value.toString("utf8").replace(/\n$/, "");
				if (!/^[!-~]+$/.test(line)) throw Error();
				return line;
			} finally { value.fill(0); }
		};
		const encoded = run(wrapper, ["get", `matrix-storage-key-${alias}`]);
		key = Buffer.from(encoded, "base64");
		if (key.length !== 32 || key.toString("base64") !== encoded) throw Error();
		const accessToken = resolveSecretToken(`matrix-token-${alias}`, { env: { [SECRETS_BIN_ENV]: wrapper }, run });
		frame = Buffer.from(JSON.stringify({ userId, deviceId, accessToken, storageKey: [...key] }) + "\n");
		await pipeline(Readable.from([frame]), stdin, { signal: AbortSignal.timeout(5000) });
	} catch {
		if (stdin !== process.stdout && stdin !== process.stderr) stdin.destroy();
		throw Error("Encrypted Matrix login unavailable; refusing startup");
	} finally { key?.fill(0); frame?.fill(0); }
}
