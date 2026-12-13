"""Run with python3 -B tests/project-web/offline_test.py; no service required."""
import json
from pathlib import Path
import runpy
import tempfile
import unittest

EXT = Path(__file__).resolve().parents[2] / 'extensions/pi-project-web'
render = runpy.run_path(str(EXT / 'render-unit.py'))['render']
counts = runpy.run_path(str(EXT / 'usage.py'))['counts']


class OfflineTests(unittest.TestCase):
    def test_only_private_canonical_storage(self):
        template = 'Network=none\nVolume=%h/.local/share/coas/project-web:/data:Z\n'
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            data = base / 'content'
            data.mkdir(mode=0o700)
            self.assertEqual(render(template, str(data)), f'Network=none\nVolume={data}:/data:Z\n')
            (base / 'alias').symlink_to(data)
            for path in ['/', 'relative', str(base / 'alias'), str(data) + ':ro', str(data) + '\nExec=bad']:
                with self.assertRaises(ValueError):
                    render(template, path)
            with self.assertRaises(ValueError):
                render(template * 2, str(data))
            data.chmod(0o755)
            with self.assertRaises(ValueError):
                render(template, str(data))

    def test_direct_and_nested_without_duplicate_or_payload(self):
        def message(**fields):
            return json.dumps({'type': 'message', 'message': fields}).encode()
        call = {'name': 'project_web', 'arguments': {'request': {'action': 'search', 'query': 'do not print'}}}
        nested = {'calls': [dict(call, status='ok')]}
        lines = [message(role='assistant', content=[dict(call, type='toolCall', id='a')]),
                 message(role='toolResult', toolName='project_web', toolCallId='a', timestamp=13, isError=True),
                 message(role='toolResult', toolName='codemode', timestamp=14, details=nested, nestedCalls=nested),
                 message(role='toolResult', toolName='project_web', timestamp=1),
                 message(role='user', content='project_web')]
        self.assertEqual(counts(lines, 10), {'search:ok': 1, 'search:error': 1})


if __name__ == '__main__':
    unittest.main()
