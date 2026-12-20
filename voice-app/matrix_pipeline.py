"""Private child of the trusted owner. No Matrix credentials, room access or model."""
import asyncio
import base64
import json
from pathlib import Path
import sys
from unittest.mock import patch


def offline(event, args):
    if event in ('socket.connect', 'socket.bind', 'socket.getaddrinfo'):
        raise OSError('Pipecat child is local only')


sys.addaudithook(offline)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from matrix_pcm import MatrixPcmSink
from pipecat_local import LocalSpeech
with patch('nltk.download', return_value=False):
    from pipecat_voice import InputAudioRawFrame, voice_pipeline
    from pipecat.workers.runner import WorkerRunner


class OwnerPipe:
    def __init__(self, generation):
        self.generation = generation
        self.pending = {}
        self.request_id = 0

    def send(self, kind, number, **data):
        print(json.dumps(dict(kind=kind, generation=self.generation, turn=number, **data),
                         ensure_ascii=False, separators=(',', ':')), flush=True)

    async def start(self, number):
        self.send('start', number)

    async def request(self, kind, number, **data):
        self.request_id += 1
        seq = self.request_id
        future = asyncio.get_running_loop().create_future()
        self.pending[seq] = (number, future)
        try:
            self.send(kind, number, seq=seq, **data)
            return await asyncio.wait_for(future, 130 if kind == 'review' else 2)
        finally:
            self.pending.pop(seq, None)

    async def review(self, number, text):
        response = await self.request('review', number, transcript=text)
        return response.get('text') if response.get('approval') == 'approved' else None

    async def output(self, kind, number, pcm):
        await self.request(kind, number, pcm=base64.b64encode(pcm).decode('ascii'))

    async def delivered(self, number):
        # The owner records SDK-local playout on drain, never a remote playback receipt.
        pass

    async def read(self, reader, worker):
        sequence = 0
        while line := await reader.readline():
            msg = json.loads(line)
            if msg['generation'] != self.generation:
                raise ValueError('Generation mismatch')
            if msg['kind'] == 'mic':
                sequence += 1
                audio = base64.b64decode(msg['pcm'], validate=True)
                if msg['seq'] != sequence or len(audio) != 640:
                    raise ValueError('Invalid microphone frame')
                await worker.queue_frame(InputAudioRawFrame(audio, 16000, 1))
            elif msg['kind'] == 'ack':
                item = self.pending.get(msg['seq'])
                if item and msg['turn'] == item[0] and not item[1].done():
                    item[1].set_result(msg)
            else:
                raise ValueError('Unknown owner message')


async def run(bundle):
    reader = asyncio.StreamReader(limit=32768)
    transport, _ = await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    try:
        init = json.loads(await asyncio.wait_for(reader.readline(), 5))
        if set(init) != {'generation'} or not isinstance(init['generation'], str) or len(init['generation']) != 36:
            raise ValueError('Invalid owner binding')
        port = OwnerPipe(init['generation'])
        worker = voice_pipeline(port, LocalSpeech(bundle), MatrixPcmSink(port.output))
        task = asyncio.create_task(WorkerRunner(handle_sigint=False).run(worker))
        incoming = asyncio.create_task(port.read(reader, worker))
        try:
            port.send('ready', 0)
            await asyncio.wait([incoming, task], return_when=asyncio.FIRST_COMPLETED)
            if incoming.done():
                await incoming
        finally:
            incoming.cancel()
            await asyncio.gather(incoming, return_exceptions=True)
            if not task.done():
                await worker.cancel()
            await asyncio.wait_for(task, 5)
    finally:
        transport.close()


if __name__ == '__main__':
    try:
        asyncio.run(run(Path(sys.argv[1])))
    except Exception:
        raise SystemExit('Voice pipeline stopped') from None
