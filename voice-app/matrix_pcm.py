"""Pipecat output: 22.05 kHz Piper to 20 ms mono 48 kHz, one writer per turn."""
import asyncio
import numpy as np
import soxr

IN_RATE, OUT_RATE, FRAME = 22050, 48000, 1920


class MatrixPcmSink:
    def __init__(self, send):
        self.send = send
        self.last = 0
        self.active = None
        self.pending = None
        self.buffer = bytearray()

    async def _emit(self, kind, number, pcm=b''):
        task = self.pending = asyncio.create_task(self.send(kind, number, pcm))
        try:
            await task
        except asyncio.CancelledError:
            if asyncio.current_task().cancelling() or self.active == number:
                raise
        finally:
            if self.pending is task:
                self.pending = None

    async def _convert(self, number, pcm, last):
        samples = self.resampler.resample_chunk(np.frombuffer(pcm, dtype='<i2'), last=last)
        self.buffer.extend(samples.tobytes())
        if last:
            self.buffer.extend(bytes(-len(self.buffer) % FRAME))
        while self.active == number and len(self.buffer) >= FRAME:
            frame = bytes(self.buffer[:FRAME])
            del self.buffer[:FRAME]
            await self._emit('audio', number, frame)

    async def write(self, number, pcm):
        if not isinstance(pcm, bytes) or not pcm or len(pcm) % 2 or len(pcm) > IN_RATE * 2 * 60:
            raise ValueError('Invalid PCM')
        if self.active is None and number > self.last:
            self.active = self.last = number
            self.resampler = soxr.ResampleStream(IN_RATE, OUT_RATE, 1, dtype='int16')
        if self.active == number:
            await self._convert(number, pcm, False)

    async def drain(self, number):
        if self.active != number:
            return
        await self._convert(number, b'', True)
        if self.active == number:
            await self._emit('drain', number)
            if self.active == number:
                self.active = None

    async def clear(self):
        number, self.active = self.active, None
        self.buffer.clear()
        if self.pending:
            self.pending.cancel()
            await asyncio.gather(self.pending, return_exceptions=True)
        if number is not None:
            await self.send('clear', number, b'')
