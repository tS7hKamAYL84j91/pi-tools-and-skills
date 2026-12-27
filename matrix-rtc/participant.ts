import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type * as LiveKit from '@livekit/rtc-node';
import { commands, joinFrame, MAX_LINE_BYTES, type Join } from './protocol.ts';

const requireThat: (ok: unknown) => asserts ok = (ok) => {
  if (!ok) throw new Error('Participant rejected session');
};
const sid = (value?: string): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
type MediaCommand = Extract<ReturnType<ReturnType<typeof commands>>, { seq: number }>;

export async function runParticipant(input: Readable, emit: (frame: object) => void, lk: typeof LiveKit,
    dtlsConnected: number): Promise<boolean> {
  const { RoomEvent: E, TrackKind: K, TrackSource: S, ConnectionState: C } = lk;
  const room = new lk.Room();
  const abort = new AbortController();
  let finish!: (ok: boolean) => void;
  const done = new Promise<boolean>(resolve => { finish = resolve; });
  function stop(ok: boolean) {
    if (abort.signal.aborted) return;
    abort.abort();
    finish(ok);
  }
  const fail = () => stop(false);
  const run = (fn: () => void) => {
    if (!abort.signal.aborted) try { fn(); } catch { fail(); }
  };

  let join: Join, next: ReturnType<typeof commands>, connecting: Promise<void> | undefined;
  let local: LiveKit.LocalParticipant | undefined, localSid: string, roomSid: string | undefined;
  let observedRoomSid: string | undefined;
  let peer: LiveKit.RemoteParticipant | undefined, participantSid: string;
  let pub: LiveKit.RemoteTrackPublication | undefined, publicationSid: string;
  let mic: LiveKit.RemoteAudioTrack | undefined, reader: ReadableStreamDefaultReader<LiveKit.AudioFrame> | undefined;
  let source: LiveKit.AudioSource | undefined, output: LiveKit.LocalAudioTrack | undefined;
  let outPub: LiveKit.LocalTrackPublication | undefined, outSid: string;
  let ready = false, subscribing = false, busy = false, failure = false, cue: Promise<void> | undefined;
  let holding = false, micSequence = 0;
  let startup: ReturnType<typeof setTimeout> | undefined, operation: ReturnType<typeof setTimeout> | undefined;

  function verify() {
    requireThat(!abort.signal.aborted && local && room.localParticipant === local && local.identity === join.lead &&
      local.sid === localSid && room.name === join.sfuRoom && room.serverUrl === join.url && !room.isRecording &&
      room.connectionState === C.CONN_CONNECTED && room.remoteParticipants.size <= 1);
    const candidate = room.remoteParticipants.get(join.peer);
    requireThat(room.remoteParticipants.size === (candidate ? 1 : 0));
    if (candidate && !peer) {
      requireThat(sid(candidate.sid) && candidate.sid !== localSid);
      peer = candidate;
      participantSid = peer.sid!;
    }
    if (peer) {
      requireThat(candidate === peer && peer.identity === join.peer && peer.sid === participantSid && peer.trackPublications.size <= 1);
      const publication = peer.trackPublications.values().next().value;
      if (publication && !pub) {
        requireThat(sid(publication.sid) && !publication.subscribed && !publication.track);
        pub = publication;
        publicationSid = publication.sid;
      }
      if (pub) requireThat(publication === pub && peer.trackPublications.get(publicationSid) === pub &&
        pub.sid === publicationSid && pub.kind === K.KIND_AUDIO && pub.source === S.SOURCE_MICROPHONE);
    }
    if (mic) requireThat(pub?.subscribed && pub.track === mic && mic.sid === publicationSid && mic.kind === K.KIND_AUDIO);
    if (outPub) requireThat(local.trackPublications.size === 1 && local.trackPublications.get(outSid) === outPub &&
      outPub.track === output && outPub.sid === outSid && output?.sid === outSid);
  }

  function discover() {
    if (!local) return;
    verify();
    if (roomSid && pub && !subscribing) {
      subscribing = true;
      pub.setSubscribed(true);
    }
  }

  for (const event of [E.ParticipantDisconnected, E.TrackUnpublished, E.TrackUnsubscribed, E.TrackSubscriptionFailed,
    E.LocalTrackUnpublished, E.LocalTrackRepublished, E.Moved, E.Disconnected, E.Reconnecting, E.Reconnected] as const) {
    room.on(event, fail);
  }
  room.on(E.ConnectionStateChanged, state => { if (state !== C.CONN_CONNECTED) fail(); });
  room.on(E.RoomSidChanged, value => run(() => {
    requireThat(sid(value) && (!observedRoomSid || value === observedRoomSid) && (!roomSid || value === roomSid));
    observedRoomSid = value;
  }));
  room.on(E.RoomUpdated, () => run(discover));
  room.on(E.ParticipantConnected, pt => run(() => {
    requireThat(join && pt.identity === join.peer && !peer);
    discover();
  }));
  room.on(E.TrackPublished, (publication, pt) => run(() => {
    requireThat(join && pt?.identity === join.peer && !pub && publication.kind === K.KIND_AUDIO &&
      publication.source === S.SOURCE_MICROPHONE);
    discover();
  }));
  room.on(E.LocalTrackPublished, publication => run(() => {
    requireThat(output && publication?.track === output);
  }));
  room.on(E.TrackSubscribed, (track, publication, pt) => run(() => {
    verify();
    requireThat(subscribing && !mic && pt === peer && publication === pub && pub?.subscribed &&
      pub.track === track && track instanceof lk.RemoteAudioTrack && track.sid === publicationSid && track.kind === K.KIND_AUDIO);
    mic = track;
    void prepare().catch(fail);
  }));

  async function prepare() {
    verify();
    source = new lk.AudioSource(48000, 1, 40);
    output = lk.LocalAudioTrack.createAudioTrack('participant-audio', source);
    outPub = await local!.publishTrack(output, new lk.TrackPublishOptions({ source: S.SOURCE_MICROPHONE }));
    requireThat(sid(outPub.sid));
    outSid = outPub.sid;
    for (;;) {
      verify();
      const stats = await room.getRtcStats();
      const secure = (list:typeof stats.publisherStats, direction:'inboundRtp'|'outboundRtp') =>
        list.some(({stats:t})=>t.case==='transport' && t.value.transport?.dtlsState===dtlsConnected &&
          !!t.value.transport.srtpCipher && !!t.value.rtc?.id &&
          list.some(({stats:r})=>r.case===direction && r.value.stream?.transportId===t.value.rtc?.id));
      const tx=secure(stats.publisherStats,'outboundRtp');
      const rx=secure(stats.subscriberStats.length?stats.subscriberStats:stats.publisherStats,'inboundRtp');
      if(tx&&rx) break;
      await delay(100, undefined, { signal: abort.signal });
    }
    verify();
    clearTimeout(startup);
    ready = true;
    emit({ generation: join.generation, kind: 'ready', dtlsSrtp: true, room: join.sfuRoom,
      peer: join.peer, lead: join.lead, participantSid, publicationSid, cue: true, failureCue: true, hold: true });
  }

  async function receive() {
    verify();
    reader = new lk.AudioStream(mic!, { sampleRate: 16000, numChannels: 1, frameSizeMs: 20 }).getReader();
    while (!abort.signal.aborted && !holding) {
      const result = await reader.read();
      verify();
      if (holding) break;
      const frame = result.value;
      requireThat(!result.done && frame && frame.sampleRate === 16000 && frame.channels === 1 &&
        frame.samplesPerChannel === 320 && frame.data.length === 320 && Number.isSafeInteger(micSequence));
      const pcm = Buffer.alloc(640);
      frame.data.forEach((sample, i) => pcm.writeInt16LE(sample, 2 * i));
      emit({ generation: join.generation, kind: 'mic', participantSid, publicationSid, sequence: ++micSequence, pcm: pcm.toString('base64') });
    }
  }

  function capture(samples: Int16Array) {
    verify();
    return source!.captureFrame(new lk.AudioFrame(samples, 48000, 1, 960));
  }
  async function tone(hz: number) {
    for (let offset = 0; offset < 5760; offset += 960) {
      const samples = Int16Array.from({ length: 960 }, (_, i) => {
        const n = offset + i;
        return Math.round(2000 * Math.sin(2 * Math.PI * hz * n / 48000) * Math.sin(Math.PI * n / 5759) ** 2);
      });
      if (holding) return;
      await capture(samples);
    }
  }
  function drain() {
    verify();
    return source!.waitForPlayout();
  }
  async function playout(cmd: MediaCommand) {
    if (cmd.kind === 'hold') {
      holding = true;
      source!.clearQueue();
    }
    await cue;
    verify();
    if (cmd.kind === 'failure') {
      await tone(700);
      await capture(new Int16Array(960));
      await capture(new Int16Array(960));
      await tone(350);
      await drain();
    } else if (cmd.kind === 'audio') await capture(Int16Array.from({ length: 960 }, (_, i) => cmd.pcm.readInt16LE(i * 2)));
    else if (cmd.kind === 'clear') source!.clearQueue();
    else if (cmd.kind === 'drain') await drain();
    else if (cmd.kind === 'hold') {
      await reader?.cancel();
      verify();
      source!.clearQueue();
    } else if (cmd.kind === 'resume') {
      requireThat(holding && mic && pub?.subscribed);
      holding = false;
      void receive().catch(fail);
    }
    verify();
    emit({ generation: join.generation, kind: 'ack', seq: cmd.seq, turn: cmd.turn });
    busy = false;
    clearTimeout(operation);
  }

  async function connect() {
    await room.connect(join.url, join.token, { autoSubscribe: false, dynacast: false });
    if (abort.signal.aborted) return;
    local = room.localParticipant;
    requireThat(local && sid(local.sid) && local.trackPublications.size === 0);
    localSid = local.sid;
    discover();
    const value = await room.getSid();
    requireThat(sid(value) && (!observedRoomSid || value === observedRoomSid));
    roomSid = value;
    discover();
  }
  function line(text: string) {
    if (!join) {
      join = joinFrame(text);
      next = commands(join.generation);
      startup = setTimeout(fail, 12000);
      connecting = connect();
      void connecting.catch(fail);
      return;
    }
    requireThat(ready && !busy);
    verify();
    const cmd = next(text);
    if (cmd.kind === 'listen') void receive().catch(fail);
    else if (cmd.kind === 'cue') {
      operation = setTimeout(fail, 3000);
      cue = tone(660).then(drain).then(() => { if (!busy) clearTimeout(operation); });
      void cue.catch(fail);
    } else {
      failure = cmd.kind === 'failure';
      busy = true;
      clearTimeout(operation);
      operation = setTimeout(fail, 3000);
      void playout(cmd).catch(fail);
    }
  }

  const buffer = Buffer.alloc(MAX_LINE_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let used = 0;
  const data = (chunk: Buffer) => run(() => {
    let start = 0;
    while (start < chunk.length && !abort.signal.aborted) {
      requireThat(!failure);
      const nl = chunk.indexOf(10, start);
      const end = nl < 0 ? chunk.length : nl;
      requireThat(used + end - start <= buffer.length);
      chunk.copy(buffer, used, start, end);
      used += end - start;
      if (nl < 0) break;
      line(decoder.decode(buffer.subarray(0, used)));
      used = 0;
      start = end + 1;
    }
  });
  const eof = () => stop(used === 0 && !(failure && busy));
  const check = setInterval(() => run(discover), 100);
  input.on('error', fail).on('end', eof).on('close', fail).on('data', data);
  if (input.readableEnded) eof();
  else if (input.destroyed) fail();
  const ok = await done;
  clearInterval(check);
  clearTimeout(startup);
  clearTimeout(operation);
  input.off('data', data).pause();
  buffer.fill(0);

  let cleaned = true;
  async function clean(fn: () => unknown, ms = 2000) {
    const timer = new AbortController();
    try {
      await Promise.race([Promise.resolve().then(fn), delay(ms, undefined, { signal: timer.signal }).then(() => { throw new Error(); })]);
    } catch { cleaned = false; }
    finally { timer.abort(); }
  }
  // Initiate cancellation and clear queued audio before waiting on native teardown.
  await Promise.all([clean(() => reader?.cancel()), clean(() => source?.clearQueue())]);
  if (!room.isConnected && connecting) await clean(() => connecting!.catch(() => {}));
  await clean(() => room.disconnect());
  await clean(() => output?.close(false));
  await clean(() => source?.close());
  if (join) await clean(() => lk.dispose());
  return ok && cleaned;
}

async function main() {
  const flag = '--trusted-local-sfu';
  const worker = '--private-media-worker';
  const args = process.argv.slice(2);
  if (args[0] !== flag || process.stdin.isTTY) return 1;
  if (args.length === 1 && !process.stdout.isTTY) {
    // Native and JS SDK diagnostics must never share the owner pipe or expose credentials.
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), flag, worker], {
      stdio: ['inherit', 'ignore', 'ignore', process.stdout, 'ipc'],
    });
    return new Promise<number>(resolve => {
      child.once('error', () => resolve(1));
      child.once('exit', code => resolve(code === 0 ? 0 : 1));
    });
  }
  if (args.length !== 2 || args[1] !== worker || !process.connected) return 1;
  process.once('disconnect', () => process.stdin.destroy());
  const sink = createWriteStream('', { fd: 3, highWaterMark: 8192 });
  const flushed = finished(sink).then(() => true, () => { process.stdin.destroy(); return false; });
  const lk = await import('@livekit/rtc-node');
  const { DtlsTransportState } = await import('@livekit/rtc-ffi-bindings');
  const ok = await runParticipant(process.stdin, frame => {
    requireThat(!sink.destroyed && sink.write(`${JSON.stringify(frame)}\n`));
  }, lk, DtlsTransportState.DTLS_TRANSPORT_CONNECTED);
  if (ok) sink.end();
  else sink.destroy();
  return (await flushed) && ok ? 0 : 1;
}

if (import.meta.main) {
  try { process.exit(await main()); }
  catch { process.exit(1); }
}
