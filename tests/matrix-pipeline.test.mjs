import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { PassThrough, Writable } from "node:stream";
import { ringFixture } from "./matrix-ring-fixture.mjs";
import { createVoiceManager } from "../lib/voice.ts";
mkdirSync(join(process.cwd(), ".pi/fusion"), { recursive: true, mode: 0o700 });
const { attachMatrixPipeline } = await import("../extensions/pi-matrix/voice-pipeline.ts");
const { stageMatrixVoice } = await import("../voice-app/matrix.ts");
const { openPipecatChild } = await import("../extensions/pi-matrix/voice-pipeline-child.ts");

async function until(ok, ms = 3000) {
	const deadline = Date.now() + ms;
	while (!ok() && Date.now() < deadline) await delay(1);
	assert(ok(), "offline condition timed out");
}

function exclusiveOwner() {
	const manager = createVoiceManager();
	return { isIdle: manager.isIdle, open: launch => manager.open(launch, {
		current: () => true, reasoning: { close() {}, answer() { throw new Error("No fallback"); } },
	}) };
}

async function fixture(t) {
	const f = await ringFixture();
	const owner = exclusiveOwner();
	let receive, change, current, generation, closed = 0, released = 0;
	const frames = [];
	const track = {};
	const seat = { sid: "P", identity: f.expected.mediaPeer, tracks: [{ sid: "T", track, source: "microphone", kind: "audio" }] };
	const view = { connected: true, dtlsSrtp: true, localIdentity: f.expected.leadMediaPeer, remote: [seat] };
	const ring = attachMatrixPipeline(f.client, f.policy, f.broker, {
		owner,
		async connect(join, id) {
			generation = id; view.name = join.sfuRoom;
			return { snapshot: () => view, listen(onChange, onFrame) { change = onChange; receive = onFrame; },
				async capture() {}, async clear() {}, async drain() {}, async close() { closed++; } };
		},
		open(route) {
			current = route;
			return { initialized: Promise.resolve(true), input(pcm) { frames.push(pcm); return true; }, async close() { released++; } };
		},
	});
	t.after(() => { ring.close(); f.close(); });
	await f.ring();
	await until(() => receive);
	const frame = { generation, participantSid: "P", publicationSid: "T", track, sequence: 1, source: "microphone", mixed: false, rate: 16000, channels: 1, pcm: Buffer.alloc(640) };
	assert(!owner.isIdle() && current.authenticated());
	receive(frame);
	assert.equal(frames.length, 1);
	return { f, seat, view, receive, change, frame, async check() {
		await until(() => owner.isIdle() && f.count.leaves === 1);
		assert(current.signal.aborted && !current.authenticated());
		receive({ ...frame, sequence: 2 });
		assert.equal(frames.length, 1);
		assert.equal(closed, 1);
		assert.equal(released, 1);
	} };
}

for (const [kind, patch] of Object.entries({ replay: { sequence: 1 }, gap: { sequence: 3 }, stale: { generation: "other" },
	participant: { participantSid: "other" }, publication: { publicationSid: "other" }, replacement: { track: {} },
	playback: { source: "publisher" }, mix: { mixed: true }, rate: { rate: 48000 }, size: { pcm: Buffer.alloc(638) } })) {
	test(`drop and revoke on ${kind}`, async t => {
		const h = await fixture(t);
		h.receive({ ...h.frame, sequence: 2, ...patch });
		await h.check();
	});
}
for (const [kind, mutate] of Object.entries({ leave: h => h.f.leave(), proof: h => h.f.proof.abort(),
	room: h => { h.view.name = "other"; }, dtls: h => { h.view.dtlsSrtp = false; }, lead: h => { h.view.localIdentity = "other"; },
	roster: h => h.view.remote.push(h.seat), publication: h => h.seat.tracks.push(h.seat.tracks[0]),
	track: h => { h.seat.tracks[0].track = {}; }, sid: h => { h.seat.sid = "replacement"; } })) {
	test(`live lease revoked on ${kind}`, async t => {
		const h = await fixture(t);
		mutate(h); h.change(); await h.check();
	});
}

test("live media: credentials require admission and have no ambient fallback", async () => {
	const { openLiveMedia } = await import("../voice-app/matrix-live.ts");
	const launch = { python: "/usr/bin/python3", script: "/nonexistent/provider.py" };
	const route = { signal: new AbortController().signal, authenticated: () => false };
	let reads = 0;
	const readApiKey = () => { reads++; return ""; };
	assert.throws(() => openLiveMedia({ ...launch, readApiKey }, route, {}));
	assert.equal(reads, 0);
	route.authenticated = () => true;
	assert.throws(() => openLiveMedia(launch, route, {}));
	assert.throws(() => openLiveMedia({ ...launch, readApiKey }, route, {}));
	assert.equal(reads, 1);
});

for (const bad of ["EOF", '{"type":"ready","extra":true}', '{"type":"audio","turn":1,"pcm":"AA=="}', '{"type":"error","turn":1}']) {
	test(`live media: fail closed on ${bad}`, async t => {
		const { openLiveMedia } = await import("../voice-app/matrix-live.ts");
		const dir = mkdtempSync(join(process.cwd(), ".pi/fusion/provider-failure-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const script = join(dir, "provider.py");
		writeFileSync(script, `import sys,json
print('{"type":"ready"}',flush=True)
for line in sys.stdin:
    if json.loads(line)['type']=='end':
        if '${bad}'!='EOF': print('${bad}',flush=True)
        break
`);
		const call = new AbortController();
		let writes = 0;
		const bridge = openLiveMedia({ python: "/usr/bin/python3", script, readApiKey: () => "offline-only" },
			{ signal: call.signal, authenticated: () => true, revoke: () => call.abort() },
			{ capture() { writes++; } });
		t.after(() => bridge.close());
		assert(await bridge.initialized);
		for (let i = 0; i < 61; i++) assert(bridge.input(Buffer.alloc(640, i < 18 ? 10 : 0)));
		await until(() => call.signal.aborted);
		assert.equal(writes, 0);
	});
}

for (const mode of ["two turns", "interrupt", "track changed"]) {
	test(`live media: ${mode} on one authenticated call, text stays independent`, async t => {
		const dir = mkdtempSync(join(process.cwd(), ".pi/fusion/live-media-"));
		const f = await ringFixture();
		t.after(() => { f.close(); rmSync(dir, { recursive: true, force: true }); });
		const marker = name => existsSync(join(dir, name));
		function program(name, body) {
			const script = join(dir, `${name}.py`);
			writeFileSync(script, `import base64,json,pathlib,sys,time
root=pathlib.Path(__file__).parent
def mark(name): (root/name).touch()
def wait(name):
    for _ in range(3000):
        if (root/name).exists(): return
        time.sleep(.001)
    raise RuntimeError()
def send(**msg): print(json.dumps(msg),flush=True)
${body}`);
			return { python: "/usr/bin/python3", script };
		}
		const participant = program("participant", `import os
assert "GEMINI_API_KEY" not in os.environ
init=json.loads(input())
gen=init['generation']
send(generation=gen,kind='ready',room=init['sfuRoom'],peer=init['peer'],lead=init['lead'],participantSid='P',publicationSid='T',dtlsSrtp=True,cue=True)
assert json.loads(input())['kind']=='listen'
assert json.loads(input())['kind']=='cue'
seq=0
def speak(track='T'):
    global seq
    for level in [10]*18+[0]*43:
        seq+=1
        send(generation=gen,kind='mic',participantSid='P',publicationSid=track,sequence=seq,pcm=base64.b64encode(bytes([level])*640).decode())
        if track!='T': return
        time.sleep(.001)
speak()
seen=[]
for line in sys.stdin:
    msg=json.loads(line)
    kind,n=msg['kind'],msg['turn']
    if kind=='audio':
        pcm=base64.b64decode(msg['pcm'])
        assert len(pcm)==1920 and pcm[0]==n
    if (root/'changed').exists(): raise RuntimeError('stale output')
    seen.append((kind,n))
    if len(seen)==1:
        mark('playing')
        wait('typed')
        ${mode === "track changed" ? "speak('replacement');mark('changed')" : mode === "interrupt" ? "speak()" : "pass"}
    send(generation=gen,kind='ack',turn=n,seq=msg['seq'])
    if kind=='drain' and n==1: speak()
    if kind=='drain' and n==2:
        assert seen==[('audio',1),('${mode === "interrupt" ? "clear" : "drain"}',1),('audio',2),('drain',2)]
        mark('done')
mark('participant-closed')
`);
		const liveProvider = program("provider", `import os
assert os.environ.pop("GEMINI_API_KEY") == "offline-only"
send(type='ready')
turn=0
def audio(n,value):
    for length in (14,946):
        send(type='audio',turn=n,pcm=base64.b64encode(bytes([value])*length).decode())
for line in sys.stdin:
    msg=json.loads(line)
    kind=msg['type']
    if kind=='shutdown':
        mark('shutdown')
        break
    if kind=='start':
        turn+=1
        count=0
    assert msg['turn']==turn
    if kind=='mic':
        assert len(base64.b64decode(msg['pcm']))==640
        count+=1
    elif kind=='end':
        assert count>=18
        audio(turn,turn)
        if turn==1 and ${mode === "interrupt" ? "True" : "False"}: audio(1,99) # queued behind unacknowledged capture
        if turn==2 or ${mode === "two turns" ? "True" : "False"}: send(type='complete',turn=turn)
        if ${mode === "track changed" ? "True" : "False"}:
            wait('changed')
            try: audio(turn,99)
            except BrokenPipeError: pass
    elif kind=='interrupt':
        assert turn==1
        audio(1,99)
        send(type='complete',turn=1)
    else: assert kind=='start'
`);
		liveProvider.readApiKey = () => "offline-only";
		let leaf = null;
		const ctx = { mode: "tui", hasUI: true, isIdle: () => !leaf, hasPendingMessages: () => false, isProjectTrusted: () => true,
			model: { provider: "fixture", id: "offline" }, sessionManager: { getSessionId: () => "fixture", getLeafId: () => leaf } };
		const stage = stageMatrixVoice({ on() {}, sendUserMessage() { assert.fail("unexpected text injection"); } },
			{ sessionId: "fixture", owner: exclusiveOwner(), participant, pipeline: {}, liveProvider });
		t.after(stage.disarm);
		const args = [ctx, f.client, f.policy, f.broker, { current: () => true, signal: new AbortController().signal }];
		assert(!stage.arm(...args));
		assert(stage.arm(...args, { policy: "matrix-jim-v1", operatorMxid: f.policy.operatorMxid, roomId: f.policy.roomId, sessionId: "fixture" }));
		await f.ring();
		await until(() => marker("playing"));
		leaf = "ordinary typed message";
		writeFileSync(join(dir, "typed"), "");
		if (mode === "track changed") {
			await until(() => marker("changed") && f.count.leaves === 1);
			assert(!marker("done"));
		} else {
			await until(() => marker("done"));
			assert.equal(f.count.leaves, 0);
		}
		stage.disarm();
		await until(() => stage.status().safeToClose && marker("shutdown") && marker("participant-closed") && f.count.leaves === 1);
	});
}

test("Pipecat input tolerates buffered writes, then refuses a bounded queue overflow", async t => {
	const dir = mkdtempSync(join(process.cwd(), ".pi/fusion/pcm-buffer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const name of ["piper", "whisper-cli", "voice.onnx", "voice.onnx.json", "model.bin"]) writeFileSync(join(dir, name), "", { mode: 0o700 });
	const child = new EventEmitter();
	child.stdout = new PassThrough();
	child.stdin = new Writable({ highWaterMark: 1, write(_bytes, _enc, _callback) {} });
	const builtin = createRequire(import.meta.url)("node:child_process");
	const original = builtin.spawn;
	const controller = new AbortController();
	let pipe;
	try {
		builtin.spawn = () => child;
		syncBuiltinESMExports();
		pipe = openPipecatChild({ python: "/nonexistent/python", script: "/nonexistent/script", bundle: dir },
			{ id: "fixture", signal: controller.signal, authenticated: () => true, revoke: () => controller.abort() }, {},
			{ origin: { callId: "fixture-call" }, signal: controller.signal, current: () => true, close() {} });
	} finally { builtin.spawn = original; syncBuiltinESMExports(); }
	try {
		child.stdout.write('{"kind":"ready","generation":"fixture","turn":0}\n');
		assert(await pipe.initialized && child.stdin.writableNeedDrain);
		assert(pipe.input(Buffer.alloc(640)));
		let accepted = 1;
		while (accepted < 100 && pipe.input(Buffer.alloc(640))) accepted++;
		assert(accepted > 1 && accepted < 100);
		assert(child.stdin.writableLength <= 64 * 1024);
	} finally {
		child.emit("close", 0);
		await pipe.close();
		child.stdin.destroy(); child.stdout.destroy();
	}
});

for (const first of ["clear", "start"]) {
	test(`interruption during an issued drain: ${first} first, no stale writes or lost correction`, async t => {
		const dir = mkdtempSync(join(process.cwd(), ".pi/fusion/pcm-race-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		for (const name of ["piper", "whisper-cli", "voice.onnx", "voice.onnx.json", "model.bin"]) writeFileSync(join(dir, name), "", { mode: 0o700 });
		const script = join(dir, "fixture.py");
		writeFileSync(script, `import sys, json, base64
init=json.loads(input())
def send(kind,turn,seq=0):
    pcm=base64.b64encode(bytes([turn])*1920).decode() if kind=='audio' else ''
    print(json.dumps(dict(**init,kind=kind,turn=turn,seq=seq,transcript='synthetic',pcm=pcm)),flush=True)
def ack(seq):
    assert json.loads(input())['seq']==seq
send('ready',0)
send('start',1)
send('review',1,1);ack(1)
send('audio',1,2);ack(2)
send('drain',1,3)
assert json.loads(input())['kind']=='mic'
${first === "clear" ? "send('clear',1,4);ack(4);send('start',2)" : "send('start',2);send('clear',1,4);ack(4)"}
send('review',2,5);ack(5)
send('audio',2,6);ack(6)
send('drain',2,7);ack(7)
sys.stdin.read()
`);
		const controller = new AbortController(), calls = [];
		const route = { id: "fixture", authenticated: () => true, signal: controller.signal, revoke: () => controller.abort() };
		const port = { origin: { callId: "one" }, signal: controller.signal, current: () => true, close() {}, start: () => true,
			review: async tag => ({ ...tag, approval: "approved", text: "response" }),
			delivery(tag, state) { calls.push(`${state}-${tag.turnId}`); return true; } };
		const output = {
			async capture(n, pcm) { assert.equal(pcm[0], n); calls.push(`audio-${n}`); },
			async drain(n, signal) {
				calls.push(`drain-${n}`);
				if (n === 1) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
			},
			async clear(n) { calls.push(`clear-${n}`); },
		};
		const child = openPipecatChild({ python: "/usr/bin/python3", script, bundle: dir }, route, output, port);
		t.after(() => child.close());
		assert(!child.input(Buffer.alloc(640)));
		assert(await child.initialized);
		await until(() => calls.includes("drain-1"));
		assert(child.input(Buffer.alloc(640)));
		await until(() => calls.includes("local-drained-2"));
		assert(!controller.signal.aborted);
		assert.deepEqual(calls, ["audio-1", "drain-1", "discarded-1", "clear-1", "audio-2", "drain-2", "local-drained-2"]);
	});
}

for (const reason of ["stop", "revoke", "failed-exit", "failed-join", "early-revoke", "authenticated"]) {
	test(`terminal ${reason} fences release until confirmed private child teardown`, async t => {
		const dir = mkdtempSync(join(process.cwd(), ".pi/fusion/terminate-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		for (const name of ["piper", "whisper-cli", "voice.onnx", "voice.onnx.json", "model.bin"]) writeFileSync(join(dir, name), "", { mode: 0o700 });
		function program(name, text) {
			const script = join(dir, `${name}.py`);
			writeFileSync(script, `import sys,json,time,base64,pathlib
root=pathlib.Path(__file__).parent
init=json.loads(input())
def send(**msg): print(json.dumps(dict(generation=init['generation'],**msg)),flush=True)
${text}
assert not sys.stdin.readline()
time.sleep(.02)
(root/'${name}-closed').touch()
`);
			return { python: "/usr/bin/python3", script };
		}
		const participant = program("rtc", `send(kind='ready', room=init['sfuRoom'], peer=init['peer'], lead=init['lead'], participantSid='P', publicationSid='T', dtlsSrtp=True)
assert json.loads(input())['kind']=='listen'
frame=json.loads(input())
assert frame['kind']=='audio'
send(kind='ack',turn=1,seq=1)
${reason === "authenticated" ? `for i in range(2000):
    if (root/'typed').exists(): break
    time.sleep(.001)
send(kind='mic', participantSid='P', publicationSid='T', sequence=1, pcm=base64.b64encode(bytes(640)).decode())` : ""}`);
		const beforeReady = reason === "failed-join" || reason === "early-revoke";
		if (beforeReady) writeFileSync(participant.script, `import sys,pathlib,json,time
assert json.loads(input())['generation']
pathlib.Path(__file__).with_name('joining').touch()
${reason === "failed-join" ? "sys.exit(7)" : "time.sleep(5)"}
`);
		const pipeline = program("pipe", `send(kind='ready',turn=0)
send(kind='start',turn=1)
send(kind='review',turn=1,seq=1,transcript='fixture')
assert json.loads(input())['approval']=='approved'
send(kind='audio',turn=1,seq=2,pcm=base64.b64encode(bytes(1920)).decode())
assert json.loads(input())['seq']==2
(root/'playing').touch()
${reason === "authenticated" ? `assert json.loads(input())['kind']=='mic'
(root/'mic-survived').touch()` : ""}`);
		if (reason === "failed-exit") writeFileSync(pipeline.script, "sys.exit(1)\n", { flag: "a" });
		const f = await ringFixture(); t.after(f.close);
		const branch = [], handlers = [];
		const authenticated = reason === "authenticated";
		let confirmations = 0;
		const ctx = { mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => true,
			ui: { confirm: async () => { confirmations++; return true; } }, model: { provider: "fixture", id: "offline" },
			sessionManager: { getSessionId: () => "fixture", getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null } };
		const stage = stageMatrixVoice({ on(k, fn) { if (k === "agent_settled") handlers.push(fn); }, sendUserMessage(content, opts) {
			assert.equal(opts.expandPromptTemplates, false);
			assert(content.startsWith(authenticated ? "[Authenticated Jim Matrix voice " : "[Desktop voice "));
			branch.push({ id: "q", type: "message", message: { role: "user", content } },
				{ id: "a", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } });
			queueMicrotask(() => {
				for (const fn of handlers) fn({ aborted: false }, ctx);
			});
		} }, { sessionId: "fixture", owner: exclusiveOwner(), participant, pipeline: { ...pipeline, bundle: dir } });
		t.after(stage.disarm);
		const pin = { policy: "matrix-jim-v1", operatorMxid: f.policy.operatorMxid, roomId: f.policy.roomId, sessionId: "fixture" };
		assert(stage.arm(ctx, f.client, f.policy, f.broker, { current: () => true, signal: new AbortController().signal }, authenticated ? pin : undefined));
		await f.ring();
		if (beforeReady) {
			await until(() => existsSync(join(dir, "joining")));
			if (reason === "early-revoke") f.proof.abort();
			await until(() => f.count.leaves === 1);
			stage.disarm();
			await delay(25);
			assert(!existsSync(join(dir, "playing")));
			assert(!stage.status().mediaIdle && !stage.status().safeToClose);
			return;
		}
		await until(() => existsSync(join(dir, "playing")));
		assert.equal(stage.status().lastRingStage, "media_ready");
		assert.equal(confirmations, authenticated ? 0 : 1);
		if (authenticated) {
			branch.push({ id: "typed", type: "message", message: { role: "user", content: "ordinary text" } });
			writeFileSync(join(dir, "typed"), "");
			await until(() => existsSync(join(dir, "mic-survived")));
			assert(stage.status().armed && !stage.status().mediaIdle && f.count.leaves === 0);
		}
		if (reason === "revoke") f.proof.abort();
		stage.disarm();
		assert(!stage.status().safeToClose && !stage.status().mediaIdle);
		await until(() => f.count.leaves === 1 && existsSync(join(dir, "rtc-closed")) && existsSync(join(dir, "pipe-closed")));
		if (reason === "failed-exit") {
			await delay(20);
			assert(!stage.status().safeToClose && !stage.status().mediaIdle);
		} else await until(() => stage.status().safeToClose && stage.status().mediaIdle);
	});
}

for (const mode of ["control", "denied", "ambiguous", "aborted", "disarm", "revoked", "origin", "workspace", "model",
	"leaf", "trust", "admission", "busy", "queued", "owner", "throws", "leave failure", "before join leaf", "before join busy", "during lead join"]) {
	test(`grant acquisition barrier: ${mode}`, { timeout: 5000 }, async t => {
		const f = await ringFixture();
		const gate = Promise.withResolvers(), release = Promise.withResolvers();
		const admission = new AbortController();
		let entered = false, returned = false, leaves = 0, confirmed, joins = 0, opens = 0, free = true, admitted = true;
		const ctx = { mode: "tui", hasUI: true, cwd: "/fixture", isIdle: () => true, hasPendingMessages: () => false,
			isProjectTrusted: () => true, model: { provider: "fixture", id: "offline" },
			sessionManager: { getSessionId: () => "original", getLeafId: () => "leaf" } };
		const session = f.client.matrixRTC.getRoomSession(f.client.getRoom(f.policy.roomId));
		const snapshot = Promise.withResolvers();
		let suspended = false;
		if (mode.startsWith("before join")) {
			const { MatrixRTCSession } = await import("matrix-js-sdk/lib/matrixrtc/index.js");
			const original = MatrixRTCSession.sessionMembershipsForSlot;
			t.mock.method(MatrixRTCSession, "sessionMembershipsForSlot", async (...args) => {
				const result = await original.apply(MatrixRTCSession, args);
				if (returned && !suspended) { suspended = true; await snapshot.promise; }
				return result;
			});
		}
		const origJoin = session.joinRoomSession;
		session.joinRoomSession = () => {
			joins++;
			if (mode === "during lead join") ctx.sessionManager.getLeafId = () => "other";
			return origJoin();
		};
		const stage = stageMatrixVoice({ on() {} }, { sessionId: "original", pipeline: {},
			participant: { python: "/nonexistent/python", script: "/nonexistent/script" },
			owner: { isIdle: () => free, open() { opens++; return undefined; } } });
		t.after(() => { gate.resolve(); snapshot.resolve(); release.resolve(); stage.disarm(); f.close(); });
		assert(stage.arm(ctx, f.client, f.policy, { async issueTrustedLocalGrant(binding, signal) {
			entered = true;
			await gate.promise;
			returned = true;
			if (mode === "denied") return;
			if (mode === "ambiguous") throw new Error("unknown issuance");
			const grant = await f.broker.issueTrustedLocalGrant(binding, signal);
			return { ...grant, async leave(left) {
				leaves++; confirmed = left;
				await release.promise;
				if (mode === "leave failure") throw new Error("unknown release");
				await grant.leave(left);
			} };
		} }, { signal: admission.signal, current() {
			if (mode === "throws" && entered) throw new Error("eligibility unavailable");
			return admitted;
		} }));
		await f.ring();
		await until(() => entered);
		assert(stage.status().leasePending);
		if (mode === "aborted") admission.abort();
		if (mode === "disarm") stage.disarm();
		if (mode === "revoked") f.proof.abort();
		if (mode === "origin") ctx.sessionManager.getSessionId = () => "other";
		if (mode === "workspace") ctx.cwd = "/other";
		if (mode === "model") ctx.model.id = "changed";
		if (mode === "leaf") ctx.sessionManager.getLeafId = () => "other";
		if (mode === "trust") ctx.isProjectTrusted = () => false;
		if (mode === "admission" || mode === "leave failure") admitted = false;
		if (mode === "busy") ctx.isIdle = () => false;
		if (mode === "queued") ctx.hasPendingMessages = () => true;
		if (mode === "owner") free = false;
		gate.resolve();
		if (mode.startsWith("before join")) {
			await until(() => suspended);
			assert.equal(joins, 0);
			if (mode === "before join leaf") ctx.sessionManager.getLeafId = () => "other";
			else ctx.isIdle = () => false;
			snapshot.resolve();
		}
		const granted = mode !== "denied" && mode !== "ambiguous";
		await until(() => returned && (!granted || leaves > 0));
		if (granted) {
			assert.equal(confirmed, true);
			assert(stage.status().leasePending && !stage.status().ready);
		}
		stage.disarm(); free = true;
		if (granted) assert(!stage.status().safeToClose);
		release.resolve();
		await delay(5);
		const unresolved = mode === "leave failure" || mode === "ambiguous";
		assert.equal(stage.status().leasePending, unresolved);
		assert.equal(stage.status().safeToClose, !unresolved);
		assert.equal(leaves, granted ? 1 : 0);
		assert.equal(joins, mode === "control" || mode === "during lead join" ? 1 : 0);
		assert.equal(opens, mode === "control" ? 1 : 0);
	});
}

test("coarse lastRingStage tracks ring drop points and media transitions without leaking IDs or content", async t => {
	const { ClientEvent, EventType, MatrixEvent, RelationType, RoomEvent, SyncState } = await import("matrix-js-sdk");
	const f = await ringFixture(); t.after(f.close);
	const room = f.client.getRoom(f.policy.roomId);
	const ctx = { mode: "tui", hasUI: true, cwd: "/fixture", isIdle: () => true, hasPendingMessages: () => false,
		isProjectTrusted: () => true, model: { provider: "fixture", id: "offline" },
		sessionManager: { getSessionId: () => "original", getLeafId: () => "leaf" } };
	let mode = "deny";
	const stage = stageMatrixVoice({ on() {} }, { sessionId: "original", owner: exclusiveOwner(),
		pipeline: { python: "/nonexistent/python", script: "/nonexistent/script", bundle: "/nonexistent/bundle" },
		participant: { python: "/nonexistent/python", script: "/nonexistent/script" } });
	t.after(stage.disarm);
	assert.equal(stage.status().lastRingStage, "none");
	assert(stage.arm(ctx, f.client, f.policy, { async issueTrustedLocalGrant(binding, signal) {
		assert.equal(stage.status().lastRingStage, "target_requested");
		if (mode === "target_absent") { stage.noteStage("target_absent"); return; }
		if (mode === "deny") return;
		return f.broker.issueTrustedLocalGrant(binding, signal);
	} }, { signal: new AbortController().signal, current: () => true }));
	let sync = 0;
	const send = (type, content, sender = f.policy.operatorMxid) => {
		const event = new MatrixEvent({ type, room_id: f.policy.roomId, sender, event_id: `$diag-${++sync}`,
			origin_server_ts: Date.now(), content });
		f.client.emit(RoomEvent.Timeline, event, room, false, false, { liveEvent: true, timeline: room.getLiveTimeline() });
		const token = `D${sync}`;
		f.client.store.setSyncToken(token);
		f.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, { nextSyncToken: token, catchingUp: false });
	};
	await delay(2);
	// Ordinary text message must not overwrite "none".
	send(EventType.RoomMessage, { msgtype: "m.text", body: "secret text" });
	assert.equal(stage.status().lastRingStage, "none");
	// Legacy call notify is filtered at timeline.
	send(EventType.CallNotify, { notification_type: "ring" });
	assert.equal(stage.status().lastRingStage, "timeline_filtered");
	// RTCNotification without matching membership relation is member_filtered.
	send(EventType.RTCNotification, { notification_type: "ring", "m.mentions": { room: true }, sender_ts: Date.now(), lifetime: 30000 });
	await until(() => stage.status().lastRingStage === "member_filtered");
	// RTCNotification with matching membership but undirected is directed_filtered.
	room.currentState.setStateEvents([new MatrixEvent({
		type: EventType.GroupCallMemberPrefix, state_key: `_${f.policy.operatorMxid}_PHONE_m.call`,
		room_id: f.policy.roomId, sender: f.policy.operatorMxid, event_id: "$m-dir", origin_server_ts: Date.now(),
		content: { application: "m.call", call_id: "", device_id: "PHONE", scope: "m.room",
			focus_active: { type: "livekit", focus_selection: "multi_sfu" },
			foci_preferred: [{ type: "m.livekit", url: f.policy.trustedLocalSfu.sfuUrl }] },
	})]);
	send(EventType.RTCNotification, { notification_type: "ring", "m.mentions": { user_ids: ["@other:example.invalid"] },
		"m.relates_to": { event_id: "$m-dir", rel_type: RelationType.Reference }, sender_ts: Date.now(), lifetime: 30000 });
	await until(() => stage.status().lastRingStage === "directed_filtered");
	// target_absent preserved over resulting undefined grant.
	mode = "target_absent";
	await f.ring();
	await until(() => stage.status().lastRingStage === "target_absent");
	// lease_denied when broker declines.
	mode = "deny";
	await f.ring();
	await until(() => stage.status().lastRingStage === "lease_denied");
	// open -> media_failed when participant executable cannot start.
	mode = "open";
	await f.ring();
	await until(() => stage.status().lastRingStage === "media_failed" && f.count.leaves === 1);
	const serialized = JSON.stringify(stage.status());
	for (const forbidden of [f.policy.roomId, f.policy.operatorMxid, "$diag", "$m-dir", "secret text", "ENOENT"]) {
		assert(!serialized.includes(forbidden), `status leaked ${forbidden}`);
	}
});

for (const failConnect of [false, true]) {
	test(`throwing onStage observer never alters ${failConnect ? "failure teardown" : "healthy launch"}`, async t => {
		const f = await ringFixture(); t.after(f.close);
		const owner = exclusiveOwner();
		const track = {};
		let receive, closed = 0, cues = 0, initialized = false;
		const seen = [];
		const ring = attachMatrixPipeline(f.client, f.policy, f.broker, {
			owner,
			onStage(s) { seen.push(s); if (s === "media_ready" || s === "media_failed") throw new Error("observer bug"); },
			async connect(join) {
				if (failConnect) throw new Error("connect failed");
				return {
					snapshot: () => ({ connected: true, dtlsSrtp: true, name: join.sfuRoom, localIdentity: f.expected.leadMediaPeer,
						remote: [{ sid: "P", identity: f.expected.mediaPeer, tracks: [{ sid: "T", track, source: "microphone", kind: "audio" }] }] }),
					listen(_c, onFrame) { receive = onFrame; },
					readyCue() { assert(initialized && receive); cues++; },
					async capture() {}, async clear() {}, async drain() {}, async close() { closed++; },
				};
			},
			open() { return { initialized: delay(0).then(() => (initialized = true)), input: () => true, async close() {} }; },
		});
		t.after(() => ring.close());
		await f.ring();
		if (failConnect) {
			await until(() => seen.includes("media_failed") && f.count.leaves === 1);
			assert.equal(closed + cues, 0);
		} else {
			await until(() => seen.includes("media_ready") && !!receive);
			assert(!owner.isIdle() && f.count.leaves === 0);
			assert.equal(cues, 1);
			ring.close();
			await until(() => owner.isIdle() && closed === 1 && f.count.leaves === 1);
		}
	});
}

test("stage with pinModel:false survives model_select and model switch, still blocks pi-virtual", async t => {
	const f = await ringFixture(); t.after(f.close);
	const hooks = new Map();
	const ctx = { mode: "tui", hasUI: true, cwd: "/fixture", isIdle: () => true, hasPendingMessages: () => false,
		isProjectTrusted: () => true, model: { provider: "openai", id: "one", api: "openai-responses" },
		sessionManager: { getSessionId: () => "original", getLeafId: () => "leaf" } };
	const stage = stageMatrixVoice({ on(k, fn) { hooks.set(k, [...(hooks.get(k) ?? []), fn]); } }, {
		sessionId: "original", owner: exclusiveOwner(), pinModel: false,
		pipeline: {}, participant: { python: "/nonexistent/python", script: "/nonexistent/script" },
	});
	t.after(stage.disarm);
	assert.equal(hooks.get("model_select")?.length ?? 0, 0);
	assert(stage.arm(ctx, f.client, f.policy, f.broker, { signal: new AbortController().signal, current: () => true }));
	assert(stage.status().armed);
	ctx.model = { provider: "google", id: "gemini-4-neon", api: "google-generative-ai" };
	assert(!stage.status().disarmed && stage.status().armed);
	ctx.model = { provider: "virtual", id: "v", api: "pi-virtual" };
	assert(!stage.status().ready);
});

test("stage never arms on wrong origin, busy Pi or absent owner approval", async t => {
	const f = await ringFixture(); t.after(f.close);
	const ctx = { mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => true,
		model: { provider: "fixture", id: "offline" }, sessionManager: { getSessionId: () => "other" } };
	const stage = stageMatrixVoice({ on() {} }, { sessionId: "original", owner: exclusiveOwner(),
		pipeline: {}, participant: { python: "/nonexistent/python", script: "/nonexistent/script" } });
	const controller = new AbortController();
	const arm = () => stage.arm(ctx, f.client, f.policy, f.broker, { signal: controller.signal, current: () => true });
	assert(!stage.status().armed && !arm());
	ctx.sessionManager.getSessionId = () => "original";
	ctx.isIdle = () => false;
	assert(!arm()); ctx.isIdle = () => true;
	assert(!stage.arm(ctx, f.client, f.policy, f.broker, { signal: controller.signal, current: () => false }));
	assert(arm()); ctx.hasPendingMessages = () => true;
	assert(!stage.status().ready);
	controller.abort();
	assert(stage.status().disarmed && stage.status().safeToClose && !arm());
});
