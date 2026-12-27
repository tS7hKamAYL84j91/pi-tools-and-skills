import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lk from '@livekit/rtc-node';
import { DtlsTransportState } from '@livekit/rtc-ffi-bindings';
import { runParticipant } from './participant.ts';

const join = { generation: '17d93a0b-2815-4aa5-9160-a9cac3baf3bd', url: 'wss://fixture.invalid:8443',
  token: 'offline-placeholder', lead: 'lead', peer: 'caller', sfuRoom: 'room', policy: 'trusted-local-sfu' };
const dtls = DtlsTransportState.DTLS_TRANSPORT_CONNECTED;
const E = lk.RoomEvent;
const audio = (seq: number) => ({ kind: 'audio', seq, turn: 1, pcm: Buffer.alloc(1920).toString('base64') });
const failure = { kind: 'failure', turn: 1, seq: 1 };

function fixture(t: TestContext, configure?: (room: Room) => void) {
  const input = new PassThrough();
  t.after(() => input.destroy());
  const frames: any[] = [];
  const calls: string[] = [];
  const captured: lk.AudioFrame[] = [];
  let release: (() => void) | undefined;
  let heldDrain: Promise<void> | undefined;
  let controller: ReadableStreamDefaultController<lk.AudioFrame> | undefined;
  class Mic {
    sid = 'TR_mic';
    kind = lk.TrackKind.KIND_AUDIO;
  }
  class Room extends EventEmitter {
    name = join.sfuRoom;
    serverUrl = join.url;
    isConnected = false;
    connectionState = lk.ConnectionState.CONN_CONNECTED;
    async connect(url: string, token: string, options: object) {
      assert.deepEqual([url, token, options], [join.url, join.token, { autoSubscribe: false, dynacast: false }]);
      this.isConnected = true;
    }
    async disconnect() { calls.push('disconnect'); this.isConnected = false; }
    async getSid() { return 'RM_room'; }
    async getRtcStats() {
      const transport = [{ stats: { case:'transport',value:{rtc:{id:'t'},transport:{dtlsState:dtls,srtpCipher:'fixture'}} } },
        ...['outboundRtp','inboundRtp'].map(k=>({stats:{case:k,value:{stream:{transportId:'t'}}}}))];
      return { publisherStats: transport, subscriberStats: transport };
    }
    localParticipant = {
      identity: join.lead, sid: 'PA_lead', trackPublications: new Map(),
      async publishTrack(track: Output, opts: lk.TrackPublishOptions) {
        calls.push('publish');
        assert.equal(opts.source, lk.TrackSource.SOURCE_MICROPHONE);
        const pub = { sid: 'TR_out', track };
        this.trackPublications.set(pub.sid, pub);
        return pub;
      },
    };
    pub = {
      sid: 'TR_mic', kind: lk.TrackKind.KIND_AUDIO, source: lk.TrackSource.SOURCE_MICROPHONE,
      subscribed: false, track: undefined as Mic | undefined,
      setSubscribed: (on: boolean) => {
        assert.ok(on);
        calls.push('subscribe');
        queueMicrotask(() => {
          this.pub.subscribed = true;
          this.pub.track = new Mic();
          this.emit(E.TrackSubscribed, this.pub.track, this.pub, this.peer);
        });
      },
    };
    peer = { identity: join.peer, sid: 'PA_peer', trackPublications: new Map([['TR_mic', this.pub]]) };
    remoteParticipants = new Map([[join.peer, this.peer]]);
  }
  class Source {
    constructor(...args: number[]) { assert.deepEqual(args, [48000, 1, 40]); }
    async captureFrame(frame: lk.AudioFrame) {
      captured.push(frame);
      if (captured.length === 7) await new Promise<void>(resolve => { release = resolve; });
    }
    clearQueue() { calls.push('clear'); release?.(); }
    async waitForPlayout() { calls.push('drain'); await heldDrain; }
    async close() { calls.push('source-close'); }
  }
  class Output {
    sid = 'TR_out';
    static createAudioTrack() { return new Output(); }
    async close(closeSource: boolean) { assert.ok(!closeSource); calls.push('track-close'); }
  }
  class Stream extends ReadableStream<lk.AudioFrame> {
    constructor(track: Mic, options: object) {
      assert.equal(track, room.pub.track);
      assert.deepEqual(options, { sampleRate: 16000, numChannels: 1, frameSizeMs: 20 });
      super({ start: c => { controller = c; }, cancel: () => { calls.push('cancel'); } });
    }
  }
  const room = new Room();
  configure?.(room);
  const sdk = { ...lk, Room: class { constructor() { return room; } }, AudioSource: Source,
    LocalAudioTrack: Output, AudioStream: Stream, RemoteAudioTrack: Mic, dispose: async () => { calls.push('dispose'); } } as unknown as typeof lk;
  const done = runParticipant(input, frame => frames.push(frame), sdk, dtls);
  const line = (frame: object) => JSON.stringify({ generation: join.generation, ...frame }) + '\n';
  const header = line(join);
  input.write(header.slice(0, 13));
  input.write(header.slice(13));
  return { input, room, frames, calls, captured, done, line,
    holdDrain: (pending: Promise<void>) => { heldDrain = pending; },
    send: (frame: object) => input.write(line(frame)), pending: () => release, listening: () => !!controller,
    mic: (samples: Int16Array) => controller!.enqueue(new lk.AudioFrame(samples, 16000, 1, 320)),
  };
}

async function until(predicate: () => unknown) {
  const end = Date.now() + 1000;
  while (!predicate()) { assert.ok(Date.now() < end, 'timed out waiting for mock participant'); await setImmediate(); }
}

test('verified track, listen-gated mic, unacked cue, sequenced ACKs and graceful EOF', async t => {
  const f = fixture(t);
  await until(() => f.frames.length);
  assert.deepEqual(f.frames, [{ generation: join.generation, kind: 'ready', dtlsSrtp: true, room: join.sfuRoom,
    peer: join.peer, lead: join.lead, participantSid: 'PA_peer', publicationSid: 'TR_mic', cue: true, failureCue: true, hold: true }]);
  assert.deepEqual(f.calls, ['subscribe', 'publish']);
  assert.ok(!f.listening());
  f.send({kind: 'listen'});
  const samples = new Int16Array(320); samples[0] = -1234;
  f.mic(samples);
  f.send({kind: 'cue'});
  await until(() => f.captured.length === 6 && f.frames.length === 2 && f.calls.includes('drain'));
  const pcm = Buffer.alloc(640); pcm.writeInt16LE(-1234);
  assert.deepEqual(f.frames[1], { generation: join.generation, kind: 'mic', sequence: 1, participantSid: 'PA_peer',
    publicationSid: 'TR_mic', pcm: pcm.toString('base64') });
  const outgoing = Buffer.alloc(1920); outgoing.writeInt16LE(-4321);
  f.send({...audio(1), pcm: outgoing.toString('base64')});
  await until(f.pending);
  assert.equal(f.captured[6].data[0], -4321);
  assert.equal(f.frames.length, 2);
  f.pending()!();
  await until(() => f.frames.length === 3);
  f.send({ kind: 'drain', seq: 2, turn: 1, pcm: '' });
  await until(() => f.frames.length === 4);
  f.send({ kind: 'clear', seq: 3, turn: 1, pcm: '' });
  await until(() => f.frames.length === 5);
  assert.deepEqual(f.frames.slice(2), [1, 2, 3].map(seq => ({generation: join.generation, kind: 'ack', seq, turn: 1})));
  f.input.end();
  assert.equal(await f.done, true);
  assert.deepEqual(f.calls.slice(-6), ['cancel', 'clear', 'disconnect', 'track-close', 'source-close', 'dispose']);
});

test('failure plays 700 Hz, silence, 350 Hz and acks only after drain without opening mic', async t => {
  const f = fixture(t);
  const drain = Promise.withResolvers<void>();
  f.holdDrain(drain.promise);
  await until(() => f.frames[0]?.failureCue);
  f.send(failure);
  await until(f.pending);
  f.pending()!();
  await until(() => f.calls.includes('drain'));
  assert.deepEqual(f.frames.map(frame => frame.kind), ['ready']);
  assert.equal(f.captured.length, 14);
  for (const frame of f.captured) {
    assert.deepEqual([frame.sampleRate, frame.channels, frame.samplesPerChannel, frame.data.length], [48000, 1, 960, 960]);
  }
  assert.ok(f.captured.slice(6, 8).every(frame => frame.data.every(sample => sample === 0)));
  for (const [start, cycles] of [[0, 28], [8, 14]]) {
    // Count cycles in the middle 40ms, away from the fade edges.
    const samples = f.captured.slice(start + 2, start + 4).flatMap(frame => Array.from(frame.data)).filter(Boolean);
    assert.equal(samples.filter((sample, i) => sample > 0 && !(samples[i - 1] > 0)).length, cycles);
  }
  drain.resolve();
  await until(() => f.frames.length === 2);
  assert.deepEqual(f.frames[1], { generation: join.generation, kind: 'ack', turn: 1, seq: 1 });
  assert.ok(!f.listening());
  f.input.end();
  assert.equal(await f.done, true);
});

test('failure rejects before ready, extra input, and EOF before ack', async t => {
  const early = fixture(t);
  early.send(failure);
  assert.equal(await early.done, false);
  assert.deepEqual(early.frames, []);
  assert.equal(early.captured.length, 0);

  for (const extra of ['{', '\n']) {
    const f = fixture(t);
    await until(() => f.frames.length);
    f.input.write(f.line(failure) + extra);
    assert.equal(await f.done, false);
    assert.equal(f.captured.length, 0);
  }

  const premature = fixture(t);
  await until(() => premature.frames.length);
  premature.send(failure);
  await until(premature.pending);
  premature.input.end();
  assert.equal(await premature.done, false);
  assert.deepEqual(premature.frames.map(frame => frame.kind), ['ready']);

  const late = fixture(t);
  await until(() => late.frames.length);
  late.send(failure);
  await until(late.pending);
  late.pending()!();
  await until(() => late.frames.length === 2);
  late.send({ kind: 'listen' });
  assert.equal(await late.done, false);
  assert.ok(!late.listening());
});

test('failure does not start on lost authority and stops without ack if authority is lost in flight', async t => {
  for (const stage of ['before', 'capture', 'drain']) {
    const f = fixture(t);
    const drain = Promise.withResolvers<void>();
    f.holdDrain(drain.promise);
    await until(() => f.frames.length);
    if (stage === 'before') f.room.peer.sid = 'PA_replaced';
    f.send(failure);
    if (stage !== 'before') {
      await until(f.pending);
      if (stage === 'drain') {
        f.pending()!();
        await until(() => f.calls.includes('drain'));
      }
      f.room.emit(E.TrackUnsubscribed);
    }
    drain.resolve();
    assert.equal(await f.done, false);
    assert.equal(f.captured.length, stage === 'before' ? 0 : stage === 'capture' ? 7 : 14);
    assert.deepEqual(f.frames.map(frame => frame.kind), ['ready']);
    assert.ok(!f.listening());
    assert.ok(f.calls.includes('clear'));
  }
});

test('never subscribes on wrong room, endpoint, local/remote identity, or ambiguous/non-mic publication', async t => {
  for (const change of [
    (f: ReturnType<typeof fixture>['room']) => { f.name = 'wrong'; },
    f => { f.serverUrl = 'wss://wrong.invalid'; },
    f => { f.localParticipant.identity = 'wrong'; },
    f => { f.peer.identity = 'wrong'; },
    f => { f.pub.source = lk.TrackSource.SOURCE_SCREENSHARE_AUDIO; },
    f => { f.remoteParticipants.set('other', f.peer); },
    f => { f.peer.trackPublications.set('TR_other', f.pub); },
  ] satisfies Array<(f: ReturnType<typeof fixture>['room']) => void>) {
    const f = fixture(t, change);
    assert.equal(await f.done, false);
    assert.deepEqual(f.frames, []);
    assert.deepEqual(f.calls, ['disconnect', 'dispose']);
  }
});

test('rejects pipelined media commands and clears on SID, track, room or connection changes', async t => {
  for (const trigger of [
    (f: ReturnType<typeof fixture>) => { f.send(audio(2)); },
    f => { f.room.peer.sid = 'PA_replaced'; f.mic(new Int16Array(320)); },
    f => { f.room.emit(E.TrackUnsubscribed); },
    f => { f.room.emit(E.RoomSidChanged, 'RM_replaced'); },
    f => { f.room.emit(E.Reconnecting); },
  ] satisfies Array<(f: ReturnType<typeof fixture>) => void>) {
    const f = fixture(t);
    await until(() => f.frames.length);
    f.input.write(f.line({ kind: 'listen' }) + f.line({ kind: 'cue' }) + f.line(audio(1)));
    await until(f.pending);
    trigger(f);
    assert.equal(await f.done, false);
    assert.deepEqual(f.frames.map(frame => frame.kind), ['ready']);
    assert.deepEqual(f.calls.slice(-6), ['cancel', 'clear', 'disconnect', 'track-close', 'source-close', 'dispose']);
  }
});

test('hold silences mic, clears playback, and resume continues the mic sequence', async t => {
  const f = fixture(t);
  await until(() => f.frames[0]?.cue);
  f.send({ kind: 'listen' });
  const s1 = new Int16Array(320); s1[0] = -1111;
  f.mic(s1);
  f.send({ kind: 'cue' });
  await until(() => f.frames.length === 2 && f.calls.includes('drain'));
  assert.equal(f.frames[1].sequence, 1);

  const outgoing = Buffer.alloc(1920); outgoing.writeInt16LE(-2222);
  f.send({...audio(1), pcm: outgoing.toString('base64')});
  await until(f.pending);
  f.pending()!();
  await until(() => f.frames.length === 3);

  f.send({ kind: 'hold', seq: 2, turn: 1 });
  await until(() => f.frames.length === 4);
  assert.deepEqual(f.frames[3], { generation: join.generation, kind: 'ack', seq: 2, turn: 1 });
  assert.ok(f.calls.includes('cancel'));
  assert.ok(f.calls.includes('clear'));
  // reader is cancelled: enqueuing mic audio now throws, so nothing is forwarded during hold
  assert.throws(() => f.mic(new Int16Array(320)));

  f.send({ kind: 'resume', seq: 3, turn: 1 });
  await until(() => f.frames.length === 5);
  assert.deepEqual(f.frames[4], { generation: join.generation, kind: 'ack', seq: 3, turn: 1 });
  const s2 = new Int16Array(320); s2[0] = -3333;
  f.mic(s2);
  await until(() => f.frames.length === 6);
  assert.equal(f.frames[5].sequence, 2);
  const pcm = Buffer.alloc(640); pcm.writeInt16LE(-3333);
  assert.deepEqual(f.frames[5].pcm, pcm.toString('base64'));

  f.input.end();
  assert.equal(await f.done, true);
});

test('absolute CLI fails silently on invalid input and exits cleanly on empty EOF, offline', () => {
  const entry = fileURLToPath(new URL('./participant.ts', import.meta.url));
  for (const [input, status] of [['', 0], ['{"token":"offline-placeholder"}\n', 1], ['x'.repeat(8193), 1]] as const) {
    const proc = spawnSync(process.execPath, [entry, '--trusted-local-sfu'], { input, timeout: 5000, encoding: 'utf8' });
    assert.ifError(proc.error);
    assert.equal(proc.status, status);
    assert.equal(proc.stdout, '');
    assert.equal(proc.stderr, '');
  }
});
