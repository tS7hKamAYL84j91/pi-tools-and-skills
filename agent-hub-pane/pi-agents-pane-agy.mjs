import { fileURLToPath } from "node:url";
import {
	agyPaneDescriptorPaths,
	readAgyPaneDescriptor,
} from "../lib/agy-pane-descriptor.ts";
import { agyProcess, readAgyPanePresence } from "../lib/agy-pane-presence.ts";

export const agyLauncher = fileURLToPath(
	new URL("../scripts/agy-fleet-pane", import.meta.url),
);

export function selectAgyDescriptor(name, scope, cwd) {
	const matches = agyPaneDescriptorPaths().filter((path) => {
		const record = readAgyPaneDescriptor(path);
		return (
			record.role === "sidekick" &&
			record.name === name &&
			record.scope === scope &&
			record.workspaceRoot === cwd
		);
	});
	return matches.length === 1 ? matches[0] : undefined;
}

export function agyRows(scope, navigation) {
	const rows = [];
	try {
		for (const path of agyPaneDescriptorPaths()) {
			const record = readAgyPanePresence(path);
			if (!record || record.binding.scope !== scope.toLowerCase()) continue;
			rows.push({
				id: record.externalId,
				name: record.name,
				lead: record.role === "lead",
				pid: record.agy.pid,
				parentId: null,
				state: "live",
				status: "waiting",
				model: "agy",
				heartbeat: Date.now(),
				pendingMessages: null,
				sessionId: null,
				sessionTitle: null,
				runtime: "agy",
				...(navigation
					? {
							navigation: {
								cwd: record.binding.workspaceRoot,
								startedAt: record.startedAt,
								zellij: {
									sessionName: record.sessionName,
									paneId: record.paneId,
								},
								agy: { path, owner: record.wrapper, start: record.agy.start },
							},
						}
					: {}),
			});
		}
	} catch {
		return [];
	}
	return rows.filter(
		(row) => rows.filter((other) => other.id === row.id).length === 1,
	);
}

function panePresence(path, pane, identity) {
	const record = readAgyPanePresence(path);
	return record &&
		record.sessionName === identity.sessionName &&
		record.paneId === pane.id &&
		pane.title === record.name &&
		pane.pane_cwd === record.binding.workspaceRoot &&
		pane.terminal_command === `${agyLauncher} --config ${path}`
		? record
		: undefined;
}

export function agyPaneMatches(row, pane, identity) {
	const managed = row.navigation?.agy;
	const current = managed && panePresence(managed.path, pane, identity);
	return Boolean(
		current &&
			current.agy.pid === row.pid &&
			current.agy.start === managed.start &&
			current.wrapper.pid === managed.owner.pid &&
			current.wrapper.start === managed.owner.start,
	);
}

export function agyLaunchMatches(path, pane, identity) {
	return Boolean(panePresence(path, pane, identity));
}

export function agyPaneExited(row) {
	const managed = row.navigation?.agy;
	return (
		agyProcess(row.pid)?.start !== managed.start &&
		agyProcess(managed.owner.pid)?.start !== managed.owner.start
	);
}
