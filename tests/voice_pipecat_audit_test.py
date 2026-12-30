"""Offline regressions for ponytail voice audit findings 1, 2, 9.

Run hermetically, CPU-only, from the pipecat scratch venv:
  env -i PATH=/usr/bin:/bin HOME=/nonexistent LOGURU_LEVEL=ERROR \
    OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 \
    .pi/fusion/voice-compare/pipecat/scratch/.venv/bin/python -IB tests/voice_pipecat_audit_test.py

No network, no audio devices, no real speech engines.
"""
import asyncio
import math
import struct
import sys
import tempfile
import unittest
from pathlib import Path


def _offline(event, args):
    if event in ('socket.connect', 'socket.bind', 'socket.getaddrinfo'):
        raise OSError('voice pipecat audit runs offline only')


sys.addaudithook(_offline)

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice-app'))
import pipecat_local as pl  # noqa: E402
import pipecat_voice as pv  # noqa: E402

FRAME_BYTES = 640  # 320 int16 samples at 16 kHz (20 ms)


def audio_frame(amp=9000):
    samples = [int(amp * math.sin(2 * math.pi * 200 * i / 16000)) for i in range(320)]
    return b''.join(struct.pack('<h', s) for s in samples)


class StubPort:
    def __init__(self):
        self.starts = []
        self.reviewed = []

    async def start(self, number):
        self.starts.append(number)

    async def review(self, number, text):
        self.reviewed.append((number, text))
        return 'reply'

    async def delivered(self, number):
        pass


class StubSpeech:
    async def transcribe(self, number, pcm):
        return 'transcript'

    async def synthesize(self, number, text):
        return b'\x00\x01' * 1764


class StubSink:
    async def write(self, number, pcm):
        pass

    async def drain(self, number):
        pass

    async def clear(self):
        pass


class FakeController:
    """Stand-in for VADController / UserTurnController: records handlers and frames."""

    def __init__(self, *args, **kwargs):
        self.handlers = {}
        self.fed = []

    def event_handler(self, name):
        def decorate(fn):
            self.handlers[name] = fn
            return fn
        return decorate

    async def setup(self, task_manager):
        pass

    async def cleanup(self):
        pass

    async def process_frame(self, frame):
        self.fed.append(frame)


class CapturingDetector(pv.Detector):
    def __init__(self, port):
        self.pushed = []
        self.interrupted = 0
        super().__init__(port)

    async def push_frame(self, frame, direction='down'):
        self.pushed.append((frame, direction))

    async def broadcast_interruption(self):
        self.interrupted += 1


class IdleTimerOff(unittest.TestCase):
    def test_idle_timeout_is_disabled(self):
        # Finding 1: the 30s PipelineWorker idle observer is inert; the owner bounds the call.
        worker = pv.voice_pipeline(StubPort(), StubSpeech(), StubSink())
        self.assertIsNone(worker._idle_timeout_secs)


class OverlongUtterance(unittest.TestCase):
    def make_detector(self):
        port = StubPort()
        with pv.patch.object(pv, 'VADController', FakeController), \
                pv.patch.object(pv, 'UserTurnController', FakeController):
            detector = CapturingDetector(port)
        return port, detector

    def test_overlength_discarded_never_clipped_memory_bounded_and_recovers(self):
        port, det = self.make_detector()
        async def run():
            # Start turn 1 and speak continuously (no pause) well past the 15s cap.
            await det.turns.handlers['on_user_turn_started'](None, None, None)
            self.assertTrue(det.recording)
            self.assertEqual(port.starts, [1])
            max_frames = 0
            for _ in range(1000):
                await det.process_frame(pv.InputAudioRawFrame(audio_frame(), 16000, 1), 'down')
                max_frames = max(max_frames, len(det.frames))
            # Memory bound held and the overlong utterance was dropped entirely.
            self.assertLessEqual(max_frames, 750)
            self.assertFalse(det.recording)
            self.assertEqual(len(det.frames), 0)  # the discarded tail is not pre-roll
            # The VAD and turn controllers kept receiving audio, so silence can still be seen.
            self.assertEqual(len(det.vad.fed), 1000)
            self.assertEqual(len(det.turns.fed), 1000)
            # Ending the discarded turn submits nothing (no clipped command).
            await det.turns.handlers['on_user_turn_stopped'](None)
            self.assertEqual(det.pushed, [])
            # A subsequent independent complete utterance is still accepted.
            await det.turns.handlers['on_user_turn_started'](None, None, None)
            self.assertEqual(det.number, 2)
            self.assertTrue(det.recording)
            for _ in range(5):
                await det.process_frame(pv.InputAudioRawFrame(audio_frame(), 16000, 1), 'down')
            await det.turns.handlers['on_user_turn_stopped'](None)
            self.assertEqual(len(det.pushed), 1)
            turn, _ = det.pushed[0]
            self.assertEqual(turn.number, 2)
            self.assertEqual(turn.value, audio_frame() * 5)
        asyncio.run(run())

    def test_boundary_at_exactly_cap_does_not_discard(self):
        _, det = self.make_detector()
        async def run():
            await det.turns.handlers['on_user_turn_started'](None, None, None)
            for _ in range(750):  # exactly 750 frames: under the cap
                await det.process_frame(pv.InputAudioRawFrame(audio_frame(), 16000, 1), 'down')
            self.assertTrue(det.recording)
            self.assertEqual(len(det.frames), 750)
            # The 751st frame trips the discard path.
            await det.process_frame(pv.InputAudioRawFrame(audio_frame(), 16000, 1), 'down')
            self.assertFalse(det.recording)
            self.assertEqual(len(det.frames), 0)
        asyncio.run(run())


class SpeechProcess(unittest.IsolatedAsyncioTestCase):
    async def test_cancel_does_not_wait_for_descendant_stdout(self):
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp)
            engine = bundle / 'piper'
            ready = bundle / 'ready'
            engine.write_text('#!/bin/sh\n/usr/bin/sleep 8 &\n: > "$1"\nwait\n')
            engine.chmod(0o700)
            child = asyncio.create_task(pl.LocalSpeech(bundle)._run('piper', [ready], b'', 100))
            try:
                async with asyncio.timeout(3):
                    while not ready.exists():
                        await asyncio.sleep(.01)
                child.cancel()
                done, _ = await asyncio.wait([child], timeout=1)
                self.assertIn(child, done)
                self.assertTrue(child.cancelled())
            finally:
                child.cancel()
                await asyncio.gather(child, return_exceptions=True)


class SilenceGate(unittest.TestCase):
    def test_quiet_pcm_returned_without_spawning_engine(self):
        speech = pl.LocalSpeech(Path('/nonexistent/bundle'))
        async def run():
            # Quiet input must be rejected before any subprocess is spawned.
            with pv.patch.object(speech, '_run') as run_spawn:
                result = await speech.transcribe(1, b'\x00\x00' * 3200)
            self.assertEqual(result, '')
            run_spawn.assert_not_called()
            # Loud input passes the gate and is handed to the engine.
            with pv.patch.object(speech, '_run') as run_spawn:
                run_spawn.return_value = b'transcript\n'
                result = await speech.transcribe(2, b'\x00\x08' * 3200)
            self.assertEqual(result, 'transcript')
            run_spawn.assert_awaited_once()
        asyncio.run(run())

    def test_energy_gate_matches_voice_local_threshold(self):
        self.assertFalse(pl.has_speech_energy(b'\x00\x00' * 3200))
        self.assertFalse(pl.has_speech_energy(b'\x00\x00' * 319 + b'\x00\x08'))
        self.assertTrue(pl.has_speech_energy(b'\x00\x08' * 3200))
        for amplitude in (-400, 400):
            sample = amplitude.to_bytes(2, 'little', signed=True)
            self.assertFalse(pl.has_speech_energy(sample * 319))
            self.assertTrue(pl.has_speech_energy(sample * 320))
        self.assertFalse(pl.has_speech_energy((399).to_bytes(2, 'little') * 320))


if __name__ == '__main__':
    unittest.main()
