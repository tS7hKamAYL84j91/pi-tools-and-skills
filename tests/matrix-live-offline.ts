import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openLiveMedia } from "../voice-app/matrix-live.ts";

const { ringFixture } = await import(new URL("./matrix-ring-fixture.mjs", import.meta.url).href);
const { stageMatrixVoice } = await import("../voice-app/matrix.ts");
const { createVoiceManager } = await import("../lib/voice.ts");
const node = process.execPath;

async function until(ok: () => boolean) {
	for (let i = 0; i < 1000 && !ok(); i++) await delay(3);
	assert(ok(), "offline condition timed out");
}

function child(root: string, name: string, body: string) {
	const script = join(root, `${name}.ts`);
	writeFileSync(script, `import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
const lines = createInterface({input: process.stdin})[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const send = (data: object) => console.log(JSON.stringify(data));
const mark = (name: string) => writeFileSync(${JSON.stringify(root)}+'/'+name,'');
assert.equal(process.cwd(), '/');
${body}`);
	return { node, script };
}

for (const mode of ["normal", "interrupt", "track", "blocked"]) {
	test(`authenticated TS participant and provider: ${mode}`, { timeout: 12000 }, async t => {
		const root = mkdtempSync(join(tmpdir(), "matrix-bridge-"));
		const f = await ringFixture();
		t.after(() => { f.close(); rmSync(root, { recursive: true, force: true }); });
		const marked = (name: string) => existsSync(join(root, name));
		const participant = child(root, "participant", `
assert.deepEqual(process.argv.slice(2), ['--trusted-local-sfu']);
assert.deepEqual(Object.keys(process.env), []);
const {generation,sfuRoom,peer,lead,token,policy}=await read();
assert(token && policy==='trusted-local-sfu');
const ids={generation,participantSid:'P',publicationSid:'T'};
send({...ids,kind:'ready',room:sfuRoom,peer,lead,dtlsSrtp:true,cue:true});
assert.equal((await read()).kind,'listen');
assert.equal((await read()).kind,'cue');
let sequence=0;
async function speak() {
 for(let i=0;i<61;i++) {
  send({...ids,kind:'mic',sequence:++sequence,pcm:Buffer.alloc(640,i<18?10:0).toString('base64')});
  await delay(1);
 }
}
await speak();
const mode=${JSON.stringify(mode)};
const seen=[];
for await(const line of lines) {
 const {kind,turn,seq,pcm}=JSON.parse(line);
 if(kind==='audio') {
  const audio=Buffer.from(pcm,'base64');
  assert.equal(audio.length,1920);
  assert.equal(audio[0],turn);
 }
 seen.push(kind+turn);
 if(seen.length===1) {
  mark('playing');
  while(!existsSync(${JSON.stringify(join(root, "typed"))})) await delay(2);
  if(mode==='track') {
   send({...ids,publicationSid:'changed',kind:'mic',sequence:++sequence,pcm:Buffer.alloc(640).toString('base64')});
   mark('changed');
   continue;
  }
  if(mode!=='normal') await speak();
 }
 send({kind:'ack',generation,turn,seq});
 if(kind==='drain' && turn===1) await speak();
 if(kind==='clear' && mode==='blocked') {
  for(let i=0;i<1500;i++) send({...ids,kind:'mic',sequence:++sequence,pcm:Buffer.alloc(640,10).toString('base64')});
 }
 if(kind==='drain' && turn===2) {
  assert.deepEqual(seen,['audio1',mode==='normal'?'drain1':'clear1','audio2','drain2']);
  mark('done');
 }
}
mark('closed');`);
		const provider = child(root, "provider", `
assert.deepEqual(process.argv.slice(2),[]);
assert.deepEqual({...process.env},{GEMINI_API_KEY:'offline-only'});
send({type:'ready'});
const mode=${JSON.stringify(mode)};
let turn=0, count=0;
function audio(value:number) {
 for(const n of [14,946]) send({type:'audio',turn,pcm:Buffer.alloc(n,value).toString('base64')});
}
for await(const line of lines) {
 const msg=JSON.parse(line);
 if(msg.type==='shutdown') { mark('shutdown'); break; }
 if(msg.type==='start') { turn++; count=0; }
 assert.equal(msg.turn,turn);
 if(msg.type==='mic') { assert.equal(Buffer.from(msg.pcm,'base64').length,640); count++; }
 if(msg.type==='end') {
  assert(count>=18); audio(turn);
  if(turn===2 || mode==='normal') send({type:'complete',turn});
  else audio(99); // queued behind the first in-flight capture
 }
 if(msg.type==='interrupt') {
  assert.equal(turn,1);
  audio(99); send({type:'complete',turn});
  if(mode==='blocked') { process.stdin.pause(); await delay(10000); }
 }
}`);
		let leaf: string | null = null, notices = 0, reads = 0;
		const ctx = { mode: "tui", hasUI: true, isIdle: () => !leaf, hasPendingMessages: () => false, isProjectTrusted: () => true,
			ui: { notify() { notices++; } }, model: { provider: "fixture", id: "offline" },
			sessionManager: { getSessionId: () => "fixture", getLeafId: () => leaf } } as unknown as ExtensionContext;
		const manager = createVoiceManager();
		const pi = { on() {}, sendUserMessage() { assert.fail("text injection"); } } as unknown as ExtensionAPI;
		const stage = stageMatrixVoice(pi, { sessionId: "fixture", participant,
			liveProvider: { ...provider, readApiKey() { reads++; return "offline-only"; } },
			owner: { isIdle: manager.isIdle, open: launch => manager.open(launch, {
				current: () => true, reasoning: { close() {}, answer() { throw new Error("no fallback"); } },
			}) } });
		t.after(stage.disarm);
		const args = [ctx, f.client, f.policy, f.broker, { current: () => true, signal: new AbortController().signal }] as const;
		assert(!stage.arm(...args));
		assert(stage.arm(...args, { policy: "matrix-jim-v1", operatorMxid: f.policy.operatorMxid, roomId: f.policy.roomId, sessionId: "fixture" }));
		assert.equal(reads, 0);
		await f.ring();
		await until(() => marked("playing"));
		leaf = "ordinary typed message";
		writeFileSync(join(root, "typed"), "");
		if (mode === "blocked") {
			await until(() => notices === 1 && f.count.leaves === 1);
			assert.equal(stage.status().lastRingStage, "media_failed");
			stage.disarm();
			await delay(3200);
			assert(!stage.status().safeToClose && !marked("done"));
			return;
		}
		if (mode === "track") {
			await until(() => marked("changed") && f.count.leaves === 1);
			assert(!marked("done"));
		} else {
			await until(() => marked("done"));
			assert.equal(f.count.leaves, 0);
		}
		assert.equal(reads, 1);
		stage.disarm();
		await until(() => stage.status().safeToClose && marked("shutdown") && marked("closed") && f.count.leaves === 1);
	});
}

for (const reason of ["interrupt", "hangup", "hold"]) {
	test(`a late independent finalizer cannot submit after ${reason}`, async t => {
		const root = mkdtempSync(join(tmpdir(), "matrix-finalizer-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const provider = child(root, "provider", `send({type:'ready'});
for await (const line of lines) {
 const {type,turn}=JSON.parse(line);
 if(type==='end') send({type:'finalize_action',kind:'request_action',turn,seq:1,transcript:'Increment once',interpretation:'untrusted'});
 if(type==='shutdown') break;
}`);
		let finish!: (words: string) => void, calls = 0, signal: AbortSignal | undefined, audio: Buffer | undefined;
		const call = new AbortController();
		const bridge = openLiveMedia({ ...provider, readApiKey: () => "offline-only" }, {
			signal: call.signal, authenticated: () => true, revoke: () => call.abort(),
			finalize(turn, pcm, cancel) {
				assert.equal(turn, 1);
				signal = cancel; audio = pcm;
				return new Promise(resolve => { finish = resolve; });
			},
			async request() { calls++; throw Error("stale action"); },
		}, { async capture() {}, async clear() {}, async drain() {} });
		t.after(() => bridge.close());
		assert(await bridge.initialized);
		for (let i = 0; i < 61; i++) assert(bridge.input(Buffer.alloc(640, i < 18 ? 10 : 0)));
		await until(() => !!signal);
		if (reason === "hangup") call.abort();
		else if (reason === "hold") await bridge.suspend();
		else for (let i = 0; i < 16; i++) assert(bridge.input(Buffer.alloc(640, 10)));
		assert(signal?.aborted);
		finish("Increment once");
		await delay(5);
		assert(audio?.every(n => n === 0));
		assert.equal(calls, 0);
	});
}

for (const bad of ["EOF", '{"type":"ready","extra":true}', '{"type":"audio","turn":1,"pcm":"AA=="}', '{"type":"error","turn":1}']) {
	test(`fail closed: ${bad}`, async t => {
		const root = mkdtempSync(join(tmpdir(), "matrix-invalid-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const provider = child(root, "provider", `send({type:'ready'});
for await(const line of lines) if(JSON.parse(line).type==='end') {
 if('${bad}'==='EOF') process.exit(0);
 console.log('${bad}');
 break;
}`);
		const call = new AbortController();
		let writes = 0;
		const route = { signal: call.signal, authenticated: () => true, revoke: () => call.abort() };
		const output = { async capture() { writes++; }, async clear() {}, async drain() {} };
		assert.throws(() => openLiveMedia({ ...provider, readApiKey: () => "" }, route, output));
		const bridge = openLiveMedia({ ...provider, readApiKey: () => "offline-only" }, route, output);
		t.after(() => bridge.close());
		assert(await bridge.initialized);
		for (let i = 0; i < 61; i++) assert(bridge.input(Buffer.alloc(640, i < 18 ? 10 : 0)));
		await until(() => call.signal.aborted);
		assert.equal(writes, 0);
	});
}
