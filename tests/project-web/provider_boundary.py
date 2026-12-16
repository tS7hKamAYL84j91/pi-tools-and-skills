"""Opt-in live Pi boundary test; FOAM_TEST_BIN must point to Foam CLI 0.48.2.
No model or Internet call: a loopback OpenAI-compatible SSE fixture captures HTTP bodies.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import shlex
import subprocess
import tempfile
import threading

EXTENSION = Path(__file__).resolve().parents[2] / 'extensions/pi-project-web/index.ts'
FOAM = str(Path(os.environ['FOAM_TEST_BIN']).resolve(strict=True))
A, B, HISTORY, EDITED = 'FOAM_ACTIVE_FIRST_9413', 'FOAM_ACTIVE_SECOND_5071', 'FOAM_READ_HISTORY_6184', 'FOAM_ACTIVE_EDITED_3273'
CALLS = [dict(action='read', note='ordinary'), dict(action='activate', path='first.md'),
         dict(action='activate', path='broken.md'), dict(action='activate', path='../outside.md'),
         dict(action='activate', path='alias.md'), dict(action='activate', path='oversize.md'),
         dict(action='read', note='ordinary'), dict(action='activate', path='first.md'),
         dict(action='activate', path='second.md'), dict(action='activate', path=None),
         dict(action='activate', path='second.md'), dict(action='search', query='rdinar'),
         dict(action='search', query='--workspace'), dict(action='links', note='ordinary'),
         dict(action='search', scope='content', query='nested-marker-281'),
         dict(action='activate', path='composition.md'), dict(action='activate', path='cycle.md'),
         dict(action='locate'), None]
UNLINKED = 'unlinked discovery phrase 3611'
PAPER = 'Kirsh and Maglio, On Distinguishing Epistemic from Pragmatic Action, https://doi.org/10.1207/s15516709cog1804_1'
EPISTEMIC = 'Early Rotations for Discovery (pp. 527–529): rotating a partially visible Tetris piece exposed its shape 150–300 ms before it would otherwise emerge.'
PRAGMATIC = 'A competing account treats the same rotation as orienting the piece for its chosen placement; compare how often players rotate when the visible shape and column are ambiguous.'
requests = []


class Provider(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        index = len(requests)
        requests.append(payload)
        if index == 12:
            (self.server.vault / 'first.md').write_text(f'# Modified first\n\n{EDITED}\n')
        meta = dict(id=f'fixture-{index}', object='chat.completion.chunk', created=1, model='fixture')
        delta = {'role': 'assistant', 'content': 'Fixture acknowledged.'}
        finish = 'stop'
        if index % 2 == 0 and index // 2 < len(CALLS):
            finish = 'tool_calls'
            call = CALLS[index // 2]
            if call is None:
                location = next(m['content'] for m in reversed(payload['messages']) if m['role'] == 'tool')
                root = json.loads(location)['root']
                command = shlex.join(['rg', '-F', '--', UNLINKED, root])
                name, arguments = 'bash', {'command': command}
            else:
                name, arguments = 'project_web', {'request': call}
            delta = {'role': 'assistant', 'tool_calls': [dict(index=0, id=f'call_{index}', type='function',
                     function=dict(name=name, arguments=json.dumps(arguments)))]}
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
        vault = base / 'vault with spaces'
        vault.mkdir()
        subprocess.run(['/usr/bin/git', '-C', str(vault), 'init', '-q', '--template='], check=True)
        first = f'{A}\n\n{PAPER}\n\n{EPISTEMIC}\n\n{PRAGMATIC}'
        second = f'{B}\n\n{PAPER}\n\n{PRAGMATIC}\n\n{EPISTEMIC}'
        for name, content in [('first', first), ('second', second), ('ordinary', first.replace(A,HISTORY,1) + '\n\n[[excerpt]]'),
                              ('broken', '![[missing#^block]]'), ('oversize', 'x' * 16001),
                              ('composition', '![[excerpt#^chosen]]'), ('cycle', '![[cycle]]'),
                              ('excerpt', 'nested-marker-281 ^chosen\n\nUNSELECTED_281')]:
            (vault / f'{name}.md').write_text(f'# {name}\n\n{content}\n')
        (vault / 'AGENTS.md').write_text('VAULT_GUIDE_NOT_INJECTED_332')
        (vault / 'unlinked.md').write_text(UNLINKED)
        (base / 'outside.md').write_text('OUTSIDE_MARKER_SHOULD_NOT_ESCAPE')
        (vault / 'alias.md').symlink_to(base / 'outside.md')
        subprocess.run(['/usr/bin/git','-C',str(vault),'add','--','first.md'],check=True)
        subprocess.run(['/usr/bin/git','-C',str(vault),'-c','user.name=Fixture','-c','user.email=fixture@local.invalid','-c','commit.gpgsign=false','commit','-qm','initial'],check=True)
        server.vault = vault
        agent = base / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'projectWeb': {'vault': str(vault)}}))
        (agent / 'models.json').write_text(json.dumps({'providers': {'probe': {
            'baseUrl': f'http://127.0.0.1:{server.server_port}/v1', 'api': 'openai-completions',
            'apiKey': 'fixture-not-a-secret', 'models': [{'id': 'fixture', 'contextWindow': 128000, 'maxTokens': 4096}]}}}))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = {**os.environ, 'PI_CODING_AGENT_DIR': str(agent), 'PROJECT_WEB_ENABLED': '1',
               'PROJECT_WEB_FOAM_BIN': FOAM, 'PROJECT_WEB_FOAM_WRITE': '0', 'FOAM_TELEMETRY': '0',
               'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost'}
        for key in ('PI_PANOPTICON_PARENT_ID', 'PI_PANOPTICON_SPAWN_NAME'):
            env.pop(key, None)
        session = base / 'fixture.jsonl'
        def run(steps, stderr):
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
                for i in steps:
                    child.stdin.write(json.dumps({'type': 'prompt', 'id': f'prompt-{i}', 'message': f'fixture step {i}'}) + '\n')
                    child.stdin.flush()
                    while True:
                        event = events.get(timeout=15)
                        assert event['type'] != 'eof', 'Pi exited early'
                        assert event.get('success') is not False, event
                        if event['type'] == 'agent_settled':
                            break
            finally:
                child.terminate()
                child.wait(timeout=5)
        try:
            with (base / 'stderr').open('w+') as stderr:
                run(range(len(CALLS)),stderr)
                assert len(requests) == 2 * len(CALLS), f'expected paired requests, got {len(requests)}'
                run([len(CALLS)],stderr)
        finally:
            server.shutdown()
        assert len(requests) == 2 * len(CALLS) + 1, 'restart did not yield one ordinary call'
        bodies = [json.dumps(body['messages']) for body in requests]
        def active_text(req):
            for message in req['messages']:
                content = message.get('content') or ''
                pieces = [content] if isinstance(content,str) else [part.get('text','') for part in content if isinstance(part,dict)]
                for piece in pieces:
                    if piece.startswith('Project Web active evidence'):
                        return piece
            return ''
        active = [active_text(req) for req in requests]
        assert all(HISTORY in body for body in bodies[1:]), 'ordinary read was not durable context'
        assert not active[1] and A not in bodies[1], 'selection activated implicitly'
        assert active[3].count(A) == 1 and 'gitRevision' in active[3], 'first activation missing committed provenance'
        assert active[3].index(EPISTEMIC) < active[3].index(PRAGMATIC)
        for i, diagnostic in [(5,'Unresolved embed'),(7,'exact relative Markdown path'),(9,'symlinked evidence path'),(11,'exceeds 16000')]:
            assert A in active[i] and diagnostic in bodies[i], f'{diagnostic}: rejection replaced selection'
        assert active[13] == active[3], 'working copy edit changed the snapshot'
        assert EDITED in active[15] and 'modified' in active[15] and A not in bodies[15], 'reactivation provenance missing'
        assert active[17].count(B) == 1 and A not in bodies[17] and EDITED not in bodies[17], 'second activation did not replace'
        assert active[17].index(PRAGMATIC) < active[17].index(EPISTEMIC)
        assert not active[19] and B not in bodies[19], 'clear did not remove evidence'
        assert B in active[21] and not active[-1] and B not in bodies[-1], 'selection leaked through session restart'
        def tool_output(index):
            return next(m['content'] for m in reversed(requests[index]['messages']) if m['role'] == 'tool')
        assert [note['id'] for note in json.loads(tool_output(23))] == ['ordinary'], 'Foam ignored search query'
        assert 'option' in tool_output(25), 'option-like search must fail closed'
        linked = json.loads(tool_output(27))
        assert linked['id'] == 'ordinary' and linked['links']['outgoing'] == ['excerpt'], 'missing outgoing Foam link'
        assert json.loads(tool_output(29)) == [{'path': 'excerpt.md'}], 'content search did not find body'
        receipt = json.loads(tool_output(31))
        assert receipt['sourceCount'] == 2 and 'nested-marker-281' not in tool_output(31)
        assert 'nested-marker-281' in active[31] and 'UNSELECTED_281' not in active[31]
        assert json.loads(tool_output(35)) == {'root': str(vault), 'agentsMd': 'AGENTS.md'}
        assert 'VAULT_GUIDE_NOT_INJECTED_332' not in bodies[35] and active[35] == active[33]
        assert f'unlinked.md:{UNLINKED}' in tool_output(37), 'ordinary file search failed'
        assert 'Cyclic embed' in tool_output(33) and active[33] == active[31]
        assert not any('OUTSIDE_MARKER_SHOULD_NOT_ESCAPE' in b for b in bodies)
        history = session.read_text()
        assert HISTORY in history and all(marker not in history for marker in (A,B,EDITED)), 'active evidence was persisted'
        print('PASS: paper-derived plain Markdown arrangements, ordinary read, immutable activation/replace/reject/clear/restart at outbound HTTP; history unchanged')


if __name__ == '__main__':
    main()
