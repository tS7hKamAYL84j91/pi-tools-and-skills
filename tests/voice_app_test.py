"""Local launcher integration: synthetic terminal, real relay, fake speech executables."""
import base64
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest


ENGINES = None
if __name__ == '__main__' and sys.argv[1:2] == ['--real-engines']:
    ENGINES = Path(sys.argv[2])
    del sys.argv[1:3]


class Terminal(unittest.TestCase):
    def launch(self, consent, mode='--local-readback'):
        self.master, slave = pty.openpty()
        self.addCleanup(os.close, self.master)
        self.addCleanup(os.close, slave)
        command = ['node', 'voice-app/index.ts', mode]
        env = {'PATH': os.environ['PATH']}
        if mode == 'fixture':
            command = ['node', 'tests/voice-pi-fixture.mjs']
            env.update(HOME='/nonexistent', PI_OFFLINE='1')
        self.app = self.enterContext(subprocess.Popen(
            [*command, self.bundle, self.directory],
            stdin=slave, stderr=slave, stdout=subprocess.DEVNULL, env=env))
        self.addCleanup(self.app.kill)
        os.write(self.master, consent + b'\n')

    def prompt(self, expected):
        output = b''
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(output) < 16384:
            if select.select([self.master], [], [], 0.2)[0]:
                output += os.read(self.master, 2048)
                match = re.search(rb'Reply \[([a-f0-9]{6,})\]: ', output)
                if match:
                    self.assertTrue(expected in output.lower(), 'unexpected transcript or prompt')
                    return match[1]
            elif self.app.poll() is not None:
                break
        self.fail('missing reviewed prompt')


class LocalReadback(Terminal):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.addCleanup(tmp.cleanup)
        self.bundle = Path(tmp.name)
        for name in ('model.bin', 'voice.onnx', 'voice.onnx.json'):
            (self.bundle / name).touch(mode=0o600)
        for name, body in [('whisper-cli', 'test "$6" = -; test "$(/usr/bin/head -c4)" = RIFF; /usr/bin/cat >/dev/null; echo amber'),
                           ('piper', 'test "$3" = --output_raw; read -r text; test "$text" = amber; printf AB')]:
            path = self.bundle / name
            path.write_text('#!/bin/sh\nset -eu\n' + body + '\n')
            path.chmod(0o700)
        self.relay = self.enterContext(subprocess.Popen(
            [sys.executable, '-I', '-B', 'scripts/voice-stdio.py'], env={},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0))
        self.addCleanup(self.relay.terminate)
        self.directory = self.receive()['path']

    def receive(self):
        self.assertTrue(select.select([self.relay.stdout], [], [], 4)[0], 'relay timeout')
        return json.loads(self.relay.stdout.readline())

    def send(self, **frame):
        self.relay.stdin.write((json.dumps(frame) + '\n').encode())

    def recording(self, mode='--local-readback'):
        self.launch(b'LISTEN', mode)
        self.assertEqual(self.receive()['type'], 'hello')
        self.send(type='ready', version=1)
        request = self.receive()
        self.assertTrue(request['continuous'])
        return request['id']

    @unittest.skipUnless(
        shutil.which('node') and
        (Path(shutil.which('node')).resolve().parent.parent /
         'lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js').is_file(),
        'needs the installed Pi SDK')
    def test_isolated_pi_color_correction_without_per_turn_input(self):
        mic = self.recording('fixture')
        progress = b''
        for phrase, color in [('my favorite color is blue', 'blue'),
                              ('actually my favorite color is green', 'green'),
                              ('what is my favorite color', 'green')]:
            (self.bundle / 'whisper-cli').write_text(f'#!/bin/sh\n/usr/bin/cat >/dev/null\necho "{phrase}"\n')
            (self.bundle / 'piper').write_text('#!/bin/sh\nread -r text\n'
                                               f'test "$text" = "Your favorite color is {color}." || exit 1\nprintf AB\n')
            # Deliver the previous ACK and the next onset in one atomic pipe write.
            onset = dict(type='mic', id=mic, at=1020, pcm=base64.b64encode(b'\x00\x08' * 320).decode())
            self.relay.stdin.write(progress + (json.dumps(onset) + '\n').encode() * 4)
            for i in range(42):
                self.send(type='mic', id=mic, at=1100 + 20 * i, pcm=base64.b64encode(bytes(640)).decode())
            play = self.receive()
            self.assertEqual(play['pcm'], 'QUI=')
            progress = (json.dumps(dict(type='progress', id=play['id'], index=0, at=2000)) + '\n').encode()
        self.relay.stdin.write(progress)
        self.stop()

    def test_stop_idle_capture(self):
        self.recording()
        self.stop()

    def test_stop_during_playback(self):
        self.readback()
        self.stop()

    def test_readback_then_stop(self):
        self.send(type='progress', id=self.readback(), index=0, at=1000)
        self.stop()

    def test_cancel_and_supersede_review(self):
        mic = self.recording('--reviewed')
        self.phrase(mic)
        first = self.prompt(b'amber')
        os.write(self.master, b'\n')
        self.phrase(mic)
        second = self.prompt(b'amber')
        self.phrase(mic)
        current = self.prompt(b'amber')
        for old in (first, second):
            os.write(self.master, old + b' amber\n')
            self.assertEqual(self.prompt(b'ignored stale'), current)
        self.assertFalse(select.select([self.relay.stdout], [], [], 0.1)[0])
        os.write(self.master, current + b' amber\n')
        self.assertEqual(self.receive()['pcm'], 'QUI=')
        self.stop()

    def test_stop_during_review(self):
        self.phrase(self.recording('--reviewed'))
        self.prompt(b'amber')
        self.stop()

    def phrase(self, mic):
        for i in range(46):
            pcm = b'\x00\x08' * 320 if i < 4 else bytes(640)
            self.send(type='mic', id=mic, at=20 * (i + 1), pcm=base64.b64encode(pcm).decode())

    def readback(self):
        self.phrase(self.recording())
        play = self.receive()
        self.assertEqual((play['type'], play['last'], play['pcm']), ('play', True, 'QUI='))
        return play['id']

    def stop(self):
        self.app.send_signal(signal.SIGINT)
        self.assertEqual(self.app.wait(timeout=4), 0)
        self.assertEqual(self.relay.wait(timeout=4), 0)
        self.assertFalse(Path(self.directory).exists())

    def test_refusal_never_claims_endpoint(self):
        self.launch(b'no')
        self.assertEqual(self.app.wait(timeout=4), 0)
        self.assertFalse((Path(self.directory) / 'claimed').exists())

    def test_writable_engine_rejected_before_claim(self):
        (self.bundle / 'piper').chmod(0o777)
        self.launch(b'LISTEN')
        self.assertNotEqual(self.app.wait(timeout=4), 0)
        self.assertFalse((Path(self.directory) / 'claimed').exists())


@unittest.skipUnless(ENGINES, 'opt in with --real-engines /absolute/trusted/bundle')
class RealSpeech(Terminal):
    def test_two_reviewed_turns_over_desktop_helper(self):
        self.bundle = ENGINES
        self.assertTrue(self.bundle.is_absolute())
        def convert(command, data):
            return subprocess.run(command, input=data, env={'OMP_NUM_THREADS': '2'}, timeout=25,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True).stdout
        sample = convert([self.bundle / 'piper', '--model', self.bundle / 'voice.onnx', '--output_raw'],
                         b'The quick brown fox jumps over the lazy dog.\n')
        pcm = convert(['/usr/bin/gst-launch-1.0', '-q', 'fdsrc', 'fd=0', '!',
                       'audio/x-raw,format=S16LE,channels=1,rate=22050,layout=interleaved', '!',
                       'audioresample', '!', 'audio/x-raw,rate=16000', '!', 'fdsink', 'fd=1'], sample)
        helper = self.enterContext(subprocess.Popen(
            [sys.executable, '-I', '-B', 'tests/voice_desktop_fixture.py', 'speech'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={'PATH': os.environ['PATH']}, bufsize=0))
        self.addCleanup(helper.kill)
        self.assertEqual(helper.stdin.write(pcm), len(pcm))
        helper.stdin.close()
        def line():
            self.assertTrue(select.select([helper.stdout], [], [], 15)[0], 'desktop timeout')
            return helper.stdout.readline().strip()
        self.directory = line().split()[-1].decode()
        self.launch(b'LISTEN', '--reviewed')
        self.assertEqual(line(), b'capturing')
        for reply in (b'First answer.', b'Second answer.'):
            code = self.prompt(b'the quick brown fox jumps over the lazy dog')
            os.write(self.master, code + b' ' + reply + b'\n')
            self.assertRegex(line(), rb'^played [1-9]\d+$')
            self.assertRegex(line(), rb'^closed [1-9]\d+$')
        self.app.send_signal(signal.SIGINT)
        self.assertEqual(self.app.wait(timeout=5), 0)
        self.assertEqual(helper.wait(timeout=5), 0)
        self.assertFalse(Path(self.directory).exists())


if __name__ == '__main__':
    unittest.main()
