"""Call-scoped local speech adapters for Pipecat. Only a trusted owner selects the bundle."""
import asyncio
import io
import os
import signal
from contextlib import suppress
import wave


def has_speech_energy(pcm):
    """Reject quiet input before transcription (same 16k PCM gate as lib/voice-local.ts)."""
    voiced = 0
    for i in range(0, len(pcm), 2):
        if abs(int.from_bytes(pcm[i:i + 2], 'little', signed=True)) >= 400:
            voiced += 1
            if voiced >= 320:
                return True
    return False


class LocalSpeech:
    def __init__(self, bundle):
        if not bundle.is_absolute():
            raise ValueError('Absolute speech directory required')
        self.bundle = bundle

    async def _run(self, name, args, data, limit):
        spawn = asyncio.create_task(asyncio.create_subprocess_exec(
            self.bundle / name, *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env={'OMP_NUM_THREADS': '1', 'OPENBLAS_NUM_THREADS': '1',
                                                   'CUDA_VISIBLE_DEVICES': ''}, cwd='/', start_new_session=True))
        child = None
        completed = False
        try:
            child = await asyncio.shield(spawn)
            async with asyncio.timeout(60):
                child.stdin.write(data)
                await child.stdin.drain()
                child.stdin.close()
                result = bytearray()
                while chunk := await child.stdout.read(16384):
                    if len(result) + len(chunk) > limit:
                        raise ValueError('Speech output limit')
                    result.extend(chunk)
                code = await child.wait()
                completed = True
                if code:
                    raise ValueError('Speech engine unavailable')
                return bytes(result)
        finally:
            if not completed:
                if child is None and not spawn.cancelled():
                    # A fast wrapper can start before the pipe handshake completes.
                    with suppress(OSError):
                        child = await spawn
                if child is not None:
                    # Only the session created above, including children holding the PCM pipe.
                    with suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
                    child.stdin.close()
                    async with asyncio.timeout(2):
                        await child.wait()

    async def transcribe(self, number, pcm):
        if not pcm or len(pcm) % 2 or len(pcm) > 480000:
            raise ValueError('Invalid speech input')
        if not has_speech_energy(pcm):
            return ''
        buf = io.BytesIO()
        with wave.open(buf, 'wb') as wav:
            wav.setparams((1, 2, 16000, 0, 'NONE', ''))
            wav.writeframes(pcm)
        data = await self._run('whisper-cli', ['-m', self.bundle / 'model.bin', '-nt', '-np', '-f', '-'],
                               buf.getvalue(), 16000)
        text = data.decode().strip()
        return text if len(text) <= 4000 else ''

    async def synthesize(self, number, text):
        if not text.strip() or len(text) > 2000:
            raise ValueError('Invalid speech output')
        return await self._run('piper', ['--model', self.bundle / 'voice.onnx', '--output_raw'],
                               (text + '\n').encode(), 22050 * 2 * 60)
