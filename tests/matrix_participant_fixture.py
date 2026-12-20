"""Disposable synthetic room. Native LiveKit AudioSource; never calls an SFU."""
import asyncio
from pathlib import Path
import sys
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch


def forbid(event, args):
    if event in ('socket.connect', 'socket.bind', 'socket.getaddrinfo'):
        raise RuntimeError('Offline only')


sys.addaudithook(forbid)
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'voice-app'))
from matrix_participant import Participant, main, rtc, DTLS_TRANSPORT_CONNECTED


class Room:
    def __init__(self):
        self.callbacks = {}
        self.name = 'room-1'
        self.local_participant = NS(identity=lead, track_publications={}, publish_track=self.publish)
        self.track = Mock(spec=rtc.RemoteAudioTrack, sid='T', kind=rtc.TrackKind.KIND_AUDIO)
        self.pub = NS(sid='T', track=None, kind=rtc.TrackKind.KIND_AUDIO, source=rtc.TrackSource.SOURCE_MICROPHONE,
                      encryption_type=rtc.EncryptionType.NONE, subscribed=False, set_subscribed=self.subscribe)
        self.seat = NS(identity=peer, sid='P', track_publications={'T': self.pub})
        self.remote_participants = {peer: self.seat}
        self.connected = False

    def on(self, event, fn):
        self.callbacks[event] = fn

    def off(self, event, fn):
        assert self.callbacks.pop(event) == fn

    async def connect(self, url, token, options):
        assert url == 'wss://pilot.example.invalid/' and token == 'fixture-only'
        assert not options.auto_subscribe and options.single_peer_connection is False
        self.connected = True

    async def disconnect(self):
        self.connected = False

    def isconnected(self):
        return self.connected

    def subscribe(self, value):
        assert value is True
        self.pub.subscribed = True
        self.pub.track = self.track
        self.callbacks['track_subscribed'](self.track, self.pub, self.seat)

    async def publish(self, track, options):
        assert options.source == rtc.TrackSource.SOURCE_MICROPHONE
        pub = NS(sid='local', track=track, source=options.source, encryption_type=rtc.EncryptionType.NONE)
        self.local_participant.track_publications['local'] = pub
        return pub

    async def get_rtc_stats(self):
        transport = NS(dtls_state=DTLS_TRANSPORT_CONNECTED, dtls_cipher='fixture', srtp_cipher='AEAD_AES_128_GCM')
        sample = NS(HasField=lambda k: k == 'transport', transport=NS(transport=transport))
        return NS(publisher_stats=[sample], subscriber_stats=[sample])


class Mic:
    def __init__(self, *, track, sample_rate, num_channels, frame_size_ms, capacity):
        assert track.sid == 'T' and (sample_rate, num_channels, frame_size_ms) == (16000, 1, 20)

    async def aclose(self):
        pass

    async def __aiter__(self):
        for index, name in enumerate(('clean', 'correction', 'recall')):
            if index:
                await asyncio.wait_for(triggers[index-1].wait(), 15)
            pcm = (ROOT/'.pi/fusion/voice-compare/corpus'/f'{name}.wav').read_bytes()[44:]
            for i in range(0, len(pcm), 640):
                yield NS(frame=rtc.AudioFrame(pcm[i:i+640], 16000, 1, 320))
                await asyncio.sleep(.02)
        await asyncio.Future()


async def observe(self, kind, turn, pcm):
    await original(self, kind, turn, pcm)
    if kind == 'audio':
        assert not rendered or turn >= rendered[-1]
        assert turn not in retired
        rendered.append(turn)
        if len(rendered) == 5:
            triggers[0].set()
    else:
        assert rendered[-1] == turn
        retired.append(turn)
        with proof.open('a') as out:
            out.write(f'{kind} {turn} {rendered.count(turn)}\n')
        if kind == 'drain':
            triggers[1].set()


async def exercise(path, caller, owner):
    global proof, peer, lead, original, rendered, retired, triggers
    proof, peer, lead = Path(path), caller, owner
    original = Participant.output
    rendered, retired, triggers = [], [], [asyncio.Event(), asyncio.Event()]
    with patch.object(rtc, 'Room', Room), patch.object(rtc, 'AudioStream', Mic), patch.object(Participant, 'output', observe):
        await main()
