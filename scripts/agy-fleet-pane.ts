import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readAgyPaneDescriptor } from "../lib/agy-pane-descriptor.ts";
import {
	agyPresencePath,
	agyProcess,
	descendsFromAgy,
	readAgyPanePresence,
} from "../lib/agy-pane-presence.ts";
import { withAdvisoryLock } from "../lib/file-lock.ts";
import { writeFileAtomic } from "../lib/file-persistence.ts";
import { assertPrivateFileTarget } from "../lib/private-local-mode.ts";
import type { parseFleetConfig } from "../fleet-mcp/config.js";
import type { FleetGateway } from "../fleet-mcp/gateway.js";
import type { startFleet } from "../fleet-mcp/app.js";

type Descriptor = ReturnType<typeof readAgyPaneDescriptor>;

async function fleetConfig(
	path: string,
	binding: Descriptor,
	mailboxRoot = process.env.PI_PANOPTICON_EXTERNAL_MAILBOX_ROOT ??
		join(homedir(), ".pi", "persist", "external-agents"),
) {
	// @ts-expect-error Build output is optional for --check-config and has no declarations.
	const { parseFleetConfig: parse } = (await import("../dist/fleet-mcp/config.js")) as {
		parseFleetConfig: typeof parseFleetConfig;
	};
	return parse({
		transport: "stdio",
		workspaceAlias: binding.scope,
		workspaceRoot: binding.workspaceRoot,
		mailboxRoot,
		stateDir: join(dirname(path), "fleet"),
		principal: binding.name,
		boundExternalId: binding.externalId,
		nativeWorkspaceScope: binding.scope,
	});
}

async function launch(path: string, binding: Descriptor) {
	const sessionName = process.env.ZELLIJ_SESSION_NAME;
	const pane = /^(?:terminal_)?(\d+)$/.exec(process.env.ZELLIJ_PANE_ID ?? "");
	const paneId = pane ? Number(pane[1]) : -1;
	const wrapper = agyProcess(process.pid);
	if (
		process.platform !== "linux" ||
		!process.env.ZELLIJ ||
		!process.stdin.isTTY ||
		!process.stdout.isTTY ||
		!wrapper?.tty ||
		!sessionName ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,127}$/.test(sessionName) ||
		!Number.isSafeInteger(paneId) ||
		paneId < 0 ||
		process.cwd() !== binding.workspaceRoot
	)
		throw new Error("A matching interactive Zellij pane is required");
	const panes: unknown = JSON.parse(
		execFileSync(
			"zellij",
			["--session", sessionName, "action", "list-panes", "--json", "--all"],
			{
				encoding: "utf8",
				timeout: 3000,
				maxBuffer: 512 * 1024,
			},
		),
	);
	const launcher = fileURLToPath(new URL("./agy-fleet-pane", import.meta.url));
	if (
		!Array.isArray(panes) ||
		panes.filter(
			(item: {
				id?: unknown;
				is_plugin?: unknown;
				title?: unknown;
				pane_cwd?: unknown;
				exited?: unknown;
				terminal_command?: unknown;
			}) =>
				item?.id === paneId &&
				item.is_plugin === false &&
				item.title === binding.name &&
				item.pane_cwd === binding.workspaceRoot &&
				item.exited !== true &&
				item.terminal_command === `${launcher} --config ${path}`,
		).length !== 1
	) {
		throw new Error("Zellij pane name/identity did not match the descriptor");
	}
	const agy = join(homedir(), ".local", "bin", "agy");
	const installed = lstatSync(agy);
	if (
		!installed.isFile() ||
		installed.uid !== process.getuid?.() ||
		installed.mode & 0o022 ||
		realpathSync(agy) !== agy
	)
		throw new Error("Installed agy executable is unavailable");
	const presence = agyPresencePath(path);
	return withAdvisoryLock(
		presence,
		async () => {
			assertPrivateFileTarget(presence);
			if (readAgyPanePresence(path))
				throw new Error("Descriptor already owns an agy pane");
			const config = await fleetConfig(path, binding);
			// @ts-expect-error Fleet MCP build output has no declarations.
			const { FleetGateway: Gateway } = (await import("../dist/fleet-mcp/gateway.js")) as {
				FleetGateway: typeof FleetGateway;
			};
			await new Gateway(config).init(); // Validate the existing exact mailbox before using its lock path.
			return withAdvisoryLock(
				join(
					config.mailboxRoot,
					binding.externalId,
					"inbox",
					".agy-pane-owner",
				),
				async () => {
					const env: NodeJS.ProcessEnv = {
						HOME: homedir(),
						PATH: `${dirname(process.execPath)}:${dirname(agy)}:/usr/local/bin:/usr/bin:/bin`,
						TERM: process.env.TERM,
						COLORTERM: process.env.COLORTERM,
						LANG: process.env.LANG,
						PI_AGY_PANE_DESCRIPTOR: path,
					};
					const child = spawn(agy, [], {
						cwd: binding.workspaceRoot,
						stdio: "inherit",
						env,
					});
					const exit = once(child, "exit");
					void exit.catch(() => undefined);
					let killTimer: NodeJS.Timeout | undefined;
					const stop = () => {
						if (
							killTimer ||
							child.exitCode !== null ||
							child.signalCode !== null
						)
							return;
						child.kill("SIGTERM");
						killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
						killTimer.unref();
					};
					for (const signal of ["SIGHUP", "SIGTERM"] as const)
						process.on(signal, stop);
					let published = false;
					try {
						await once(child, "spawn");
						const processRef = child.pid && agyProcess(child.pid);
						if (
							!processRef ||
							processRef.parent !== wrapper.pid ||
							processRef.tty !== wrapper.tty
						)
							throw new Error("agy process binding unavailable");
						await writeFileAtomic(
							presence,
							`${JSON.stringify({
								version: 1,
								externalId: binding.externalId,
								name: binding.name,
								scope: binding.scope,
								role: binding.role,
								wrapper: { pid: wrapper.pid, start: wrapper.start },
								agy: { pid: processRef.pid, start: processRef.start },
								executable: agy,
								mailboxRoot: config.mailboxRoot,
								sessionName,
								paneId,
								startedAt: Date.now(),
							})}\n`,
							{ mode: 0o600 },
						);
						published = true;
						const [code] = (await exit) as [number | null];
						return code ?? 1;
					} finally {
						if (
							child.exitCode === null &&
							child.signalCode === null &&
							child.pid
						) {
							stop();
							await exit.catch(() => undefined);
						}
						clearTimeout(killTimer);
						for (const signal of ["SIGHUP", "SIGTERM"] as const)
							process.off(signal, stop);
						if (published) rmSync(presence, { force: true });
					}
				},
				{ maxRetries: 0 },
			);
		},
		{ maxRetries: 0 },
	);
}

async function mcp() {
	const path = process.env.PI_AGY_PANE_DESCRIPTOR;
	if (!path) throw new Error("Fleet MCP requires a managed agy pane");
	// agy can request MCP at startup, just before its launcher publishes the receipt.
	for (let i = 0; i < 10; i++) {
		const owner = readAgyPanePresence(path);
		if (owner && descendsFromAgy(process.pid, owner)) {
			// @ts-expect-error Fleet MCP build output has no declarations.
			const { startFleet: start } = (await import("../dist/fleet-mcp/app.js")) as {
				startFleet: typeof startFleet;
			};
			await withAdvisoryLock(
				join(dirname(path), "fleet-stdio"),
				async () => {
					if (!descendsFromAgy(process.pid, owner))
						throw new Error("Managed agy exited before Fleet MCP startup");
					const stop = new AbortController();
					const shutdown = () => stop.abort();
					for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
						process.on(signal, shutdown);
					try {
						const runtime = await start(
							await fleetConfig(path, owner.binding, owner.mailboxRoot),
						);
						try {
							if (!process.stdin.readableEnded && !stop.signal.aborted)
								await once(process.stdin, "end", { signal: stop.signal });
						} catch (error) {
							if (!stop.signal.aborted) throw error;
						} finally {
							await runtime.close();
						}
					} finally {
						for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
							process.off(signal, shutdown);
					}
				},
				{ maxRetries: 0 },
			);
			return;
		}
		await delay(100);
	}
	throw new Error("No verified managed agy ancestor");
}

const [operation, path, extra] = process.argv.slice(2);
try {
	if (operation === "--mcp" && path === undefined) await mcp();
	else if (
		(operation === "--check-config" || operation === "--config") &&
		path &&
		extra === undefined
	) {
		const binding = readAgyPaneDescriptor(path);
		if (operation === "--config")
			process.exitCode = await launch(path, binding);
		else process.stdout.write('{"status":"descriptor_valid","version":1}\n');
	} else
		throw new Error(
			"Usage: agy-fleet-pane --check-config|--config <absolute descriptor>",
		);
} catch {
	process.stderr.write(
		"agy-fleet-pane refused: check the private descriptor, canonical Maildir, installed agy, built Fleet MCP and named Zellij pane.\n",
	);
	process.exitCode = 2;
}
