#!/usr/bin/env python3
"""Opt-in desktop audio endpoint. SSH stdio only; no Pi model, storage or listener."""
import base64
from contextlib import suppress
import json
import queue
import re
import subprocess
import sys
import threading
import time


class Endpoint:
    def __init__(self, audio, send):
        self.audio = audio
        self.send = send
        self.capture = None
        self.playing = None
        self.last_id = 0
        self.ready = False
        self.closed = False

    def close(self):
        self.closed = True
        if self.capture:
            self.capture[1].set()
        if self.playing:
            self.playing[1].set()

    def worker(self, task):
        def run():
            try:
                task()
            except Exception:
                self.close()
                self.send({'type': 'error'})
        threading.Thread(target=run, daemon=True).start()

    def handle(self, frame):
        kind = frame['type']
        if not self.ready:
            if frame != {'type': 'hello', 'version': 1}:
                raise ValueError()
            self.ready = True
            self.send({'type': 'ready', 'version': 1})
            return
        ident = frame['id']
        if self.closed or type(ident) is not int or ident < 1:
            raise ValueError()
        if kind == 'finish':
            if self.capture and self.capture[0] == ident:
                self.capture[1].set()
            return
        if kind == 'record':
            if self.capture or ident <= self.last_id:
                raise ValueError()
            self.last_id = ident
            stopped = threading.Event()
            self.capture = (ident, stopped)

            def record():
                with self.audio.RawInputStream(samplerate=16000, channels=1, dtype='int16', blocksize=320) as stream:
                    continuous = frame.get('continuous') is True
                    print('Listening; Ctrl-C here to disconnect.' if continuous else 'Recording; /voice finish in Pi.', file=sys.stderr)
                    for _ in range(90000 if continuous else 750):
                        if stopped.is_set():
                            break
                        pcm, overflow = stream.read(320)
                        if overflow or len(pcm) != 640:
                            raise ValueError()
                        self.send({'type': 'mic', 'id': ident, 'pcm': base64.b64encode(pcm).decode()})
                self.capture = None
                self.send({'type': 'end', 'id': ident})
            self.worker(record)
            return
        playing = self.playing
        if kind in ('pause', 'resume'):
            if playing and playing[0] == ident:
                if kind == 'pause':
                    playing[3].set()
                else:
                    playing[3].clear()
            return
        if kind == 'flush':
            if playing and playing[0] == ident:
                playing[1].set()
            else:
                self.send({'type': 'flushed', 'id': ident})
            return
        if kind != 'play':
            raise ValueError()
        pcm = base64.b64decode(frame['pcm'], validate=True)
        if not pcm or len(pcm) % 2 or len(pcm) > 1764:
            raise ValueError()
        if not self.playing:
            if ident <= self.last_id or frame['index'] != 0:
                raise ValueError()
            self.last_id = ident
            flushed = threading.Event()
            packets = queue.Queue(maxsize=4)
            paused = threading.Event()
            self.playing = (ident, flushed, packets, paused)

            def playback():
                stream = self.audio.RawOutputStream(samplerate=22050, channels=1, dtype='int16', latency='low')
                try:
                    stream.start()
                    for expected in range(1500):
                        deadline = time.monotonic() + 1
                        while not flushed.is_set():
                            if paused.is_set():
                                # Drain only the device buffer, not queued speech.
                                stream.stop()
                                self.send({'type': 'paused', 'id': ident})
                                while paused.is_set() and not flushed.wait(0.01):
                                    pass
                                if flushed.is_set():
                                    break
                                stream.start()
                                deadline = time.monotonic() + 1
                            try:
                                index, chunk, last = packets.get(timeout=0.02)
                                break
                            except queue.Empty:
                                if time.monotonic() >= deadline:
                                    raise TimeoutError()
                        if flushed.is_set():
                            break
                        if index != expected:
                            raise ValueError()
                        stream.write(chunk)
                        if last:
                            stream.stop()
                            break
                        self.send({'type': 'progress', 'id': ident, 'index': index})
                    else:
                        raise ValueError()
                finally:
                    stream.close()
                self.playing = None
                if flushed.is_set():
                    self.send({'type': 'flushed', 'id': ident})
                else:
                    self.send({'type': 'progress', 'id': ident, 'index': index})
            self.worker(playback)
        playing = self.playing
        if not playing or playing[0] != ident:
            raise ValueError()
        playing[2].put_nowait((frame['index'], pcm, frame['last']))


def main(host, path):
    if (not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', host) or
            not re.fullmatch(r'/[a-zA-Z0-9_./-]+/voice-stdio\.py', path) or sys.byteorder != 'little'):
        raise ValueError()
    import sounddevice
    if input('Allow this SSH session to use the default mic and speakers until stopped? Type yes: ') != 'yes':
        return
    command = ['ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes',
               '-oForwardAgent=no', '-oForwardX11=no', '-oPermitLocalCommand=no', host, 'python3', '-I', '-B', path]
    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    lock = threading.Lock()
    send_closed = threading.Event()

    def send(frame):
        with lock:
            if send_closed.is_set():
                return
            if frame['type'] != 'ready':
                frame['at'] = time.monotonic_ns() // 1_000_000
            try:
                proc.stdin.write(json.dumps(frame, separators=(',', ':')).encode() + b'\n')
                proc.stdin.flush()
            except (OSError, ValueError):
                send_closed.set()
                endpoint.close()
                # The reader may still be blocked on SSH stdout after stdin breaks.
                with suppress(ProcessLookupError):
                    proc.terminate()
    endpoint = Endpoint(sounddevice, send)
    try:
        directory = json.loads(proc.stdout.readline(256))['path']
        if not re.fullmatch(r'/tmp/pi-voice-[a-z0-9_]{8}', directory):
            raise ValueError()
        print('Within 120 s, give the Spark voice app this desktop directory (or use /voice connect in legacy Pi only): ' + directory, flush=True)
        while not send_closed.is_set() and (line := proc.stdout.readline(4096)):
            if not line.endswith(b'\n'):
                raise ValueError()
            endpoint.handle(json.loads(line))
    finally:
        send_closed.set()
        endpoint.close()
        with lock, suppress(OSError, ValueError):
            proc.stdin.close()  # Buffered close can retry a failed flush.
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait(timeout=2)


if __name__ == '__main__':
    try:
        main(*sys.argv[1:])
    except KeyboardInterrupt:
        pass
    except Exception:
        sys.exit('Desktop voice unavailable; check Python sounddevice, default devices and the approved SSH command.')
