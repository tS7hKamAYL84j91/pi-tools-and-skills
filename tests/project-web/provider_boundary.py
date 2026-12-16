"""Opt-in live Pi boundary test; FOAM_TEST_BIN must point to Foam CLI 0.48.2.
No model or Internet call: a loopback OpenAI-compatible SSE fixture captures HTTP bodies.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import subprocess
import tempfile
import threading

EXTENSION = Path(__file__).resolve().parents[2] / 'extensions/pi-project-web/index.ts'
FOAM = str(Path(os.environ['FOAM_TEST_BIN']).resolve(strict=True))
A, B, HISTORY = 'FOAM_ACTIVE_FIRST_9413', 'FOAM_ACTIVE_SECOND_5071', 'FOAM_READ_HISTORY_6184'
CALLS = [dict(action='read', note='ordinary'), dict(action='activate', note='first'),
         dict(action='activate', note='second'), dict(action='activate')]
requests = []


class Provider(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        index = len(requests)
        requests.append(payload)
        meta = dict(id=f'fixture-{index}', object='chat.completion.chunk', created=1, model='fixture')
        delta = {'role': 'assistant', 'content': 'Fixture acknowledged.'}
        finish = 'stop'
        if index % 2 == 0 and index // 2 < len(CALLS):
            finish = 'tool_calls'
            delta = {'role': 'assistant', 'tool_calls': [dict(index=0, id=f'call_{index}', type='function',
                     function=dict(name='project_web', arguments=json.dumps({'request': CALLS[index // 2]})))]}
        chunks = [dict(meta, choices=[dict(index=0, delta=delta, finish_reason=None)]),
                  dict(meta, choices=[dict(index=0, delta={}, finish_reason=finish)])]
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for chunk in chunks:
            self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')


def main():
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='project-web-provider-') as tmp, ThreadingHTTPServer(('127.0.0.1', 0), Provider) as server:
        base = Path(tmp)
        vault = base / 'vault'
        vault.mkdir()
        subprocess.run(['/usr/bin/git', '-C', str(vault), 'init', '-q', '--template='], check=True)
        for name, content in [('first', A), ('second', B), ('ordinary', HISTORY)]:
            (vault / f'{name}.md').write_text(f'# {name}\n\n{content}\n')
        agent = base / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'projectWeb': {'vault': str(vault)}}))
        (agent / 'models.json').write_text(json.dumps({'providers': {'probe': {
            'baseUrl': f'http://127.0.0.1:{server.server_port}/v1', 'api': 'openai-completions',
            'apiKey': 'fixture-not-a-secret', 'models': [{'id': 'fixture'}]}}}))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = {**os.environ, 'PI_CODING_AGENT_DIR': str(agent), 'PROJECT_WEB_ENABLED': '1',
               'PROJECT_WEB_FOAM_BIN': FOAM, 'PROJECT_WEB_FOAM_WRITE': '0', 'FOAM_TELEMETRY': '0',
               'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost'}
        for key in ('PI_PANOPTICON_PARENT_ID', 'PI_PANOPTICON_SPAWN_NAME'):
            env.pop(key, None)
        session = base / 'fixture.jsonl'
        with (base / 'stderr').open('w+') as stderr:
            child = subprocess.Popen(['pi', '--offline', '--mode', 'rpc', '--provider', 'probe', '--model', 'fixture',
                                      '--session', str(session), '-ne', '-e', str(EXTENSION)], cwd=base, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True)
            events = queue.Queue()
            def collect():
                for line in child.stdout:
                    try:
                        events.put(json.loads(line))
                    except ValueError:
                        continue
                events.put({'type': 'eof'})
            threading.Thread(target=collect, daemon=True).start()
            try:
                for i, action in enumerate(('ordinary reading', 'first selection', 'second selection', 'clear evidence')):
                    child.stdin.write(json.dumps({'type': 'prompt', 'id': f'prompt-{i}', 'message': action}) + '\n')
                    child.stdin.flush()
                    while True:
                        event = events.get(timeout=15)
                        assert event['type'] != 'eof', 'Pi exited early'
                        assert event.get('success') is not False, event
                        if event['type'] == 'agent_settled':
                            break
                assert len(requests) == 8, f'expected eight ordinary requests, got {len(requests)}'
                bodies = [json.dumps(body['messages']) for body in requests]
                assert all(HISTORY in bodies[i] for i in range(1, 8)), 'ordinary read was not durable context'
                assert A not in bodies[1] and B not in bodies[1], 'selection activated implicitly'
                assert A in bodies[3] and B not in bodies[3], 'first activation missing'
                assert A not in bodies[5] and B in bodies[5], 'second activation did not replace'
                assert A not in bodies[7] and B not in bodies[7], 'clear did not remove evidence'
                history = session.read_text()
                assert HISTORY in history and A not in history and B not in history, 'active evidence was persisted'
            finally:
                child.terminate()
                child.wait(timeout=5)
                server.shutdown()
        print('PASS: read, activate, replace, clear at actual outbound HTTP boundary; unchanged durable history')


if __name__ == '__main__':
    main()
