import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { paneChildEnv } from "./helpers.js";
import { ownPaneIdentity, paneIdentity } from "../../extensions/pi-agent-hub/registry/zellij-pane.mjs";

const url = pathToFileURL(
	resolve("agent-hub-pane/pi-agents-pane-navigation.mjs"),
).href;
function probe(code: string): unknown {
	return JSON.parse(
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import {createNavigator, inputParser} from ${JSON.stringify(url)};
const calls = [];
const panes = [
 {id: 99, tab_id: 1, is_plugin: false, is_focused: true, pane_cwd: '/view'},
 {id: 2, tab_id: 1, is_plugin: false, is_focused: false, pane_cwd: '/work'},
 {id: 3, tab_id: 2, is_plugin: false, is_focused: false, pane_cwd: '/work'}
];
const row = {id:'agent', name:'agent', state:'live', status:'waiting', heartbeat: 1000, navigation:{cwd:'/work', zellij:{sessionName:'session', paneId:2}}};
const identity = {sessionName:'session',paneId:99};
const runner = args => {calls.push(args); return JSON.stringify(panes);};
${code}`,
			],
			{ encoding: "utf8", env: paneChildEnv() },
		),
	);
}

it("captures only valid terminal identity for an interactive non-child agent", () => {
	const env = {
		inside: "0",
		sessionName: "session",
		paneId: "terminal_2",
		interactive: true,
	};
	expect(ownPaneIdentity(env)).toEqual({ sessionName: "session", paneId: 2 });
	expect(ownPaneIdentity({ ...env, interactive: false })).toBeUndefined();
	expect(ownPaneIdentity({ ...env, parentId: "parent" })).toBeUndefined();
	expect(ownPaneIdentity({ ...env, inside: undefined })).toBeUndefined();
});
it.each([
	"plugin_2",
	"../../x",
	"2; rm -rf",
	"2\n",
	"-1",
	"9007199254740992",
])("rejects invalid terminal identity %j", (id) => {
	expect(paneIdentity("session", id)).toBeUndefined();
});
it("closes only the uniquely validated same-tab terminal", () => {
	expect(
		probe(
			`const run=args=>{calls.push(args);if(args.includes('close-pane')) panes.splice(1,1);return JSON.stringify(panes)};const result=await createNavigator(identity,run).close(row,[row],1001);process.stdout.write(JSON.stringify({result,calls}));`,
		),
	).toEqual({
		result: null,
		calls: [
			["--session", "session", "action", "list-panes", "--json", "--all"],
			[
				"--session",
				"session",
				"action",
				"close-pane",
				"--pane-id",
				"terminal_2",
			],
			["--session", "session", "action", "list-panes", "--json", "--all"],
		],
	});
});

it("does not report success when close returns zero but leaves pane present", () => {
	expect(
		probe(
			`const result=await createNavigator(identity,runner).close(row,[row],1001);process.stdout.write(JSON.stringify(result));`,
		),
	).toBe("Close not verified");
});

it("reports an unverifiable close if the second listing fails", () => {
	expect(
		probe(
			`let listed=0;const run=args=>{if(args.includes('list-panes') && ++listed===2)throw new Error('private failure');return runner(args)};const result=await createNavigator(identity,run).close(row,[row],1001);process.stdout.write(JSON.stringify(result));`,
		),
	).toBe("Close not verified");
});

it.each([
	"not json",
	"{",
	"",
	"{}",
])("fails closed if post-close listing is malformed: %j", (bad) => {
	expect(
		probe(
			`let listed=0;const run=args=>{if(args.includes('list-panes') && ++listed===2)return ${JSON.stringify(bad)};return runner(args)};process.stdout.write(JSON.stringify(await createNavigator(identity,run).close(row,[row],1001)));`,
		),
	).toBe("Close not verified");
});

it("never closes a duplicate or stale target", () => {
	expect(
		probe(
			`const nav=createNavigator(identity,runner); const duplicate=await nav.close(row,[row,{...row,id:'other'}],1001);row.heartbeat=-40000;const stale=await nav.close(row,[row],1001);process.stdout.write(JSON.stringify({duplicate,stale,closed:calls.filter(a=>a.includes('close-pane'))}));`,
		),
	).toEqual({
		duplicate: "ambiguous agent pane",
		stale: "agent observation is stale",
		closed: [],
	});
});

it("creates a floating named agent in the verified lead tab without a model override", () => {
	const result = probe(
		`row.heartbeat=Date.now();const run=args=>{calls.push(args);args.includes('new-pane')?(panes.push({id:40,tab_id:1,is_plugin:false,is_floating:true}),0):0;return args.includes('new-pane')?'terminal_40\\n':args.includes('are-floating-panes-visible')?'false':JSON.stringify(panes)};const result=await createNavigator(identity,run).create('worker-1','lead',row,[row]);process.stdout.write(JSON.stringify({result,launch:calls.find(a=>a.includes('new-pane')),preflightInspections:calls.slice(0,calls.findIndex(a=>a.includes('new-pane'))).filter(a=>a.includes('list-panes')).length}));`,
	);
	expect(result).toEqual({
		result: null,
		preflightInspections: 1,
		launch: [
			"--session",
			"session",
			"action",
			"new-pane",
			"--tab-id",
			"1",
			"--floating",
			"--cwd",
			"/work",
			"--name",
			"worker-1",
			"--",
			"env",
			"-u",
			"MATRIX_ACCESS_TOKEN",
			"-u",
			"MATRIX_BOT_TOKEN",
			"-u",
			"MATRIX_BOT_PASSWORD",
			"-u",
			"MATRIX_RECOVERY_PASSPHRASE",
			"-u",
			"AGENTMAIL_API_KEY",
			"-u",
			"HUB_SIDEBAR_TOKEN",
			"-u",
			"PI_PANOPTICON_PARENT_ID",
			"-u",
			"PI_CODING_AGENT_SESSION_DIR",
			"-u",
			"PI_SUBAGENTS_PARENT_CHANNEL",
			"PI_MATRIX_DISABLED=1",
			"PI_PANOPTICON_NAMESPACE=lead",
			"PI_PANOPTICON_SPAWN_NAME=worker-1",
			"pi",
			"--name",
			"worker-1",
		],
	});
});

it.each([
	"lead",
	"agent",
	"../bad",
	"bad;cmd",
	"--model",
	"",
])("refuses duplicate or invalid new-agent name %j without launching", (name) => {
	const result = probe(
		`const result=await createNavigator(identity,runner).create(${JSON.stringify(name)},'lead',row,[row]);process.stdout.write(JSON.stringify({result,launch:calls.filter(a=>a.includes('new-pane'))}));`,
	) as { result: unknown; launch: unknown[] };
	expect(result.result).toBeTruthy();
	expect(result.launch).toEqual([]);
});

it("does not launch for stale leads, other tabs or launch errors", () => {
	const result = probe(
		`row.heartbeat=Date.now();const nav=createNavigator(identity,runner);row.state='stale';const stale=await nav.create('worker','lead',row,[row]);row.state='live';panes[1].tab_id=2;const other=await nav.create('worker','lead',row,[row]);process.stdout.write(JSON.stringify({stale,other,launch:calls.filter(a=>a.includes('new-pane'))}));`,
	) as { stale: string; other: string; launch: unknown[] };
	expect(result.stale).toBeTruthy();
	expect(result.other).toBeTruthy();
	expect(result.launch).toEqual([]);
});

it("same-tab exact identity focuses only terminal_2 with fixed argv", () => {
	expect(
		probe(
			`const result = await createNavigator(identity, runner).focus(row, [row], 1001); process.stdout.write(JSON.stringify({result,calls}));`,
		),
	).toEqual({
		result: null,
		calls: [
			["--session", "session", "action", "list-panes", "--json", "--all"],
			["--session", "session", "action", "focus-pane-id", "terminal_2"],
		],
	});
});
it.each([
	["cross-tab", "row.navigation.zellij.paneId = 3;"],
	["cross-session", "row.navigation.zellij.sessionName = 'other';"],
	["plugin", "panes[1].is_plugin = true;"],
	["no pane", "panes.splice(1,1);"],
	["duplicate id across tabs", "panes[2].id = 2;"],
	["own pane", "row.navigation.zellij.paneId = 99;"],
	["headless child", "row.navigation.parentId = 'parent';"],
	["dead process", "row.state = 'stale';"],
	["unknown process", "row.state = 'unknown';"],
	["terminated", "row.status = 'terminated';"],
	["old heartbeat", "row.heartbeat = -30000;"],
	["future heartbeat", "row.heartbeat = 2000;"],
	["changed cwd", "panes[1].pane_cwd = '/different';"],
	["missing metadata", "delete row.navigation.zellij;"],
	["view unfocused", "panes[0].is_focused = false;"],
	["own pane ambiguous", "panes.push({...panes[0], tab_id:2});"],
])("refuses %s without a focus invocation", (_label, setup) => {
	const result = probe(
		`${setup} const result=await createNavigator(identity, runner).focus(row,[row],1001); process.stdout.write(JSON.stringify({result,focusCalls:calls.filter(a=>a.includes('focus-pane-id'))}));`,
	) as { result: string; focusCalls: unknown[] };
	expect(result.result).toBeTruthy();
	expect(result.focusCalls).toEqual([]);
});
it("reveals a hidden floating target and treats the tiled view as unfocused afterwards", () => {
	const value = probe(`
		panes[0].is_floating=false; panes[1].is_floating=true; panes[1].is_focused=true;
		let visible=false;
		const run=args=>{
			calls.push(args);
			if(args.includes('are-floating-panes-visible')) {
				if(!visible)throw Object.assign(new Error(),{status:2,stdout:'',stderr:'false\\n'});
				return 'true\\n';
			}
			if(args.includes('focus-pane-id')) {visible=true;return '';}
			return JSON.stringify(panes);
		};
		const nav=createNavigator(identity,run);
		const before=(await nav.inspect()).own.is_focused;
		const result=await nav.focus(row,[row],1001);
		const after=(await nav.inspect()).own.is_focused;
		const again=await nav.focus(row,[row],1001);
		process.stdout.write(JSON.stringify({before,result,after,again,focus:calls.filter(a=>a.includes('focus-pane-id'))}));
	`);
	expect(value).toEqual({
		before: true,
		result: null,
		after: false,
		again: "navigation unavailable",
		focus: [["--session", "session", "action", "focus-pane-id", "terminal_2"]],
	});
});

it.each([
	"error",
	"invalid-response",
])("disables navigation when floating-layer visibility is %s", (mode) => {
	const value = probe(`panes[1].is_floating=true;
		const nav=createNavigator(identity,args=>{calls.push(args); if(args.includes('are-floating-panes-visible')) {${mode === "error" ? "throw Object.assign(new Error('private'), {status:2,stdout:'',stderr:'private'});" : "return 'unknown';"}}return JSON.stringify(panes);});
		process.stdout.write(JSON.stringify({result:await nav.focus(row,[row],1001),focus:calls.filter(a=>a.includes('focus-pane-id'))}));`);
	expect(value).toEqual({ result: "navigation unavailable", focus: [] });
});

it.each([
	"exited",
	"is_suppressed",
])("refuses %s targets even with a fresh record", (flag) => {
	expect(
		probe(
			`panes[1][${JSON.stringify(flag)}]=true; const result=await createNavigator(identity,runner).focus(row,[row],1001);process.stdout.write(JSON.stringify({result,focus:calls.filter(a=>a.includes('focus-pane-id'))}));`,
		),
	).toEqual({ result: "pane is unavailable", focus: [] });
});

it("skips floating-layer queries when the Hub pane is already unfocused", () => {
	expect(probe(`panes[0].is_focused=false; panes[1].is_floating=true;
		const nav=createNavigator(identity,runner);
		const result=await nav.focus(row,[row],1001);
		process.stdout.write(JSON.stringify({result,calls}));`)).toEqual({
		result: "navigation unavailable",
		calls: [["--session", "session", "action", "list-panes", "--json", "--all"]],
	});
});

it("reports a failed close without retry or leaking stderr", () => {
	expect(
		probe(
			`const nav=createNavigator(identity,args=>{calls.push(args);if(args.includes('close-pane'))throw new Error('private stderr');return JSON.stringify(panes)});const result=await nav.close(row,[row],1001);process.stdout.write(JSON.stringify({result,closed:calls.filter(a=>a.includes('close-pane'))}));`,
		),
	).toEqual({
		result: "pane gone or close failed",
		closed: [
			[
				"--session",
				"session",
				"action",
				"close-pane",
				"--pane-id",
				"terminal_2",
			],
		],
	});
});

it("refuses duplicate self-reported pane claims", () => {
	expect(
		probe(
			`const result=await createNavigator(identity, runner).focus(row,[row,{...row,id:'other'}],1001); process.stdout.write(JSON.stringify({result,calls:calls.length}));`,
		),
	).toEqual({ result: "ambiguous agent pane", calls: 1 });
});
it("missing env makes no invocation; unavailable executable/listing fails quietly", () => {
	expect(
		probe(
			`const missing=await createNavigator(undefined, runner).inspect(); const failed=await createNavigator(identity,()=>{throw new Error('private stderr');}).inspect(); process.stdout.write(JSON.stringify({missing,failed,calls}));`,
		),
	).toEqual({ missing: null, failed: null, calls: [] });
});
it("focus failure reports a bounded notice, never raw stderr", () => {
	expect(
		probe(
			`const nav=createNavigator(identity,args=>{if(args.includes('focus-pane-id'))throw new Error('private stderr');return runner(args);});process.stdout.write(JSON.stringify(await nav.focus(row,[row],1001)));`,
		),
	).toBe("pane gone or focus failed");
});
it("accepts normalized terminal metadata without changing the target", () => {
	expect(
		probe(
			`row.navigation.zellij.paneId='terminal_2'; const result=await createNavigator(identity, runner).focus(row,[row],1001);process.stdout.write(JSON.stringify({result,target:calls.at(-1).at(-1)}));`,
		),
	).toEqual({ result: null, target: "terminal_2" });
});

it.each(
	[
		["\\x1b[200~", "qj\\r" + "x".repeat(10000), "\\x1b[201~"],
		["\\x1b[<", "a".repeat(10000) + "qj\\r"],
		["\\x1b]52;", "qj\\r", "\\x07"],
		["\\x1bP", "qj\\r", "\\x1b\\\\"],
	].map((chunks) => ({ chunks })),
)("does not turn pasted or malformed terminal payloads into actions", ({
	chunks,
}) => {
	// Interpret escape spellings in the child script, keeping fixtures easy to inspect.
	const calls = chunks
		.map((chunk) => `parse('${chunk.replaceAll("'", "\\'")}')`)
		.join(",");
	expect(
		probe(
			`const parse=inputParser(); const events=[${calls}].flat(); process.stdout.write(JSON.stringify(events));`,
		),
	).toEqual([]);
});

it("delegates creation only to a pinned tab without weakening keyboard close confirmation", () => {
	expect(probe(`
row.heartbeat=Date.now();panes[0].is_focused=false;
const run=async args=>{
 calls.push(args);
 if(args.includes('new-pane')){panes.push({id:7,tab_id:1,is_plugin:false,is_floating:true});return 'terminal_7'}
 return JSON.stringify(panes);
};
const nav=createNavigator(identity,run);
const keyboard=await nav.create('worker','lead',row,[row]);
const close=await nav.close(row,[row],Date.now(),{tabId:1});
const limited=await nav.create('worker','lead',row,[row],{tabId:1,paneLimit:2});
const created=await nav.create('worker','lead',row,[row],{tabId:1,paneLimit:4});
panes[0].tab_id=2;
const moved=await nav.create('other','lead',row,[row],{tabId:1});
process.stdout.write(JSON.stringify({keyboard,close,limited,created,moved,
 launches:calls.filter(a=>a.includes('new-pane')).length,closes:calls.filter(a=>a.includes('close-pane')).length}));
`)).toEqual({ keyboard: "navigation unavailable", close: "navigation unavailable", limited: "Tab pane limit reached",
		created: null, moved: "navigation unavailable", launches: 1, closes: 0 });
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
	expect(probe(`
const nav=createNavigator(identity,runner);
const context={panes,own:{...panes[0],is_focused:false,...${JSON.stringify(own)}}};
process.stdout.write(JSON.stringify(nav.check(row,[row],context,1001,{tabId:${JSON.stringify(tabId)}})));
`)).toBe(expected);
});

it("only decodes divider resize and mouse motion in Office Leads mode", () => {
	expect(probe(String.raw`
const input='[]\x1b[<0;2;8M\x1b[<32;2;6M\x1b[<0;2;6m\x1b[<4;2;6m';
process.stdout.write(JSON.stringify([inputParser(true)(input),inputParser()(input)]));
`)).toEqual([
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
	expect(
		probe(
			`const parse=inputParser();const events=[...parse('\\x1b['),...parse('Bj'),...parse('\\x1b[<0;5;'),...parse('3M\\x1b[<0;5;3m'),...parse('k\\r'),...parse('q')];process.stdout.write(JSON.stringify(events));`,
		),
	).toEqual([
		{ type: "move", delta: 1 },
		{ type: "move", delta: 1 },
		{ type: "click", x: 5, y: 3 },
		{ type: "move", delta: -1 },
		{ type: "focus" },
		{ type: "quit" },
	]);
});
