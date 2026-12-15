#!/usr/bin/env python3
"""打印已建草稿的连续创作指令，供每日任务调用。"""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('draft_id', type=int)
    args = parser.parse_args()
    tools = Path(__file__).resolve().parent
    payload = base64.b64encode(b'{"op":"list-drafts"}').decode('ascii')
    result = subprocess.run([sys.executable, '-X', 'utf8', str(tools / 'workbench-db.py'),
                             'api', '--payload', payload], capture_output=True, check=True)
    rows = json.loads(result.stdout)['drafts']
    draft = next((row for row in rows if row['id'] == args.draft_id), None)
    if draft is None:
        parser.error(f'找不到草稿 #{args.draft_id}')
    if draft['status'] not in {'queued', 'draft', 'polished', 'reviewed'}:
        parser.error(f"草稿状态为 {draft['status']}，已超出自动写作范围")
    renderer = tools.parent / 'lib' / 'writing-prompt.cjs'
    script = "const row = JSON.parse(require('node:fs').readFileSync(0, 'utf8')); process.stdout.write(require(process.argv[1])(row) + '\\n')"
    return subprocess.run(['node', '-e', script, str(renderer)],
                          input=json.dumps(draft, ensure_ascii=False).encode('utf-8')).returncode


if __name__ == '__main__':
    sys.exit(main())
