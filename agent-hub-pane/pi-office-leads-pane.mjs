import { lstatSync, opendirSync, realpathSync, watch } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ownPaneIdentity, paneIdentity } from "../extensions/pi-agent-hub/registry/zellij-pane.mjs";
import { inputParser, runZellij } from "./pi-agents-pane-navigation.mjs";
import { clip, processState, readBoundedJson, recordFile } from "./pi-agents-pane.mjs";

// Match Agent Hub's heartbeat freshness window.
const STALE_MS = 30_000;

function readRoster(path) {
	if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error();
	const dir = lstatSync(dirname(path));
	const uid = process.getuid();
	if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700) throw new Error();
	const value = readBoundedJson(path, (stat) => stat.uid === uid && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600, 4096);
	if (!value || Object.keys(value).length !== 2 || value.version !== 1 ||
		!Array.isArray(value.leads) || !value.leads.length || value.leads.length > 32 ||
		!value.leads.every((lead) => typeof lead === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(lead)) ||
		new Set(value.leads.map((lead) => lead.toLowerCase())).size !== value.leads.length) throw new Error();
	return value.leads;
}

function records(registry) {
	const result = [];
	try {
		if (realpathSync(registry) !== registry) return [];
		const dir = opendirSync(registry);
		try {
			let count = 0;
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (++count > 4096) return [];
				if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "namespace-owners.json") continue;
				const row = recordFile(join(registry, entry.name));
				if (row && `${row.id}.json` === entry.name && row.kind !== "external") result.push(row);
			}
		} finally { dir.closeSync(); }
	} catch { return []; }
	return result;
}

function hint(row) {
	const value = row.zellij;
	return Number.isSafeInteger(value?.paneId) ? paneIdentity(value.sessionName, String(value.paneId)) : undefined;
}

function leadRows(registry, leads, identity) {
	const all = records(registry), now = Date.now();
	return leads.map((lead) => {
		const matches = all.filter((row) => row.declared_name === lead && !row.parentId && !row.namespace && row.visibility === "global");
		if (!matches.length) return { lead, status: "missing" };
		if (matches.length !== 1) return { lead, status: "ambiguous" };
		const row = matches[0], pane = hint(row);
		if (row.status === "terminated" || !Number.isFinite(row.heartbeat) || row.heartbeat > now ||
			now - row.heartbeat >= STALE_MS || processState(row) !== "live") return { lead, status: "stale" };
		const expires = row.heartbeat + STALE_MS;
		if (!pane || pane.sessionName !== identity.sessionName || pane.paneId === identity.paneId ||
			typeof row.cwd !== "string" || !isAbsolute(row.cwd)) return { lead, status: "no local pane", expires };
		const claims = all.filter((entry) => {
			const other = hint(entry);
			return other?.sessionName === pane.sessionName && other.paneId === pane.paneId;
		});
		if (claims.length !== 1) return { lead, status: "ambiguous", expires };
		return { lead, status: "live", expires, target: { id: row.id, pid: row.pid, startedAt: row.startedAt, cwd: resolve(row.cwd), paneId: pane.paneId } };
	});
}

async function jump(identity, target, refresh, signal) {
	const run = (...args) => runZellij(["--session", identity.sessionName, "action", ...args], { signal });
	const getActive = async () => {
		const tabs = JSON.parse(await run("list-tabs", "--json"));
		const active = tabs.filter((tab) => tab?.active === true);
		return active.length === 1 ? active[0].tab_id : undefined;
	};
	const panes = JSON.parse(await run("list-panes", "--json", "--all"));
	if (!Array.isArray(panes) || panes.length > 4096) return "Tab unavailable";
	const find = (id) => panes.filter((pane) => pane?.is_plugin === false && pane.id === id);
	const own = find(identity.paneId), dest = find(target.paneId);
	const usable = (pane) => Number.isSafeInteger(pane.tab_id) && pane.tab_id >= 0 &&
		pane.exited === false && pane.is_selectable !== false && pane.is_suppressed !== true;
	if (own.length !== 1 || dest.length !== 1 || !usable(own[0]) || !usable(dest[0]) ||
		own[0].is_focused !== true || own[0].is_floating !== false ||
		typeof dest[0].pane_cwd !== "string" || !isAbsolute(dest[0].pane_cwd) || resolve(dest[0].pane_cwd) !== target.cwd ||
		await getActive() !== own[0].tab_id) return "Tab unavailable";
	// Zellij's CLI tab switch cannot address a specific attached client.
	const clients = (await run("list-clients")).trim().split("\n");
	if (clients.length !== 2 || !/^CLIENT_ID\s+ZELLIJ_PANE_ID\s+RUNNING_COMMAND$/.test(clients[0]) ||
		/^\s*\d+\s+(terminal_\d+)(?:\s|$)/.exec(clients[1])?.[1] !== `terminal_${identity.paneId}`) return "Focus this pane with one client";
	if (signal.aborted || JSON.stringify(refresh()) !== JSON.stringify(target)) return "Lead changed; try again";
	if (own[0].tab_id === dest[0].tab_id) return "Already on this tab";
	await run("go-to-tab-by-id", String(dest[0].tab_id));
	return await getActive() === dest[0].tab_id ? "Tab jump verified" : "Tab jump not verified";
}

export function main(args = process.argv.slice(2)) {
	const { stdin, stdout, env } = process;
	const identity = ownPaneIdentity({ inside: env.ZELLIJ, sessionName: env.ZELLIJ_SESSION_NAME,
		paneId: env.ZELLIJ_PANE_ID, interactive: stdin.isTTY && stdout.isTTY });
	let leads;
	try {
		if (!identity || args.length !== 2 || args[0] !== "--roster") throw new Error();
		leads = readRoster(args[1]);
	} catch {
		process.stderr.write("Office Leads requires an interactive Zellij pane and --roster <owned private JSON>.\n");
		process.exitCode = 2;
		return;
	}
	const home = homedir(), piDir = join(home, ".pi"), registry = join(piDir, "agents");
	const abort = new AbortController();
	const parse = inputParser();
	let rows, selected = 0, watcher, watched, dirty, expiry, pending = false, note = "", frame;
	const watchRegistry = () => {
		// If Hub has not started, watch only for creation of the next path component.
		for (const [dir, child] of [[registry, null], [piDir, "agents"], [home, ".pi"]]) {
			try {
				if (realpathSync(dir) !== dir) continue;
				const stat = lstatSync(dir, { bigint: true });
				if (!stat.isDirectory()) continue;
				// fs.watch follows the old inode if the directory is replaced at the same path.
				const key = `${dir}:${stat.dev}:${stat.ino}`;
				if (watched === key) return;
				const next = watch(dir, (event, file) => {
					if (file && (child ? file !== child : !file.endsWith(".json") && !(event === "rename" && file === "agents"))) return;
					dirty ??= setTimeout(() => { dirty = undefined; if (!abort.signal.aborted) refresh(); }, 100);
				});
				next.on("error", () => {
					next.close();
					if (watcher === next) { watcher = undefined; watched = undefined; }
				});
				watcher?.close();
				watcher = next;
				watched = key;
				return;
			} catch { /* A directory may disappear; try its parent. */ }
		}
	};
	const render = () => {
		const width = stdout.columns || 1, height = stdout.rows || 1;
		const capacity = Math.max(0, height - 2);
		const first = Math.max(0, Math.min(selected, rows.length - capacity));
		const lines = ["Office Leads", ...rows.slice(first, first + capacity).map(({ lead, status }, i) =>
			`${first + i === selected ? ">" : " "} ${status} ${lead}`), note || "↑↓ Select · Enter Jump · q Quit"];
		const next = lines.slice(0, height).map((line) => clip(line, Math.max(0, width - 1))).join("\r\n");
		if (frame !== next) stdout.write(`\x1b[H\x1b[2J${next}`);
		frame = next;
	};
	const refresh = () => {
		watchRegistry();
		rows = leadRows(registry, leads, identity);
		clearTimeout(expiry);
		const deadline = Math.min(...rows.map((row) => row.expires ?? Infinity));
		if (Number.isFinite(deadline)) expiry = setTimeout(refresh, Math.max(1, deadline - Date.now()));
		render();
	};
	const input = async (chunk) => {
		for (const event of parse(chunk)) {
			if (event.type === "quit") { stop(); return; }
			if (pending) continue;
			if (event.type === "move") {
				selected = Math.max(0, Math.min(leads.length - 1, selected + event.delta));
				note = "";
				refresh();
			} else if (event.type === "focus" && stdout.rows > 2) {
				const shown = rows[selected].target;
				refresh();
				const target = rows[selected].target;
				if (!target || JSON.stringify(shown) !== JSON.stringify(target)) { note = "No verified target"; render(); continue; }
				pending = true;
				note = "Checking tab…";
				render();
				try { note = await jump(identity, target, () => leadRows(registry, leads, identity)[selected].target, abort.signal); }
				catch { note = "Tab jump not verified"; }
				finally { pending = false; if (!abort.signal.aborted) refresh(); }
			}
		}
	};
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
	const stop = () => {
		if (abort.signal.aborted) return;
		abort.abort();
		clearTimeout(dirty);
		clearTimeout(expiry);
		watcher?.close();
		stdout.off("resize", resize);
		stdin.off("data", input);
		stdin.off("end", stop);
		stdin.setRawMode(false);
		stdin.pause();
		for (const signal of signals) process.off(signal, stop);
		stdout.write("\x1b[?2004l\x1b[?25h\x1b[?1049l");
	};
	const resize = () => { frame = undefined; render(); };
	for (const signal of signals) process.on(signal, stop);
	stdout.write("\x1b[?1049h\x1b[?25l\x1b[?2004h");
	stdin.setRawMode(true);
	stdin.on("data", input);
	stdin.on("end", stop);
	stdout.on("resize", resize);
	refresh();
}
