#!/usr/bin/env python3
"""Count completed Project Web calls in current local Hub sessions, including Codemode."""
import argparse
from collections import Counter
import json
from pathlib import Path
import time

ACTIONS = {'create', 'search', 'read', 'span', 'versions', 'provenance', 'link', 'backlinks', 'quote', 'reusers'}


def action(args):
    request = args.get('request') if isinstance(args, dict) else None
    value = request.get('action') if isinstance(request, dict) else None
    return value if isinstance(value, str) and value in ACTIONS else 'unknown'


def counts(lines, since):
    totals = Counter()
    pending = {}
    for line in lines:
        if b'project_web' not in line:
            continue
        try:
            entry = json.loads(line)
        except (ValueError, UnicodeError):
            totals['unparsed'] += 1
            continue
        if not isinstance(entry, dict) or entry.get('type') != 'message':
            continue
        msg = entry.get('message') or {}
        if msg.get('role') == 'assistant':
            for part in msg.get('content') or []:
                if isinstance(part, dict) and part.get('type') == 'toolCall' and part.get('name') == 'project_web':
                    pending[part.get('id')] = action(part.get('arguments'))
        if msg.get('role') != 'toolResult' or (msg.get('timestamp') or 0) < since:
            continue
        if msg.get('toolName') == 'project_web':
            op = pending.pop(msg.get('toolCallId'), 'unknown')
            totals[op + (':error' if msg.get('isError') else ':ok')] += 1
        for call in (msg.get('nestedCalls') or {}).get('calls', []):
            if call.get('name') == 'project_web':
                op = action(call.get('arguments'))
                totals[op + (':ok' if call.get('status') == 'ok' else ':non-ok')] += 1
    return totals


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--hours', type=int, default=24, help='lookback in current sessions (default 24)')
    args = parser.parse_args()
    if args.hours < 1:
        parser.error('hours must be positive')
    since = (time.time() - args.hours * 3600) * 1000
    report = {}
    for path in sorted((Path.home() / '.pi/agents').glob('[0-9]*-*.json')):
        name = path.stem
        try:
            record = json.loads(path.read_bytes())
            if not Path('/proc', str(int(record['pid']))).is_dir():
                continue
            name = '/'.join(filter(None, [record.get('namespace'), record['name']]))
            if name in report:
                name += '#' + path.stem
            session = Path(record['sessionFile'])
            if not session.is_absolute() or session.is_symlink() or not session.is_file() or session.suffix != '.jsonl':
                raise ValueError('not a session file')
            with session.open('rb') as lines:
                report[name] = counts(lines, since)
        except (OSError, KeyError, ValueError, TypeError, AttributeError):
            report[name] = 'unavailable'
    print(json.dumps(report, sort_keys=True, indent=2))


if __name__ == '__main__':
    main()
