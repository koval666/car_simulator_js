import argparse
import json
import os
import time
import uuid
from pathlib import Path

HOME = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex')


def decision(used, window):
    if any(type(v) is not int or v <= 0 for v in (used, window)):
        raise RuntimeError('Missing or invalid current context usage')
    return 100 * used > 45 * window


def usage_text(used, window):
    compact = decision(used, window)
    return (f'context {used}/{window} ({used/window:.2%}), '
            f'main_pause={100*used >= 45*window}, replace_after_task={compact}')


def inspect_session(tid):
    tid = str(uuid.UUID(tid))
    files = list((HOME / 'sessions').rglob(f'*-{tid}.jsonl'))
    if len(files) != 1:
        raise RuntimeError('Expected a single local session file')
    inspect_file(files[0])


def inspect_children(parent):
    parent = str(uuid.UUID(parent))
    cutoff = time.time() - 86400
    found = 0
    for path in (HOME / 'sessions').rglob('rollout-*.jsonl'):
        try:
            if path.stat().st_mtime < cutoff:
                continue
            with path.open('rb') as stream:
                header = stream.readline(2*1024*1024)
            if parent.encode() not in header:
                continue
            meta = json.loads(header)['payload']
            spawn = meta['source']['subagent']['thread_spawn']
            if spawn['parent_thread_id'] != parent:
                continue
            tid = str(uuid.UUID(meta['id']))
            if not path.name.endswith('-'+tid+'.jsonl'):
                continue
        except (OSError, ValueError, KeyError, TypeError):
            continue
        found += 1
        print(tid, end=' ')
        try:
            inspect_file(path)
        except (RuntimeError, OSError, KeyError, TypeError):
            print('no measurement yet')
    if not found:
        print('No recent direct child sessions found')


def inspect_file(path):
    with path.open('rb') as stream:
        stream.seek(max(0, path.stat().st_size - 8*1024*1024))
        for line in reversed(stream.read().splitlines()):
            if b'"token_count"' not in line[:180]:
                continue
            try:
                event = json.loads(line)
            except ValueError:
                continue
            p = event.get('payload') or {}
            if event.get('type') == 'event_msg' and p.get('type') == 'token_count' and p.get('info'):
                info = p['info']
                print(event['timestamp'], usage_text(info['last_token_usage']['total_tokens'],
                                                     info['model_context_window']))
                return
    raise RuntimeError('No recent context measurement')



if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['status', 'children'])
    parser.add_argument('--thread', default=os.environ.get('CODEX_THREAD_ID'))
    args = parser.parse_args()
    if not args.thread:
        parser.error('Provide --thread UUID or CODEX_THREAD_ID')
    try:
        (inspect_session if args.mode == 'status' else inspect_children)(args.thread)
    except (ValueError, RuntimeError, OSError, KeyError, TypeError) as exc:
        print('context unknown:', exc)
        raise SystemExit(1)
