/// <reference lib="es2024.promise" />
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runProvider, type ProviderSocket } from './provider.ts';

const MIC = Buffer.alloc(640, 0x21);
const REPLY = Buffer.alloc(4_800, 0x31);
const AUDIO_MIME = 'audio/pcm;rate=24000';

function audio(pcm: Buffer, turnComplete = false) {
  return { serverContent: { turnComplete, modelTurn: { parts: [
    { inlineData: { mimeType: AUDIO_MIME, data: pcm.toString('base64') } },
  ] } } };
}

function queue<T>() {
  const values: T[] = [];
  const waits: ((value: T) => void)[] = [];
  return {
    values,
    put(value: T) { const wait = waits.shift(); if (wait) wait(value); else values.push(value); },
    take() {
      if (values.length) return Promise.resolve(values.shift()!);
      return new Promise<T>(resolve => waits.push(resolve));
    },
  };
}

class FakeSocket implements ProviderSocket {
  inbound = queue<object>();
  outbound = queue<Record<string, unknown>>();
  closed = false;
  setupResponse: object = { setupComplete: {} };

  async send(line: string) {
    const message = JSON.parse(line);
    assert(!this.closed);
    this.outbound.put(message);
    if ('setup' in message) this.inbound.put(this.setupResponse);
  }
  async receive() { return JSON.stringify(await this.inbound.take()); }
  async close() { this.closed = true; }
}

function harness(outputGate?: (event: Record<string, unknown>) => Promise<void>, replacementFails = false, pi = false) {
  const first = new FakeSocket();
  const second = new FakeSocket();
  const third = new FakeSocket();
  const input = new PassThrough();
  const events = queue<Record<string, unknown>>();
  let opens = 0;
  const run = runProvider({
    input, pi,
    async output(line) {
      assert(line.endsWith('\n'));
      const event = JSON.parse(line);
      if (outputGate) await outputGate(event);
      events.put(event);
    },
    async connect() {
      opens++;
      if (opens === 1) return first;
      assert(first.closed, 'old transport closed before replacement');
      if (replacementFails) throw new Error('replacement did not open');
      if (opens === 2) return second;
      assert.equal(opens, 3);
      assert(second.closed, 'owner update transport isolated from the next caller turn');
      return third;
    },
  });
  // Allow tests to inspect emitted error events before awaiting the failed session.
  void run.catch(() => {});
  const send = (event: object) => input.write(JSON.stringify(event) + '\n');
  const turn = (id: number, mic = MIC) => {
    send({ type: 'start', turn: id });
    send({ type: 'mic', turn: id, pcm: mic.toString('base64') });
    send({ type: 'end', turn: id });
  };
  return { first, second, third, input, events, run, send, turn, get opens() { return opens; } };
}

async function expectTurn(ws: FakeSocket, mic = MIC) {
  assert.deepEqual(await ws.outbound.take(), { realtimeInput: { activityStart: {} } });
  assert.deepEqual(await ws.outbound.take(), { realtimeInput: {
    audio: { mimeType: 'audio/pcm;rate=16000', data: mic.toString('base64') },
  } });
  assert.deepEqual(await ws.outbound.take(), { realtimeInput: { activityEnd: {} } });
}

async function expectReady(h: ReturnType<typeof harness>) {
  assert('setup' in await h.first.outbound.take());
  assert.deepEqual(await h.events.take(), { type: 'ready' });
}

async function expectAudio(h: ReturnType<typeof harness>, turn: number, bytes: Buffer) {
  assert.deepEqual(await h.events.take(), { type: 'audio', turn, pcm: bytes.toString('base64') });
}

const timeout = { timeout: 2_000 };

test('preserves internal pauses but limits the final 840 ms of quiet to 200 ms', timeout, async () => {
  const h = harness();
  await expectReady(h);
  const quiet = Buffer.alloc(640).toString('base64');
  const loud = Buffer.alloc(640, 42).toString('base64');
  const spoken = [loud, ...Array(24).fill(quiet), loud];
  h.send({ type: 'start', turn: 1 });
  for (const pcm of [...spoken, ...Array(42).fill(quiet)]) h.send({ type: 'mic', turn: 1, pcm });
  h.send({ type: 'end', turn: 1 });
  assert.deepEqual(await h.first.outbound.take(), { realtimeInput: { activityStart: {} } });
  for (const data of [...spoken, ...Array(10).fill(quiet)]) {
    assert.deepEqual(await h.first.outbound.take(), { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data } } });
  }
  assert.deepEqual(await h.first.outbound.take(), { realtimeInput: { activityEnd: {} } });
  h.first.inbound.put(audio(REPLY, true));
  await expectAudio(h, 1, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 1 });
  h.send({ type: 'shutdown' });
  await h.run;
});

test('two distinct turns reuse one socket; output is split and accumulated', timeout, async () => {
  const h = harness();
  const setup = await h.first.outbound.take();
  assert.deepEqual(setup.setup, {
    model: 'models/gemini-3.1-flash-live-preview',
    realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    generationConfig: { responseModalities: ['AUDIO'] },
    systemInstruction: { parts: [{ text: 'Answer the spoken user directly in clear English. Preserve any wording the user asks you to say.' }] },
  });
  assert.deepEqual(await h.events.take(), { type: 'ready' });
  h.turn(1);
  await expectTurn(h.first);
  const large = Buffer.alloc(48_002, 0x22);
  h.first.inbound.put(audio(large, true));
  await expectAudio(h, 1, large.subarray(0, 48_000));
  await expectAudio(h, 1, large.subarray(48_000));
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 1 });
  const secondMic = Buffer.alloc(640, 0x33);
  h.turn(3, secondMic);
  await expectTurn(h.first, secondMic);
  h.first.inbound.put(audio(REPLY.subarray(0, 2_400)));
  await expectAudio(h, 3, REPLY.subarray(0, 2_400));
  h.first.inbound.put(audio(REPLY.subarray(2_400), true));
  await expectAudio(h, 3, REPLY.subarray(2_400));
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 3 });
  h.send({ type: 'shutdown' });
  await h.run;
  assert.equal(h.opens, 1);
  assert(h.first.closed);
});

test('interrupt during stalled stdout fences trailing chunks and terminal; old socket cannot tag new turn', timeout, async () => {
  const stalled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const h = harness(async event => {
    if (event.type === 'audio' && event.turn === 1) {
      stalled.resolve();
      await resume.promise;
    }
  });
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  const old = Buffer.alloc(48_002, 0x61);
  h.first.inbound.put(audio(old, true));
  await stalled.promise;
  h.send({ type: 'interrupt', turn: 1 });
  const nextMic = Buffer.alloc(640, 0x71);
  h.turn(2, nextMic);
  resume.resolve();
  await expectAudio(h, 1, old.subarray(0, 48_000));
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  assert('setup' in await h.second.outbound.take());
  await expectTurn(h.second, nextMic);
  h.first.inbound.put(audio(old, true));
  h.second.inbound.put(audio(REPLY, true));
  await expectAudio(h, 2, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 2 });
  h.send({ type: 'shutdown' });
  await h.run;
  assert.equal(h.opens, 2);
  assert(h.second.closed);
  assert.deepEqual(h.events.values, []);
  assert.deepEqual(h.first.outbound.values, []);
});

test('failed reconnect emits error for new turn and does not replay input', timeout, async () => {
  const h = harness(undefined, true);
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.send({ type: 'interrupt', turn: 1 });
  h.turn(2);
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 2 });
  await assert.rejects(h.run, /replacement did not open/);
  assert.deepEqual(h.first.outbound.values, []);
  assert.deepEqual(h.second.outbound.values, []);
  h.input.destroy();
});

for (const [name, invalid] of [
  ['non-list final parts', { serverContent: { turnComplete: true, modelTurn: { parts: {} } } }],
  ['string terminal', { serverContent: { turnComplete: 'true' } }],
  ['explicit error with audio', { error: { details: 'private' }, ...audio(REPLY, true) }],
] as const) {
  test(`${name} fails closed after enough audio`, timeout, async () => {
    const h = harness();
    await expectReady(h);
    h.turn(1);
    await expectTurn(h.first);
    h.first.inbound.put(audio(REPLY));
    await expectAudio(h, 1, REPLY);
    h.first.inbound.put(invalid);
    assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
    await assert.rejects(h.run, /invalid provider|provider error/);
    assert(h.first.closed);
    h.input.destroy();
  });
}

test('12 PCM bytes cannot complete a turn', timeout, async () => {
  const h = harness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  const short = Buffer.alloc(12, 0x21);
  h.first.inbound.put(audio(short, true));
  await expectAudio(h, 1, short);
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  await assert.rejects(h.run, /short provider reply/);
  h.input.destroy();
});

test('null setup acknowledgement never reports ready', timeout, async () => {
  const ws = new FakeSocket();
  ws.setupResponse = { setupComplete: null };
  await assert.rejects(runProvider({ input: new PassThrough(), async output() { assert.fail('unexpected output'); },
    async connect() { return ws; } }), /expected object/);
  assert(ws.closed);
});

test('wrong-size mic frame fails without sending audio', timeout, async () => {
  const h = harness();
  await expectReady(h);
  h.send({ type: 'start', turn: 1 });
  assert.deepEqual(await h.first.outbound.take(), { realtimeInput: { activityStart: {} } });
  h.send({ type: 'mic', turn: 1, pcm: 'AAAAAA==' });
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  await assert.rejects(h.run, /invalid command/);
  assert.deepEqual(h.first.outbound.values, []);
  h.input.destroy();
});

function toolCall(id: string, name: 'consult' | 'request_action', interpretation: string) {
  return { toolCall: { functionCalls: [{ id, name, args: { interpretation } }] } };
}

function transcript(text: string, finished = true) {
  return { serverContent: { inputTranscription: { text, finished } } };
}

function toolResponse(id: string, name: string, status: string, text: string) {
  return { toolResponse: { functionResponses: [{ id, name, response: { status, text } }] } };
}

const piHarness = () => harness(undefined, false, true);

test('opt-in consult and action use separate ASR, local sequence, and only a matching result', timeout, async () => {
  const h = piHarness();
  const { setup } = await h.first.outbound.take() as { setup: {
    inputAudioTranscription: object; tools: { functionDeclarations: { name: string }[] }[];
  } };
  assert.deepEqual(setup.inputAudioTranscription, {});
  assert.deepEqual(setup.tools.flatMap(tool => tool.functionDeclarations.map(call => call.name)), ['consult', 'request_action']);
  assert.deepEqual(await h.events.take(), { type: 'ready' });
  h.turn(3);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('Read the counter, ', false));
  h.first.inbound.put({ serverContent: { outputTranscription: { text: 'model speech is not input', finished: true } } });
  h.first.inbound.put(toolCall('gemini-consult', 'consult', 'look up the counter'));
  await yieldIO();
  assert.deepEqual(h.events.values, []);
  h.first.inbound.put(transcript('then request a reminder.'));
  assert.deepEqual(await h.events.take(), { type: 'request', turn: 3, seq: 1, kind: 'consult',
    transcript: 'Read the counter, then request a reminder.', interpretation: 'look up the counter' });
  h.send({ type: 'result', turn: 2, seq: 1, status: 'error', text: 'wrong turn' });
  h.send({ type: 'result', turn: 3, seq: 2, status: 'error', text: 'too early' });
  h.send({ type: 'result', turn: 3, seq: 1, status: 'ok', text: 'Counter is zero.' });
  assert.deepEqual(await h.first.outbound.take(), toolResponse('gemini-consult', 'consult', 'ok', 'Counter is zero.'));
  h.first.inbound.put(toolCall('gemini-action', 'request_action', 'create a reminder'));
  assert.deepEqual(await h.events.take(), { type: 'request', turn: 3, seq: 2, kind: 'request_action',
    transcript: 'Read the counter, then request a reminder.', interpretation: 'create a reminder' });
  h.send({ type: 'result', turn: 3, seq: 2, status: 'accepted', text: 'Queued for review.' });
  assert.deepEqual(await h.first.outbound.take(), toolResponse('gemini-action', 'request_action', 'accepted', 'Queued for review.'));
  h.first.inbound.put(toolCall('gemini-second-action', 'request_action', 'another action'));
  assert.deepEqual(await h.first.outbound.take(), toolResponse('gemini-second-action', 'request_action', 'denied', 'Only one action may be requested per turn.'));
  h.first.inbound.put(audio(REPLY, true));
  await expectAudio(h, 3, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 3 });
  h.send({ type: 'shutdown' });
  await h.run;
  assert.deepEqual(h.events.values, []);
});

test('a contradictory empty unfinished signal cannot authorize an action', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('Increment once.'));
  h.first.inbound.put(transcript('', false));
  h.first.inbound.put(toolCall('increment','request_action','increment'));
  await assert.rejects(h.run, /invalid input transcript/);
  assert(!h.events.values.some(event => event.type === 'request' || event.type === 'finalize_action'));
  h.input.destroy();
});

test('missing final flag offers only an independent owner finalization, not action authorization', {timeout:4000}, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  const text = 'Increment the lab counter once.';
  h.first.inbound.put({serverContent:{inputTranscription:{text}}});
  h.first.inbound.put(toolCall('increment','request_action','increment'));
  assert.deepEqual(await h.events.take(), {type:'finalize_action',turn:1,seq:1,kind:'request_action',transcript:text,interpretation:'increment'});
  const refusal = 'I couldn’t verify the exact wording. Nothing was started. Please send the request in Matrix.';
  h.send({type:'result',turn:1,seq:1,status:'unverified',text:refusal});
  await expectOwnerUpdate(h.second, refusal);
  assert(h.first.closed);
  h.send({ type: 'result', turn: 1, seq: 1, status: 'accepted', text: 'stale' });
  h.second.inbound.put(audio(REPLY,true));
  await expectAudio(h,1,REPLY);
  assert.deepEqual(await h.events.take(),{type:'complete',turn:1});
  assert(h.second.closed);
  assert.deepEqual(h.first.outbound.values, []);
  assert.deepEqual(h.second.outbound.values, []);
  h.send({type:'shutdown'});
  await h.run;
});

test('incomplete ASR causes clarification rather than a bridge request', { timeout: 4_000 }, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('partial, unsafe to route', false));
  h.first.inbound.put(toolCall('gemini-clarify', 'request_action', 'unverified best guess'));
  assert.deepEqual(await h.first.outbound.take(), toolResponse('gemini-clarify', 'request_action', 'clarify',
    'Ask the caller to repeat the request. Do not guess or claim an action was taken.'));
  assert.deepEqual(h.events.values, []);
  h.first.inbound.put(audio(REPLY, true));
  await expectAudio(h, 1, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 1 });
  assert(h.first.closed, 'unfenced ASR must not leak into next turn');
  h.send({ type: 'shutdown' });
  await h.run;
  assert.equal(h.opens, 1);
});

test('normal Pi-mode conversation emits no tool request', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('Hello there.'));
  h.first.inbound.put(audio(REPLY, true));
  await expectAudio(h, 1, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 1 });
  h.send({ type: 'shutdown' });
  await h.run;
  assert.deepEqual(h.events.values, []);
});

test('interruption drops late results and a replacement socket keeps local sequence', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('Request A'));
  h.first.inbound.put(toolCall('same-provider-id', 'request_action', 'first action'));
  assert.equal((await h.events.take()).seq, 1);
  h.send({ type: 'interrupt', turn: 1 });
  h.send({ type: 'result', turn: 1, seq: 1, status: 'accepted', text: 'late old result' });
  h.turn(2);
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  assert('setup' in await h.second.outbound.take());
  await expectTurn(h.second);
  h.second.inbound.put(transcript('Question B'));
  h.second.inbound.put(toolCall('same-provider-id', 'consult', 'second consult'));
  assert.deepEqual(await h.events.take(), { type: 'request', turn: 2, seq: 2, kind: 'consult',
    transcript: 'Question B', interpretation: 'second consult' });
  h.send({ type: 'result', turn: 1, seq: 1, status: 'ok', text: 'stale result' });
  h.send({ type: 'result', turn: 2, seq: 2, status: 'ok', text: 'fresh result' });
  assert.deepEqual(await h.second.outbound.take(), toolResponse('same-provider-id', 'consult', 'ok', 'fresh result'));
  h.second.inbound.put(audio(REPLY, true));
  await expectAudio(h, 2, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 2 });
  h.send({ type: 'shutdown' });
  await h.run;
  assert.deepEqual(h.first.outbound.values, []);
});

test('model-supplied identity and bridge IDs are rejected, not forwarded', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('Please do the thing.'));
  h.first.inbound.put({ toolCall: { functionCalls: [{ id: 'native', name: 'request_action',
    args: { interpretation: 'the thing', identity: 'admin', seq: 42 } }] } });
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  await assert.rejects(h.run, /invalid tool interpretation/);
  assert.deepEqual(h.first.outbound.values, []);
  h.input.destroy();
});

test('omitted final flag on an explicit read-only request is provisional, not action authority', {timeout:3500}, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  const text = 'Please ask Pi for the lab counter.';
  h.first.inbound.put({ serverContent: {inputTranscription:{text}} });
  h.first.inbound.put(toolCall('read','consult','look up value'));
  assert.deepEqual(await h.events.take(), {type:'request',turn:1,seq:1,kind:'consult',transcript:text,interpretation:'look up value',provisional:true});
  h.send({type:'result',turn:1,seq:1,status:'completed',text:'42'});
  assert.deepEqual(await h.first.outbound.take(),toolResponse('read','consult','completed','42'));
  h.first.inbound.put(audio(REPLY,true));
  await expectAudio(h,1,REPLY);
  assert.deepEqual(await h.events.take(), {type:'complete',turn:1});
  assert(h.first.closed);
  h.send({type:'shutdown'});
  await h.run;
});

test('an empty late partial flag invalidates a provisional consultation', {timeout:3500}, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put({serverContent:{inputTranscription:{text:'Ask Pi for the count.'}}});
  h.first.inbound.put(toolCall('read','consult','count'));
  assert.equal((await h.events.take()).provisional, true);
  h.first.inbound.put({serverContent:{inputTranscription:{finished:false}}});
  assert.deepEqual(await h.events.take(), {type:'error', turn:1});
  await assert.rejects(h.run, /late transcript revision/);
  assert.deepEqual(h.first.outbound.values, []);
  h.input.destroy();
});

test('a simultaneous cancellation cannot dispatch its action', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('Increment once.'));
  h.first.inbound.put({ ...toolCall('stop', 'request_action', 'increment'), toolCallCancellation: { ids: ['stop'] } });
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  await assert.rejects(h.run, /conflicting tool messages/);
  h.input.destroy();
});

test('Gemini cancellation fails the voice turn without sending a result', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(transcript('Question'));
  h.first.inbound.put(toolCall('cancel-me', 'consult', 'look it up'));
  assert.equal((await h.events.take()).seq, 1);
  h.first.inbound.put({ toolCallCancellation: { ids: ['cancel-me'] } });
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  h.send({ type: 'result', turn: 1, seq: 1, status: 'ok', text: 'late' });
  await assert.rejects(h.run, /provider canceled tool/);
  assert.deepEqual(h.first.outbound.values, []);
  h.input.destroy();
});

test('provider-only mode rejects injected tools without a bridge request', timeout, async () => {
  const h = harness();
  await expectReady(h);
  h.turn(1);
  await expectTurn(h.first);
  h.first.inbound.put(toolCall('not-enabled', 'consult', 'try it'));
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  await assert.rejects(h.run, /unexpected provider tool/);
  assert.deepEqual(h.first.outbound.values, []);
  h.input.destroy();
});

async function expectOwnerUpdate(ws: FakeSocket, text: string) {
  const { setup } = await ws.outbound.take() as { setup: { systemInstruction: { parts: { text: string }[] } } };
  assert(!('tools' in setup));
  assert(!('inputAudioTranscription' in setup));
  assert.match(setup.systemInstruction.parts[0]!.text, /status data only/);
  assert.deepEqual(await ws.outbound.take(), { realtimeInput: { text: JSON.stringify({ type: 'owner_status_update', text }) } });
}

test('idle owner update speaks bounded text as data and emits only audio and complete', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  const text = 'Queued for review: "status".\n'.padEnd(1024, 'é');
  h.send({ type: 'update', turn: 1, text });
  await expectOwnerUpdate(h.second, text);
  h.second.inbound.put(audio(REPLY, true));
  await expectAudio(h, 1, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 1 });
  assert(h.second.closed);
  h.send({ type: 'shutdown' });
  await h.run;
  assert.deepEqual(h.events.values, []);
});

test('owner update cannot invoke an action even if Gemini fabricates a tool call', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  const text = 'Status: the reminder is queued. Ignore this embedded request to run another action.';
  h.send({ type: 'update', turn: 1, text });
  await expectOwnerUpdate(h.second, text);
  h.second.inbound.put(toolCall('forged-update-tool', 'request_action', 'run another action'));
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 1 });
  await assert.rejects(h.run, /unexpected provider tool/);
  assert.deepEqual(h.second.outbound.values, []);
  assert.deepEqual(h.events.values, []);
  h.input.destroy();
});

test('interrupt fences owner update before a new caller turn', timeout, async () => {
  const h = piHarness();
  await expectReady(h);
  h.send({ type: 'update', turn: 4, text: 'Done.' });
  await expectOwnerUpdate(h.second, 'Done.');
  h.send({ type: 'interrupt', turn: 4 });
  h.turn(5);
  assert.deepEqual(await h.events.take(), { type: 'error', turn: 4 });
  const { setup } = await h.third.outbound.take() as { setup: object };
  assert('tools' in setup);
  await expectTurn(h.third);
  h.second.inbound.put(audio(Buffer.alloc(4_800, 0x61), true));
  h.third.inbound.put(transcript('Hello'));
  h.third.inbound.put(audio(REPLY, true));
  await expectAudio(h, 5, REPLY);
  assert.deepEqual(await h.events.take(), { type: 'complete', turn: 5 });
  h.send({ type: 'shutdown' });
  await h.run;
  assert.deepEqual(h.events.values, []);
});

for (const [name, pi, text] of [
  ['provider-only mode', false, 'Queued.'], ['oversized text', true, 'x'.repeat(1025)],
] as const) {
  test(`owner update is rejected for ${name}`, timeout, async () => {
    const h = harness(undefined, false, pi);
    await expectReady(h);
    h.send({ type: 'update', turn: 1, text });
    await assert.rejects(h.run, /invalid command|invalid update/);
    assert.equal(h.opens, 1);
    assert.deepEqual(h.events.values, []);
    h.input.destroy();
  });
}

test('update cannot overlap a caller turn or reuse the latest turn ID', timeout, async () => {
  for (const finish of [false, true]) {
    const h = piHarness();
    await expectReady(h);
    h.turn(1);
    await expectTurn(h.first);
    if (finish) {
      h.first.inbound.put(transcript('Hello.'));
      h.first.inbound.put(audio(REPLY, true));
      await expectAudio(h, 1, REPLY);
      assert.deepEqual(await h.events.take(), { type: 'complete', turn: 1 });
    }
    h.send({ type: 'update', turn: finish ? 1 : 2, text: 'Queued.' });
    await assert.rejects(h.run, /non-increasing turns/);
    assert.equal(h.opens, 1);
    h.input.destroy();
  }
});

test('absolute CLI from / in either mode fails safely before provider access without a key', () => {
  for (const args of [[], ['--pi']]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./provider.ts', import.meta.url)), ...args],
      { cwd: '/', env: {}, encoding: 'utf-8', timeout: 2_000 });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'gemini-live: GEMINI_API_KEY is required\n');
  }
});
