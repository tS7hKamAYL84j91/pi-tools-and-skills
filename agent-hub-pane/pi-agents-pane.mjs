#!/usr/bin/env node
/** Read-only projection of lib/agent-registry.ts AgentRecord. No Hub lifecycle readers:
 * those reap records, change modes, and update counters. Display never reads
 * transcripts; explicit New/fork reads a validated private native snapshot.
 */
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	opendirSync,
	readSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { ownPaneIdentity, paneIdentity } from "../extensions/pi-agent-hub/registry/zellij-pane.mjs";
import { createNavigator, inputParser, jumpToLeadTab } from "./pi-agents-pane-navigation.mjs";
import { agyRows } from "./pi-agents-pane-agy.mjs";
import { Input } from "@earendil-works/pi-tui";

const MAX_RECORD = 64 * 1024;
const MAX_FILES = 4096;

export function safeText(value) {
	if (typeof value !== "string") return "unavailable";
	return stripVTControlCharacters(value.slice(0, 1024)).replace(
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		" ",
	);
}

// Conservative width: non-ASCII occupies at most two cells; combining marks zero.
export function clip(value, width) {
	let result = "",
		cells = 0;
	for (const char of safeText(value)) {
		const size = /\p{Mark}/u.test(char) ? 0 : char.codePointAt(0) > 127 ? 2 : 1;
		if (cells + size > width) break;
		result += char;
		cells += size;
	}
	return result;
}

export function readBoundedJson(path, accept = () => true, limit = MAX_RECORD) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > limit || !accept(stat)) return null;
		const buffer = Buffer.alloc(stat.size + 1);
		const count = readSync(fd, buffer, 0, buffer.length, 0);
		if (count > stat.size) return null;
		return JSON.parse(buffer.subarray(0, count).toString("utf8"));
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function recordFile(path) {
	const value = readBoundedJson(path);
	return value &&
		typeof value.id === "string" &&
		Number.isSafeInteger(value.pid) &&
		value.pid > 0
		? value
		: null;
}

// Check all known claims, not just rows shown in this panel. Unknown/incomplete
// scans fail closed; Hub remains authoritative and also enforces name ownership.
export function nameAvailable(registry, name) {
	let dir;
	try {
		dir = opendirSync(registry);
		let count = 0;
		for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
			if (++count > MAX_FILES) return false;
			if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
			if (entry.name === "namespace-owners.json") {
				const journal = readBoundedJson(join(registry, entry.name));
				if (!journal || !Array.isArray(journal.owners)) return false;
				if (
					journal.owners.some(
						(owner) =>
							typeof owner?.name === "string" &&
							owner.name.toLowerCase() === name.toLowerCase(),
					)
				)
					return false;
				continue;
			}
			const row = recordFile(join(registry, entry.name));
			if (!row || `${row.id}.json` !== entry.name) return false;
			if (
				[row.name, row.declared_name, row.spawn_name, row.namespace].some(
					(value) =>
						typeof value === "string" &&
						value.toLowerCase() === name.toLowerCase(),
				)
			)
				return false;
		}
		return true;
	} catch {
		return false;
	} finally {
		if (dir) dir.closeSync();
	}
}

/** Linux exposes starttime in USER_HZ (100 ticks/sec), not kernel CONFIG_HZ.
 * No kill(0), subprocess, environment, or process command line access.
 */
export function processState(
	record,
	read = (path) => readFileSync(path, "utf8"),
) {
	try {
		const boot = /^btime (\d+)$/m.exec(read("/proc/stat"));
		if (!boot) return "unknown";
		let stat;
		try {
			stat = read(`/proc/${record.pid}/stat`);
		} catch (error) {
			return error.code === "ENOENT" ? "stale" : "unknown";
		}
		// comm can contain spaces and parentheses; field 3 follows the LAST ')'.
		const fields = stat
			.slice(stat.lastIndexOf(")") + 2)
			.trim()
			.split(/\s+/);
		if (["Z", "X", "x"].includes(fields[0])) return "stale";
		const ticks = Number(fields[19]);
		if (!Number.isFinite(ticks) || !Number.isFinite(record.startedAt))
			return "unknown";
		const started = Number(boot[1]) * 1000 + ticks * 10;
		// One-sided PID-reuse guard: registration may lag exec without an upper bound.
		const skew = started - record.startedAt;
		return skew > 120_000 ? "stale" : "live";
	} catch {
		return "unknown";
	}
}

function sessionId(record) {
	if (typeof record.sessionFile !== "string") return null;
	// Pi's documented <timestamp>_<session-id>.jsonl; do not guess from agent ID.
	return (
		/^\d{4}-\d{2}-\d{2}T[^_]+_(.+)\.jsonl$/.exec(
			basename(record.sessionFile),
		)?.[1] ?? null
	);
}

export function snapshot(registry, scope, state, navigation = false) {
	let procStat;
	const readProc = (path) => {
		if (path !== "/proc/stat") return readFileSync(path, "utf8");
		procStat ??= readFileSync(path, "utf8");
		return procStat;
	};
	const getState = state ?? ((record) => processState(record, readProc));
	let dir;
	const managed = agyRows(scope, navigation);
	const records = [];
	let skipped = 0,
		truncated = false;
	try {
		dir = opendirSync(registry);
		let count = 0;
		for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
			if (++count > MAX_FILES) {
				truncated = true;
				break;
			}
			if (
				!entry.isFile() ||
				!entry.name.endsWith(".json") ||
				entry.name === "namespace-owners.json"
			)
				continue;
			const record = recordFile(join(registry, entry.name));
			if (!record || `${record.id}.json` !== entry.name) {
				skipped++;
				continue;
			}
			if (record.kind === "external") continue;
			const lead =
				record.namespace == null &&
				(record.declared_name == null
					? record.name === scope
					: record.declared_name === scope);
			// Hub normalizes namespace anchors to lowercase; declared lead names retain case.
			if (!lead && record.namespace !== scope.toLowerCase()) continue;
			records.push({
				id: safeText(record.id),
				name: safeText(record.name),
				lead,
				parentId: record.parentId ? safeText(record.parentId) : null,
				pid: record.pid,
				state: getState(record),
				status: safeText(record.status),
				model: safeText(record.model),
				heartbeat:
					Number.isFinite(record.heartbeat) && record.heartbeat >= 0
						? record.heartbeat
						: null,
				pendingMessages:
					Number.isSafeInteger(record.pendingMessages) &&
					record.pendingMessages >= 0
						? record.pendingMessages
						: null,
				sessionId:
					sessionId(record) === null ? null : safeText(sessionId(record)),
				sessionTitle: null,
				...(navigation
					? {
							navigation: {
								cwd: record.cwd,
								sessionFile: record.sessionFile,
								sessionLeafId: record.sessionLeafId,
								sessionSnapshotAt: record.sessionSnapshotAt,
								startedAt: record.startedAt,
								parentId: record.parentId,
								zellij: record.zellij,
							},
						}
					: {}),
			});
		}
	} catch (error) {
		if (error.code !== "ENOENT" || !managed.length) return { error: "registry unreadable", path: safeText(registry) };
	} finally {
		if (dir) dir.closeSync();
	}
	records.push(...managed);
	// If rendering for display, group children under their parent;
	// keep raw alphabetical sort for stable JSON snapshot contracts.
	const byName = (a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : a.id.localeCompare(b.id);
	const leadsFirst = (a, b) => Number(b.lead) - Number(a.lead) || byName(a, b);
	let ordered = records;
	if (navigation) {
		const rootRows = records
			.filter((r) => !r.parentId)
			.sort(leadsFirst);
		const grouped = [];
		for (const root of rootRows) {
			grouped.push(root);
			const children = records
				.filter((r) => r.parentId === root.id)
				.sort(byName);
			grouped.push(...children);
		}
		const placed = new Set(grouped.map((r) => r.id));
		const orphans = records.filter((r) => !placed.has(r.id));
		grouped.push(...orphans);
		ordered = grouped;
	} else {
		records.sort(leadsFirst);
		ordered = records;
	}

	const leads = ordered.filter((row) => row.lead).length;
	return {
		scope: safeText(scope),
		leadState:
			leads > 1
				? "ambiguous"
				: leads === 0 || ordered[0]?.state === "stale"
					? "unavailable"
					: ordered[0]?.state === "live"
						? "resolved"
						: "unknown",
		records: ordered,
		skipped,
		truncated,
	};
}

export function closeConfirmationMatches(request, row, now = Date.now()) {
	return Boolean(
		request &&
			row &&
			now <= request.expires &&
			row.id === request.id &&
			row.pid === request.pid &&
			row.navigation?.startedAt === request.startedAt &&
			row.name === request.name &&
			row.status === request.status &&
			JSON.stringify(row.navigation?.agy) === request.agy &&
			row.navigation?.zellij?.sessionName === request.session &&
			row.navigation?.zellij?.paneId === request.paneId,
	);
}

// Panel-only designation: no registry or ownership mutation. IDs are bound to
// the current process instance, so a choice never silently transfers on restart.
export function designateLead(view, selectedId) {
	if (!view.records) return view;
	const chosen = selectedId
		? view.records.find((row) => row.id === selectedId)
		: undefined;
	const exact = view.records.filter(
		(row) => row.lead && row.name === view.scope,
	);
	const automatic = exact.length === 1 ? exact[0] : undefined;
	const lead = chosen ?? (selectedId ? undefined : automatic);
	if (!lead) return selectedId ? { ...view, leadState: "unavailable" } : view;
	const otherRoots = view.records.filter((row) => row.id !== lead.id && !row.parentId);
	const ordered = [];
	for (const root of [lead, ...otherRoots]) {
		ordered.push(root);
		ordered.push(...view.records.filter((row) => row.parentId === root.id));
	}
	const placed = new Set(ordered.map((r) => r.id));
	const orphans = view.records.filter((row) => !placed.has(row.id));
	ordered.push(...orphans);
	return {
		...view,
		leadState:
			lead.state === "live"
				? "resolved"
				: lead.state === "stale"
					? "unavailable"
					: "unknown",
		records: ordered,
	};
}

// Source of truth: extensions/pi-agent-hub/registry/record-utils.ts STATUS_SYMBOL.
// Kept here so the standalone pane needs neither a TS loader nor the Pi runtime.
const STATUS_SYMBOL = {
	running: "R",
	waiting: "W",
	done: "D",
	blocked: "B",
	stalled: "S",
	terminated: "X",
	unknown: "?",
};

function statusSymbol(status) {
	return Object.hasOwn(STATUS_SYMBOL, status) ? STATUS_SYMBOL[status] : "?";
}

// Hub role mapping: extensions/pi-agent-hub/ui/ui-format.ts STATUS_COLOR.
// RGB values resolved from Pi's built-in dark.json; no runtime theme dependency.
const STATUS_COLOR = {
	running: "success",
	waiting: "accent",
	done: "dim",
	blocked: "warning",
	stalled: "warning",
	terminated: "error",
	unknown: "muted",
};
const DARK_COLORS = {
	accent: [167, 152, 215],
	success: [104, 183, 141],
	warning: [205, 154, 34],
	error: [234, 127, 129],
	dim: [126, 136, 142],
	muted: [157, 165, 169],
};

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

function officeRecords(registry) {
	const result = [];
	try {
		if (realpathSync(registry) !== registry) return [];
		const dir = opendirSync(registry);
		try {
			let count = 0;
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (++count > MAX_FILES) return [];
				if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "namespace-owners.json") continue;
				const row = recordFile(join(registry, entry.name));
				if (row && `${row.id}.json` === entry.name && row.kind !== "external") result.push(row);
			}
		} finally { dir.closeSync(); }
	} catch { return []; }
	return result;
}

function officeRows(registry, leads, identity) {
	const all = officeRecords(registry), now = Date.now();
	const hint = (row) => Number.isSafeInteger(row.zellij?.paneId)
		? paneIdentity(row.zellij.sessionName, String(row.zellij.paneId)) : undefined;
	return leads.map((name) => {
		const entry = { id: name, name };
		const matches = all.filter((row) => row.declared_name === name && !row.parentId && !row.namespace && row.visibility === "global");
		if (!matches.length) return { ...entry, status: "unknown", detail: "missing" };
		if (matches.length !== 1) return { ...entry, status: "blocked", detail: "ambiguous" };
		const row = matches[0], pane = hint(row);
		const model = row.model, navigation = { startedAt: row.startedAt };
		// Match Agent Hub's heartbeat freshness window.
		if (row.status === "terminated" || !Number.isFinite(row.heartbeat) || row.heartbeat > now ||
			now - row.heartbeat >= 30_000 || processState(row) !== "live") return { ...entry, model, navigation, status: "stalled", detail: "stale" };
		if (!pane || pane.sessionName !== identity.sessionName || pane.paneId === identity.paneId ||
			typeof row.cwd !== "string" || !isAbsolute(row.cwd)) return { ...entry, model, navigation, status: "unknown", detail: "no local pane" };
		const claims = all.filter((entry) => {
			const other = hint(entry);
			return other?.sessionName === pane.sessionName && other.paneId === pane.paneId;
		});
		if (claims.length !== 1) return { ...entry, model, navigation, status: "blocked", detail: "ambiguous" };
		return { ...entry, model, navigation, status: safeText(row.status), target: { id: row.id, pid: row.pid, startedAt: row.startedAt, cwd: resolve(row.cwd), paneId: pane.paneId } };
	});
}

function shortModel(model) {
	if (!model) return "";
	const clean = safeText(model).split("/").pop() ?? "";
	return clean.replace(/:cloud$/, "").replace(/:latest$/, "");
}

function formatAge(startedAt) {
	if (!Number.isFinite(startedAt) || startedAt <= 0) return "";
	const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
	// Second-by-second uptime would invalidate otherwise unchanged frames.
	if (secs < 60) return "<1m";
	const mins = Math.round(secs / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.round(mins / 60);
	return `${hours}h`;
}

function rowLines(row, width) {
	const status = safeText(row.status);
	const glyph = statusSymbol(status);
	const indent = row.parentId ? "  ↳ " : "";
	const name = safeText(row.name);
	const model = shortModel(row.model);
	const age = formatAge(row.navigation?.startedAt);

	// Line 1 header: "<indent><glyph> <name>"
	const titlePrefix = `${indent}${glyph} `;
	const title = `${titlePrefix}${name}`;

	// Details line elements: "<status> │ <model> │ up <age>"
	const detailsParts = [row.detail ?? status];
	if (model) detailsParts.push(model);
	if (age) detailsParts.push(`up ${age}`);
	const details = detailsParts.join(" │ ");

	// Single-line candidate: "<indent><glyph> <name> │ <status> │ <model> │ up <age>"
	const singleLine = `${title} │ ${details}`;

	// When singleLine doesn't fit, drop to 2 lines unless the width is too narrow (< 16):
	if (clip(singleLine, width) === singleLine || width < 16) {
		return [clip(singleLine, width)];
	}

	// Otherwise, drop to 2 lines without truncating words:
	// Line 1: "<indent><glyph> <name>"
	// Line 2: "  <indent><status> │ <model> │ up <age>"
	const line1 = clip(title, width);
	const line2Indent = `${indent}  `;
	const line2 = clip(`${line2Indent}${details}`, width);
	return [line1, line2];
}

export function compactRow(row, width) {
	return rowLines(row, width)[0];
}

export function pageRows(rows, selectedId, offset, capacity, width) {
	const selected = rows.findIndex((row) => row.id === selectedId);
	if (selected >= 0 && selected < offset) offset = selected;
	const countLines = (start, end) => rows.slice(start, end).reduce((sum, row) => sum + rowLines(row, width).length, 0);
	while (selected >= offset && offset < selected && countLines(offset, selected + 1) > capacity) offset++;
	const page = [];
	const lines = [];
	for (const row of rows.slice(offset)) {
		const count = rowLines(row, width).length;
		if (lines.length + count > capacity) break;
		page.push(row);
		for (let n = 0; n < count; n++) lines.push(row.id);
	}
	return { offset, page, lines };
}

export function render(
	view,
	width = 28,
	height = 40,
	color = false,
	interaction = {},
) {
	const lines = [];
	const roles = new Map([[0, view.error ? "error" : "accent"]]);
	if (view.error) lines.push({ rowId: null, text: `${view.error}: ${view.path}` });
	else {
		const header = view.heading ?? (interaction.chosenLeadName
			? `lead: ${safeText(interaction.chosenLeadName)}`
			: `${view.scope} · hub${view.leadState === "resolved" ? "" : ` (${view.leadState})`}`);
		const headerText =
			view.heading || clip(header, width) === header
				? header
				: view.leadState !== "resolved"
					? `hub (${view.leadState})`
					: `${clip(view.scope, Math.max(0, width - 7))} · hub`;
		lines.push({ rowId: null, text: headerText });
		for (const row of view.records.slice(interaction.offset ?? 0)) {
			const itemLines = rowLines(row, width);
			for (let i = 0; i < itemLines.length; i++) {
				const isTitle = i === 0;
				roles.set(
					lines.length,
					isTitle && Object.hasOwn(STATUS_COLOR, row.status)
						? STATUS_COLOR[row.status]
						: "muted",
				);
				lines.push({ rowId: row.id, text: itemLines[i] });
			}
		}
		if (view.skipped || view.truncated)
			lines.push({ rowId: null, text: `skipped ${view.skipped}${view.truncated ? " / scan capped" : ""}` });
	}
	const notice = interaction.noticeInFooter ? undefined : interaction.notice;
	const available = Math.max(1, height - 1 - (notice ? 1 : 0));
	const shown = lines.slice(0, available);
	if (lines.length > available) {
		shown[available - 1] = { rowId: null, text: `... ${lines.length - available + 1} lines hidden` };
		roles.set(available - 1, "dim");
	}
	if (notice && shown.length < height - 1) {
		roles.set(shown.length, "warning");
		shown.push({ rowId: null, text: safeText(notice) });
	}
	roles.set(shown.length, interaction.noticeInFooter ? "warning" : "dim");
	shown.push({
		rowId: null,
		text: (interaction.noticeInFooter ? safeText(interaction.notice) : interaction.footer) ?? (interaction.enabled
			? width >= 27
				? "n:new c:close l:lead q:quit"
				: "n+ c- l:lead q:quit"
			: "q:quit"),
	});
	return `${shown
		.slice(0, height)
		.map((entry, index) => {
			const rawText = typeof entry === "string" ? entry : entry.text;
			const text = clip(rawText, width);
			const selected =
				interaction.enabled &&
				entry.rowId &&
				entry.rowId === interaction.selectedId;
			const decorated = color
				? `\x1b[38;2;${DARK_COLORS[roles.get(index) ?? "dim"].join(";")}m${text}\x1b[0m`
				: text;
			return selected ? `\x1b[7m${decorated}\x1b[0m` : decorated;
		})
		.join("\n")}\n`;
}

const USAGE =
	"pi-agents-pane --scope <lead> [--registry <dir>] [--interval <seconds>] [--once] [--json] [--no-color] [--mcp-config <private-json>] [--roster <private-json>]\n" +
	"Refresh cadence: --interval beats PI_AGENTS_PANE_INTERVAL (0.25–3600), which beats the 2 s default.\n" +
	"PI_AGENTS_PANE_STARTUP_DELAY: pause automatic redraws initially (default 20 s, range 0–3600; 0 disables).\n";

function defaultInterval() {
	const raw = process.env.PI_AGENTS_PANE_INTERVAL;
	if (raw === undefined || raw.trim() === "") return 2;
	const value = Number(raw);
	if (!Number.isFinite(value))
		throw new Error("PI_AGENTS_PANE_INTERVAL must be 0.25–3600 seconds");
	return value;
}

function startupDelay() {
	const raw = process.env.PI_AGENTS_PANE_STARTUP_DELAY;
	const value = raw === undefined || raw.trim() === "" ? 20 : Number(raw);
	if (!Number.isFinite(value) || value < 0 || value > 3600)
		throw new Error("PI_AGENTS_PANE_STARTUP_DELAY must be 0–3600 seconds");
	return value;
}

export function parseArgs(args) {
	const options = {
		registry: join(homedir(), ".pi", "agents"),
		interval: defaultInterval(),
		startupDelay: startupDelay(),
		once: false,
		json: false,
	};
	const seen = new Set();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (seen.has(arg)) throw new Error("duplicate option");
		seen.add(arg);
		if (arg === "--help") return { help: true };
		if (arg === "--once") options.once = true;
		else if (arg === "--json") {
			options.json = true;
			options.once = true;
		} else if (arg === "--no-color") {
			options.noColor = true;
		} else if (["--scope", "--registry", "--interval", "--mcp-config", "--roster"].includes(arg)) {
			const value = args[++i];
			if (!value || value.startsWith("--"))
				throw new Error("missing option value");
			options[arg.slice(2)] = arg === "--interval" ? Number(value) : value;
		} else throw new Error("unknown option");
	}
	if (
		!options.scope ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(options.scope)
	)
		throw new Error("invalid scope");
	if (
		!Number.isFinite(options.interval) ||
		options.interval < 0.25 ||
		options.interval > 3600
	)
		throw new Error("interval must be 0.25–3600 seconds");
	if (options.once && options["mcp-config"]) throw new Error("MCP requires an interactive sidebar");
	if (options.once && options.roster) throw new Error("Office Leads requires an interactive Zellij sidebar");
	return options;
}

export function main(args = process.argv.slice(2)) {
	let outputBroken = false;
	let cleanup = () => {};
	process.stdout.on("error", (error) => {
		outputBroken = true;
		cleanup();
		process.exitCode = error.code === "EPIPE" ? 0 : 1;
	});
	let options;
	try {
		options = parseArgs(args);
	} catch (error) {
		if (error instanceof Error) process.stderr.write(`${error.message}\n`);
		process.stderr.write(USAGE);
		process.exitCode = 2;
		return;
	}
	if (options.help) {
		process.stdout.write(USAGE);
		return;
	}
	const frame = () => snapshot(options.registry, options.scope);
	if (options.once) {
		const view = frame();
		process.stdout.write(
			options.json
				? `${JSON.stringify(view)}\n`
				: render(
						view,
						process.stdout.columns || 80,
						10000,
						Boolean(process.stdout.isTTY && !options.noColor),
					),
		);
		process.exitCode = view.error ? 3 : 0;
		return;
	}
	const tty = Boolean(process.stdout.isTTY);
	const input = Boolean(tty && process.stdin.isTTY);
	const wasRaw = process.stdin.isRaw;
	const identity = ownPaneIdentity({
		inside: process.env.ZELLIJ,
		sessionName: process.env.ZELLIJ_SESSION_NAME,
		paneId: process.env.ZELLIJ_PANE_ID,
		interactive: input,
	});
	let leads;
	if (options.roster) {
		try {
			if (!identity) throw new Error();
			leads = readRoster(options.roster);
		} catch {
			process.stderr.write("Office Leads requires an interactive Zellij sidebar and --roster <owned private JSON>.\n");
			process.exitCode = 2;
			return;
		}
	}
	const navigator = createNavigator(identity);
	const parseInput = inputParser(Boolean(leads));
	let timer,
		startupTimer,
		startupPaused = options.startupDelay > 0,
		stopped = false,
		enabled = false,
		mouse = false,
		selectedId,
		chosenLeadId,
		newAgentName,
		optionsEditor,
		creation,
		confirmation,
		initialized = false,
		offset = 0,
		notice = "",
		view,
		registryView,
		visibleLines = [],
		inspection,
		operation,
		inputRevision = 0,
		focusGeneration = 0,
		// This enables display/input only, never a Zellij action. Every action and
		// modal arming revalidates identity and focus before using the live pane.
		context = identity ? { own: { id: identity.paneId, is_focused: false } } : null;
	let lastFrame, lastWidth, lastHeight;
	let office = [], officeActive = false, officeIndex = 0, officeOffset = 0, officeLines = [];
	let dividerY = 0, draggingDivider = false, requestedHubHeight, minHubHeight, maxHubHeight;
	const clampHub = (height) => Math.max(minHubHeight, Math.min(maxHubHeight, height));
	let mcp, paneLimit = 32, mutationsInhibited = false;
	const actionView = () => designateLead(
		snapshot(options.registry, options.scope, undefined, true), chosenLeadId,
	);
	const setMouse = (active) => {
		if (active === mouse || !input || outputBroken) return;
		mouse = active;
		if (!active) draggingDivider = false;
		const mode = leads ? 1002 : 1000; // Button motion only when the divider is enabled.
		const flag = active ? "h" : "l";
		process.stdout.write(`\x1b[?${mode}${flag}\x1b[?1006${flag}`);
	};
	const draw = (rescan = true) => {
		if (stopped || outputBroken || process.stdout.writableNeedDrain) return;
		enabled = Boolean(context);
		if (
			(newAgentName !== undefined || creation) &&
			context?.own.is_focused !== true
		) {
			newAgentName = undefined;
			optionsEditor = undefined;
			creation = undefined;
			notice = "New agent cancelled";
		}
		if (creation && Date.now() > creation.expires) {
			optionsEditor = undefined;
			creation = undefined;
			notice = "New agent cancelled";
		}
		if (
			confirmation &&
			(context?.own.is_focused !== true || Date.now() > confirmation.expires)
		) {
			confirmation = undefined;
			notice = "Close cancelled";
		}
		// Keep reporting across focus changes; each action revalidates focus.
		// Otherwise returning clicks are lost until the next polling tick.
		setMouse(enabled);
		if (rescan || !registryView) {
			registryView = snapshot(options.registry, options.scope, undefined, input);
			if (leads) office = officeRows(options.registry, leads, identity);
		}
		view = designateLead(registryView, chosenLeadId);
		const rows = view.records ?? [];
		let index = rows.findIndex((row) => row.id === selectedId);
		if (!initialized && rows.length) {
			index = 0;
			selectedId = rows[0].id;
			initialized = true;
		} else if (index < 0 && initialized) {
			confirmation = undefined;
			if (!officeActive) notice = "selected agent left the registry";
		} else if (notice === "selected agent left the registry") notice = "";
		index = Math.max(0, index);
		const height = Math.max(1, (process.stdout.rows || 40) - 1);
		const width = Math.max(1, (process.stdout.columns || 80) - 1);
		let reserved = (notice ? 1 : 0) + (view.skipped || view.truncated ? 1 : 0);
		let hubHeight = height, noticeInFooter = false;
		dividerY = 0;
		if (leads) {
			const minHub = 2 + (rows[index] ? rowLines(rows[index], width).length : 1);
			const minOffice = 2 + rowLines(office[officeIndex], width).length;
			maxHubHeight = height - 1 - minOffice;
			// In a tight split, let feedback replace the Hub key legend, not a row.
			const foldNotice = Boolean(notice) && minHub + reserved > maxHubHeight;
			const requiredHub = minHub + reserved - Number(foldNotice);
			if (maxHubHeight >= requiredHub) {
				noticeInFooter = foldNotice;
				reserved -= Number(foldNotice);
				minHubHeight = requiredHub;
				const officeContent = office.reduce((n, row) => n + rowLines(row, width).length, 2);
				const defaultOffice = Math.min(Math.floor((height - 1) / 2), officeContent);
				hubHeight = clampHub(requestedHubHeight ?? height - 1 - defaultOffice);
				dividerY = hubHeight + 1;
			} else {
				officeActive = false;
				draggingDivider = false;
			}
		}
		const capacity = Math.max(0, hubHeight - 2 - reserved);
		if (index < offset) offset = index;
		if (capacity > 0 && index >= offset + capacity)
			offset = index - capacity + 1;
		const paging = pageRows(rows, selectedId, offset, capacity, width);
		offset = paging.offset;
		const page = paging.page;
		visibleLines = paging.lines;
		const color = tty && !options.noColor;
		let frame = render(view.error ? view : { ...view, records: page }, width, hubHeight, color, {
			enabled,
			selectedId: officeActive ? undefined : selectedId,
			notice,
			noticeInFooter,
			chosenLeadName: chosenLeadId ? rows.find((row) => row.id === chosenLeadId)?.name : undefined,
		});
		officeLines = [];
		if (dividerY) {
			const officeHeight = height - dividerY;
			const officeId = office[officeIndex].id;
			const paging = pageRows(office, officeId, officeOffset, officeHeight - 2, width);
			officeOffset = paging.offset;
			officeLines = paging.lines;
			frame += "\n".repeat(hubHeight - (frame.split("\n").length - 1));
			const divider = `─ [/] resize ${"─".repeat(width)}`.slice(0, width);
			frame += `${color ? `\x1b[38;2;${DARK_COLORS.muted.join(";")}m${divider}\x1b[0m` : divider}\n`;
			frame += render({ heading: "Office Leads", records: paging.page }, width, officeHeight, color, {
				enabled: enabled && officeActive,
				selectedId: officeId,
				footer: officeActive ? "Tab:Hub Enter:jump" : "Tab:Office Leads",
			});
		}
		// Avoid making Zellij repaint unchanged frames; dimensions invalidate them.
		if (tty && frame === lastFrame && width === lastWidth && height === lastHeight) return;
		if (tty && lastFrame !== undefined && width === lastWidth && height === lastHeight) {
			// A status/selection change must not clear and repaint the entire pane.
			const before = lastFrame.slice(0, -1).split("\n");
			const after = frame.slice(0, -1).split("\n");
			let update = "";
			for (let i = 0; i < Math.max(before.length, after.length); i++) {
				if (before[i] !== after[i])
					update += `\x1b[${i + 1};1H\x1b[2K${after[i] ?? ""}`;
			}
			process.stdout.write(update);
		} else process.stdout.write((tty ? "\x1b[H\x1b[2J" : "") + frame);
		lastFrame = frame;
		lastWidth = width;
		lastHeight = height;
	};
	// Re-read registry authority after metadata awaits, never dispatch from an old
	// row, confirmation, or duplicate-claim snapshot captured before the query.
	const refreshTarget = (original, guard = () => true) => {
		const fresh = actionView();
		const row = fresh.records?.find((item) => item.id === original.id);
		if (!row || row.pid !== original.pid ||
			row.navigation?.startedAt !== original.navigation?.startedAt ||
			row.navigation?.cwd !== original.navigation?.cwd ||
			row.navigation?.sessionFile !== original.navigation?.sessionFile ||
			row.navigation?.parentId !== original.navigation?.parentId ||
			JSON.stringify(row.navigation?.agy) !== JSON.stringify(original.navigation?.agy) ||
			JSON.stringify(row.navigation?.zellij) !== JSON.stringify(original.navigation?.zellij) ||
			!guard(row, fresh)) return null;
		return { row, rows: fresh.records };
	};
	const launchAgent = async (name, operationOptions, request) => {
		const fresh = actionView();
		const lead = fresh.leadState === "resolved" ? fresh.records?.[0] : undefined;
		if (!lead || fresh.skipped || fresh.truncated || !nameAvailable(options.registry, name))
			return "Create cancelled: lead or name unavailable";
		if (request && (
			Date.now() > request.expires || lead.id !== request.leadId || lead.pid !== request.pid ||
			lead.navigation?.startedAt !== request.startedAt || JSON.stringify(lead.navigation?.zellij) !== request.pane
		)) return "Create cancelled: state changed";
		return navigator.create(name, options.scope.toLowerCase(), lead, fresh.records ?? [], {
			...operationOptions,
			paneLimit,
			bootstrap: request?.bootstrap ?? operationOptions.bootstrap,
			refresh: () => refreshTarget(lead, (_row, latest) => !latest.skipped && !latest.truncated &&
				(!request || Date.now() <= request.expires) && latest.leadState === "resolved" &&
				latest.records[0]?.id === lead.id && nameAvailable(options.registry, name)),
		});
	};
	const chooseLead = (row) => {
		chosenLeadId = row.id;
		notice = `lead: ${row.name}`;
	};
	const operate = async (work, mutation = false, signal) => {
		if (operation || stopped) return { status: "refused", reason: "Sidebar busy or stopped" };
		if (mutation && mutationsInhibited) {
			notice = "Uncertain mutation; inspect panes before recovery";
			draw();
			return { status: "refused", reason: notice };
		}
		const ticket = { controller: new AbortController(), dispatched: false };
		draggingDivider = false;
		operation = ticket;
		const cancel = () => { if (!ticket.dispatched) ticket.controller.abort(); };
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
		focusGeneration++;
		const current = () => !stopped && operation === ticket && !ticket.controller.signal.aborted;
		notice = "Checking pane; n cancels";
		draw();
		try {
			// Let an existing modal read finish, then make a fresh action-time
			// query. Killing its CLI cannot cancel work already on Zellij's server.
			// Never promote that older snapshot into action authorization.
			const background = inspection;
			if (background) await background.promise;
			if (!current()) return { status: "refused", reason: "Cancelled before dispatch" };
			return await work({
				signal: ticket.controller.signal, current,
				onDispatch: () => { ticket.dispatched = true; },
				wasDispatched: () => ticket.dispatched,
				failure: (reason) => {
					if (mutation && ticket.dispatched) mutationsInhibited = true;
					if (current()) notice = reason;
				},
			});
		} catch {
			if (mutation && ticket.dispatched) mutationsInhibited = true;
			if (current()) notice = ticket.dispatched ? "Action outcome uncertain; check panes" : "Navigation unavailable";
			return { status: ticket.dispatched ? "uncertain" : "refused", reason: "Sidebar operation unavailable; inspect panes before retrying" };
		} finally {
			signal?.removeEventListener("abort", cancel);
			if (operation === ticket) operation = undefined;
			if (!stopped) draw();
		}
	};
	const stop = () => {
		if (stopped) return;
		stopped = true;
		mcp?.close();
		operation?.controller.abort();
		inspection?.controller.abort();
		clearInterval(timer);
		clearTimeout(startupTimer);
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		process.off("exit", stop);
		process.stdout.off("resize", draw);
		if (input) {
			process.stdin.off("data", key);
			try {
				process.stdin.setRawMode(Boolean(wasRaw));
			} catch {
				/* terminal disconnected */
			}
			process.stdin.pause();
		}
		setMouse(false);
		if (input && !outputBroken) process.stdout.write("\x1b[?2004l");
		if (tty && !outputBroken) process.stdout.write("\x1b[?25h");
	};
	cleanup = stop;
	const moveOffice = (delta) => { officeIndex = Math.max(0, Math.min(office.length - 1, officeIndex + delta)); };
	const key = async (data) => {
		if (stopped) return;
		const raw = data.toString();
		const events = newAgentName === undefined && !optionsEditor ? parseInput(data) : [];
		// Partial input and unarmed motion/releases cannot interrupt pending actions.
		if (newAgentName === undefined && !optionsEditor && !(creation && raw === "e") &&
			!events.some((event) => draggingDivider || (event.type !== "drag" && event.type !== "release"))) return;
		const revision = ++inputRevision;
		if (operation) {
			if (events.some((event) => event.type === "quit")) { stop(); return; }
			const moves = events.filter((event) => event.type === "move");
			if (moves.length || events.some((event) => event.type === "cancel" || event.type === "lead")) {
				if (operation.dispatched) notice = "Action sent; verifying receipt";
				else {
					operation.controller.abort();
					confirmation = undefined;
					creation = undefined;
					notice = "Action cancelled";
					const rows = view?.records ?? [];
					for (const event of moves) {
						if (officeActive) moveOffice(event.delta);
						else {
							const index = rows.findIndex((row) => row.id === selectedId);
							selectedId = rows[Math.max(0, Math.min(rows.length - 1, index + event.delta))]?.id;
						}
					}
				}
			} else notice = "Action pending; input not queued";
			draw();
			return;
		}
		if (optionsEditor) {
			const editor = optionsEditor;
			if (creation) creation.expires = Date.now() + 10000;
			editor.bytes += Buffer.byteLength(raw);
			if (raw === "\x03" || editor.bytes > 16384 || raw.length > 4096) {
				optionsEditor = undefined; creation = undefined; notice = "Bootstrap options cancelled";
			} else {
				editor.input.handleInput(raw);
				if (optionsEditor === editor) notice = `Options JSON: ${editor.input.getValue().slice(-120)}`;
			}
			draw(); return;
		}
		if (creation && raw === "e") {
			const request = creation;
			const editor = { input: new Input(), bytes: 0 };
			optionsEditor = editor;
			editor.input.setValue("");
			editor.input.onEscape = () => { optionsEditor = undefined; creation = undefined; notice = "Bootstrap options cancelled"; };
			editor.input.onSubmit = (text) => {
				optionsEditor = undefined;
				try {
					const bootstrap = text.trim() ? JSON.parse(text) : {};
					if (!bootstrap || typeof bootstrap !== "object" || Array.isArray(bootstrap) || text.length > 8192) throw new Error();
					creation = { ...request, bootstrap, armedAt: Date.now(), expires: Date.now() + 10000 };
					notice = `${bootstrap.runtime === "agy" ? "Start agy" : "Bootstrap"}? Y/n ${request.name} (e options)`;
				} catch { creation = undefined; notice = "Invalid bootstrap JSON"; }
			};
			notice = "Options JSON: (runtime agy or Pi bootstrap; blank = defaults)";
			draw(); return;
		}
		if (newAgentName !== undefined) {
			const input = data.toString();
			if (input === "\x1b" || input === "\x03") {
				newAgentName = undefined;
				notice = "New agent cancelled";
				draw();
				return;
			}
			if (input === "\x7f" || input === "\b")
				newAgentName = newAgentName.slice(0, -1);
			else if (input === "\r" || input === "\n") {
				const name = newAgentName;
				newAgentName = undefined;
				const fresh = actionView();
				const lead =
					fresh.leadState === "resolved" ? fresh.records?.[0] : undefined;
				if (
					!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) ||
					name.includes("..")
				)
					notice = "Invalid agent name";
				else if (!lead) notice = "Choose a live lead first";
				else if (!nameAvailable(options.registry, name))
					notice = "Name unavailable or registry unreadable";
				else {
					creation = {
						name,
						leadId: lead.id,
						pid: lead.pid,
						startedAt: lead.navigation?.startedAt,
						pane: JSON.stringify(lead.navigation?.zellij),
						armedAt: Date.now(),
						expires: Date.now() + 10000,
					};
					notice = `Default model? Y/n ${name} (e options)`;
				}
				draw();
				return;
			} else if (
				/^[a-zA-Z0-9._-]+$/.test(input) &&
				newAgentName.length + input.length <= 64
			)
				newAgentName += input;
			notice = `Name: ${newAgentName}`;
			draw();
			return;
		}
		if (
			events.some(
				(event) => event.type === "close" || event.type === "confirm",
			) &&
			raw !== "c" &&
			raw !== "y" &&
			raw !== "Y"
		) {
			confirmation = undefined;
			creation = undefined;
			notice = "Use separate confirmation keys";
			draw();
			return;
		}
		const confirmationAtStart = confirmation;
		for (const event of events) {
			// Never replay the rest of an old input batch after newer input arrived
			// while its action was awaiting metadata (including cancellation).
			if (stopped || revision !== inputRevision) return;
			if (creation) {
				// The name-entry Enter cannot be immediately repeated to launch.
				if (event.type === "focus" && Date.now() - creation.armedAt < 300) {
					notice = "Wait; Enter confirms";
					draw();
					continue;
				}
				if (
					((event.type === "confirm" && (raw === "y" || raw === "Y")) ||
						(event.type === "focus" && (raw === "\r" || raw === "\n")))
				) {
					const request = creation;
					creation = undefined;
					await operate(async (operationOptions) => {
						const result = await launchAgent(request.name, operationOptions, request);
						if (result) operationOptions.failure(result);
						if (!operationOptions.current()) return;
						if (!result) notice = `Requested: ${request.name}`;
						if (!result && context) context = { ...context, own: { ...context.own, is_focused: false } };
					}, true);
				} else {
					creation = undefined;
					notice = "New agent cancelled";
				}
				draw();
				continue;
			}
			if (event.type === "quit") {
				stop();
				return;
			}
			if (!enabled) continue;
			if (event.type === "drag") {
				if (draggingDivider && dividerY) {
					requestedHubHeight = clampHub(event.y - 1);
					draw(false);
				}
				continue;
			}
			draggingDivider = false;
			if (event.type === "release") continue;
			if (!confirmation && dividerY && event.type === "resize") {
				requestedHubHeight = clampHub(dividerY - 1 + event.delta);
				draw(false);
				continue;
			}
			if (!confirmation && dividerY && event.type === "click" && event.y === dividerY &&
				event.x >= 1 && event.x < (process.stdout.columns || 80)) {
				draggingDivider = true;
				continue;
			}
			if (!confirmation && event.type === "section" && raw === "\t" && officeLines.length) {
				officeActive = !officeActive;
				notice = "";
				draw(false);
				continue;
			}
			if (event.type === "click" && officeLines.length && event.x >= 1 && event.x < (process.stdout.columns || 80)) {
				const officeId = officeLines[event.y - dividerY - 2];
				if (officeId) {
					confirmation = undefined;
					officeActive = true;
					officeIndex = office.findIndex((row) => row.id === officeId);
					notice = "";
					draw(false);
					continue;
				}
				if (event.y >= 2 && event.y < 2 + visibleLines.length) officeActive = false;
			}
			if (officeActive) {
				if (event.type === "move") {
					moveOffice(event.delta);
					notice = "";
					draw(false);
				} else if (event.type === "focus" && (raw === "\r" || raw === "\n")) {
					const row = office[officeIndex];
					const visible = () => officeActive && officeLines.includes(row.id);
					const refresh = () => visible() ? officeRows(options.registry, leads, identity)[officeIndex]?.target : undefined;
					if (!visible() || !row.target || JSON.stringify(refresh()) !== JSON.stringify(row.target)) {
						notice = "No verified target";
						draw();
					} else await operate(async (options) => {
						const result = await jumpToLeadTab(identity, row.target, refresh, options);
						if (options.current()) notice = result;
					});
				}
				continue;
			}
			if (!view?.records?.length) continue;
			let index = view.records.findIndex((row) => row.id === selectedId);
			if (event.type === "close") {
				if (!visibleLines.includes(selectedId)) continue;
				const original = view.records.find((item) => item.id === selectedId);
				if (!original) continue;
				await operate(async (operationOptions) => {
					const current = await navigator.inspect(operationOptions.signal);
					if (!operationOptions.current()) return;
					if (current) context = current;
					const row = refreshTarget(original, (row) => selectedId === row.id && visibleLines.includes(row.id))?.row;
					const hint = row?.navigation?.zellij;
					if (current?.own.is_focused !== true || !row || !hint || !Number.isSafeInteger(hint.paneId)) {
						notice = "No verified pane to close";
						return;
					}
					confirmation = { id: row.id, pid: row.pid, startedAt: row.navigation?.startedAt,
						name: row.name, status: row.status, session: hint.sessionName, paneId: hint.paneId,
						agy: JSON.stringify(row.navigation?.agy), expires: Date.now() + 5000 };
					notice = `Close #${hint.paneId} [${statusSymbol(row.status)}] Y/n ${row.name}`;
				});
			} else if (event.type === "cancel") {
				if (confirmation) {
					confirmation = undefined;
					notice = "Close cancelled";
				} else if (data.toString() === "n") {
					await operate(async (operationOptions) => {
						const current = await navigator.inspect(operationOptions.signal);
						if (!operationOptions.current()) return;
						if (current) context = current;
						if (current?.own.is_focused === true) { newAgentName = ""; notice = "Name: "; }
						else notice = "Navigation unavailable";
					});
				}
				draw();
			} else if (
				event.type === "confirm" ||
				(confirmation &&
					event.type === "focus" &&
					(raw === "\r" || raw === "\n"))
			) {
				if (!confirmation) continue;
				if (!visibleLines.includes(confirmation.id)) {
					confirmation = undefined;
					notice = "Close cancelled: agent not visible";
					draw();
					continue;
				}
				if (confirmation !== confirmationAtStart) {
					confirmation = undefined;
					notice = "Press c then y separately";
					draw();
					continue;
				}
				const request = confirmation;
				confirmation = undefined;
				const fresh = snapshot(
					options.registry,
					options.scope,
					undefined,
					true,
				);
				const row = fresh.records?.find((item) => item.id === request.id);
				if (Date.now() > request.expires) {
					notice = "Close cancelled: expired";
				} else if (!closeConfirmationMatches(request, row)) {
					notice = "Close cancelled: agent changed";
				} else {
					await operate(async (operationOptions) => {
						const result = await navigator.close(row, fresh.records ?? [], undefined, {
							...operationOptions,
							refresh: () => refreshTarget(row, (latest) => visibleLines.includes(latest.id) && closeConfirmationMatches(request, latest)),
						});
						if (result) operationOptions.failure(result);
						else if (operationOptions.current()) notice = `Pane closed: ${row.name}`;
					}, true);
				}
				draw();
			} else if (event.type === "lead") {
				if (!visibleLines.includes(selectedId)) continue;
				confirmation = undefined;
				const row = view.records.find((item) => item.id === selectedId);
				if (!row) {
					notice = "selected agent left the registry";
					draw();
					continue;
				}
				chooseLead(row);
				draw();
			} else if (event.type === "move") {
				confirmation = undefined;
				index = Math.max(
					0,
					Math.min(view.records.length - 1, index + event.delta),
				);
				selectedId = view.records[index].id;
				notice = "";
				draw();
			} else if (event.type === "focus" || event.type === "click") {
				confirmation = undefined;
				if (event.type === "click") {
					if (
						event.x < 1 ||
						event.x >= (process.stdout.columns || 80) ||
						event.y < 2 ||
						event.y >= 2 + visibleLines.length
					)
						continue;
					selectedId = visibleLines[event.y - 2];
				}
				if (!visibleLines.includes(selectedId)) continue;
				const fresh = snapshot(
					options.registry,
					options.scope,
					undefined,
					true,
				);
				const row = fresh.records?.find((item) => item.id === selectedId);
				if (!row) {
					notice = "selected agent left the registry";
					draw();
					continue;
				}
				await operate(async (operationOptions) => {
					const result = await navigator.focus(row, fresh.records ?? [], undefined, {
						...operationOptions,
						refresh: () => refreshTarget(row, (latest) => selectedId === latest.id && visibleLines.includes(latest.id)),
					});
					if (!operationOptions.current()) return;
					notice = result ?? "";
					if (!result && context) context = { ...context, own: { ...context.own, is_focused: false } };
				});
			}
		}
	};
	const refresh = () => {
		draw();
		if (inspection || operation || stopped || !identity) return;
		// No unsolicited metadata scans at startup/idle, or concurrent with an action.
		if (newAgentName === undefined && !creation && !confirmation) return;
		const check = { controller: new AbortController(), promise: undefined };
		inspection = check;
		const generation = focusGeneration;
		check.promise = navigator.inspect(check.controller.signal, true).then((result) => {
			if (!stopped && !operation && !check.controller.signal.aborted && generation === focusGeneration) {
				const wasEnabled = enabled;
				// Failed modal checks cancel arming without disabling display/input.
				context = result ?? (context
					? { ...context, own: { ...context.own, is_focused: false } }
					: null);
				enabled = Boolean(context);
				setMouse(enabled);
				if (!startupPaused || enabled !== wasEnabled) draw(false);
			}
		}).finally(() => { if (inspection === check) inspection = undefined; });
	};
	const startMcp = async () => {
		if (!input || !identity) throw new Error("MCP requires a verified interactive Zellij sidebar");
		const { readMcpConfig, startHubMcp } = await import("./pi-agents-pane-mcp.mjs");
		const config = readMcpConfig(options["mcp-config"]);
		paneLimit = config.maxPanes;
		let tabId;
		const readView = async (operationOptions) => {
			const current = await navigator.inspect(operationOptions.signal);
			if (!operationOptions.current() || !current || current.own.tab_id !== tabId) return null;
			const fresh = actionView();
			if (fresh.error || fresh.skipped || fresh.truncated) return null;
			const rows = fresh.records.filter((row) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(row.id) &&
				!navigator.check(row, fresh.records, current, Date.now(), { tabId }));
			return { rows, leadId: fresh.leadState === "resolved" ? fresh.records[0]?.id : undefined };
		};
		const dispatch = (work, mutation = false, signal) => {
			if (newAgentName !== undefined || creation || confirmation)
				return { status: "refused", reason: "Human interaction in progress" };
			return operate(work, mutation, signal);
		};
		const withAgent = (agentId, signal, work) => dispatch(async (operationOptions) => {
			const row = (await readView(operationOptions))?.rows.find((row) => row.id === agentId);
			return row ? work(row) : { status: "refused", reason: "No verified agent in this tab" };
		}, false, signal);
		const started = await operate(async (operationOptions) => {
			const current = await navigator.inspect(operationOptions.signal);
			if (!operationOptions.current() || !current || current.own.exited === true ||
				current.own.is_selectable === false || current.own.is_suppressed === true) throw new Error("Sidebar unavailable");
			tabId = current.own.tab_id;
			mcp = await startHubMcp(config, {
				list: (signal) => dispatch(async (operationOptions) => {
					const fresh = await readView(operationOptions);
					if (!fresh) return { status: "refused", reason: "Tab or registry unavailable" };
					return {
						status: "ok", scope: options.scope, tab_id: tabId,
						mutations_inhibited: mutationsInhibited, truncated: fresh.rows.length > 32,
						agents: fresh.rows.slice(0, 32).map((row) => ({
							id: row.id, name: row.name.slice(0, 128),
							status: row.status.slice(0, 32), lead: row.id === fresh.leadId,
							model: row.model.slice(0, 256), session_id: row.sessionId,
						})),
					};
				}, false, signal),
				create: ({ name, instance_id: _instance, request_id: _request, ...bootstrap }, signal) => dispatch(async (operationOptions) => {
					const error = await launchAgent(name, { ...operationOptions, tabId, bootstrap });
					if (error) {
						operationOptions.failure(error);
						return { status: operationOptions.wasDispatched() ? "uncertain" : "refused", reason: error };
					}
					notice = `Requested: ${name}`;
					return { status: "pane_created", name, registration: "not_yet_verified" };
				}, true, signal),
				lead: ({ agent_id }, signal) => withAgent(agent_id, signal, (row) => {
					chooseLead(row);
					return { status: "ok", agent_id: row.id };
				}),
				close: ({ agent_id }, signal) => withAgent(agent_id, signal, (row) => {
					selectedId = row.id;
					initialized = true;
					notice = `Close requested: ${row.name}; press c then y`;
					return { status: "confirmation_required", agent_id: row.id };
				}),
			}, randomUUID());
			if (!operationOptions.current()) { mcp.close(); throw new Error("Sidebar stopped"); }
			notice = "Sidebar MCP enabled (tab-scoped)";
			return { status: "ok" };
		});
		if (started?.status !== "ok") throw new Error("MCP startup refused");
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	process.on("exit", stop);
	process.stdout.on("resize", draw);
	if (input) {
		process.stdin.setRawMode(true);
		process.stdout.write("\x1b[?2004h");
		process.stdin.resume();
		process.stdin.on("data", key);
	}
	if (tty) process.stdout.write("\x1b[?25l");
	refresh();
	if (startupPaused) {
		startupTimer = setTimeout(() => {
			startupPaused = false;
			refresh();
			timer = setInterval(refresh, options.interval * 1000);
		}, options.startupDelay * 1000);
	} else {
		timer = setInterval(refresh, options.interval * 1000);
	}
	if (options["mcp-config"]) void startMcp().catch(() => {
		process.stderr.write("Sidebar MCP unavailable; verify private config, tab identity, and loopback port\n");
		process.exitCode = 2;
		stop();
	});
}
