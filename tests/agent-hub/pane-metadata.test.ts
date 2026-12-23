import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

interface PaneRow {
	id: number;
	is_plugin: boolean;
	tab_id: number;
	is_focused: boolean;
	is_floating?: boolean;
	exited?: boolean;
}
interface TabMeta {
	tab_id: number;
	position: number;
	name: string;
	selectable_tiled_panes_count?: number;
	selectable_floating_panes_count?: number;
	are_floating_panes_visible?: boolean | string;
}
interface NavModule {
	parsePaneTable(table: string, tabs: TabMeta[]): PaneRow[] | null;
	createNavigator(
		identity: { sessionName: string; paneId: number },
		runner: (args: string[]) => string | Promise<string>,
	): {
		inspect(signal?: AbortSignal, advisory?: boolean): Promise<{ own: { is_focused: boolean } } | null>;
		focus(
			row: Record<string, unknown>,
			rows: Record<string, unknown>[],
			now?: number,
			options?: { signal?: AbortSignal; refresh?: () => unknown },
		): Promise<string | null>;
		close(row: Record<string, unknown>, rows: Record<string, unknown>[]): Promise<string | null>;
	};
}

const nav = (await import(pathToFileURL(resolve("agent-hub-pane/pi-agents-pane-navigation.mjs")).href)) as NavModule;
const { parsePaneTable, createNavigator } = nav;

const HEADER = "TAB_ID  TAB_POS  TAB_NAME  PANE_ID  TYPE  TITLE  FOCUSED  FLOATING  EXITED";
const BASE_TABS = (): TabMeta[] => [{
	tab_id: 1, position: 0, name: "tab  with spaces",
	selectable_tiled_panes_count: 1, selectable_floating_panes_count: 1, are_floating_panes_visible: false,
}];
const BASE_LINES = (): string[] => [
	"1  0  tab  with spaces  terminal_99  terminal  Hub  true  false  false",
	"1  0  tab  with spaces  terminal_2  terminal  worker  title  false  true  false",
];
const makeTable = (header = HEADER, lines = BASE_LINES()) => `${header}\n${lines.join("\n")}\n`;

it("anchors unescaped tab names to structured metadata and validates per-layer counts", () => {
	expect(parsePaneTable(makeTable(), BASE_TABS())).toEqual([
		{ id: 99, is_plugin: false, tab_id: 1, is_focused: true, is_floating: false, exited: false },
		{ id: 2, is_plugin: false, tab_id: 1, is_focused: false, is_floating: true, exited: false },
	]);
});

const MALFORMED_CASES: ReadonlyArray<[string, (state: { header: string; lines: string[]; tabs: TabMeta[] }) => void]> = [
	["bad header", (s) => { s.header = "bad header"; }],
	["tab pos mismatch", (s) => { s.lines[0] = (s.lines[0] ?? "").replace("1  0", "1  9"); }],
	["tab name mismatch", (s) => { s.lines[0] = (s.lines[0] ?? "").replace("tab  with spaces", "different tab"); }],
	["duplicate pane id", (s) => { s.lines[1] = (s.lines[1] ?? "").replace("terminal_2", "terminal_99"); }],
	["plugin id mismatch", (s) => { s.lines[1] = (s.lines[1] ?? "").replace("terminal_2", "plugin_2"); }],
	["title injects pane token", (s) => { s.lines[1] = (s.lines[1] ?? "").replace("worker  title", "x  terminal_777  terminal  fake"); }],
	["title injects newline row", (s) => { s.lines[1] = (s.lines[1] ?? "").replace("worker  title", "x  true  false  false\n1  0  tab  with spaces  terminal_777  terminal  fake"); }],
	["extra row beyond count", (s) => { s.lines.push("1  0  tab  with spaces  terminal_777  terminal  fake  true  false  false"); }],
	["missing row below count", (s) => { s.lines.pop(); }],
	["tab name newline spoof", (s) => { if (s.tabs[0]) s.tabs[0].name += "\nspoof"; }],
	["floating count mismatch", (s) => { if (s.tabs[0]) s.tabs[0].selectable_floating_panes_count = 0; }],
	["missing tiled count", (s) => { if (s.tabs[0]) delete s.tabs[0].selectable_tiled_panes_count; }],
	["non-boolean floating visibility", (s) => { if (s.tabs[0]) s.tabs[0].are_floating_panes_visible = "false"; }],
	["duplicate tab entry", (s) => { if (s.tabs[0]) s.tabs.push({ ...s.tabs[0] }); }],
	["unsafe integer pane id", (s) => { s.lines[1] = (s.lines[1] ?? "").replace("terminal_2", "terminal_9007199254740992"); }],
	["ANSI escape in title", (s) => { s.lines[1] = (s.lines[1] ?? "").replace("worker  title", "\x1b[31mworker"); }],
];

it.each(MALFORMED_CASES)("rejects ambiguous, injected, stale or unsupported table metadata: %s", (_label, mutate) => {
	const state = { header: HEADER, lines: BASE_LINES(), tabs: BASE_TABS() };
	mutate(state);
	expect(parsePaneTable(makeTable(state.header, state.lines), state.tabs)).toBeNull();
});

it("uses only cheap tab JSON and pane table for advisory focus checks", async () => {
	const calls: string[][] = [];
	const tabs = BASE_TABS();
	const table = makeTable();
	const context = await createNavigator({ sessionName: "S", paneId: 99 }, (args) => {
		calls.push(args);
		return args.includes("list-tabs") ? JSON.stringify(tabs) : table;
	}).inspect(undefined, true);
	expect({ focused: context?.own.is_focused, calls }).toEqual({
		focused: true,
		calls: [
			["--session", "S", "action", "list-tabs", "--json"],
			["--session", "S", "action", "list-panes", "--state", "--tab"],
		],
	});
});

it("handles Zellij's suppressed plugin row without promoting the projection to authority", () => {
	const withPlugin = `${HEADER}\n1  0  tab  with spaces  plugin_0  plugin  (.) - zellij:link  false  false  false\n${BASE_LINES().join("\n")}\n`;
	expect(parsePaneTable(withPlugin, BASE_TABS())?.map((p) => p.id)).toEqual([0, 99, 2]);
});

it("never uses an advisory positive focus hint to authorize an action", async () => {
	const calls: string[][] = [];
	const tabs = BASE_TABS();
	const table = makeTable();
	const row = { id: "agent", state: "live", status: "waiting", heartbeat: Date.now(), navigation: { cwd: "/work", zellij: { sessionName: "S", paneId: 2 } } };
	const navigator = createNavigator({ sessionName: "S", paneId: 99 }, (args) => {
		calls.push(args);
		if (args.includes("list-tabs")) return JSON.stringify(tabs);
		return args.includes("--all")
			? JSON.stringify([{ id: 99, tab_id: 1, is_plugin: false, is_focused: false }, { id: 2, tab_id: 1, is_plugin: false, pane_cwd: "/work" }])
			: table;
	});
	const advisory = await navigator.inspect(undefined, true);
	const result = await navigator.focus(row, [row]);
	expect({ hint: advisory?.own.is_focused, result, mutations: calls.filter((a) => a.includes("focus-pane-id")).length })
		.toEqual({ hint: true, result: "navigation unavailable", mutations: 0 });
});

it("falls back to full structured metadata on table ambiguity, never approximates focus", async () => {
	const calls: string[][] = [];
	const tabs = BASE_TABS();
	const table = makeTable();
	const lines = BASE_LINES();
	const context = await createNavigator({ sessionName: "S", paneId: 99 }, (args) => {
		calls.push(args);
		if (args.includes("list-tabs")) return JSON.stringify(tabs);
		return args.includes("--all")
			? JSON.stringify([{ id: 99, tab_id: 1, is_plugin: false, is_focused: false }])
			: `${table}${lines[0]}\n`;
	}).inspect(undefined, true);
	expect({ focused: context?.own.is_focused, full: calls.filter((a) => a.includes("--all")).length })
		.toEqual({ focused: false, full: 1 });
});

it.each([false, true])("stops cancelled metadata chains without launching another query (advisory=%s)", async (advisory) => {
	const calls: string[][] = [];
	const controller = new AbortController();
	const tabs = BASE_TABS();
	const result = await createNavigator({ sessionName: "S", paneId: 99 }, (args) => {
		calls.push(args);
		controller.abort();
		return JSON.stringify(args.includes("list-tabs") ? tabs : [{ id: 99, tab_id: 1, is_plugin: false, is_focused: true }, { id: 2, tab_id: 1, is_plugin: false, is_floating: true }]);
	}).inspect(controller.signal, advisory);
	expect({ result, calls: calls.length }).toEqual({ result: null, calls: 1 });
});

it("keeps actual pane cwd and unselectable-pane receipts on full JSON", async () => {
	const calls: string[][] = [];
	const panes: Array<Record<string, unknown>> = [
		{ id: 99, tab_id: 1, is_plugin: false, is_focused: true },
		{ id: 2, tab_id: 1, is_plugin: false, pane_cwd: "/work" },
	];
	const row = { id: "agent", state: "live", status: "waiting", heartbeat: Date.now(), navigation: { cwd: "/work", zellij: { sessionName: "S", paneId: 2 } } };
	const result = await createNavigator({ sessionName: "S", paneId: 99 }, (args) => {
		calls.push(args);
		if (args.includes("close-pane") && panes[1]) panes[1].is_selectable = false;
		return JSON.stringify(panes);
	}).close(row, [row]);
	expect({ result, full: calls.filter((a) => a.includes("--all")).length, fast: calls.some((a) => a.includes("--state")) })
		.toEqual({ result: "Close not verified", full: 2, fast: false });
});

it.each(["cancel", "duplicate", "expired", "changed-cwd"])("revalidates %s after an asynchronous preflight before dispatch", async (mode) => {
	const calls: string[][] = [];
	const controller = new AbortController();
	const panes = [{ id: 99, tab_id: 1, is_plugin: false, is_focused: true }, { id: 2, tab_id: 1, is_plugin: false, pane_cwd: "/work" }];
	const row = { id: "agent", state: "live", status: "waiting", heartbeat: Date.now(), navigation: { cwd: "/work", zellij: { sessionName: "S", paneId: 2 } } };
	const rows = [row];
	const result = await createNavigator({ sessionName: "S", paneId: 99 }, async (args) => {
		calls.push(args);
		await Promise.resolve();
		if (mode === "cancel") controller.abort();
		if (mode === "duplicate") rows.push({ ...row, id: "other" });
		if (mode === "changed-cwd") row.navigation.cwd = "/different";
		return JSON.stringify(panes);
	}).focus(row, rows, undefined, { signal: controller.signal, refresh: () => (mode === "expired" ? null : { row, rows }) });
	expect({ refused: typeof result === "string", mutations: calls.filter((a) => a.includes("focus-pane-id")).length })
		.toEqual({ refused: true, mutations: 0 });
});
