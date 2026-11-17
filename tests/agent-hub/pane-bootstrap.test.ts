import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { paneChildEnv } from "./helpers.js";
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "pane-bootstrap-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
function probe(code: string): unknown {
	const source = `import {prepareStandingBootstrap,creationOptionsSchema} from ${JSON.stringify(new URL(`file://${resolve("agent-hub-pane/pi-agents-pane-bootstrap.mjs")}`).href)};
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {mkdirSync,writeFileSync,readFileSync,chmodSync,statSync} from 'node:fs';
import {join} from 'node:path';
const root=${JSON.stringify(root)}, userDir=join(root,'profiles'),sessionDir=join(root,'children');
const roots={userDir,sessionDir};
const lead={model:'fixture/model',sessionId:null,navigation:{cwd:root}};
${code}`;
	return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8", env: paneChildEnv() }));
}

it("loads the real standalone Node seam and leaves default New unchanged", () => {
	expect(probe("process.stdout.write(JSON.stringify(prepareStandingBootstrap('worker',lead,{},roots).args));")).toEqual([]);
});
it("uses private bootstrap files, exact model argv and profile tool restrictions", () => {
	const result = probe(`mkdirSync(userDir);writeFileSync(join(userDir,'reviewer.md'),'---\\nname: reviewer\\ndescription: review\\ntools: read, grep\\nmodel: fixture/model:tag\\n---\\nReview only.'.replaceAll('\\\\n','\\n'));
const b=prepareStandingBootstrap('worker',lead,{profile:'reviewer',initial_prompt:'Inspect the fixture carefully.'},roots);
const p=b.args[b.args.indexOf('--append-system-prompt')+1];const initial=b.args.find(a=>a.startsWith('@')).slice(1);
process.stdout.write(JSON.stringify({args:b.args,prompt:readFileSync(p,'utf8'),initial:readFileSync(initial,'utf8'),mode:statSync(p).mode&511,sessionMode:statSync(b.args[b.args.indexOf('--session')+1]).mode&511}));` ) as { args: string[]; prompt: string; initial: string; mode: number; sessionMode: number };
	expect(result.args).toEqual(expect.arrayContaining(["--provider", "fixture", "--model", "model:tag", "--tools", "read,grep"]));
	expect(result.args.join(" ")).not.toContain("Inspect the fixture");
	expect(result.prompt).toContain("Review only.");
	expect(result.initial).toBe("Inspect the fixture carefully.");
	expect(result.mode).toBe(0o600);
	expect(result.sessionMode).toBe(0o600);
});
it("clones the published active branch even when it is not the last disk branch", () => {
	const result = probe(`const p=SessionManager.create(root,join(root,'parent'));const first=p.appendMessage({role:'user',content:'first',timestamp:1});const active=p.appendMessage({role:'user',content:'active',timestamp:2});p.branch(first);p.appendMessage({role:'user',content:'other disk branch',timestamp:3});p.branch(active);chmodSync(p.getSessionFile(),384);
lead.sessionId=p.getSessionId();Object.assign(lead.navigation,{sessionFile:p.getSessionFile(),sessionLeafId:active,sessionSnapshotAt:Date.now()});
const before=readFileSync(p.getSessionFile(),'utf8');const b=prepareStandingBootstrap('worker',lead,{fork:true},roots);b.verify(lead);const child=SessionManager.open(b.args[b.args.indexOf('--session')+1]);
process.stdout.write(JSON.stringify({context:child.buildSessionContext().messages.map(m=>m.content),same:before===readFileSync(p.getSessionFile(),'utf8'),model:b.args.slice(b.args.indexOf('--provider'),b.args.indexOf('--provider')+4)}));`) as { context: string[]; same: boolean; model: string[] };
	expect(result.context).toEqual(["first", "active"]);
	expect(result.same).toBe(true);
	expect(result.model).toEqual(["--provider", "fixture", "--model", "model"]);
});
it("refuses source drift after cloning and different-model history sharing without consent", () => {
	const result = probe(`const p=SessionManager.create(root,join(root,'parent'));p.appendMessage({role:'user',content:'context',timestamp:1});chmodSync(p.getSessionFile(),384);lead.sessionId=p.getSessionId();Object.assign(lead.navigation,{sessionFile:p.getSessionFile(),sessionLeafId:p.getLeafId(),sessionSnapshotAt:Date.now()});
let cross=false;try{prepareStandingBootstrap('worker',lead,{fork:true,model:'fixture/other'},roots)}catch{cross=true}
const b=prepareStandingBootstrap('worker',lead,{fork:true},roots);p.appendMessage({role:'user',content:'changed',timestamp:2});let drift=false;try{b.verify(lead)}catch{drift=true}process.stdout.write(JSON.stringify({cross,drift}));`);
	expect(result).toEqual({ cross: true, drift: true });
});
it("refuses arbitrary bootstrap keys and requires explicit project-profile selection", () => {
	const result = probe(`mkdirSync(join(root,'.pi','agents'),{recursive:true});writeFileSync(join(root,'.pi','agents','project.md'),'---\\nname: project\\ndescription: project\\ntools: read\\n---\\nProject instructions.'.replaceAll('\\\\n','\\n'));
let refused=false;try{prepareStandingBootstrap('worker',lead,{profile:'project'},roots)}catch{refused=true}const selected=prepareStandingBootstrap('worker',lead,{profile:'project',allow_project_profile:true},roots);process.stdout.write(JSON.stringify({refused,selected:selected.args.includes('--append-system-prompt'),invalid:creationOptionsSchema.safeParse({cwd:'/elsewhere'}).success}));`);
	expect(result).toEqual({ refused: true, selected: true, invalid: false });
});
