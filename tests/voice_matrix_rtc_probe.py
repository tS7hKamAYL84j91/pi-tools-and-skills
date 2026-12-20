"""LiveKit native local PCM and event callbacks only; no Room connection, microphone or credentials."""
import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import matrix_participant_fixture as fixture
from matrix_participant import Participant, protected, rtc, DTLS_TRANSPORT_CONNECTED
from livekit.rtc.version import __version__


class Probe(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        fixture.peer, fixture.lead = 'fixture-peer', 'fixture-lead'
        self.room = fixture.Room()
        self.room.connected = True
        self.p = Participant(self.room, self.room.name, fixture.peer, fixture.lead, 'generation')
        self.addAsyncCleanup(self.p.close)

    def test_both_transport_legs_require_positive_proof(self):
        def stats(state=DTLS_TRANSPORT_CONNECTED, cipher='AEAD_AES_128_GCM'):
            t = NS(dtls_state=state, dtls_cipher='fixture', srtp_cipher=cipher)
            return NS(HasField=lambda k: k == 'transport', transport=NS(transport=t))
        self.assertTrue(protected([stats()]))
        for leg in ([], [stats(0)], [stats(cipher='unknown')], [stats(), stats(0)]):
            self.assertFalse(protected(leg))

    async def test_native_capture_clear_drain_and_receiver_order(self):
        await self.p.bind()
        source = self.p.source
        self.assertEqual((source.sample_rate, source.num_channels), (48000, 1))
        stream = rtc.AudioStream(track=self.p.local, sample_rate=48000, num_channels=1, frame_size_ms=20, capacity=32)
        self.addAsyncCleanup(stream.aclose)
        before = (1000).to_bytes(2, 'little') * 960
        after = (2000).to_bytes(2, 'little') * 960
        for _ in range(2):
            await self.p.output('audio', 1, before)
        await self.p.output('clear', 1, b'')
        self.assertEqual(source.queued_duration, 0)
        with self.assertRaises(ValueError):
            await self.p.output('audio', 1, before)
        for _ in range(4):
            await self.p.output('audio', 3, after)
        await asyncio.wait_for(self.p.output('drain', 3, b''), 2)
        self.assertLess(source.queued_duration, .002)
        seen = []
        async with asyncio.timeout(3):
            async for event in stream:
                seen.append(event.frame.data[0])
                if seen.count(2000) == 4:
                    break
        self.assertEqual(seen[-4:], [2000] * 4)
        self.assertEqual(seen, sorted(seen))
        print('LiveKit', __version__, 'local tap: pre-clear frames still observable:', seen.count(1000),
              'fresh:', seen.count(2000), 'stale after fresh: 0')

    async def test_clear_queued_behind_drain_is_idempotent(self):
        await self.p.bind()
        await self.p.output('audio', 1, bytes(1920))
        await self.p.output('drain', 1, b'')
        await self.p.output('clear', 1, b'')
        with self.assertRaises(ValueError):
            await self.p.output('audio', 1, bytes(1920))
        await self.p.output('audio', 3, bytes(1920))
        with patch.object(self.p.source, 'clear_queue') as clear:
            await self.p.output('clear', 1, b'')
            clear.assert_not_called()
        await self.p.output('drain', 3, b'')
        self.assertEqual(self.p.retired, 3)

    async def test_reconnecting_drops_inflight_and_future_writes(self):
        await self.p.bind()
        pending = asyncio.Event()
        async def delayed(frame):
            pending.set()
            await asyncio.sleep(.02)
        with patch.object(self.p.source, 'capture_frame', delayed):
            writer = asyncio.create_task(self.p.output('audio', 1, bytes(1920)))
            await pending.wait()
            self.room.callbacks['reconnecting']()
            with self.assertRaises(ValueError):
                await writer
        with self.assertRaises(ValueError):
            await self.p.output('audio', 2, bytes(1920))

    async def test_track_object_replacement_and_duplicate_subscription(self):
        await self.p.bind()
        self.room.pub.track = object()
        with self.assertRaises(ValueError):
            self.p.snapshot()
        self.room.callbacks['track_subscribed'](self.room.track, self.room.pub, self.room.seat)
        self.assertTrue(self.p.revoked.is_set())

    async def test_unsubscribe_rejects_late_samples(self):
        await self.p.bind()
        self.room.callbacks['track_unsubscribed'](self.room.track, self.room.pub, self.room.seat)
        self.assertTrue(self.p.revoked.is_set())
        with self.assertRaises(ValueError):
            self.p.snapshot()

    async def test_disconnect_removes_callbacks(self):
        await self.p.bind()
        self.room.callbacks['disconnected']()
        self.assertTrue(self.p.revoked.is_set())
        await self.p.close()
        self.assertFalse(self.room.callbacks)


if __name__ == '__main__':
    unittest.main()
