#!/usr/bin/env python3
"""Single-use Spark end of a no-PTY desktop SSH channel. No socket listener."""
import json
import os
import select
import signal
import tempfile
import time
from contextlib import suppress


def forward(rx, tx):
    # At most one buffered chunk per direction. Never block the opposite pipe.
    routes = {0: rx, tx: 1}
    for fd in (0, 1, rx, tx):
        os.set_blocking(fd, False)
    pending = {}
    deadline = time.monotonic() + 120
    while True:
        timeout = deadline - time.monotonic()
        if timeout <= 0:
            return
        sources = [src for src, dst in routes.items() if dst not in pending]
        readers, writers, _ = select.select(sources, list(pending), [], timeout)
        for src in readers:
            chunk = os.read(src, 16384)
            if not chunk:
                return
            pending[routes[src]] = chunk
            if src == tx:
                deadline = time.monotonic() + 1800
        for dst in writers:
            chunk = pending.pop(dst)
            n = os.write(dst, chunk)
            if n < len(chunk):
                pending[dst] = chunk[n:]


def main():
    directory = tempfile.mkdtemp(prefix='pi-voice-', dir='/tmp')
    rx, tx = [os.path.join(directory, name) for name in ('rx', 'tx')]
    try:
        os.mkfifo(rx, 0o600)
        os.mkfifo(tx, 0o600)
        # Linux O_RDWR keeps rx alive until the operator attaches from Pi. O_NOFOLLOW
        # blocks a symlink swap of the private FIFO before the operator attaches.
        rfd = os.open(rx, os.O_RDWR | os.O_NOFOLLOW)
        with os.fdopen(rfd, 'r+b', buffering=0) as reader:
            wfd = os.open(tx, os.O_RDONLY | os.O_NONBLOCK)
            try:
                print(json.dumps({'path': directory}), flush=True)
                forward(reader.fileno(), wfd)
            finally:
                os.close(wfd)
    finally:
        for path in (rx, tx):
            with suppress(OSError):
                os.unlink(path)
        for path in (os.path.join(directory, 'claimed'), directory):
            with suppress(OSError):
                os.rmdir(path)


if __name__ == '__main__':
    def exit_relay(*_):
        raise SystemExit(0)

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, exit_relay)

    try:
        main()
    except OSError:
        raise SystemExit('Desktop link closed') from None
