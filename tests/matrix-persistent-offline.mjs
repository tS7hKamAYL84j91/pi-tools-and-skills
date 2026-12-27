// Explicit offline cross-check against a separately supplied, trusted adapter checkout.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openLiveMedia } from "../voice-app/matrix-live.ts";

const adapter = resolve(process.argv[2]);
for (const interrupt of [false, true]) {
	test(`real persistent.py with offline WebSocket, interrupt=${interrupt}`, { timeout: 8000 }, async t => {
		const root = mkdtempSync(join(tmpdir(), "matrix-persistent-"));
		const script = join(root, "offline.py");
		writeFileSync(script, `import asyncio,base64,json,runpy,sys,types

def offline(event,args):
    if event in ('socket.connect','socket.bind','socket.getaddrinfo'):
        raise RuntimeError('offline only')
sys.addaudithook(offline)

class Socket:
    async def __aenter__(self):
        self.queue=asyncio.Queue()
        self.turn=0
        return self
    async def __aexit__(self,*args):
        assert self.turn==2
    def reply(self,value,length,complete):
        blob={'mimeType':'audio/pcm;rate=24000','data':base64.b64encode(bytes([value])*length).decode()}
        self.queue.put_nowait({'serverContent':{'modelTurn':{'parts':[{'inlineData':blob}]},'turnComplete':complete}})
    async def send(self,line):
        msg=json.loads(line)
        if 'setup' in msg:
            self.queue.put_nowait({'setupComplete':{}})
            return
        event=msg['realtimeInput']
        if 'activityStart' in event:
            self.turn+=1
            self.frames=0
        elif 'audio' in event:
            assert len(base64.b64decode(event['audio']['data']))==640
            self.frames+=1
        else:
            assert 'activityEnd' in event and self.frames>=18
            if self.turn==1 and ${interrupt ? "True" : "False"}:
                self.reply(1,4800,False)
                asyncio.get_running_loop().call_later(.25,self.reply,99,960,True)
            else:
                self.reply(self.turn,48002,True)
    async def recv(self):
        return json.dumps(await self.queue.get())

def connect(uri,**kwargs):
    assert kwargs['additional_headers']=={'x-goog-api-key':'offline-only'}
    return Socket()
for name in ('websockets','websockets.asyncio','websockets.asyncio.client'):
    sys.modules[name]=types.ModuleType(name)
sys.modules['websockets.asyncio.client'].connect=connect
sys.argv=[${JSON.stringify(adapter)}]
runpy.run_path(sys.argv[0],run_name='__main__')
`);
		const controller = new AbortController();
		const frames = [], cleared = [], drained = [];
		const bridge = openLiveMedia({ python: "/usr/bin/python3", script, readApiKey: () => "offline-only" }, {
			signal: controller.signal, authenticated: () => true, revoke: () => controller.abort(),
		}, {
			async capture(turn, pcm) { assert.equal(pcm.length, 1920); frames.push([turn, pcm[0]]); },
			async clear(turn) { cleared.push(turn); },
			async drain(turn) { drained.push(turn); },
		});
		t.after(async () => {
			try { await bridge.close(); } finally { rmSync(root, { recursive: true, force: true }); }
		});
		assert(await bridge.initialized);
		for (let turn = 1; turn <= 2; turn++) {
			for (let i = 0; i < 61; i++) assert(bridge.input(Buffer.alloc(640, i < 18 ? 10 : 0)));
			const done = () => interrupt && turn === 1 ? frames.length >= 5 : drained.includes(turn);
			for (let n = 0; !done() && n < 1000; n++) {
				assert(!controller.signal.aborted);
				await delay(2);
			}
			assert(done());
		}
		assert.deepEqual(cleared, interrupt ? [1] : []);
		assert.deepEqual(drained, interrupt ? [2] : [1, 2]);
		assert.equal(frames.length, interrupt ? 56 : 102);
		assert(frames.every(([turn, sample]) => sample === turn));
	});
}
