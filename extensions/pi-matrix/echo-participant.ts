// Adapted from 0afaecd7 matrix-rtc/participant.ts. Inject pinned rtc-node; no process, pipe or global SDK disposal.
import { setTimeout as delay } from "node:timers/promises";
import { openConversation, type Conversation } from "./live-conversation.js";
import { joinFrame, type Join } from "./echo-protocol.js";

interface Frame { sampleRate: number; channels: number; samplesPerChannel: number; data: Int16Array }
interface Track { sid?: string; kind: number }
interface Output { sid?: string; close(closeSource: boolean): Promise<void> }
interface Source { captureFrame(frame: Frame): Promise<void>; waitForPlayout(): Promise<void>; clearQueue(): void; close(): Promise<void> }
interface Publication { sid: string; kind: number; source: number; track?: Track; subscribed: boolean; setSubscribed(on: boolean): void }
interface Peer { sid?: string; identity: string; trackPublications: Map<string, Publication> }
interface Published { sid: string; track?: Output; waitForSubscription(): Promise<void> }
interface Local {
  sid?: string; identity: string; trackPublications: Map<string, Published>;
  publishTrack(track: Output, options: unknown): Promise<Published>;
}
interface Stat { stats: { case?: string; value?: { transport?: { dtlsState?: number; srtpCipher?: string }; rtc?: { id?: string }; stream?: { transportId?: string } } } }
interface MediaRoom {
  name: string; serverUrl: string; isRecording: boolean; connectionState: number;
  localParticipant?: Local; remoteParticipants: Map<string, Peer>;
  connect(url: string, token: string, options: {autoSubscribe: false; dynacast: false}): Promise<void>;
  disconnect(): Promise<void>; getSid(): Promise<string>;
  getRtcStats(): Promise<{ publisherStats: Stat[]; subscriberStats: Stat[] }>;
  on<T extends unknown[]>(event: string, listener: (...args: T) => void): unknown;
}
export interface EchoSdk {
  Room: new () => MediaRoom;
  RoomEvent: Record<"ParticipantDisconnected"|"TrackUnpublished"|"TrackUnsubscribed"|"TrackSubscriptionFailed"|
    "LocalTrackUnpublished"|"LocalTrackRepublished"|"Moved"|"Disconnected"|"Reconnecting"|"Reconnected"|
    "ConnectionStateChanged"|"RoomSidChanged"|"RoomUpdated"|"ParticipantConnected"|"TrackPublished"|"LocalTrackPublished"|"TrackSubscribed", string>;
  TrackKind: {KIND_AUDIO: number}; TrackSource: {SOURCE_MICROPHONE: number}; ConnectionState: {CONN_CONNECTED: number};
  RemoteAudioTrack: new (...args: never[]) => Track;
  LocalAudioTrack: { createAudioTrack(name: string, source: Source): Output };
  AudioSource: new (rate: number, channels: number, queueMs: number) => Source;
  AudioFrame: new (samples: Int16Array, rate: number, channels: number, count: number) => Frame;
  AudioStream: new (track: Track, options: {sampleRate: number; numChannels: number; frameSizeMs: number}) => ReadableStream<Frame>;
  TrackPublishOptions: new (options: {source: number}) => unknown;
}
const requireThat: (ok: unknown) => asserts ok = (ok) => {
  if (!ok) throw new Error('Participant rejected session');
};
const sid = (value?: string): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);

type Gap = "dtls" | "cipher" | "rtp" | "link" | "other_list";
type Drop = "drop_peer" | "drop_track" | "drop_connection" | "drop_reconnect" | "drop_read" | "drop_capture" | "drop_guard";
type Wait = "wait_listener" | "wait_frame" | "wait_capture" | "wait_connect" | "wait_room_sid" | "wait_peer" | "wait_mic" | "wait_subscribe" | "wait_publish" |
  "wait_silence" | "wait_stats" | "wait_both" | "wait_both_dtls" | `wait_${"tx" | "rx"}_${Gap}`;

// Diagnostic only: the other list is never accepted as transport proof.
function gap(list: Stat[], other: Stat[], direction: "inboundRtp" | "outboundRtp", connected: number): Gap {
  const rtp = (item: Stat) => item.stats.case === direction;
  if (!list.some(rtp) && other.some(rtp)) return "other_list";
  const transports = list.filter(({stats}) => stats.case === "transport" && stats.value?.transport?.dtlsState === connected);
  if (!transports.length) return "dtls";
  if (!transports.some(({stats}) => stats.value?.transport?.srtpCipher)) return "cipher";
  return list.some(rtp) ? "link" : "rtp";
}

export async function echoParticipant(input: Join, lk: EchoSdk, dtlsConnected: number, signal: AbortSignal,
    readyBy: number, ready?: () => void, timeout?: (phase: Wait) => void,
    evidence?: (stage: Drop | "mic_reconciled", remoteEnd?: true) => void, live?: Conversation) {
  const join = joinFrame(JSON.stringify(input));
  requireThat(!signal.aborted && Number.isSafeInteger(dtlsConnected) && dtlsConnected > 0 && readyBy > Date.now());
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
  let conversation: ReturnType<typeof openConversation> | undefined;
  let streaming = false;
  const report = (stage: Drop | "mic_reconciled", remoteEnd = false) => {
    try { if (remoteEnd) evidence?.(stage, true); else evidence?.(stage); } catch { /* Never let diagnostics affect audio or teardown. */ }
  };
  function fail(reason: Drop = "drop_guard", remoteEnd = false) {
    if (abort.signal.aborted) return;
    stop(false);
    if (streaming) report(reason, remoteEnd);
  }
  const run = (fn: () => void) => {
    if (!abort.signal.aborted) try { fn(); } catch { fail(); }
  };


  const hangup = () => stop(true);
  signal.addEventListener("abort", hangup, { once: true });
  let phase: Wait = "wait_connect";
  const startup = setTimeout(() => {
    if (abort.signal.aborted) return;
    fail();
    try { timeout?.(phase); } catch { /* Diagnostic sinks cannot prevent teardown. */ }
  }, Math.min(12000, readyBy - Date.now()));
  let subscribing = false;
  let micAttached!: () => void;
  const microphone = new Promise<void>(resolve => { micAttached = resolve; });
  let announced: Publication | undefined;
  let awaitedMic = false;
  let reconcile: ReturnType<typeof setInterval> | undefined;
  let preparing: Promise<void> | undefined;
  let local: Local | undefined, localSid: string, roomSid: string | undefined;
  let observedRoomSid: string | undefined;
  let peer: Peer | undefined, participantSid: string;
  let pub: Publication | undefined, publicationSid: string;
  let mic: Track | undefined, reader: ReadableStreamDefaultReader<Frame> | undefined;
  let source: Source | undefined, output: Output | undefined;
  let outPub: Published | undefined, outSid: string;

  function verify() {
    requireThat(!abort.signal.aborted && local && room.localParticipant === local && local.identity === join.lead &&
      local.sid === localSid && room.name === join.sfuRoom && room.serverUrl === join.url && room.isRecording === false &&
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
    if (!roomSid || subscribing) return;
    if (!peer) { phase = "wait_peer"; return; }
    if (pub) {
      requireThat(!announced || announced === pub);
      if (awaitedMic && !announced) report("mic_reconciled");
      subscribing = true;
      clearInterval(reconcile);
      if (phase === "wait_mic") phase = "wait_subscribe";
      pub.setSubscribed(true);
    } else awaitedMic = true;
    // Some callers wait for a return publication before offering a microphone.
    // Until both tracks and transport proofs exist, only generated silence can leave.
    if (!preparing) preparing = Promise.resolve().then(prepare).catch(() => fail());
  }

  // Stop immediately regardless of event identity. Only an exact remote end can explain a hangup.
  room.on(E.ParticipantDisconnected, (pt: Peer) => fail("drop_peer", !!peer && pt === peer));
  room.on(E.TrackUnpublished, (p: Publication, pt: Peer) => fail("drop_track", !!pub && p === pub && pt === peer));
  room.on(E.TrackUnsubscribed, (track: Track, p: Publication, pt: Peer) =>
    fail("drop_track", !!mic && track === mic && p === pub && pt === peer));
  for (const event of [E.TrackSubscriptionFailed,
    E.LocalTrackUnpublished, E.LocalTrackRepublished] as const) room.on(event, () => fail("drop_track"));
  for (const event of [E.Moved, E.Disconnected] as const) room.on(event, () => fail("drop_connection"));
  for (const event of [E.Reconnecting, E.Reconnected] as const) room.on(event, () => fail("drop_reconnect"));
  room.on(E.ConnectionStateChanged, state => { if (state !== C.CONN_CONNECTED) fail("drop_connection"); });
  room.on(E.RoomSidChanged, (value: string) => run(() => {
    requireThat(sid(value) && (!observedRoomSid || value === observedRoomSid) && (!roomSid || value === roomSid));
    observedRoomSid = value;
  }));
  room.on(E.RoomUpdated, () => run(discover));
  room.on(E.ParticipantConnected, (pt: Peer) => run(() => {
    requireThat(join && pt.identity === join.peer && !peer);
    discover();
  }));
  room.on(E.TrackPublished, (publication: Publication, pt: Peer) => run(() => {
    requireThat(pt?.identity === join.peer && (!peer || pt === peer) && (!pub || pub === publication) &&
      (!announced || announced === publication) && publication.kind === K.KIND_AUDIO && publication.source === S.SOURCE_MICROPHONE);
    announced = publication;
    discover();
  }));
  room.on(E.LocalTrackPublished, (publication: Published) => run(() => {
    requireThat(output && publication?.track === output);
  }));
  room.on(E.TrackSubscribed, (track: Track, publication: Publication, pt: Peer) => run(() => {
    verify();
    requireThat(subscribing && !mic && pt === peer && publication === pub && pub?.subscribed &&
      pub.track === track && track instanceof lk.RemoteAudioTrack && track.sid === publicationSid && track.kind === K.KIND_AUDIO);
    mic = track;
    micAttached();
  }));

  async function prepare() {
    verify();
    source = new lk.AudioSource(48000, 1, 40);
    output = lk.LocalAudioTrack.createAudioTrack('participant-audio', source);
    phase = "wait_publish";
    outPub = await local!.publishTrack(output, new lk.TrackPublishOptions({ source: S.SOURCE_MICROPHONE }));
    requireThat(sid(outPub.sid));
    outSid = outPub.sid;
    verify();
    phase = "wait_silence";
    await source.captureFrame(new lk.AudioFrame(new Int16Array(960), 48000, 1, 960));
    verify();
    phase = pub ? "wait_subscribe" : "wait_mic";
    await Promise.race([microphone, done]);
    verify();
    phase = "wait_listener";
    await Promise.race([outPub.waitForSubscription(), done]);
    for (;;) {
      verify();
      phase = "wait_stats";
      const stats = await room.getRtcStats();
      const secure = (list:typeof stats.publisherStats, direction:'inboundRtp'|'outboundRtp') =>
        list.some(({stats:t})=>t.case==='transport' && t.value?.transport?.dtlsState===dtlsConnected &&
          !!t.value.transport.srtpCipher && !!t.value.rtc?.id &&
          list.some(({stats:r})=>r.case===direction && r.value?.stream?.transportId===t.value?.rtc?.id));
      const tx=secure(stats.publisherStats,'outboundRtp');
      const rx=secure(stats.subscriberStats.length?stats.subscriberStats:stats.publisherStats,'inboundRtp');
      if(tx&&rx) break;
      if (timeout) {
        try {
          const { publisherStats: pubStats, subscriberStats: subStats } = stats;
          const txGap = !tx && gap(pubStats, subStats, "outboundRtp", dtlsConnected);
          const rxGap = !rx && gap(subStats.length ? subStats : pubStats, pubStats, "inboundRtp", dtlsConnected);
          if (txGap && rxGap) phase = txGap === "dtls" && rxGap === "dtls" ? "wait_both_dtls" : "wait_both";
          else if (txGap) phase = `wait_tx_${txGap}`;
          else if (rxGap) phase = `wait_rx_${rxGap}`;
        } catch { phase = "wait_stats"; }
      }
      await delay(100, undefined, { signal: abort.signal });
    }
    verify();
    requireThat(mic && source);
    if (live) {
      // Do not open the microphone during admission, authorization, setup or the readiness cue.
      clearTimeout(startup);
      const target = source;
      let listen!: () => void;
      const audible = new Promise<void>(resolve => { listen = resolve; });
      conversation = openConversation(live, join.generation, {
        signal: abort.signal, verify,
        capture(samples) {
          verify();
          return target.captureFrame(new lk.AudioFrame(samples, 48000, 1, 960));
        },
        clear: () => target.clearQueue(),
        drainAudio: () => target.waitForPlayout(),
        ready: listen,
        failed: () => fail(),
      });
      await Promise.race([audible, done]);
      verify();
      streaming = true;
      ready?.();
    }
    reader = new lk.AudioStream(mic, { sampleRate: 16000, numChannels: 1, frameSizeMs: 20 }).getReader();
    while (!abort.signal.aborted) {
      phase = "wait_frame";
      const result = await reader.read().catch(() => undefined);
      if (!result || result.done) return fail("drop_read");
      const frame = result.value;
      verify();
      requireThat(frame && frame.sampleRate === 16000 && frame.channels === 1 &&
        frame.samplesPerChannel === 320 && frame.data.length === 320);
      if (conversation) {
        conversation.input(frame.data);
        continue;
      }
      const samples = new Int16Array(960);
      for (let i = 0; i < samples.length; i++) samples[i] = frame.data[Math.floor(i / 3)]!;
      phase = "wait_capture";
      try { await source.captureFrame(new lk.AudioFrame(samples, 48000, 1, 960)); }
      catch { return fail("drop_capture"); }
      verify();
      if (!streaming) {
        clearTimeout(startup);
        streaming = true;
        ready?.();
      }
    }
  }

  async function connect() {
    await room.connect(join.url, join.token, { autoSubscribe: false, dynacast: false });
    if (abort.signal.aborted) {
      await room.disconnect();
      return;
    }
    local = room.localParticipant;
    requireThat(local && sid(local.sid) && local.trackPublications.size === 0);
    localSid = local.sid;
    discover();
    phase = "wait_room_sid";
    const value = await room.getSid();
    requireThat(sid(value) && (!observedRoomSid || value === observedRoomSid));
    roomSid = value;
    if (abort.signal.aborted) return;
    if (!subscribing) reconcile = setInterval(() => run(discover), 100);
    discover();
  }

  const connecting = connect().catch(() => fail());
  const ok = await done;
  clearInterval(reconcile);
  clearTimeout(startup);
  signal.removeEventListener("abort", hangup);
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

  await clean(() => connecting);
  await clean(() => room.disconnect());
  await clean(() => preparing);
  await clean(() => conversation?.drain());
  await clean(() => output?.close(false));
  await clean(() => source?.close());
  if (!cleaned) throw new Error("Unconfirmed media teardown");
  return ok;
}
