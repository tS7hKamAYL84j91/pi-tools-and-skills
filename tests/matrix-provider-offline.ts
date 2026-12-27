// Run with Node 25 and the trusted provider.ts path. No SDK or network connection.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { openLiveMedia } from "../voice-app/matrix-live.ts";

const script = process.argv[2];
assert(script && script.endsWith("provider.ts"), "Supply the trusted provider.ts path");
const provider = pathToFileURL(resolve(script)).href;
for (const interrupt of [false, true]) {
	test(`TS provider with fake socket: interrupt=${interrupt}`, { timeout: 8000 }, async t => {
		const root = mkdtempSync(join(tmpdir(), "matrix-provider-"));
		const wrapper = join(root, "offline.ts");
		writeFileSync(wrapper, `import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { runProvider } from ${JSON.stringify(provider)};
assert.deepEqual({...process.env},{GEMINI_API_KEY:'offline-only'});
delete process.env.GEMINI_API_KEY;
const interrupt=${interrupt};
const sockets=[];
let turn=0;
class FakeSocket {
 closed=false;
 queue=new PassThrough({objectMode:true});
 events=this.queue[Symbol.asyncIterator]();
 async receive() { return (await this.events.next()).value; }
 async close() { this.closed=true; }
 audio(value:number,length:number,turnComplete:boolean) {
  const inlineData={mimeType:'audio/pcm;rate=24000',data:Buffer.alloc(length,value).toString('base64')};
  this.queue.write(JSON.stringify({serverContent:{modelTurn:{parts:[{inlineData}]},turnComplete}}));
 }
 async send(line:string) {
  assert(!this.closed);
  const msg=JSON.parse(line);
  if(msg.setup) { this.queue.write('{"setupComplete":{}}'); return; }
  const event=msg.realtimeInput;
  if(event.activityStart) { turn++; this.frames=0; }
  else if(event.audio) { assert.equal(Buffer.from(event.audio.data,'base64').length,640); this.frames++; }
  else {
   assert(event.activityEnd && this.frames>=18);
   if(interrupt && turn===1) this.audio(1,4800,false);
   else this.audio(turn,48002,true);
  }
 }
}
await runProvider({input:process.stdin,
 output:line=>new Promise((done,fail)=>process.stdout.write(line,error=>error?fail(error):done())),
 async connect(){
  if(sockets.length) {
   assert(interrupt && sockets.length===1 && sockets[0].closed);
   sockets[0].audio(99,4800,true); // late terminal belongs only to the retired transport
   await delay(50);
  }
  const socket=new FakeSocket(); sockets.push(socket); return socket;
 }});
assert.equal(sockets.length,interrupt?2:1);
assert(sockets.every(s=>s.closed));
process.stdin.destroy();`);
		const call = new AbortController();
		const frames: number[] = [], cleared: number[] = [], drained: number[] = [];
		const bridge = openLiveMedia({ node: process.execPath, script: wrapper, readApiKey: () => "offline-only" }, {
			signal: call.signal, authenticated: () => true, revoke: () => call.abort(),
		}, {
			async capture(turn, pcm) { assert.equal(pcm.length, 1920); assert.equal(pcm[0], turn); frames.push(turn); },
			async clear(turn) { cleared.push(turn); },
			async drain(turn) { drained.push(turn); },
		});
		t.after(async () => {
			try { await bridge.close(); } finally { rmSync(root, { recursive: true, force: true }); }
		});
		assert(await bridge.initialized);
		for (const turn of [1, 2]) {
			for (let i = 0; i < 61; i++) assert(bridge.input(Buffer.alloc(640, i < 18 ? 10 : 0)));
			const done = () => interrupt && turn === 1 ? frames.length === 5 : drained.includes(turn);
			for (let i = 0; !done() && i < 1000; i++) { assert(!call.signal.aborted); await delay(2); }
			assert(done());
		}
		assert.deepEqual(cleared, interrupt ? [1] : []);
		assert.deepEqual(drained, interrupt ? [2] : [1, 2]);
		assert.equal(frames.length, interrupt ? 56 : 102);
	});
}
