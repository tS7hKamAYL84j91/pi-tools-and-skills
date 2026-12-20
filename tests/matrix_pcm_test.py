"""Offline tests for voice-app/matrix_pcm.py (real soxr, fake remote receiver)."""
import asyncio
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice-app'))
from matrix_pcm import MatrixPcmSink, FRAME, IN_RATE, OUT_RATE


def sine_bytes(seconds, rate=IN_RATE, freq=440.0, amp=9000):
    n = int(rate * seconds)
    t = np.arange(n) / rate
    samples = (amp * np.sin(2 * np.pi * freq * t)).astype(np.int16)
    return samples.tobytes()


class FakeReceiver:
    """Remote writer: a bounded queue creates real backpressure on send()."""

    def __init__(self, maxsize=8):
        self.q = asyncio.Queue(maxsize=maxsize)
        self.items = []
        self._task = None

    async def send(self, kind, number, pcm):
        await self.q.put((kind, number, pcm))

    async def _run(self):
        while True:
            item = await self.q.get()
            if item is None:
                return
            self.items.append(item)

    def start(self):
        self._task = asyncio.create_task(self._run())

    async def stop(self):
        await self.q.put(None)
        if self._task:
            await self._task

    def frames(self, kind='audio'):
        return [p for k, _, p in self.items if k == kind]

    def numbers(self, kind='audio'):
        return [n for k, n, _ in self.items if k == kind]


async def test_basic_conversion():
    rx = FakeReceiver()
    rx.start()
    sink = MatrixPcmSink(rx.send)

    await sink.write(1, sine_bytes(2.0))   # 2s @ 22050
    await sink.drain(1)
    await sink.clear()
    await rx.stop()

    frames = rx.frames('audio')
    assert len(frames) == 100, f"expected 100 20ms frames, got {len(frames)}"
    assert all(len(f) == FRAME for f in frames)
    # mono S16LE, contiguous sine, sane amplitude
    data = np.frombuffer(b''.join(frames), dtype=np.int16)
    assert data.size == 960 * 100
    assert np.max(np.abs(data)) < 32768 and np.max(np.abs(data)) > 5000
    # A completed drain is not an interruption.
    kinds = [k for k, _, _ in rx.items]
    assert kinds == ['audio'] * 100 + ['drain']
    assert all(n == 1 for n in rx.numbers('audio')), rx.numbers('audio')


async def test_remainder_padded():
    rx = FakeReceiver()
    rx.start()
    sink = MatrixPcmSink(rx.send)

    # 33275 input samples is not a whole multiple of 20ms: a padded tail frame
    n = 33275
    samples = (9000 * np.sin(2 * np.pi * 440 * np.arange(n) / IN_RATE)).astype(np.int16)
    await sink.write(1, samples.tobytes())
    await sink.drain(1)
    await rx.stop()

    frames = rx.frames('audio')
    assert all(len(f) == FRAME for f in frames)
    # 75 full frames flushed from the resampler plus one padded tail frame
    assert len(frames) == 76, f"expected 76 frames, got {len(frames)}"


async def test_interruption_no_stale():
    rx = FakeReceiver(maxsize=1)   # tiny queue -> send blocks quickly
    rx.start()
    sink = MatrixPcmSink(rx.send)

    # Turn 1: plenty of audio so the writer exits on backpressure mid-way.
    writer = asyncio.create_task(sink.write(1, sine_bytes(4.0)))

    # wait until at least one frame reached the remote queue
    for _ in range(10000):
        if any(k == 'audio' for k, _, _ in rx.items):
            break
        await asyncio.sleep(0)
    await asyncio.sleep(0)

    # clear() must unblock the in-flight write and cancel the stalled send
    await sink.clear()
    await asyncio.wait_for(writer, 2.0)   # writer must finish, not hang

    # Turn 2: a clean new generation on a fresh number
    await sink.write(2, sine_bytes(1.0))
    await sink.drain(2)
    await sink.clear()
    await rx.stop()

    kinds = [k for k, _, _ in rx.items]
    clear_idx = kinds.index('clear')
    after = rx.items[clear_idx + 1:]
    # after invalidation no turn-1 audio or drain may appear (a terminal clear may)
    assert all((k in ('audio', 'drain') and n == 2) or k == 'clear' for k, n, _ in after), \
        [(k, n) for k, n, _ in after]
    # the resumed generation is complete and clean
    f2 = [p for k, n, p in after if k == 'audio']
    assert len(f2) == 50, f"expected 50 clean frames, got {len(f2)}"
    data = np.frombuffer(b''.join(f2), dtype=np.int16)
    assert np.max(np.abs(data)) < 32768 and np.max(np.abs(data)) > 5000


async def test_clear_noop_and_reuse_rejection():
    rx = FakeReceiver()
    rx.start()
    sink = MatrixPcmSink(rx.send)

    # clear before any turn is a no-op (no 'clear' message)
    await sink.clear()
    assert rx.items == []

    await sink.write(1, sine_bytes(0.5))
    await sink.clear()
    await asyncio.sleep(0)

    # clear reports the previous actual turn id, never 0
    clear_items = [(k, n) for k, n, _ in rx.items if k == 'clear']
    assert clear_items == [('clear', 1)], clear_items

    n_after = len(rx.items)
    # a resumed old/turn/s writer is rejected after clear/drain
    await sink.write(1, sine_bytes(0.5))
    await sink.drain(1)
    await sink.write(0, sine_bytes(0.5))
    await sink.drain(0)
    assert len(rx.items) == n_after
    await rx.stop()


async def main():
    await test_basic_conversion()
    await test_remainder_padded()
    await test_interruption_no_stale()
    await test_clear_noop_and_reuse_rejection()
    print('matrix_pcm: all tests passed')


if __name__ == '__main__':
    asyncio.run(main())
