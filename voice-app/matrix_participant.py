"""Dedicated trusted-local SFU participant. Only the grant owner may supply the private pipe."""
import asyncio
import base64
import json
import math
import sys
from urllib.parse import urlsplit

from livekit import rtc
from livekit.rtc._proto.stats_pb2 import DTLS_TRANSPORT_CONNECTED

# Bounded Matrix-only ready chime: two soft notes. It deliberately never joins an
# output turn, so it cannot advance or invalidate the STT/reply write epochs.
RATE = 48000
FRAME_SAMPLES = 960  # 20 ms @ 48 kHz
FRAME_BYTES = FRAME_SAMPLES * 2
CUE_HZ = (587.33, 880.00)  # D5 -> A5 gentle ascending pair
CUE_NOTE_FRAMES = 6  # 120 ms per note @ 48 kHz, 20 ms frames
CUE_GAP_FRAMES = 3  # 60 ms silence between notes


def protected(stats):
    transports = [s.transport.transport for s in stats if s.HasField('transport')]
    return bool(transports) and all(t.dtls_state == DTLS_TRANSPORT_CONNECTED and t.dtls_cipher and
                                    t.srtp_cipher in {'AEAD_AES_256_GCM', 'AEAD_AES_128_GCM', 'AES_CM_128_HMAC_SHA1_80'}
                                    for t in transports)


class Participant:
    def __init__(self, room, name, peer, lead, generation):
        self.room, self.name, self.peer, self.lead = room, name, peer, lead
        self.generation = generation
        self.revoked = asyncio.Event()
        self.subscribed = asyncio.Event()
        self.seat = self.pub = self.track = self.source = self.stream = None
        self.local = self.output_pub = None
        self.turn = 0
        self.retired = 0
        self.sequence = 0
        self.cued = False
        self.callbacks = []

    def revoke(self, *_):
        if self.revoked.is_set():
            return
        self.revoked.set()
        self.subscribed.set()
        if self.source:
            self.source.clear_queue()

    def snapshot(self):
        if (self.revoked.is_set() or not self.room.isconnected() or self.room.name != self.name or
                self.room.local_participant.identity != self.lead or self.peer == self.lead or
                set(self.room.remote_participants) != {self.peer}):
            raise ValueError('Seat changed')
        seat = self.room.remote_participants[self.peer]
        if seat.identity != self.peer or not seat.sid or len(seat.track_publications) != 1:
            raise ValueError('Unexpected participant')
        pub, = seat.track_publications.values()
        if (not pub.sid or pub.encryption_type != rtc.EncryptionType.NONE or
                pub.kind != rtc.TrackKind.KIND_AUDIO or pub.source != rtc.TrackSource.SOURCE_MICROPHONE or
                seat.track_publications.get(pub.sid) is not pub):
            raise ValueError('Expected exactly one microphone')
        if self.seat is not None and (seat is not self.seat or pub is not self.pub or seat.sid != self.sid or pub.sid != self.track_sid):
            raise ValueError('Track changed')
        if self.track is not None and (not pub.subscribed or pub.track is not self.track or self.track.sid != pub.sid or
                                       self.track.kind != rtc.TrackKind.KIND_AUDIO or self.track is self.local):
            raise ValueError('Track lost')
        if self.output_pub is not None:
            local = self.room.local_participant.track_publications
            if (len(local) != 1 or local.get(self.output_pub.sid) is not self.output_pub or
                    self.output_pub.track is not self.local or self.output_pub.encryption_type != rtc.EncryptionType.NONE or
                    self.output_pub.source != rtc.TrackSource.SOURCE_MICROPHONE):
                raise ValueError('Publisher changed')
        return seat, pub

    def on_track(self, track, publication, participant):
        if (self.track is not None or participant is not self.seat or publication is not self.pub or
                publication.track is not track or not isinstance(track, rtc.RemoteAudioTrack)):
            self.revoke()
            return
        self.track = track
        self.subscribed.set()

    async def bind(self):
        self.seat, self.pub = self.snapshot()
        self.sid, self.track_sid = self.seat.sid, self.pub.sid
        if self.pub.subscribed or self.pub.track is not None or self.room.local_participant.track_publications:
            raise ValueError('Expected unbound room')
        for event in ('participant_connected', 'participant_disconnected', 'track_published', 'track_unpublished',
                      'track_unsubscribed', 'track_subscription_failed', 'local_track_unpublished',
                      'reconnecting', 'reconnected', 'disconnected', 'track_subscribed'):
            callback = self.on_track if event == 'track_subscribed' else self.revoke
            self.room.on(event, callback)
            self.callbacks.append((event, callback))
        self.pub.set_subscribed(True)
        await self.subscribed.wait()
        self.snapshot()
        self.source = rtc.AudioSource(48000, 1, queue_size_ms=60)
        self.local = rtc.LocalAudioTrack.create_audio_track('voice', self.source)
        self.output_pub = await self.room.local_participant.publish_track(
            self.local, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
        while True:
            self.snapshot()
            stats = await self.room.get_rtc_stats()
            if protected(stats.publisher_stats) and protected(stats.subscriber_stats):
                break
            await asyncio.sleep(.1)
        self.snapshot()

    async def listen(self, emit):
        self.snapshot()
        self.stream = rtc.AudioStream(track=self.track, sample_rate=16000, num_channels=1, frame_size_ms=20, capacity=12)
        async for event in self.stream:
            self.snapshot()
            frame = event.frame
            if (frame.sample_rate, frame.num_channels, frame.samples_per_channel) != (16000, 1, 320):
                raise ValueError('Invalid mic frame')
            self.sequence += 1
            await emit(dict(kind='mic', participantSid=self.sid, publicationSid=self.track_sid, sequence=self.sequence,
                            pcm=base64.b64encode(frame.data).decode('ascii')))
        self.revoke()

    async def output(self, kind, turn, pcm):
        self.snapshot()
        # A superseding start can enqueue clear while wait_for_playout is finishing.
        # Never clear a newer queue or reopen a retired turn for writes.
        if type(turn) is int and turn > 0 and kind == 'clear' and not pcm and turn == self.retired:
            return
        if type(turn) is not int or turn <= self.retired or turn < self.turn:
            raise ValueError('Retired output')
        if kind == 'audio':
            if len(pcm) != 1920 or (self.turn > self.retired and turn != self.turn):
                raise ValueError('Invalid output')
            self.turn = turn
            await self.source.capture_frame(rtc.AudioFrame(pcm, 48000, 1, 960))
            if turn <= self.retired or self.revoked.is_set():
                self.source.clear_queue()
                raise ValueError('Interrupted write')
        elif kind == 'clear':
            self.retired = turn
            self.source.clear_queue()
        elif kind == 'drain' and turn == self.turn:
            await self.source.wait_for_playout()  # local only; not an acknowledgement by the caller
            self.retired = turn
        else:
            raise ValueError('Invalid generation')
        self.snapshot()

    def _cue_frames(self):
        # Soft (faded) two-note chime as whole 20 ms frames, bounded to a fixed count.
        fade = FRAME_SAMPLES // 4
        total = CUE_NOTE_FRAMES * FRAME_SAMPLES
        body = bytearray()
        for idx, hz in enumerate(CUE_HZ):
            note = bytearray(total * 2)
            for i in range(total):
                env = 1.0
                if i < fade:
                    env = i / fade
                elif i > total - fade:
                    env = (total - i) / fade
                value = int(32767 * 0.30 * env * math.sin(2 * math.pi * hz * i / RATE))
                note[2 * i] = value & 0xff
                note[2 * i + 1] = (value >> 8) & 0xff
            body.extend(note)
            if idx == 0:
                body.extend(b'\x00\x00' * (CUE_GAP_FRAMES * FRAME_SAMPLES))
        return bytes(body)

    async def cue(self):
        # One bounded chime after media.listen is admitted. Never advances the output
        # turn/retired epochs and yields to fresh reply audio or revocation.
        if self.cued or self.revoked.is_set():
            return
        if self.turn > self.retired:
            return  # a new output owns the sink; do not fight it
        self.snapshot()
        self.cued = True
        payload = self._cue_frames()
        for off in range(0, len(payload), FRAME_BYTES):
            if self.revoked.is_set() or self.turn > self.retired:
                return  # onset cancel
            self.snapshot()
            frame = payload[off:off + FRAME_BYTES]
            if len(frame) != FRAME_BYTES:
                break
            await self.source.capture_frame(rtc.AudioFrame(frame, RATE, 1, FRAME_SAMPLES))
            await asyncio.sleep(.02)  # pace to realtime so the bounded queue keeps both notes
        await self.source.wait_for_playout()

    async def close(self):
        self.revoke()
        for event, callback in self.callbacks:
            self.room.off(event, callback)
        self.callbacks.clear()
        stream, self.stream = self.stream, None
        source, self.source = self.source, None
        try:
            if stream:
                await stream.aclose()
        finally:
            if source:
                await source.aclose()


async def main():
    reader = asyncio.StreamReader(limit=32768)
    stdin, _ = await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    binding = json.loads(await asyncio.wait_for(reader.readline(), 5))
    generation = binding['generation']
    url = urlsplit(binding['url'])
    if (set(binding) != {'policy', 'url', 'peer', 'lead', 'generation', 'sfuRoom', 'token'} or
            binding['policy'] != 'trusted-local-sfu' or url.scheme != 'wss' or not url.hostname or url.username or
            url.password or url.query or url.fragment or not all(isinstance(binding[k], str) and binding[k].strip()
            for k in ('generation', 'peer', 'lead', 'sfuRoom', 'token'))):
        raise ValueError('Invalid private binding')
    room = rtc.Room()
    participant = Participant(room, binding['sfuRoom'], binding['peer'], binding['lead'], generation)

    async def emit(data):
        print(json.dumps(dict(generation=generation, **data), separators=(',', ':')), flush=True)

    async def commands():
        listen = None
        cue = None
        seq = 0
        try:
            while line := await reader.readline():
                msg = json.loads(line)
                if msg['generation'] != generation:
                    raise ValueError('Foreign command')
                if msg['kind'] == 'listen' and listen is None:
                    listen = asyncio.create_task(participant.listen(emit))
                    listen.add_done_callback(lambda _: participant.revoke())
                    continue
                if msg['kind'] == 'cue' and listen is not None and cue is None:
                    cue = asyncio.create_task(participant.cue())
                    cue.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
                    continue
                seq += 1
                if msg['seq'] != seq or not listen:
                    raise ValueError('Invalid sequence')
                if cue is not None and not cue.done():
                    cue.cancel()  # Speech output takes precedence over the chime.
                    await asyncio.gather(cue, return_exceptions=True)
                    participant.source.clear_queue()
                await asyncio.wait_for(participant.output(msg['kind'], msg['turn'], base64.b64decode(msg['pcm'], validate=True)), 1.5)
                await emit(dict(kind='ack', seq=seq, turn=msg['turn']))
        finally:
            if listen:
                listen.cancel()
                await asyncio.gather(listen, return_exceptions=True)
            if cue is not None:
                cue.cancel()
                await asyncio.gather(cue, return_exceptions=True)

    try:
        async with asyncio.timeout(10):
            await room.connect(binding['url'], binding.pop('token'), options=rtc.RoomOptions(
                auto_subscribe=False, connect_timeout=10, single_peer_connection=False))
            await participant.bind()
        await emit(dict(kind='ready', room=room.name, peer=participant.seat.identity, lead=room.local_participant.identity,
                        participantSid=participant.sid, publicationSid=participant.track_sid, dtlsSrtp=True, cue=True))
        tasks = [asyncio.create_task(commands()), asyncio.create_task(participant.revoked.wait())]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    finally:
        stdin.close()
        try:
            await participant.close()
        finally:
            await room.disconnect()


if __name__ == '__main__':
    if sys.argv[1:] != ['--trusted-local-sfu']:
        raise SystemExit('Private owner binding required')
    try:
        asyncio.run(main())
    except Exception:
        raise SystemExit('Participant unavailable') from None
