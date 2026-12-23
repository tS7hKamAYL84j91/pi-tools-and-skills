import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { ownPaneIdentity, paneIdentity } from "../../extensions/pi-agent-hub/registry/zellij-pane.mjs";

interface PaneFixture {
	id: number;
	tab_id: number;
	is_plugin: boolean;
	is_focused?: boolean;
	is_floating?: boolean;
	pane_cwd?: string;
	exited?: boolean;
	is_suppressed?: boolean;
	is_selectable?: boolean;
}
interface RowFixture {
	id: string;
	name: string;
	state: string;
	status: string;
	heartbeat: number;
	navigation: { cwd: string; parentId?: string; zellij?: { sessionName: string; paneId: number | string } };
}
interface NavModule {
	createNavigator(
		identity: { sessionName: string; paneId: number } | undefined,
		runner: (args: string[]) => string | Promise<string>,
	): {
		inspect(): Promise<{ own: { is_focused: boolean } } | null>;
		focus(row: RowFixture, rows: RowFixture[], now?: number): Promise<string | null>;
		close(row: RowFixture, rows: RowFixture[], now?: number, opts?: Record<string, unknown>): Promise<string | null>;
		create(name: string, scope: string, row: RowFixture, rows: RowFixture[], opts?: Record<string, unknown>): Promise<string | null>;
		check(row: RowFixture, rows: RowFixture[], context: unknown, now?: number, opts?: Record<string, unknown>): string | null;
	};
	inputParser(officeLeads?: boolean): (chunk: string) => Array<Record<string, unknown>>;
}

const { createNavigator, inputParser } = (await import(
	pathToFileURL(resolve("agent-hub-pane/pi-agents-pane-navigation.mjs")).href
)) as NavModule;

function makeFixture() {
	const calls: string[][] = [];
	const panes: PaneFixture[] = [
		{ id: 99, tab_id: 1, is_plugin: false, is_focused: true, pane_cwd: "/view" },
		{ id: 2, tab_id: 1, is_plugin: false, is_focused: false, pane_cwd: "/work" },
		{ id: 3, tab_id: 2, is_plugin: false, is_focused: false, pane_cwd: "/work" },
	];
	const row: RowFixture = {
		id: "agent", name: "agent", state: "live", status: "waiting", heartbeat: 1000,
		navigation: { cwd: "/work", zellij: { sessionName: "session", paneId: 2 } },
	};
	const identity = { sessionName: "session", paneId: 99 };
	const runner = (args: string[]) => { calls.push(args); return JSON.stringify(panes); };
	return { calls, panes, row, identity, runner };
}

it("captures only valid terminal identity for an interactive non-child agent", () => {
	const env = { inside: "0", sessionName: "session", paneId: "terminal_2", interactive: true };
	expect(ownPaneIdentity(env)).toEqual({ sessionName: "session", paneId: 2 });
	expect(ownPaneIdentity({ ...env, interactive: false })).toBeUndefined();
	expect(ownPaneIdentity({ ...env, parentId: "parent" })).toBeUndefined();
	expect(ownPaneIdentity({ ...env, inside: undefined })).toBeUndefined();
});

it.each(["plugin_2", "../../x", "2; rm -rf", "2\n", "-1", "9007199254740992"])("rejects invalid terminal identity %j", (id) => {
	expect(paneIdentity("session", id)).toBeUndefined();
});

it("closes only the uniquely validated same-tab terminal", async () => {
	const { calls, panes, row, identity } = makeFixture();
	const run = (args: string[]) => {
		calls.push(args);
		if (args.includes("close-pane")) panes.splice(1, 1);
		return JSON.stringify(panes);
	};
	const result = await createNavigator(identity, run).close(row, [row], 1001);
	expect({ result, calls }).toEqual({
		result: null,
		calls: [
			["--session", "session", "action", "list-panes", "--json", "--all"],
			["--session", "session", "action", "close-pane", "--pane-id", "terminal_2"],
			["--session", "session", "action", "list-panes", "--json", "--all"],
		],
	});
});

it("does not report success when close returns zero but leaves pane present", async () => {
	const { row, identity, runner } = makeFixture();
	expect(await createNavigator(identity, runner).close(row, [row], 1001)).toBe("Close not verified");
});

it("reports an unverifiable close if the second listing fails", async () => {
	const { row, identity, runner } = makeFixture();
	let listed = 0;
	const run = (args: string[]) => {
		if (args.includes("list-panes") && ++listed === 2) throw new Error("private failure");
		return runner(args);
	};
	expect(await createNavigator(identity, run).close(row, [row], 1001)).toBe("Close not verified");
});

it.each(["not json", "{", "", "{}"])("fails closed if post-close listing is malformed: %j", async (bad) => {
	const { row, identity, runner } = makeFixture();
	let listed = 0;
	const run = (args: string[]) => {
		if (args.includes("list-panes") && ++listed === 2) return bad;
		return runner(args);
	};
	expect(await createNavigator(identity, run).close(row, [row], 1001)).toBe("Close not verified");
});

it("never closes a duplicate or stale target", async () => {
	const { calls, row, identity, runner } = makeFixture();
	const nav = createNavigator(identity, runner);
	const duplicate = await nav.close(row, [row, { ...row, id: "other" }], 1001);
	row.heartbeat = -40000;
	const stale = await nav.close(row, [row], 1001);
	expect({ duplicate, stale, closed: calls.filter((a) => a.includes("close-pane")) }).toEqual({
		duplicate: "ambiguous agent pane",
		stale: "agent observation is stale",
		closed: [],
	});
});

it("creates a floating named agent in the verified lead tab without a model override", async () => {
	const { calls, panes, row, identity } = makeFixture();
	row.heartbeat = Date.now();
	const run = (args: string[]) => {
		calls.push(args);
		if (args.includes("new-pane")) {
			panes.push({ id: 40, tab_id: 1, is_plugin: false, is_floating: true });
			return "terminal_40\n";
		}
		return args.includes("are-floating-panes-visible") ? "false" : JSON.stringify(panes);
	};
	const result = await createNavigator(identity, run).create("worker-1", "lead", row, [row]);
	const launchIdx = calls.findIndex((a) => a.includes("new-pane"));
	expect({
		result,
		launch: calls[launchIdx],
		preflightInspections: calls.slice(0, launchIdx).filter((a) => a.includes("list-panes")).length,
	}).toEqual({
		result: null,
		preflightInspections: 1,
		launch: [
			"--session", "session", "action", "new-pane", "--tab-id", "1", "--floating", "--cwd", "/work", "--name", "worker-1", "--",
			"env", "-u", "MATRIX_ACCESS_TOKEN", "-u", "MATRIX_BOT_TOKEN", "-u", "MATRIX_BOT_PASSWORD", "-u", "MATRIX_RECOVERY_PASSPHRASE",
			"-u", "AGENTMAIL_API_KEY", "-u", "HUB_SIDEBAR_TOKEN", "-u", "PI_PANOPTICON_PARENT_ID", "-u", "PI_CODING_AGENT_SESSION_DIR",
			"-u", "PI_SUBAGENTS_PARENT_CHANNEL", "PI_MATRIX_DISABLED=1", "PI_PANOPTICON_NAMESPACE=lead", "PI_PANOPTICON_SPAWN_NAME=worker-1",
			"pi", "--name", "worker-1",
		],
	});
});

it.each(["lead", "agent", "../bad", "bad;cmd", "--model", ""])("refuses duplicate or invalid new-agent name %j without launching", async (name) => {
	const { calls, row, identity, runner } = makeFixture();
	const result = await createNavigator(identity, runner).create(name, "lead", row, [row]);
	expect(result).toBeTruthy();
	expect(calls.filter((a) => a.includes("new-pane"))).toEqual([]);
});

it("does not launch for stale leads, other tabs or launch errors", async () => {
	const { calls, panes, row, identity, runner } = makeFixture();
	row.heartbeat = Date.now();
	const nav = createNavigator(identity, runner);
	row.state = "stale";
	const stale = await nav.create("worker", "lead", row, [row]);
	row.state = "live";
	if (panes[1]) panes[1].tab_id = 2;
	const other = await nav.create("worker", "lead", row, [row]);
	expect(stale).toBeTruthy();
	expect(other).toBeTruthy();
	expect(calls.filter((a) => a.includes("new-pane"))).toEqual([]);
});

it("same-tab exact identity focuses only terminal_2 with fixed argv", async () => {
	const { calls, row, identity, runner } = makeFixture();
	const result = await createNavigator(identity, runner).focus(row, [row], 1001);
	expect({ result, calls }).toEqual({
		result: null,
		calls: [
			["--session", "session", "action", "list-panes", "--json", "--all"],
			["--session", "session", "action", "focus-pane-id", "terminal_2"],
		],
	});
});

const REFUSE_CASES: ReadonlyArray<[string, (f: ReturnType<typeof makeFixture>) => void]> = [
	["cross-tab", ({ row }) => { if (row.navigation.zellij) row.navigation.zellij.paneId = 3; }],
	["cross-session", ({ row }) => { if (row.navigation.zellij) row.navigation.zellij.sessionName = "other"; }],
	["plugin", ({ panes }) => { if (panes[1]) panes[1].is_plugin = true; }],
	["no pane", ({ panes }) => { panes.splice(1, 1); }],
	["duplicate id across tabs", ({ panes }) => { if (panes[2]) panes[2].id = 2; }],
	["own pane", ({ row }) => { if (row.navigation.zellij) row.navigation.zellij.paneId = 99; }],
	["headless child", ({ row }) => { row.navigation.parentId = "parent"; }],
	["dead process", ({ row }) => { row.state = "stale"; }],
	["unknown process", ({ row }) => { row.state = "unknown"; }],
	["terminated", ({ row }) => { row.status = "terminated"; }],
	["old heartbeat", ({ row }) => { row.heartbeat = -30000; }],
	["future heartbeat", ({ row }) => { row.heartbeat = 2000; }],
	["changed cwd", ({ panes }) => { if (panes[1]) panes[1].pane_cwd = "/different"; }],
	["missing metadata", ({ row }) => { delete row.navigation.zellij; }],
	["view unfocused", ({ panes }) => { if (panes[0]) panes[0].is_focused = false; }],
	["own pane ambiguous", ({ panes }) => { if (panes[0]) panes.push({ ...panes[0], tab_id: 2 }); }],
];

it.each(REFUSE_CASES)("refuses %s without a focus invocation", async (_label, mutate) => {
	const f = makeFixture();
	mutate(f);
	const result = await createNavigator(f.identity, f.runner).focus(f.row, [f.row], 1001);
	expect(result).toBeTruthy();
	expect(f.calls.filter((a) => a.includes("focus-pane-id"))).toEqual([]);
});

it("reveals a hidden floating target and treats the tiled view as unfocused afterwards", async () => {
	const { calls, panes, row, identity } = makeFixture();
	if (panes[0]) panes[0].is_floating = false;
	if (panes[1]) { panes[1].is_floating = true; panes[1].is_focused = true; }
	let visible = false;
	const run = (args: string[]) => {
		calls.push(args);
		if (args.includes("are-floating-panes-visible")) {
			if (!visible) throw Object.assign(new Error(), { status: 2, stdout: "", stderr: "false\n" });
			return "true\n";
		}
		if (args.includes("focus-pane-id")) { visible = true; return ""; }
		return JSON.stringify(panes);
	};
	const nav = createNavigator(identity, run);
	const before = (await nav.inspect())?.own.is_focused;
	const result = await nav.focus(row, [row], 1001);
	const after = (await nav.inspect())?.own.is_focused;
	const again = await nav.focus(row, [row], 1001);
	expect({ before, result, after, again, focus: calls.filter((a) => a.includes("focus-pane-id")) }).toEqual({
		before: true, result: null, after: false, again: "navigation unavailable",
		focus: [["--session", "session", "action", "focus-pane-id", "terminal_2"]],
	});
});

it.each(["error", "invalid-response"])("disables navigation when floating-layer visibility is %s", async (mode) => {
	const { calls, panes, row, identity } = makeFixture();
	if (panes[1]) panes[1].is_floating = true;
	const nav = createNavigator(identity, (args) => {
		calls.push(args);
		if (args.includes("are-floating-panes-visible")) {
			if (mode === "error") throw Object.assign(new Error("private"), { status: 2, stdout: "", stderr: "private" });
			return "unknown";
		}
		return JSON.stringify(panes);
	});
	expect({ result: await nav.focus(row, [row], 1001), focus: calls.filter((a) => a.includes("focus-pane-id")) })
		.toEqual({ result: "navigation unavailable", focus: [] });
});

it.each(["exited", "is_suppressed"] as const)("refuses %s targets even with a fresh record", async (flag) => {
	const { calls, panes, row, identity, runner } = makeFixture();
	if (panes[1]) panes[1][flag] = true;
	const result = await createNavigator(identity, runner).focus(row, [row], 1001);
	expect({ result, focus: calls.filter((a) => a.includes("focus-pane-id")) })
		.toEqual({ result: "pane is unavailable", focus: [] });
});

it("skips floating-layer queries when the Hub pane is already unfocused", async () => {
	const { calls, panes, row, identity, runner } = makeFixture();
	if (panes[0]) panes[0].is_focused = false;
	if (panes[1]) panes[1].is_floating = true;
	const result = await createNavigator(identity, runner).focus(row, [row], 1001);
	expect({ result, calls }).toEqual({
		result: "navigation unavailable",
		calls: [["--session", "session", "action", "list-panes", "--json", "--all"]],
	});
});

it("reports a failed close without retry or leaking stderr", async () => {
	const { calls, panes, row, identity } = makeFixture();
	const nav = createNavigator(identity, (args) => {
		calls.push(args);
		if (args.includes("close-pane")) throw new Error("private stderr");
		return JSON.stringify(panes);
	});
	const result = await nav.close(row, [row], 1001);
	expect({ result, closed: calls.filter((a) => a.includes("close-pane")) }).toEqual({
		result: "pane gone or close failed",
		closed: [["--session", "session", "action", "close-pane", "--pane-id", "terminal_2"]],
	});
});

it("refuses duplicate self-reported pane claims", async () => {
	const { calls, row, identity, runner } = makeFixture();
	const result = await createNavigator(identity, runner).focus(row, [row, { ...row, id: "other" }], 1001);
	expect({ result, calls: calls.length }).toEqual({ result: "ambiguous agent pane", calls: 1 });
});

it("missing env makes no invocation; unavailable executable/listing fails quietly", async () => {
	const { calls, identity, runner } = makeFixture();
	const missing = await createNavigator(undefined, runner).inspect();
	const failed = await createNavigator(identity, () => { throw new Error("private stderr"); }).inspect();
	expect({ missing, failed, calls }).toEqual({ missing: null, failed: null, calls: [] });
});

it("focus failure reports a bounded notice, never raw stderr", async () => {
	const { row, identity, runner } = makeFixture();
	const nav = createNavigator(identity, (args) => {
		if (args.includes("focus-pane-id")) throw new Error("private stderr");
		return runner(args);
	});
	expect(await nav.focus(row, [row], 1001)).toBe("pane gone or focus failed");
});

it("accepts normalized terminal metadata without changing the target", async () => {
	const { calls, row, identity, runner } = makeFixture();
	if (row.navigation.zellij) row.navigation.zellij.paneId = "terminal_2";
	const result = await createNavigator(identity, runner).focus(row, [row], 1001);
	expect({ result, target: calls.at(-1)?.at(-1) }).toEqual({ result: null, target: "terminal_2" });
});

it.each(
	[
		["\x1b[200~", `qj\r${"x".repeat(10000)}`, "\x1b[201~"],
		["\x1b[<", `${"a".repeat(10000)}qj\r`],
		["\x1b]52;", "qj\r", "\x07"],
		["\x1bP", "qj\r", "\x1b\\"],
	].map((chunks) => ({ chunks })),
)("does not turn pasted or malformed terminal payloads into actions", ({ chunks }) => {
	const parse = inputParser();
	expect(chunks.flatMap((c) => parse(c))).toEqual([]);
});

it("delegates creation only to a pinned tab without weakening keyboard close confirmation", async () => {
	const { calls, panes, row, identity } = makeFixture();
	row.heartbeat = Date.now();
	if (panes[0]) panes[0].is_focused = false;
	const run = async (args: string[]) => {
		calls.push(args);
		if (args.includes("new-pane")) {
			panes.push({ id: 7, tab_id: 1, is_plugin: false, is_floating: true });
			return "terminal_7";
		}
		return JSON.stringify(panes);
	};
	const nav = createNavigator(identity, run);
	const keyboard = await nav.create("worker", "lead", row, [row]);
	const close = await nav.close(row, [row], Date.now(), { tabId: 1 });
	const limited = await nav.create("worker", "lead", row, [row], { tabId: 1, paneLimit: 2 });
	const created = await nav.create("worker", "lead", row, [row], { tabId: 1, paneLimit: 4 });
	if (panes[0]) panes[0].tab_id = 2;
	const moved = await nav.create("other", "lead", row, [row], { tabId: 1 });
	expect({
		keyboard, close, limited, created, moved,
		launches: calls.filter((a) => a.includes("new-pane")).length,
		closes: calls.filter((a) => a.includes("close-pane")).length,
	}).toEqual({
		keyboard: "navigation unavailable", close: "navigation unavailable", limited: "Tab pane limit reached",
		created: null, moved: "navigation unavailable", launches: 1, closes: 0,
	});
});

it.each([
	{ tabId: 1, own: {}, expected: null },
	{ tabId: 0, own: {}, expected: "navigation unavailable" },
	{ tabId: -1, own: {}, expected: "navigation unavailable" },
	{ tabId: 1.5, own: {}, expected: "navigation unavailable" },
	{ tabId: "1", own: {}, expected: "navigation unavailable" },
	{ tabId: 1, own: { exited: true }, expected: "navigation unavailable" },
	{ tabId: 1, own: { is_selectable: false }, expected: "navigation unavailable" },
	{ tabId: 1, own: { is_suppressed: true }, expected: "navigation unavailable" },
])("checks delegated tab and sidebar availability: %j", ({ tabId, own, expected }) => {
	const { panes, row, identity, runner } = makeFixture();
	const nav = createNavigator(identity, runner);
	const context = { panes, own: { ...panes[0], is_focused: false, ...own } };
	expect(nav.check(row, [row], context, 1001, { tabId })).toBe(expected);
});

it("only decodes divider resize and mouse motion in Office Leads mode", () => {
	const input = "[]\x1b[<0;2;8M\x1b[<32;2;6M\x1b[<0;2;6m\x1b[<4;2;6m";
	expect([inputParser(true)(input), inputParser()(input)]).toEqual([
		[
			{ type: "resize", delta: -1 },
			{ type: "resize", delta: 1 },
			{ type: "click", x: 2, y: 8 },
			{ type: "drag", x: 2, y: 6 },
			{ type: "release" },
			{ type: "release" },
		],
		[{ type: "click", x: 2, y: 8 }],
	]);
});

it("incrementally parses arrows, mouse press/release and keyboard controls", () => {
	const parse = inputParser();
	const events = [
		...parse("\x1b["), ...parse("Bj"), ...parse("\x1b[<0;5;"), ...parse("3M\x1b[<0;5;3m"), ...parse("k\r"), ...parse("q"),
	];
	expect(events).toEqual([
		{ type: "move", delta: 1 },
		{ type: "move", delta: 1 },
		{ type: "click", x: 5, y: 3 },
		{ type: "move", delta: -1 },
		{ type: "focus" },
		{ type: "quit" },
	]);
});
