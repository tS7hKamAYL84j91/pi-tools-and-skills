import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { normalize } from "node:path";
import { assertPrivateFileForRead } from "../../../lib/private-local-mode.ts";
import { hasFields, isFederationAddress, isFederationReference, isFederationText } from "./protocol.ts";
import type { FederationSendResult, FederationTransport } from "./transport.ts";

export const SSH_TRIGGER = "/bin/false";

export interface SshFederationRoute {
	readonly to: string;
	readonly host: string;
	readonly user: string;
	readonly port?: number;
	readonly identityFile: string;
	readonly knownHostsFile: string;
}

export const sshTransport: FederationTransport = {
	name: "ssh",
	bind(settings) {
		const route = parseSshFederationRoute(settings);
		return {
			to: route.to,
			credentialId: route.identityFile,
			send: (text, reference) => sendFederatedMessage(route, text, reference),
		};
	},
};

function isSshFilePath(path: unknown): path is string {
	return typeof path === "string" && /^\/[a-zA-Z0-9/._-]+$/.test(path) && path === normalize(path);
}

export function parseSshFederationRoute(value: unknown): SshFederationRoute {
	const keys = ["to", "host", "user", "identityFile", "knownHostsFile"];
	if (!hasFields(value, keys) && !hasFields(value, [...keys, "port"])) throw new Error("invalid outbound federation route");
	const { to, host, user, port = 22, identityFile, knownHostsFile } = value;
	if (!isFederationAddress(to) || typeof host !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host) ||
		typeof user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(user) ||
		typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
		!isSshFilePath(identityFile) || !isSshFilePath(knownHostsFile)) throw new Error("invalid outbound federation route");
	return { to, host, user, port, identityFile, knownHostsFile };
}

function sshArgs(route: SshFederationRoute) {
	const { host, user, port, identityFile, knownHostsFile } = parseSshFederationRoute(route);
	assertPrivateFileForRead(identityFile);
	assertPrivateFileForRead(knownHostsFile);
	return [
		"-F", "/dev/null", "-T", "-a", "-x", "-e", "none",
		"-oBatchMode=yes", "-oPreferredAuthentications=publickey", "-oIdentitiesOnly=yes", "-oIdentityAgent=none",
		"-oCertificateFile=none", "-oStrictHostKeyChecking=yes", "-oGlobalKnownHostsFile=/dev/null",
		`-oUserKnownHostsFile=${knownHostsFile}`, "-oUpdateHostKeys=no", "-oClearAllForwardings=yes",
		"-oPermitLocalCommand=no", "-oConnectTimeout=5",
		"-i", identityFile, "-p", String(port), "-l", user, "--", host, SSH_TRIGGER,
	];
}

export async function sendFederatedMessage(
	route: SshFederationRoute,
	text: string,
	reference = `${Date.now()}-${randomUUID()}.json`,
): Promise<FederationSendResult> {
	let args: string[];
	try {
		if (!isFederationText(text) || !isFederationReference(reference)) return { status: "rejected", reference };
		args = sshArgs(route);
	} catch {
		return { status: "rejected", reference };
	}
	const frame = JSON.stringify({ version: 1, to: route.to, reference, text });
	return new Promise((resolve) => {
		const child = execFile("/usr/bin/ssh", args, {
			env: { LANG: "C" }, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1024,
		}, (error, stdout) => {
			if (!error) {
				try {
					const ack: unknown = JSON.parse(stdout);
					if (hasFields(ack, ["version", "reference"]) && ack.version === 1 && ack.reference === reference) {
						resolve({ status: "accepted", reference });
						return;
					}
				} catch {
					// No valid receipt; remote acceptance is unknown.
				}
			}
			resolve({ status: "unknown", reference });
		});
		child.stdin?.on("error", () => { /* execFile reports the outcome. */ });
		child.stdin?.end(frame);
	});
}
