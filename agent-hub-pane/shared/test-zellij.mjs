#!/usr/bin/env node
// Experimental plugin acceptance. All permissions, caches and panes are scratch-only.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { launchTerminal } from "@termwright/driver";

const here = dirname(fileURLToPath(import.meta.url));
const wasm = resolve(here, "target/wasm32-wasip1/release/pi-shared-hub.wasm");
const deny = process.argv.includes("--deny");
const counts = process.argv.includes("--scale") ? [10, 1, 2, 3, 4, 5, 1, 2, 3, 4, 5] : [2, 1, 3];
const groups = counts.map((count, i) => ({ name: `group-${i}`, count }));
const session = `hub-${randomUUID().slice(0, 8)}`;
const dir = mkdtempSync(join(tmpdir(), "psh-"));
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color", SHELL: "/bin/sh" };
for (const [key, path] of Object.entries({ HOME: "home", XDG_CACHE_HOME: "cache", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_RUNTIME_DIR: "runtime", ZELLIJ_SOCKET_DIR: "s", TMPDIR: "t" })) {
    env[key] = join(dir, path); mkdirSync(env[key], { mode: 0o700 });
}
const zellij = spawnSync("which", ["zellij"], { env, encoding: "utf8" }).stdout.trim();
const execute = promisify(execFile);
const run = async (args) => {
    const result = await execute(zellij, args, { env, cwd: dir, timeout: 5000, maxBuffer: 1024 * 1024 });
    if (args.includes("--create-background") && result.stderr.trim()) process.stderr.write(result.stderr.slice(-4000));
    return result.stdout;
};
const action = (...args) => run(["--session", session, "action", ...args]);
const list = async () => JSON.parse(await action("list-panes", "--json", "--all"));
async function floatingVisible(tab) {
    try { const value = (await action("are-floating-panes-visible", "--tab-id", String(tab))).trim(); assert(["true", "false"].includes(value)); return value === "true"; }
    catch (error) { if ((error.code === 2 && error.stdout === "" && error.stderr?.trim() === "false") || (error.code === 1 && error.stdout?.trim() === "false")) return false; throw error; }
}
async function until(check, label, timeout = 12000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const value = await check(); if (value) return value; await delay(100); }
    throw new Error(`timed out: ${label}`);
}
let terminal, secondClient, receipt, started = false;
let fixturePids = [];
try {
    assert(zellij && readFileSync(wasm).length > 0, "build the plugin first");
    mkdirSync(join(dir, "agents"));
    writeFileSync(join(dir, "phase"), "one");
    const outside = JSON.stringify({ id: "outside", name: "outside", pid: process.pid, namespace: groups[0].name, status: "waiting", model: "fixture/DO_NOT_READ" });
    writeFileSync(join(dir, "outside.json"), outside);
    symlinkSync(join(dir, "outside.json"), join(dir, "agents/outside.json"));
    writeFileSync(join(dir, "agents/.private.json"), outside);
    writeFileSync(join(dir, "agents/huge.json"), " ".repeat(65537));
    writeFileSync(join(dir, "config.kdl"), "session_serialization false\nmirror_session false\nshow_release_notes false\nshow_startup_tips false\nkeybinds {\n shared_except \"locked\" {\n  bind \"F6\" { GoToNextTab; }\n }\n}\n");
    writeFileSync(join(dir, "agent.py"), `import json, os, sys, time
from pathlib import Path
scope,index=sys.argv[1],int(sys.argv[2]); name=scope if index==1 else scope+'-a'+str(index)
root=Path(${JSON.stringify(dir)}); path=root/'agents'/(name+'.json')
row=dict(id=name,name=name,pid=os.getpid(),startedAt=int(time.time()*1000),cwd=str(root),status='waiting',zellij=dict(sessionName=os.environ['ZELLIJ_SESSION_NAME'],paneId=int(os.environ['ZELLIJ_PANE_ID'])))
row['declared_name' if index==1 else 'namespace']=scope
for tick in range(120):
 row['heartbeat']=int(time.time()*1000);row['model']='fixture/'+(root/'phase').read_text().strip()
 tmp=path.with_suffix('.tmp');tmp.write_text(json.dumps(row));tmp.replace(path)
 print('fixture '+name+' tick '+str(tick),flush=True);time.sleep(1)
`);
    const scopes = JSON.stringify(Object.fromEntries(groups.map(({ name }) => [name, name])));
    writeFileSync(join(dir, "layout.kdl"), `layout {
${groups.map(({ name, count }, i) => ` tab name="${name}" ${i === 0 ? "focus=true" : ""} {
  pane name="agent-${name}-1" command="python3" cwd=${JSON.stringify(dir)} { args ${JSON.stringify(join(dir, "agent.py"))} "${name}" "1"; }
  floating_panes {
${i === 0 ? `   pane name="shared-hub" cwd=${JSON.stringify(dir)} x=0 y=0 width=40 height="100%" pinned=true {
    plugin location=${JSON.stringify(`file:${wasm}`)} {
     registry "agents"
     owner_client "1"
     scopes ${JSON.stringify(scopes)}
     ${process.argv.includes("--cadence") ? "" : 'interval "60"'}
     diagnostics "true"
    }
   }` : ""}
${Array.from({ length: count - 1 }, (_, j) => `   pane name="agent-${name}-${j + 2}" command="python3" cwd=${JSON.stringify(dir)} { args ${JSON.stringify(join(dir, "agent.py"))} "${name}" "${j + 2}"; width "50%"; height "50%"; x "45%"; y "30%"; }`).join("\n")}
  }
 }`).join("\n")}
}\n`);
    terminal = await launchTerminal({ command: [zellij, "--config", join(dir, "config.kdl"), "--session", session], cwd: dir, columns: 140, rows: 40, envMode: "replace", env });
    started = true;
    await terminal.waitForText("Pane #1");
    await action("new-tab", "--layout", join(dir, "layout.kdl"));
    const loaded = await until(async () => (await list()).find((p) => p.is_plugin && p.title === "shared-hub"), "fixture plugin loaded");
    await action("go-to-tab-by-id", String(loaded.tab_id));
    await action("focus-pane-id", `plugin_${loaded.id}`);
    await terminal.waitForText("Allow? (y/n)", { timeout: 15000 });
    const permissionText = terminal.screen().text();
    assert(permissionText.includes("Access Zellij state") && permissionText.includes("Change Zellij state"));
    assert.deepEqual([...permissionText.matchAll(/(?:^|\n)[│|]?\s*(\d+)\. /g)].map((match) => Number(match[1])), [1, 2], "unexpected permission request");
    await terminal.getByScreenText("Allow? (y/n)").click();
    await until(() => readdirSync(join(dir, "agents")).filter((name) => /^group-.*\.json$/.test(name)).length === counts.reduce((a,b) => a+b,0), "all fixture writers ready before permission grant");
    fixturePids = readdirSync(join(dir, "agents")).filter((name) => /^group-.*\.json$/.test(name)).map((name) => JSON.parse(readFileSync(join(dir, "agents", name), "utf8")).pid);
    await terminal.type(deny ? "n" : "y"); // approval applies only to this private fixture session
    await terminal.waitForText(deny ? "Permission denied; no reads" : "scope: group-0", { timeout: 15000 });
    const initial = await list();
    const hub = initial.find((p) => p.is_plugin && p.title === "shared-hub");
    assert(hub?.is_floating && terminal.screen().text().includes("PIN [+]"), "shared view must be a pinned floating plugin");
    const dump = async () => {
        const grid = terminal.screen();
        return Array.from({ length: hub.pane_content_rows }, (_, r) =>
            Array.from({ length: hub.pane_content_columns }, (_, c) => grid.cell(hub.pane_content_y + r, hub.pane_content_x + c).char).join("")
        ).join("\n");
    };
    const scanReceipts = () => {
        const log = readFileSync(join(env.TMPDIR, `zellij-${process.getuid()}`, "zellij-log", "zellij.log"), "utf8");
        return [...log.matchAll(/SHARED_SCAN client=(\d+) sequence=(\d+) records=(\d+)/g)].map((m) => m.slice(1).map(Number));
    };
    const metrics = async () => {
        const match = /scan=(\d+) read=(\d+) agents=(\d+)/.exec(await dump());
        assert(match, "missing scan receipt");
        return match.slice(1).map(Number);
    };
    if (deny) {
        assert.deepEqual(await metrics(), [0, 0, 0]);
        assert.deepEqual(scanReceipts(), [], "a hidden client instance read the registry after denial");
        receipt = { denied: true, registryReads: 0, cleanup: "passed" };
    } else if (process.argv.includes("--cadence")) {
        const expected = counts.reduce((a,b) => a+b,0);
        assert.deepEqual(await metrics(), [1, expected, expected]);
        writeFileSync(join(dir, "phase"), "two");
        const began = performance.now();
        await until(async () => (await metrics())[0] >= 2, "default periodic refresh", 5000);
        await terminal.waitForText(" | two");
        assert.deepEqual(await metrics(), [2, expected * 2, expected]);
        assert.deepEqual(scanReceipts(), [[1, 1, expected], [1, 2, expected]]);
        receipt = { defaultIntervalSeconds: 2, observedRefreshWaitMs: Math.round(performance.now() - began), agents: expected, allInstanceScanReceipts: scanReceipts(), cleanup: "passed" };
    } else {
        const expected = counts.reduce((a, b) => a + b, 0);
        await until(async () => (await metrics())[2] === expected, "all fixture records indexed");
        const before = await metrics();
        assert.equal(before[0], 1); assert.equal(before[1], expected);
        assert.deepEqual(scanReceipts(), [[1, 1, expected]], "hidden duplicate reader instance");
        writeFileSync(join(dir, "phase"), "two");
        await until(() => readdirSync(join(dir, "agents")).filter((n) => /^group-.*\.json$/.test(n)).every((n) => JSON.parse(readFileSync(join(dir, "agents", n), "utf8")).model === "fixture/two"), "updated fixture records");
        const geometry = (p) => [p.pane_x, p.pane_y, p.pane_columns, p.pane_rows];
        // Establish the first tab's terminal focus once, before measuring follow.
        const firstLead = initial.find((p) => !p.is_plugin && p.title === `agent-${groups[0].name}-1`);
        await action("focus-pane-id", `terminal_${firstLead.id}`);
        const latencies = [], selectedByTab = new Map();
        for (const [index, group] of groups.entries()) {
            const lead = initial.find((p) => !p.is_plugin && p.title === `agent-${group.name}-1`);
            assert(lead);
            const layerBefore = await floatingVisible(lead.tab_id);
            const focusedBefore = (await list()).filter((p) => !p.is_plugin && p.tab_id === lead.tab_id && p.is_focused).map((p) => p.id).sort();
            const begin = performance.now();
            if (index > 0) await terminal.press("F6");
            // Observe the actual filtered frame first; metadata polling itself
            // would add process-table scans and distort switch latency.
            await terminal.waitForText(`scope: ${group.name}`, { timeout: 5000 });
            latencies.push(Math.round(performance.now() - begin));
            const current = await list();
            assert(current.some((p) => p.is_plugin && p.id === hub.id && p.tab_id === lead.tab_id), "same plugin destination not verified");
            assert.equal(current.filter((p) => p.is_plugin && p.title === "shared-hub").length, 1);
            const own = current.find((p) => p.is_plugin && p.id === hub.id);
            assert.deepEqual(geometry(own), geometry(hub), "floating geometry changed");
            assert.equal(await floatingVisible(lead.tab_id), layerBefore, "follow changed the agent floating layer");
            assert.deepEqual(current.filter((p) => !p.is_plugin && p.tab_id === lead.tab_id && p.is_focused).map((p) => p.id).sort(), focusedBefore, "follow stole terminal focus");
            for (const old of initial.filter((p) => !p.is_plugin)) assert.deepEqual(geometry(current.find((p) => !p.is_plugin && p.id === old.id)), geometry(old), "follow resized an agent pane");
            const text = await dump();
            assert.equal((text.match(/^[ >][RW?] /gm) ?? []).length, group.count);
            assert(!text.includes(" | two"), "tab switch reread the registry instead of cached projection");
            for (const other of groups) if (other.name !== group.name) assert(!text.includes(` ${other.name} |`), "scope leakage");
            assert.deepEqual(await metrics(), before, "tab movement started a new scan/reader");
            if (group.count > 1) {
                const next = text.split("\n").filter((line) => /^[ >][RW?] /.test(line))[1].slice(3).split(" | ")[0].trim();
                await terminal.getByScreenText("Shared Hub (read-only)").click();
                await terminal.type("j");
                await terminal.waitForText(`>W ${next}`);
                selectedByTab.set(group.name, next);
            }
        }
        // The bootstrap tab is intentionally unmapped: never broaden scope there.
        const lastTab = (await list()).find((p) => p.is_plugin && p.id === hub.id).tab_id;
        await terminal.press("F6");
        await terminal.waitForText("Pane #1");
        await delay(1300);
        assert.equal((await list()).find((p) => p.is_plugin && p.id === hub.id).tab_id, lastTab);
        assert(!terminal.screen().text().includes("Shared Hub (read-only)"));
        await terminal.press("F6");
        await terminal.waitForText(`scope: ${groups[0].name}`, { timeout: 5000 });
        await terminal.waitForText(`>W ${selectedByTab.get(groups[0].name)}`);
        assert.deepEqual(await metrics(), before, "returning to a tab lost the shared cache");
        // A manual refresh changes one shared index, not one cache per tab.
        await terminal.getByScreenText("Shared Hub (read-only)").click();
        await terminal.type("r");
        await terminal.waitForText(" | two");
        assert.deepEqual(await metrics(), [2, expected * 2, expected]);
        assert.deepEqual(scanReceipts(), [[1, 1, expected], [1, 2, expected]], "all WASM-instance scan receipts must match the sole owner");
        receipt = { tabs: groups.length, agents: expected, pluginId: hub.id, sharedReaders: 1, allInstanceScanReceipts: scanReceipts(), initialViewCheckMs: latencies[0], switchLatencyMs: latencies.slice(1), scansAcrossSwitches: 1, readsAcrossSwitches: expected, totalReadsAfterRefresh: expected * 2, selectionRetained: true, unmappedTabIsolated: true, symlinkAndPrivateRecordsExcluded: true, focusPreserved: true, floatingLayerPreserved: true, geometryPreserved: true, cleanup: "passed" };
        if (process.argv.includes("--multi-client")) {
            secondClient = await launchTerminal({ command: [zellij, "--config", join(dir, "config.kdl"), "attach", session], cwd: dir, columns: 140, rows: 40, envMode: "replace", env });
            await terminal.waitForText("Paused: requires one client", { timeout: 5000 });
            const paused = await metrics();
            const location = (await list()).find((p) => p.is_plugin && p.id === hub.id).tab_id;
            await secondClient.press("F6");
            await delay(1500);
            assert.equal((await list()).find((p) => p.is_plugin && p.id === hub.id).tab_id, location, "multi-client follow oscillated");
            await terminal.getByScreenText("Shared Hub (read-only)").click();
            await terminal.type("r");
            await delay(300);
            assert.deepEqual(await metrics(), paused, "paused client started a registry scan");
            await secondClient.press("Control+o"); await delay(50); await secondClient.press("d");
            await secondClient.waitForExit({ timeout: 5000 }); await secondClient.close(); secondClient = undefined;
            await terminal.waitForText(`scope: ${groups[0].name}`, { timeout: 5000 });
            receipt.multipleClients = "paused without moves/reads; resumed after detach";
        }
        if (process.argv.includes("--reordered")) {
            const owner = (await list()).find((p) => p.is_plugin && p.id === hub.id).tab_id;
            const bootstrap = initial.find((p) => !p.is_plugin && p.title === "Pane #1");
            await action("close-tab-by-id", String(bootstrap.tab_id));
            await terminal.press("F6"); await delay(1500);
            assert.equal((await list()).find((p) => p.is_plugin && p.id === hub.id).tab_id, owner, "unsafe ID/position move was sent");
            for (let i = 0; i < groups.length - 1; i++) await terminal.press("F6");
            await terminal.waitForText("Follow paused: tab ID != position", { timeout: 5000 });
            receipt.reorderedTabs = "unsupported native ID/position mapping refused";
        }
    }
} catch (error) {
    if (started) process.stderr.write(`${JSON.stringify((await list()).map((p) => ({id:p.id,title:p.title,plugin:p.is_plugin,exited:p.exited})))}\n`);
    if (terminal) process.stderr.write(`${terminal.screen().text().slice(0, 5000)}\n`); // fixtures only
    throw error;
} finally {
    try {
        if (started) { await run(["kill-session", session]); let gone = false; try { await list(); } catch (error) { gone = typeof error.code === "number" && error.code !== 0; } assert(gone, "scratch session still accessible"); }
    } finally {
        try {
            await secondClient?.close(); await terminal?.close();
            const stopped = () => fixturePids.every((pid) => {
                try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return ["Z", "X", "x"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]); }
                catch (error) { if (error.code === "ENOENT") return true; throw error; }
            });
            await until(stopped, "all fixture processes stopped", 5000);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }
}
process.stdout.write(`${JSON.stringify(receipt)}\n`);
