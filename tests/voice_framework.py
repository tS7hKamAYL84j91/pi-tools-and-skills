"""Synthetic PCM through real Pipecat, local speech and a private reviewed Pi fixture pipe."""
import asyncio
import json
import sys
import time
from pathlib import Path


def offline(event, args):
    if event in ('socket.connect', 'socket.bind', 'socket.getaddrinfo'):
        raise RuntimeError('Offline only')


sys.addaudithook(offline)
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice-app'))
import numpy as np
import soxr
from pipecat_voice import voice_pipeline, InputAudioRawFrame
from pipecat.workers.runner import WorkerRunner
from pipecat_local import LocalSpeech


def down(data):
    return soxr.resample(np.frombuffer(data, dtype='<i2'), 22050, 16000).tobytes()


class FixturePort:
    def __init__(self, call_id):
        self.call_id = call_id
        self.replies = {}
        self.thinking = asyncio.Event()
        self.finished = asyncio.Event()

    def send(self, kind, number, **values):
        print(json.dumps(dict(kind=kind, callId=self.call_id, turnId=number, **values)), flush=True)

    async def read(self):
        reader = asyncio.StreamReader(limit=24000)
        transport, _ = await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
        try:
            while line := await reader.readline():
                msg = json.loads(line)
                if msg['callId'] != self.call_id:
                    raise ValueError('Wrong call')
                if msg['kind'] == 'thinking':
                    self.thinking.set()
                elif msg['kind'] == 'reply':
                    pending = self.replies.get(msg['turnId'])
                    if pending and not pending.done():
                        pending.set_result(msg['text'] if msg.get('approval') == 'approved' else '')
        finally:
            transport.close()
            self.finished.set()

    async def start(self, number):
        self.send('start', number)

    async def review(self, number, text):
        pending = asyncio.get_running_loop().create_future()
        self.replies[number] = pending
        try:
            self.send('review', number, transcript=text)
            return await asyncio.wait_for(pending, 125)
        finally:
            self.replies.pop(number, None)

    async def delivered(self, number):
        self.send('delivered', number)


class SyntheticSink:
    def __init__(self):
        self.writes = []
        self.buffers = {}
        self.began = asyncio.Event()
        self.cleared = asyncio.Event()
        self.drained = asyncio.Event()
        self.last = None

    async def write(self, number, pcm):
        self.last = number
        self.writes.append(number)
        self.buffers.setdefault(number, bytearray()).extend(pcm)
        self.began.set()
        await asyncio.sleep(len(pcm) / 44100)

    async def clear(self):
        if self.last is not None:
            self.cut_at = time.monotonic()
            self.cut_index = len(self.writes)
            self.cleared.set()
        self.last = None

    async def drain(self, number):
        self.last = None
        self.drained.set()


async def exercise(bundle, port):
    speech, sink = LocalSpeech(bundle), SyntheticSink()
    phrases = ['My favorite color is blue.', 'Actually my favorite color is green.', 'What is my favorite color?']
    clips = []
    for phrase in phrases:
        raw = await speech._run('piper', ['--model', bundle/'voice.onnx', '--output_raw', '--noise-scale', '0',
                                           '--noise-w-scale', '0'], (phrase+'\n').encode(), 441000)
        pcm = down(raw)
        clips.append(pcm + bytes(-len(pcm) % 640) + bytes(32000))
    worker = voice_pipeline(port, speech, sink)
    runner = WorkerRunner(handle_sigint=False)
    task = asyncio.create_task(runner.run(worker))

    async def say(pcm):
        for i in range(0, len(pcm), 640):
            if task.done() or port.finished.is_set():
                raise RuntimeError('Disconnected')
            await worker.queue_frame(InputAudioRawFrame(pcm[i:i+640], 16000, 1))
            await asyncio.sleep(.02)

    try:
        await say(clips[0])
        await asyncio.wait_for(port.thinking.wait(), 10)
        await say(clips[1])  # supersede while the reviewed first turn is still running
        await asyncio.wait_for(sink.began.wait(), 15)
        assert set(sink.writes) == {2}
        await asyncio.sleep(.12)
        start = time.monotonic()
        await say(clips[2])  # interrupt actual Piper playback
        await asyncio.wait_for(sink.cleared.wait(), 2)
        assert 0 < len(sink.buffers[2]) < 44100
        await asyncio.wait_for(sink.drained.wait(), 15)
        assert set(sink.writes[sink.cut_index:]) == {3} and 1 not in sink.buffers
        result = await speech.transcribe(3, down(sink.buffers[3]))
        assert 'green' in result and 'blue' not in result
        port.send('proof', 3, partialMs=round(len(sink.buffers[2])/44.1),
                  clearMs=round((sink.cut_at-start)*1000), finalMs=round(len(sink.buffers[3])/44.1))
    finally:
        await worker.cancel()
        await asyncio.wait_for(task, 5)


async def main():
    port = FixturePort(sys.argv[2])
    reader = asyncio.create_task(port.read())
    work = asyncio.create_task(exercise(Path(sys.argv[1]), port))
    try:
        await asyncio.wait([reader, work], return_when=asyncio.FIRST_COMPLETED, timeout=75)
        if not work.done():
            raise RuntimeError('Link lost or timed out')
        await work
    finally:
        for task in (reader, work):
            task.cancel()
        await asyncio.gather(reader, work, return_exceptions=True)


if __name__ == '__main__':
    asyncio.run(main())
