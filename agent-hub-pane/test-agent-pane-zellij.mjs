#!/usr/bin/env node
/** Opt-in real-Zellij acceptance: disposable detached session, fixture processes only.
 * Never attaches to, configures, or sends input to an existing user session.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createNavigator } from "./pi-agents-pane-navigation.mjs";
import { agyProcess } from "../lib/agy-pane-presence.ts";

const useTermwright = process.argv.includes("--termwright");
const load = process.argv.includes("--load") || useTermwright;
const testMcp = process.argv.includes("--mcp");
const testAgy = process.argv.includes("--agy");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const session = `${testAgy ? "agy-test" : "pi-hub-acc"}-${randomUUID().slice(0, 12)}`;
const dir = mkdtempSync(join(tmpdir(), testAgy ? "agy-hub-" : "pi-hub-acceptance-"));
// Do not propagate Matrix/provider credentials or the caller's Zellij identity.
const env = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	HOME: join(dir, "home"),
	XDG_RUNTIME_DIR: join(dir, "run"),
	ZELLIJ_SOCKET_DIR: join(dir, "s"),
	TERM: "xterm-256color",
	SHELL: "/bin/sh",
	PI_AGENTS_PANE_STARTUP_DELAY: "0",
};
for (const path of [env.HOME, env.XDG_RUNTIME_DIR, env.ZELLIJ_SOCKET_DIR]) mkdirSync(path, { mode: 0o700 });
const work = testAgy ? join(dir, "work") : dir;
const descriptorDir = join(dir, "descriptor");
const descriptor = join(descriptorDir, "descriptor.json");
const presence = join(descriptorDir, "running.json");
const soleLeadDir = join(dir, "lead-descriptor");
const soleLeadDescriptor = join(soleLeadDir, "descriptor.json");
if (testAgy) {
	for (const key of ["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) {
		env[key] = join(dir, key);
		mkdirSync(env[key], { mode: 0o700 });
	}
	env.HUB_SIDEBAR_TOKEN = "fixture-no-authority";
	env.AGENTMAIL_API_KEY = "fixture-no-authority";
	env.PI_PANOPTICON_EXTERNAL_DESCRIPTOR_FILES = JSON.stringify([descriptor, soleLeadDescriptor]);
	env.PI_PANOPTICON_EXTERNAL_MAILBOX_ROOT = join(dir, "mail");
	mkdirSync(work);
	mkdirSync(descriptorDir, { mode: 0o700 });
	mkdirSync(soleLeadDir, { mode: 0o700 });
}
const registry = join(dir, "agents");
mkdirSync(registry);
const bin = join(dir, "bin");
mkdirSync(bin);
const realZellij = spawnSync("which", ["zellij"], { env, encoding: "utf8" }).stdout.trim();
assert(realZellij, "zellij executable required");
env.PATH = `${bin}:${env.PATH}`;
function run(args) {
	const result = spawnSync(realZellij, args, {
		env,
		encoding: "utf8",
		timeout: 5000,
		maxBuffer: 1024 * 1024,
	});
	if (result.error || result.status !== 0)
		throw Object.assign(new Error("isolated Zellij command failed"), {
			status: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
		});
	return result.stdout;
}
const action = (...args) => run(["--session", session, "action", ...args]);
const panes = () => JSON.parse(action("list-panes", "--json", "--all"));
function visible(tabId) {
	try {
		return (
			action("are-floating-panes-visible", "--tab-id", String(tabId)).trim() ===
			"true"
		);
	} catch (error) {
		if (
			error.status === 2 &&
			error.stdout === "" &&
			error.stderr?.trim() === "false"
		)
			return false;
		if (error.status === 1 && error.stdout?.trim() === "false") return false;
		throw new Error("cannot determine fixture floating-layer visibility");
	}
}
async function until(check, label) {
	const deadline = Date.now() + 10000;
	while (Date.now() < deadline) {
		let result;
		try { result = await check(); }
		catch (error) { if (!(error instanceof SyntaxError)) throw error; }
		if (result) return result;
		await delay(100);
	}
	throw new Error(`timed out: ${label}`);
}
function sendInput(paneId, text) {
	assert(Number.isSafeInteger(paneId) && paneId >= 0);
	action(
		"write",
		"--pane-id",
		`terminal_${paneId}`,
		...Array.from(Buffer.from(text), String),
	);
}

async function provisionAgyFixtureMailboxes() {
	const actualRegistry = join(env.HOME, ".pi/agents");
	mkdirSync(actualRegistry, { recursive: true, mode: 0o700 });
	// Negative control: the native lead reservation survives even with no Pi lead.
	writeFileSync(join(actualRegistry, "namespace-owners.json"), JSON.stringify({
		version: 1, owners: [{ name: "solo", ownerId: "retired-pi-lead", cwd: work, createdAt: 1, lastSeenAt: 1 }],
	}), { mode: 0o600 });
	const provisionEnv = { ...env, PI_OFFLINE: "1", PI_MATRIX_DISABLED: "1" };
	delete provisionEnv.PI_PANOPTICON_EXTERNAL_DESCRIPTOR_FILES; // IDs and descriptors do not exist yet.
	const child = spawn(process.execPath, [join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
		"--mode", "rpc", "--offline", "--no-session", "--no-context-files", "--no-approve",
		"-e", join(root, "extensions/pi-agent-hub/index.ts")], {
		cwd: work, env: provisionEnv, stdio: ["pipe", "pipe", "inherit"],
	});
	const events = [];
	createInterface({ input: child.stdout }).on("line", (line) => events.push(JSON.parse(line)));
	const exit = new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
	let request = 0;
	try {
		const call = async (message) => {
			const id = String(++request);
			const start = events.length;
			child.stdin.write(`${JSON.stringify({ type: "prompt", id, message })}\n`);
			const accepted = await until(() => events.find((e) => e.type === "response" && e.id === id), "Pi mailbox command response");
			assert(accepted.success);
			return until(() => events.slice(start).find((e) => e.type === "extension_ui_request" && e.method === "notify"), "Pi mailbox command receipt");
		};
		assert.match((await call("/agent-external-register solo")).message, /reserved for a declared lead/);
		const lead = (await call("/agent-external-register fixture-lead-mailbox")).message.match(/\((ext-[a-f0-9-]{36})\)/)?.[1];
		const sidekick = (await call("/agents external register fixture-mailbox")).message.match(/\((ext-[a-f0-9-]{36})\)/)?.[1];
		assert(lead && sidekick && lead !== sidekick);
		const { message } = await call("/agent-external-list");
		assert(message.includes(lead) && message.includes(sidekick));
		assert(!events.some((event) => event.type === "extension_error"));
		return { lead, sidekick };
	} finally {
		child.stdin.end();
		const deadline = setTimeout(() => child.kill("SIGKILL"), 1500);
		try { assert.equal(await exit, 0); } finally { clearTimeout(deadline); }
	}
}

let summary, terminal, attachment, attachmentExit, mcpClient, started = false;
try {
	const version = run(["--version"]).trim();
	let agyMailbox, agyPeer, agyMail, agyLead;
	if (testAgy) {
		const { listExternalAgents, registerExternalAgent } = await import(pathToFileURL(join(root, "dist/extensions/pi-agent-hub/registry/external-registrar.js")).href);
		const { createMaildirTransport } = await import(pathToFileURL(join(root, "dist/lib/transports/maildir.js")).href);
		const config = { workspaceRoot: work, mailboxRoot: env.PI_PANOPTICON_EXTERNAL_MAILBOX_ROOT };
		const ids = await provisionAgyFixtureMailboxes();
		const registered = await listExternalAgents(config);
		agyMailbox = registered.find((record) => record.id === ids.sidekick && record.name === "fixture-mailbox");
		agyLead = registered.find((record) => record.id === ids.lead && record.name === "fixture-lead-mailbox");
		assert(agyMailbox && agyLead, "Pi receipts did not match exact durable registrations");
		agyPeer = await registerExternalAgent(config, { name: "fixture-peer" });
		agyMail = createMaildirTransport();
		writeFileSync(descriptor, JSON.stringify({ version: 1, workspaceRoot: work, scope: "fixture", role: "sidekick", name: "agy-reviewer", externalId: agyMailbox.id }), { mode: 0o600 });
		writeFileSync(soleLeadDescriptor, JSON.stringify({ version: 1, workspaceRoot: work, scope: "solo", role: "lead", name: "solo", externalId: agyLead.id }), { mode: 0o600 });
		const agy = join(env.HOME, ".local/bin/agy");
		mkdirSync(dirname(agy), { recursive: true });
		// The actual launcher admits only a fixed executable with zero argv. A copied
		// Node executable gives the fixture a real /proc/exe and an interactive REPL.
		copyFileSync(process.execPath, agy);
		chmodSync(agy, 0o700);
	}
	let mcpConfig, mcpPort, mcpToken;
	if (testMcp) {
		const reserve = createServer();
		await new Promise((ready) => reserve.listen(0, "127.0.0.1", ready));
		mcpPort = reserve.address().port;
		await new Promise((closed) => reserve.close(closed));
		mcpToken = randomBytes(32).toString("hex");
		mcpConfig = join(dir, "sidebar-mcp.json");
		writeFileSync(mcpConfig, JSON.stringify({ port: mcpPort, bearerToken: mcpToken, maxPanes: 8 }), { mode: 0o600 });
		// Fixture-only capability: test New strips even a server-inherited token.
		env.HUB_SIDEBAR_TOKEN = mcpToken;
	}
	writeFileSync(join(dir, "config.kdl"), "session_serialization false\nshow_release_notes false\nshow_startup_tips false\n");
	const helper = join(dir, "fixture-agent.mjs");
	writeFileSync(
		helper,
		`import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ownPaneIdentity} from ${JSON.stringify(pathToFileURL(join(root, "extensions/pi-agent-hub/registry/zellij-pane.mjs")).href)};
const name=process.argv[2];
const zellij=ownPaneIdentity({inside:process.env.ZELLIJ,sessionName:process.env.ZELLIJ_SESSION_NAME,paneId:process.env.ZELLIJ_PANE_ID,interactive:Boolean(process.stdin.isTTY&&process.stdout.isTTY)});
if(!zellij)throw new Error('fixture did not get its own terminal identity');
const record={id:name,name,pid:process.pid,cwd:process.cwd(),startedAt:Date.now(),status:'waiting',model:'fixture/model',zellij,...(name==='alpha'?{declared_name:'fixture'}:{namespace:'fixture'})};
const save=()=>writeFileSync(join(${JSON.stringify(registry)},name+'.json'),JSON.stringify({...record,heartbeat:Date.now()}));
save();setInterval(save,1000);
`,
	);
	// Fixture Pi only: proves argv/environment/pane integration without model calls.
	const fakePi = join(bin, "pi");
	writeFileSync(
		fakePi,
		`#!${process.execPath}\nimport {writeFileSync} from 'node:fs';\nconst name=process.argv[process.argv.indexOf('--name')+1];\nwriteFileSync(${JSON.stringify(join(dir, "new-agent.json"))},JSON.stringify({name,argv:process.argv.slice(2),namespace:process.env.PI_PANOPTICON_NAMESPACE,spawnName:process.env.PI_PANOPTICON_SPAWN_NAME,parent:process.env.PI_PANOPTICON_PARENT_ID??null,matrixDisabled:process.env.PI_MATRIX_DISABLED,sidebarTokenPresent:'HUB_SIDEBAR_TOKEN' in process.env,cwd:process.cwd(),pane:process.env.ZELLIJ_PANE_ID}));\nconst start=Date.now(); const save=()=>writeFileSync(${JSON.stringify(registry)}+'/'+name+'.json',JSON.stringify({id:name,name,pid:process.pid,cwd:process.cwd(),startedAt:start,heartbeat:Date.now(),status:'waiting',namespace:process.env.PI_PANOPTICON_NAMESPACE,zellij:{sessionName:process.env.ZELLIJ_SESSION_NAME,paneId:Number(process.env.ZELLIJ_PANE_ID)}}));save();setInterval(save,1000);\n`,
	);
	chmodSync(fakePi, 0o755);
	const node = JSON.stringify(process.execPath),
		cwd = JSON.stringify(work);
	let loadTabs = "";
	const queryLog = join(dir, "pane-queries.jsonl");
	if (load) {
		// Log only action names from these fixture panes; never inherit user secrets.
		writeFileSync(queryLog, "");
		writeFileSync(join(bin, "zellij"), `#!${process.execPath}\nimport {appendFileSync} from 'node:fs'; import {spawnSync} from 'node:child_process';\nconst args=process.argv.slice(2), start=Date.now(); appendFileSync(${JSON.stringify(queryLog)}, JSON.stringify({action:args[3]})+'\\n');\nconst r=spawnSync(${JSON.stringify(realZellij)},args,{encoding:'utf8'});process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');let own;try {own=JSON.parse(r.stdout).find(p=>!p.is_plugin && String(p.id)===process.env.ZELLIJ_PANE_ID);}catch{} appendFileSync(${JSON.stringify(queryLog)},JSON.stringify({action:args[3],status:r.status,ms:Date.now()-start,pane:process.env.ZELLIJ_PANE_ID,focused:own?.is_focused,floating:own?.is_floating})+'\\n');process.exit(r.status??1);\n`);
		chmodSync(join(bin, "zellij"), 0o755);
		const noise = join(dir, "noise.mjs");
		writeFileSync(noise, `let n=0;const t=setInterval(()=>{if(!process.stdout.writableNeedDrain) process.stdout.write(('fixture output '+(++n)+' '+'.'.repeat(60)+'\\n').repeat(10));},100);setTimeout(()=>{clearInterval(t);},45000);\n`);
		// Eight Hub panes total; four bounded producers (~32 KiB/s), no model calls.
		for (let i = 0; i < 7; i++) loadTabs += `tab name="load-${i}" {
 pane name="load-hub-${i}" command=${node} cwd=${cwd} { args ${JSON.stringify(join(root, "agent-hub-pane/pi-agents-pane"))} "--scope" "fixture" "--registry" ${JSON.stringify(registry)} "--interval" "0.25"; }
 ${i < 2 ? `pane command=${node} cwd=${cwd} { args ${JSON.stringify(noise)}; }
 pane command=${node} cwd=${cwd} { args ${JSON.stringify(noise)}; }` : ""}
}\n`;
	}
	writeFileSync(
		join(dir, "layout.kdl"),
		`layout {
 tab name="fixture" focus=true {
  pane name="hub-view" command=${node} cwd=${cwd} { args ${JSON.stringify(join(root, "agent-hub-pane/pi-agents-pane"))} "--scope" "fixture" "--registry" ${JSON.stringify(registry)} "--interval" "0.25"${testMcp ? ` "--mcp-config" ${JSON.stringify(mcpConfig)}` : ""}; }
  floating_panes {
   pane name="alpha" command=${node} cwd=${cwd} { args ${JSON.stringify(helper)} "alpha"; width "60%"; height "60%"; x "30%"; y "20%"; }
   pane name="beta" command=${node} cwd=${cwd} { args ${JSON.stringify(helper)} "beta"; width "60%"; height "60%"; x "30%"; y "20%"; }
  }
 }
 ${loadTabs}
}
`,
	);
	run([
		"--config",
		join(dir, "config.kdl"),
		"attach",
		"--create-background",
		session,
	]);
	started = true;
	const tab = await until(() => {
		try { return panes().find((pane) => !pane.is_plugin); } catch { return undefined; }
	}, "background session ready");
	action("new-tab", "--layout", join(dir, "layout.kdl"), "--cwd", work);
	action("close-tab-by-id", String(tab.tab_id));
	const initial = await until(() => {
		const rows = panes().filter((p) => !p.is_plugin);
		return rows.length === (load ? 14 : 3) && rows.every((p) => !p.exited) ? rows : null;
	}, "fixture terminals");
	const view = initial.find((p) => p.title === "hub-view");
	const alpha = initial.find((p) => p.title === "alpha");
	const beta = initial.find((p) => p.title === "beta");
	assert(
		view &&
			alpha &&
			beta &&
			!view.is_floating &&
			alpha.is_floating &&
			beta.is_floating,
	);
	assert.equal(view.tab_id, alpha.tab_id);
	assert.equal(view.tab_id, beta.tab_id);
	// Focusing the tiled view hides the floating layer, without stopping its processes.
	action("focus-pane-id", `terminal_${view.id}`);
	await until(() => !visible(view.tab_id), "floating layer hidden");
	await until(() => {
		const screen = action("dump-screen", "--pane-id", `terminal_${view.id}`);
		// The footer can render before either independent fixture has registered.
		return screen.includes("l:lead q:quit") &&
			(!testMcp || screen.includes("Sidebar MCP enabled")) &&
			screen.includes("W alpha │ waiting") && screen.includes("W beta │ waiting");
	}, "interactive view and registered fixture rows ready");
	const before = action("dump-screen", "--pane-id", `terminal_${view.id}`);
	assert(
		before.includes("W alpha │ waiting") &&
			before.includes("W beta │ waiting"),
	);
	const betaRecord = JSON.parse(
		readFileSync(join(registry, "beta.json"), "utf8"),
	);
	assert.equal(betaRecord.zellij.paneId, beta.id);
	const navigator = createNavigator(
		{ sessionName: session, paneId: view.id },
		run,
	);
	assert.equal((await navigator.inspect())?.own.is_focused, true);
	if (testAgy) {
		const screen = () => action("dump-screen", "--pane-id", `terminal_${view.id}`);
		sendInput(view.id, "n");
		await until(() => screen().includes("Name:"), "agy New name editor");
		sendInput(view.id, "agy-reviewer");
		sendInput(view.id, "\r");
		await until(() => screen().includes("Default model?"), "agy New name receipt");
		sendInput(view.id, "e");
		await until(() => screen().includes("Options JSON:"), "agy New options");
		for (const char of '{"runtime":"agy"}') sendInput(view.id, char);
		sendInput(view.id, "\r");
		await until(() => screen().includes("Start agy?"), "agy New separate confirmation");
		assert(!existsSync(presence));
		sendInput(view.id, "y");
		const launched = await until(() => {
			const pane = panes().find((p) => !p.is_plugin && !p.exited && p.title === "agy-reviewer");
			if (!pane || !existsSync(presence)) return null;
			return { pane, record: JSON.parse(readFileSync(presence, "utf8")) };
		}, "agy named pane and private process receipt");
		assert.equal(launched.record.externalId, agyMailbox.id);
		assert.equal(launched.record.paneId, launched.pane.id);
		assert.equal(launched.pane.tab_id, view.tab_id);
		assert.equal(launched.pane.pane_cwd, work);
		assert(launched.pane.is_floating);
		const launcher = join(root, "scripts/agy-fleet-pane");
		const outsider = spawnSync(launcher, ["--mcp"], { env: { ...env, PI_AGY_PANE_DESCRIPTOR: descriptor }, timeout: 4000, encoding: "utf8" });
		assert.equal(outsider.status, 2);
		assert.equal(outsider.stdout, "");
		const inbound = await agyMail.send(agyMailbox, agyPeer.name, "fixture request", agyPeer.id);
		assert(inbound.accepted);
		const script = join(work, "mcp-fixture.mjs");
		const done = join(work, "exchange.json");
		writeFileSync(script, `import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {Client} from ${JSON.stringify(pathToFileURL(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js")).href)};
import {StdioClientTransport} from ${JSON.stringify(pathToFileURL(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js")).href)};
assert.equal(process.env.HUB_SIDEBAR_TOKEN,undefined);
assert.equal(process.env.AGENTMAIL_API_KEY,undefined);
const client = new Client({name:'managed-fixture',version:'1'});
let request,response;
try {
 await client.connect(new StdioClientTransport({command:${JSON.stringify(launcher)},args:['--mcp'],env:process.env}));
 const call=async(name,args={})=>{const r=await client.callTool({name,arguments:{...args,workspace:'fixture'}});assert(!r.isError,JSON.stringify(r.content));return r.structuredContent.result;};
 const status=await call('fleet_status');assert.equal(status.own_identity,${JSON.stringify(agyMailbox.id)});
 [request]=await call('fleet_inbox');assert.equal(request.text,'fixture request');
 response=await call('fleet_send',{recipient_id:request.sender_id,text:'fixture reply',type:'reply',in_reply_to:request.message_id,idempotency_key:'fixture-reply'});
 await call('fleet_ack',{message_ids:[request.message_id]});assert.deepEqual(await call('fleet_inbox'),[]);
} finally { await client.close(); }
writeFileSync(${JSON.stringify(done)},JSON.stringify({request:request.message_id,response:response.message_id}));
`);
		sendInput(launched.pane.id, `import(${JSON.stringify(pathToFileURL(script).href)})\r`);
		const exchange = await until(() => existsSync(done) && JSON.parse(readFileSync(done, "utf8")), "managed terminal MCP exchange");
		assert.equal(exchange.request, inbound.reference);
		assert.equal(agyMail.receive(agyPeer.id, agyPeer.mailboxPath)[0]?.id, exchange.response);
		assert(existsSync(join(agyMailbox.mailboxPath, "cur", exchange.request)));
		action("focus-pane-id", `terminal_${view.id}`);
		await until(() => screen().includes("agy-reviewer"), "agy row appears in Hub");
		const line = screen().split("\n").findIndex((text) => text.includes("agy-reviewer │"));
		assert(line >= 1);
		sendInput(view.id, `\x1b[<0;5;${line + 1}M`);
		await until(() => panes().some((p) => p.id === launched.pane.id && !p.is_plugin && p.is_focused) && visible(view.tab_id), "bound agy focus receipt");
		action("focus-pane-id", `terminal_${view.id}`);
		await until(() => !visible(view.tab_id), "return to Hub before Close");
		sendInput(view.id, "c");
		await until(() => screen().includes(`Close #${launched.pane.id}`), "human Close preview");
		assert(panes().some((p) => p.id === launched.pane.id && !p.is_plugin));
		sendInput(view.id, "y");
		await until(() => !panes().some((p) => p.id === launched.pane.id && !p.is_plugin) && !existsSync(presence) &&
			agyProcess(launched.record.agy.pid)?.start !== launched.record.agy.start &&
			agyProcess(launched.record.wrapper.pid)?.start !== launched.record.wrapper.start, "agy Close pane and process receipt cleanup");
		assert(existsSync(join(work, "external-agents.json")) && existsSync(join(agyMailbox.mailboxPath, "cur", exchange.request)));

		const soleLayout = join(dir, "lead.kdl");
		writeFileSync(soleLayout, `layout { tab name="solo" {
 pane name="solo-hub" command=${node} cwd=${cwd} { args ${JSON.stringify(join(root, "agent-hub-pane/pi-agents-pane"))} "--scope" "solo" "--registry" ${JSON.stringify(join(dir, "no-pi-registry"))} "--interval" "0.25"; }
 floating_panes {
  pane name="solo" command=${JSON.stringify(launcher)} cwd=${cwd} { args "--config" ${JSON.stringify(soleLeadDescriptor)}; }
 }
}
}\n`);
		action("new-tab", "--layout", soleLayout, "--cwd", work);
		const soloRun = join(soleLeadDir, "running.json");
		const solo = await until(() => {
			const rows = panes().filter((p) => !p.is_plugin && !p.exited);
			const view = rows.find((p) => p.title === "solo-hub");
			const pane = rows.find((p) => p.title === "solo" && p.tab_id === view?.tab_id);
			return view && pane && existsSync(soloRun) && { view, pane, record: JSON.parse(readFileSync(soloRun, "utf8")) };
		}, "operator lead starts without a Pi parent or registry");
		assert.equal(solo.record.externalId, agyLead.id);
		assert.equal(solo.record.paneId, solo.pane.id);
		action("focus-pane-id", `terminal_${solo.view.id}`);
		const soloScreen = () => action("dump-screen", "--pane-id", `terminal_${solo.view.id}`);
		await until(() => soloScreen().includes("W solo │ waiting │ agy"), "external lead row without Pi registry");
		sendInput(solo.view.id, "c");
		await until(() => soloScreen().includes(`Close #${solo.pane.id}`), "operator lead close confirmation");
		sendInput(solo.view.id, "y");
		await until(() => !panes().some((p) => !p.is_plugin && p.id === solo.pane.id) && !existsSync(soloRun) &&
			agyProcess(solo.record.agy.pid)?.start !== solo.record.agy.start &&
			agyProcess(solo.record.wrapper.pid)?.start !== solo.record.wrapper.start, "operator lead pane and processes exited");
		assert(existsSync(agyLead.mailboxPath));
		summary = { fixture: "agy", piMailboxReceipts: true, reservedLeadRefused: true, namedNew: true, focus: true, confirmedClose: true, stdioRoundTrip: true, mailboxRetained: true, operatorLeadWithoutPi: true };
	} else {
	let performance;
	if (load) {
		if (useTermwright) {
			const { launchTerminal } = await import("@termwright/driver");
			terminal = await launchTerminal({
				command: [realZellij, "--config", join(dir, "config.kdl"), "attach", session],
				cwd: dir, columns: 120, rows: 40, envMode: "replace", env,
			});
			await terminal.waitForText("l:lead q:quit");
		} else {
			// Explicit stdlib PTY path, not a silent Termwright backend substitution.
			attachment = spawn("python3", ["-c", `
import os, pty, subprocess, select, sys, fcntl, termios, struct
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
try:
    while child.poll() is None:
        ready, _, _ = select.select([master, sys.stdin.buffer], [], [], 0.1)
        if master in ready:
            try: data = os.read(master, 65536)
            except OSError: break
            if not data: break
            sys.stdout.buffer.write(data); sys.stdout.buffer.flush()
        if sys.stdin.buffer in ready:
            data = os.read(sys.stdin.fileno(), 4096)
            if not data: break
            os.write(master, data)
finally:
    if child.poll() is None:
        child.terminate()
        try: child.wait(timeout=2)
        except subprocess.TimeoutExpired: child.kill(); child.wait()
    os.close(master)
`, realZellij, "--config", join(dir, "config.kdl"), "attach", session], { env, cwd: dir, stdio: ["pipe", "pipe", "ignore"] });
			attachmentExit = new Promise((resolveExit, reject) => {
				attachment.once("exit", resolveExit);
				attachment.once("error", reject);
			});
			let received = false;
			attachment.stdout.on("data", () => { received = true; }); // drain, never retain raw terminal logs
			await until(() => received, "attached PTY output");
		}
		const ready = () => until(() => action("dump-screen", "--pane-id", `terminal_${view.id}`).includes("l:lead q:quit"), "attached Hub controls");
		await ready();
		const hubs = initial.filter((p) => !p.is_plugin && (p.title === "hub-view" || p.title.startsWith("load-hub-")));
		assert.equal(hubs.length, 8);
		for (const hub of hubs) await until(() => action("dump-screen", "--pane-id", `terminal_${hub.id}`).includes("l:lead q:quit"), "every Hub ready after concurrent startup");
		const producers = initial.filter((p) => !p.is_plugin && p.title.includes("noise.mjs"));
		assert.equal(producers.length, 4);
		const outputFrames = () => producers.map((p) => action("dump-screen", "--pane-id", `terminal_${p.id}`));
		const beforeOutput = outputFrames();
		const beforeIdle = readFileSync(queryLog, "utf8").length;
		await delay(1000); // four refresh intervals under continuous output load
		assert.equal(readFileSync(queryLog, "utf8").length, beforeIdle, "idle panes spawned Zellij queries");
		const afterOutput = outputFrames();
		assert(afterOutput.every((frame, i) => frame.includes("fixture output") && frame !== beforeOutput[i]), "all output producers must advance under load");
		const latencyMs = [];
		for (let i = 0; i < 4; i++) {
			action("focus-pane-id", `terminal_${view.id}`);
			await ready();
			const target = i % 2 === 0 ? beta : alpha;
			const started = Date.now();
			if (terminal) {
				await terminal.type(i % 2 === 0 ? "j" : "k");
				await terminal.press("Enter");
			} else attachment.stdin.write(i % 2 === 0 ? "j\r" : "k\r");
			await until(() => visible(view.tab_id) && panes().find((p) => p.id === target.id && !p.is_plugin)?.is_focused, "PTY focus receipt");
			latencyMs.push(Date.now() - started);
		}
		action("focus-pane-id", `terminal_${view.id}`);
		await ready();
		performance = { inputDriver: useTermwright ? "Termwright" : "Python stdlib PTY", hubPanes: 8, outputProducers: 4, configuredLinesPerSecond: 400, verifiedAdvancingProducers: 4, idleQueryCount: 0, idleWindowMs: 1000, focusLatencyMs: latencyMs };
	}
	// SGR left click on second agent row: header=1, alpha=2, beta=3.
	sendInput(view.id, "\x1b[<0;8;3M");
	await until(
		() =>
			visible(view.tab_id) &&
			panes().find((p) => p.id === beta.id && !p.is_plugin)?.is_focused,
		"mouse reveals beta",
	);
	assert.equal((await navigator.inspect())?.own.is_focused, false);
	action("focus-pane-id", `terminal_${view.id}`);
	await until(() => !visible(view.tab_id), "return to view hides floats");
	await delay(350); // view's bounded refresh resumes before keyboard input
	sendInput(view.id, "\x1b[A\r");
	await until(
		() =>
			visible(view.tab_id) &&
			panes().find((p) => p.id === alpha.id && !p.is_plugin)?.is_focused,
		"keyboard reveals alpha",
	);
	assert.equal((await navigator.inspect())?.own.is_focused, false);
	assert(
		panes()
			.filter((p) => p.is_floating)
			.every((p) => !p.exited),
	);
	// Close only beta while the floating layer is hidden. Confirmation is a
	// second, distinct input; verify the tiled Hub and alpha survive unchanged.
	action("focus-pane-id", `terminal_${view.id}`);
	await until(() => !visible(view.tab_id), "hide floaters before close");
	await delay(350);
	sendInput(view.id, "j");
	await delay(150);
	sendInput(view.id, "c");
	await until(
		() =>
			action("dump-screen", "--pane-id", `terminal_${view.id}`).includes(
				`Close #${beta.id} [W] Y/n`,
			),
		"close confirmation",
	);
	sendInput(view.id, "\r");
	await until(
		() => !panes().some((p) => !p.is_plugin && p.id === beta.id),
		"hidden beta pane closed",
	);
	assert(panes().some((p) => !p.is_plugin && p.id === view.id && !p.exited));
	assert(panes().some((p) => !p.is_plugin && p.id === alpha.id && !p.exited));
	assert.equal(visible(view.tab_id), false);
	await until(() => action("dump-screen", "--pane-id", `terminal_${view.id}`).includes("Pane closed: beta"), "close UI settled after verification");
	// Start a fixture agent by typing a name; Pi is a no-model stub in this session.
	sendInput(view.id, "n");
	await until(
		() =>
			action("dump-screen", "--pane-id", `terminal_${view.id}`).includes(
				"Name:",
			),
		"new-agent form",
	);
	sendInput(view.id, "gamma");
	await until(
		() =>
			action("dump-screen", "--pane-id", `terminal_${view.id}`).includes(
				"Name: gamma",
			),
		"typed agent name",
	);
	sendInput(view.id, "\r");
	await until(
		() =>
			action("dump-screen", "--pane-id", `terminal_${view.id}`).includes(
				"Default model? Y/n gamma",
			),
		"create confirmation",
	);
	await delay(350);
	sendInput(view.id, "\r");
	const created = await until(() => {
		try {
			return JSON.parse(readFileSync(join(dir, "new-agent.json"), "utf8"));
		} catch {
			return null;
		}
	}, "fixture agent started");
	assert.equal(created.name, "gamma");
	assert.deepEqual(created.argv, ["--name", "gamma"]);
	assert.equal(created.namespace, "fixture");
	assert.equal(created.spawnName, "gamma");
	assert.equal(created.parent, null);
	assert.equal(created.matrixDisabled, "1");
	assert.equal(created.sidebarTokenPresent, false);
	assert.equal(created.cwd, dir);
	const gamma = await until(
		() => panes().find((p) => !p.is_plugin && p.title === "gamma"),
		"new floating pane",
	);
	assert.equal(gamma.tab_id, view.tab_id);
	assert.equal(gamma.is_floating, true);
	assert.equal(String(gamma.id), created.pane);
	action("focus-pane-id", `terminal_${view.id}`);
	await until(
		() =>
			action("dump-screen", "--pane-id", `terminal_${view.id}`).includes(
				"W gamma │ waiting",
			),
		"new agent visible in Hub",
	);
	let mcpSummary;
	if (testMcp) {
		const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
		const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
		const endpoint = new URL(`http://127.0.0.1:${mcpPort}/mcp`);
		assert.equal((await fetch(endpoint)).status, 401, "unauthenticated MCP request accepted");
		mcpClient = new Client({ name: "isolated-sidebar-acceptance", version: "1" });
		await mcpClient.connect(new StreamableHTTPClientTransport(endpoint, {
			requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } },
		}));
		assert.deepEqual((await mcpClient.listTools()).tools.map((tool) => tool.name).sort(),
			["hub_close_agent", "hub_create_agent", "hub_list_agents", "hub_set_lead"]);
		const call = (name, args = {}) => mcpClient.callTool({ name, arguments: args });
		const listed = await call("hub_list_agents");
		assert.equal(listed.structuredContent.status, "ok");
		assert(listed.structuredContent.agents.some((agent) => agent.id === "alpha"));
		assert(listed.structuredContent.agents.some((agent) => agent.id === "gamma"));
		assert(!listed.structuredContent.agents.some((agent) => agent.id === "beta"));
		const instance = listed.structuredContent.instance_id;
		const request = (id, extra) => ({ instance_id: instance, request_id: id, ...extra });
		assert.equal((await call("hub_set_lead", request("lead", { agent_id: "gamma" }))).structuredContent.status, "ok");
		await until(() => action("dump-screen", "--pane-id", `terminal_${view.id}`).includes("lead: gamma"), "MCP local lead reflected in sidebar");

		// A real terminal with the same namespace/cwd but another tab is not a target.
		const foreignLayout = join(dir, "foreign.kdl");
		writeFileSync(foreignLayout, `layout {
 tab name="foreign" {
  pane command=${node} cwd=${cwd} { args ${JSON.stringify(helper)} "foreign"; }
 }
}\n`);
		action("new-tab", "--layout", foreignLayout);
		const foreign = await until(() => {
			try { return JSON.parse(readFileSync(join(registry, "foreign.json"), "utf8")); }
			catch { return null; }
		}, "foreign-tab fixture registered");
		assert.notEqual(panes().find((pane) => !pane.is_plugin && pane.id === foreign.zellij.paneId)?.tab_id, view.tab_id);
		assert(!(await call("hub_list_agents")).structuredContent.agents.some((agent) => agent.id === "foreign"));
		assert.equal((await call("hub_set_lead", request("foreign-lead", { agent_id: "foreign" }))).isError, true);
		assert.equal((await call("hub_close_agent", request("foreign-close", { agent_id: "foreign" }))).isError, true);

		// CLI focus flags are per tab; explicitly focus a floating agent so the
		// sidebar does not own keyboard input, then exercise delegated New.
		action("focus-pane-id", `terminal_${alpha.id}`);
		await until(() => visible(view.tab_id) && panes().find((pane) => !pane.is_plugin && pane.id === alpha.id)?.is_focused, "sidebar unfocused before MCP create");
		assert.equal((await navigator.inspect())?.own.is_focused, false);
		const createRequest = request("new", { name: "delta" });
		const launched = await call("hub_create_agent", createRequest);
		assert.equal(launched.structuredContent.status, "pane_created");
		assert.equal(launched.structuredContent.registration, "not_yet_verified");
		assert.deepEqual(await call("hub_create_agent", createRequest), launched, "identical request replayed creation");
		assert.equal((await call("hub_create_agent", { ...createRequest, name: "epsilon" })).isError, true);
		const delta = await until(() => panes().find((pane) => !pane.is_plugin && pane.title === "delta" && !pane.exited), "MCP-created real floating pane");
		assert.equal(delta.tab_id, view.tab_id);
		assert.equal(delta.is_floating, true);
		assert.equal(panes().filter((pane) => !pane.is_plugin && pane.title === "delta").length, 1);
		const deltaLaunch = JSON.parse(readFileSync(join(dir, "new-agent.json"), "utf8"));
		assert.equal(deltaLaunch.name, "delta");
		assert.deepEqual(deltaLaunch.argv, ["--name", "delta"]);
		assert.equal(deltaLaunch.parent, null);
		assert.equal(deltaLaunch.namespace, "fixture");
		assert.equal(deltaLaunch.sidebarTokenPresent, false);
		assert.equal(deltaLaunch.matrixDisabled, "1");
		await until(async () => (await call("hub_list_agents")).structuredContent.agents?.some((agent) => agent.id === "delta"), "MCP observes live registration after pane receipt");
		assert.equal((await call("hub_create_agent", { ...createRequest, instance_id: randomUUID(), request_id: "old-owner" })).isError, true);

		const closeRequest = await call("hub_close_agent", request("close", { agent_id: "gamma" }));
		assert.equal(closeRequest.structuredContent.status, "confirmation_required");
		assert(panes().some((pane) => !pane.is_plugin && pane.id === gamma.id && !pane.exited), "MCP closed without human approval");
		action("focus-pane-id", `terminal_${view.id}`);
		await until(() => !visible(view.tab_id), "return to sidebar for human close");
		sendInput(view.id, "c");
		await until(() => action("dump-screen", "--pane-id", `terminal_${view.id}`).includes(`Close #${gamma.id} [W] Y/n`), "MCP target uses existing close prompt");
		sendInput(view.id, "y");
		await until(() => !panes().some((pane) => !pane.is_plugin && pane.id === gamma.id), "MCP-requested close completed after human confirmation");
		await until(async () => (await call("hub_list_agents")).structuredContent.status === "ok", "shared operation slot released after close receipt");
		await mcpClient.close();
		mcpClient = undefined;
		assert(panes().some((pane) => !pane.is_plugin && pane.id === delta.id && !pane.exited), "created agent died with MCP client");
		sendInput(view.id, "q");
		await until(async () => {
			try { await fetch(endpoint, { signal: AbortSignal.timeout(1000) }); return false; }
			catch { return true; }
		}, "MCP listener stopped with sidebar");
		assert(panes().some((pane) => !pane.is_plugin && pane.id === delta.id && !pane.exited), "created agent died with sidebar");
		mcpSummary = { authentication: "required", create: "same-tab standing pane and live registration verified with real Zellij",
			retries: "one pane for identical retries; mismatches and stale instances refused", scope: "other-tab targets refused",
			close: "MCP requested; separate human c/y required", lead: "shared local designation reflected in sidebar",
			credentials: "tab capability stripped from created process", lifetime: "agent survives client and sidebar exit; listener stops" };
	}
	summary = {
		...(performance ? { performance } : {}),
		...(mcpSummary ? { mcp: mcpSummary } : {}),
		create:
			"named fixture Pi started floating in same tab, without model override",
		close: "hidden beta closed after confirmation; hub and alpha survive",
		version,
		mouse: "hidden beta revealed and focused",
		keyboard: "hidden alpha revealed and focused",
		returnToView: "floating layer hidden; agents still running",
		identity: "captured by fixture agents in their own terminals",
		cleanup: "passed",
	};
	}
} catch (error) {
	if (started) {
		try {
			const rows = panes();
			const view = rows.find((p) => p.title === "hub-view");
			process.stderr.write(`${JSON.stringify({ queries: load ? readFileSync(join(dir, "pane-queries.jsonl"), "utf8").split("\n").slice(-14) : [], fixtureScreen: view ? action("dump-screen", "--pane-id", `terminal_${view.id}`).slice(0, 4096) : null, panes: rows.map((p) => ({ id: p.id, title: p.title, focused: p.is_focused, floating: p.is_floating, ...(testAgy ? { terminalCommand: p.terminal_command } : {}) })) })}\n`);
		} catch { /* Diagnostics must not replace the original failure. */ }
	}
	throw error;
} finally {
	await mcpClient?.close().catch(() => undefined);
	// Unique generated session only; no kill-all, no existing-session operations.
	try {
		// Termination and exact absence cannot depend on readable fixture metadata.
		if (started) run(["kill-session", session]);
		const sessionGone = () => {
			try {
				const listing = run(["list-sessions", "--short", "--no-formatting"]);
				return !/USAGE:|Usage:/.test(listing) && !listing.split("\n").some((name) => name.trim() === session);
			} catch (error) {
				if (error.status === 1 && error.stderr?.trim() === "No active zellij sessions found.") return true;
				throw error;
			}
		};
		if (started) await until(sessionGone, "scratch session absent after cleanup");
		const fixturePids = readdirSync(registry).filter((file) => file.endsWith(".json"))
			.map((file) => JSON.parse(readFileSync(join(registry, file), "utf8")).pid)
			.filter((pid) => Number.isSafeInteger(pid) && pid > 0);
		// Some Zellij versions exit zero with help/error output for an unknown
		// list-panes target. Neither that code nor absence from a list alone is
		// process cleanup: require the exact session gone AND every fixture stopped.
		await until(() => {
			if (!sessionGone()) return false;
			return fixturePids.every((pid) => {
				try { process.kill(pid, 0); }
				catch (error) { return error.code === "ESRCH"; }
				if (process.platform !== "linux") return false;
				try { return /\)\s+Z\s/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); }
				catch (error) { return error.code === "ENOENT"; }
			});
		}, "scratch session and fixture processes stopped after cleanup");
	} finally {
		try {
			await terminal?.close();
			attachment?.stdin.end();
			if (attachmentExit) await attachmentExit;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
process.stdout.write(`${JSON.stringify(summary)}\n`);
