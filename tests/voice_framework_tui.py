"""Only synthetic input and an isolated Pi TUI with no tools or normal sessions."""
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import uuid
import pexpect

ROOT = Path(__file__).resolve().parents[1]


def run(bundle):
    assert bundle.is_absolute()
    with tempfile.TemporaryDirectory(prefix='voice-fixture-', dir=ROOT/'.pi/fusion') as home:
        sid = str(uuid.uuid4())
        events = Path(home, 'events')
        env = dict(HOME=home, PATH=os.environ['PATH'], TERM='xterm-256color', PI_OFFLINE='1', PI_SKIP_VERSION_CHECK='1',
                   VOICE_TEST_ROOT=str(ROOT), VOICE_TEST_ID=sid, VOICE_TEST_BUNDLE=str(bundle))
        p = pexpect.spawn('pi', ['--session-id', sid, '--no-tools', '--no-mcp', '--no-skills', '--no-themes',
                                '--no-context-files', '--no-prompt-templates', '--no-extensions', '--approve',
                                '-e', str(ROOT/'tests/voice-framework-fixture.mjs'), '--provider', 'pipecatfixture',
                                '--model', 'offline'], env=env, cwd=home, encoding='utf-8', dimensions=(40, 160), timeout=24)
        try:
            p.expect('offline', timeout=12)
            time.sleep(1)
            assert events.read_text().strip() == 'ready'
            p.send('/voice-fixture\r')
            for prompt in ['Admit synthetic desktop'] + ['Send to this Pi'] * 3:
                p.expect(prompt)
                p.send('\r')
            deadline = time.monotonic() + 22
            while time.monotonic() < deadline:
                rows = events.read_text().splitlines()
                if rows[-1] in ('closed', 'failed'):
                    break
                time.sleep(.1)
            assert rows[:8] == ['ready', 'start 1', 'submitted 1', 'start 2', 'submitted 2', 'start 3', 'submitted 3', 'delivered 3']
            assert len(rows) == 10 and rows[-1] == 'closed'
            match = re.fullmatch(r'proof (\d+) (\d+) (\d+)', rows[-2])
            assert match
            print('PASS reviewed TUI: 3 turns; thinking superseded; playback interrupted; green recalled; '
                  'partial/clear/final PCM ms:', *match.groups())
        except Exception as exc:
            counts = events.read_text().splitlines() if events.exists() else []
            print('FAIL', type(exc).__name__, 'markers:', [s for s in counts if re.fullmatch(r'(ready|closed|failed|(?:submitted|start|delivered) [123])', s)])
            raise SystemExit(1) from None
        finally:
            p.close(force=True)


if __name__ == '__main__':
    run(Path(sys.argv[1]))
