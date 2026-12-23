"""Real endpoint and stdio relay with fake devices; no network or actual audio."""
import runpy
import subprocess
import sys
import time
from unittest.mock import patch


TALK = 'talk' in sys.argv
SPEECH = 'speech' in sys.argv
playback = False
completed = 0


class Device:
    def __init__(self, samplerate, channels, dtype, **_):
        assert (channels, dtype) == (1, 'int16') and samplerate in (16000, 22050)
        self.count = 0
        self.reply_frame = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def read(self, size):
        time.sleep(0.002)
        if 'fault' in sys.argv:
            raise RuntimeError('private device error')
        if self.count == 0:
            print('capturing', flush=True)
        self.count += 1
        if SPEECH:
            if self.reply_frame < (completed + 1) * len(samples) and self.reply_frame < 2 * len(samples):
                start = self.reply_frame % len(samples)
                self.reply_frame += size * 2
                return samples[start:start + size * 2], False
            return bytes(size * 2), False
        if TALK:
            if playback:
                self.reply_frame += 1
            # Mid-phrase pause, then a short backchannel followed by a real interruption.
            voice = self.count <= 12 or 25 <= self.count <= 44 or 4 <= self.reply_frame < 9 or 28 <= self.reply_frame < 49
            return (b'\0\x08\0\xf8' * (size // 2) if voice else bytes(size * 2)), False
        return bytes([0, 8]) * size, False

    def start(self):
        pass

    def write(self, data):
        if not SPEECH:
            assert data == bytes([1, 2]) * (len(data) // 2)
        global playback
        if TALK:
            playback = True
            time.sleep(0.004)
        self.count += len(data)

    def stop(self):
        global completed
        if SPEECH:
            assert self.count > 4000
            completed += 1
        print(f'played {self.count}', flush=True)

    def close(self):
        print(f'closed {self.count}', flush=True)


RawInputStream = RawOutputStream = Device
original = subprocess.Popen


def offline(command, **kwargs):
    assert command[0:2] == ['ssh', '-T'] and '-oStrictHostKeyChecking=yes' in command
    assert '-oClearAllForwardings=yes' in command and '-oForwardAgent=no' in command
    return original([sys.executable, '-I', '-B', 'scripts/voice-stdio.py'], **kwargs)


if __name__ == '__main__':
    if SPEECH:
        samples = sys.stdin.buffer.read(480001)
        assert 640 < len(samples) <= 480000
        samples += bytes(-len(samples) % 640)
    endpoint = runpy.run_path('scripts/voice-desktop.py')
    with patch.dict(sys.modules, sounddevice=sys.modules[__name__]), patch('builtins.input', return_value='yes'), \
            patch.object(subprocess, 'Popen', offline):
        endpoint['main']('spark-fixture', '/fixture/voice-stdio.py')
