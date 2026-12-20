"""Hermetic tests for scripts/voice-stdio.py (stdlib only, no live SSH).

Run: python3 -B tests/voice_stdio_test.py synthetic
"""
import json
import os
import re
import select
import runpy
from unittest.mock import MagicMock, patch
import threading
import stat
import subprocess
import sys
import unittest

SCRIPT = os.path.normpath(os.path.join(
    os.path.dirname(__file__), '..', 'scripts', 'voice-stdio.py'))
DIR_RE = re.compile(r'^/tmp/pi-voice-[a-z0-9_]{8}$')


def read_n(fd, n, timeout=15.0):
    out = b''
    while len(out) < n:
        r, _, _ = select.select([fd], [], [], timeout)
        if not r:
            raise TimeoutError('read timed out')
        chunk = os.read(fd, n - len(out))
        if not chunk:
            raise EOFError('unexpected EOF')
        out += chunk
    return out


def read_line(fd, timeout=15.0):
    """Read one line byte-wise so we never over-read into forwarded data."""
    out = b''
    while not out.endswith(b'\n'):
        out += read_n(fd, 1, timeout)
    return out.decode().rstrip('\n')


class EndpointGuardTest(unittest.TestCase):
    def test_rejects_unsafe_destination_or_refusal_without_ssh(self):
        main = runpy.run_path(os.path.join(os.path.dirname(SCRIPT), 'voice-desktop.py'))['main']
        with patch.dict(sys.modules, sounddevice=object()), patch('builtins.input', return_value='no'), \
                patch('subprocess.Popen') as launch:
            with self.assertRaises(ValueError):
                main('-other', '/repo/scripts/voice-stdio.py')
            with self.assertRaises(ValueError):
                main('spark', '/repo/shell;cmd/voice-stdio.py')
            main('spark', '/repo/scripts/voice-stdio.py')
            launch.assert_not_called()

    def test_shutdown_while_mic_read_pending_or_ssh_stdin_broken(self):
        main = runpy.run_path(os.path.join(os.path.dirname(SCRIPT), 'voice-desktop.py'))['main']
        for broken in (False, True):
            with self.subTest(broken=broken):
                eof, reading, release = threading.Event(), threading.Event(), threading.Event()
                proc, device = MagicMock(), MagicMock()
                lines = iter([b'{"path":"/tmp/pi-voice-abcdefgh"}\n',
                              b'{"type":"hello","version":1}\n',
                              b'{"type":"record","id":1,"continuous":true}\n'])

                def readline(_):
                    line = next(lines, None)
                    if line is None:
                        if not eof.wait(3):
                            raise TimeoutError('SSH stdout still open')
                        return b''
                    return line

                workers = []
                def read(size):
                    workers.append(threading.current_thread())
                    reading.set()
                    release.wait(3)
                    return bytes(size * 2), False

                proc.stdout.readline.side_effect = readline
                proc.terminate.side_effect = eof.set
                device.RawInputStream.return_value.__enter__.return_value.read.side_effect = read
                if broken:
                    proc.stdin.flush.side_effect = [None, BrokenPipeError()]
                    proc.stdin.close.side_effect = BrokenPipeError()
                with patch('builtins.input', return_value='yes'), patch('builtins.print'), \
                        patch.dict(sys.modules, sounddevice=device), patch('subprocess.Popen', return_value=proc), \
                        patch('threading.excepthook') as failure:
                    runner = threading.Thread(target=main, args=('spark', '/repo/scripts/voice-stdio.py'))
                    runner.start()
                    self.assertTrue(reading.wait(2))
                    (release if broken else eof).set()
                    runner.join(2)
                    release.set()
                    self.assertFalse(runner.is_alive())
                    workers[0].join(2)
                    self.assertFalse(workers[0].is_alive())
                    failure.assert_not_called()
                self.assertEqual(len(workers), 1)
                self.assertEqual(proc.stdin.write.call_count, 2 if broken else 1)
                proc.stdin.close.assert_called_once()
                if broken:
                    proc.terminate.assert_called_once()

    def test_idle_deadline_before_and_after_hello(self):
        forward = runpy.run_path(SCRIPT)['forward']
        with patch('os.set_blocking'), patch('os.read', return_value=b'hello'), \
                patch('time.monotonic', side_effect=[0, 0, 1, 2, 1802]), \
                patch('select.select', side_effect=[([4], [], []), ([], [], [])]) as poll:
            forward(3, 4)
            self.assertEqual([call.args[-1] for call in poll.call_args_list], [120, 1799])


class VoiceStdioTest(unittest.TestCase):

    def setUp(self):
        self.proc = subprocess.Popen(
            [sys.executable, '-B', SCRIPT],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.rx = self.tx = None

    def tearDown(self):
        for fd in (self.rx, self.tx):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait()
        if self.proc.stdout:
            self.proc.stdout.close()
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()

    def test_bidirectional_eof_and_cleanup(self):
        line = read_line(self.proc.stdout.fileno())
        cfg = json.loads(line)
        d = cfg['path']
        self.assertRegex(d, DIR_RE)

        # Permissions: dir 0700, FIFOs 0600.
        self.assertEqual(stat.S_IMODE(os.stat(d).st_mode), 0o700)
        for name in ('rx', 'tx'):
            st = os.stat(os.path.join(d, name))
            self.assertTrue(stat.S_ISFIFO(st.st_mode))
            self.assertEqual(stat.S_IMODE(st.st_mode), 0o600)

        # Act as Pi: read rx, write tx. Both opens already have their peer
        # (relay holds rx O_RDWR and tx O_RDONLY), so neither blocks.
        self.rx = os.open(os.path.join(d, 'rx'), os.O_RDONLY)
        self.tx = os.open(os.path.join(d, 'tx'), os.O_WRONLY)

        # desktop -> Pi: relay stdin -> rx
        payload = b'hello from desktop \x00\xff' * 100
        os.write(self.proc.stdin.fileno(), payload)
        self.assertEqual(read_n(self.rx, len(payload)), payload)

        # Pi -> desktop: tx -> relay stdout (2k > 16k input chunk)
        reply = b'hello from pi' * 1500
        os.write(self.tx, reply)
        self.assertEqual(read_n(self.proc.stdout.fileno(), len(reply)), reply)

        os.mkdir(os.path.join(d, 'claimed'), 0o700)
        # stdin EOF -> relay tears down and exits cleanly.
        self.proc.stdin.close()
        self.assertEqual(self.proc.wait(timeout=15), 0)

        # Cleanup includes the empty single-use claim.
        self.assertFalse(os.path.exists(os.path.join(d, 'rx')))
        self.assertFalse(os.path.exists(os.path.join(d, 'tx')))
        self.assertFalse(os.path.exists(d))



if __name__ == '__main__':
    sys.argv = [sys.argv[0]]  # tolerate trailing 'synthetic'
    unittest.main(verbosity=2)
