"""Call-scoped local speech adapters for Pipecat. Only a trusted owner selects the bundle."""
import asyncio
import io
import wave


class LocalSpeech:
    def __init__(self, bundle):
        if not bundle.is_absolute():
            raise ValueError('Absolute speech directory required')
        self.bundle = bundle

    async def _run(self, name, args, data, limit):
        child = await asyncio.create_subprocess_exec(
            self.bundle / name, *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env={'OMP_NUM_THREADS': '1', 'OPENBLAS_NUM_THREADS': '1',
                                                   'CUDA_VISIBLE_DEVICES': ''}, cwd='/')
        try:
            async with asyncio.timeout(60):
                child.stdin.write(data)
                await child.stdin.drain()
                child.stdin.close()
                result = bytearray()
                while chunk := await child.stdout.read(16384):
                    if len(result) + len(chunk) > limit:
                        raise ValueError('Speech output limit')
                    result.extend(chunk)
                if await child.wait():
                    raise ValueError('Speech engine unavailable')
                return bytes(result)
        finally:
            if child.returncode is None:
                child.kill()
                await child.stdout.read()
                await child.wait()

    async def transcribe(self, number, pcm):
        if not pcm or len(pcm) % 2 or len(pcm) > 480000:
            raise ValueError('Invalid speech input')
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
