#!/usr/bin/env python3
"""按稿件和阶段运行检查。--json 保留每项的适用范围、状态、退出码及证据。"""
import argparse
import glob
import json
from pathlib import Path
import subprocess
import sys

from check_context import PASS, FAIL, ERROR, NOT_APPLICABLE, UNVERIFIED, REVIEW

HERE = Path(__file__).resolve().parent
CHECKS = {
    'symbols': True, 'facts': True, 'structure': True, 'draft': True,
    'image-layout': True, 'thesis': False, 'texture': False, 'quality': False,
    'topic-align': False, 'prohibited': False, 'experience': True,
}
STAGES = {
    'draft': ['symbols', 'facts', 'experience', 'structure', 'thesis', 'texture', 'quality', 'topic-align'],
    'review': ['symbols', 'facts', 'experience', 'structure', 'thesis', 'texture', 'quality', 'topic-align', 'prohibited', 'draft'],
    'layout': ['symbols', 'image-layout'],
}
LABEL = {'passed': '已检查通过', 'failed': '未通过', 'not_applicable': '不适用',
         'unverified': '未核验', 'review': '需复看', 'error': '检查失败'}


def run_one(name, directory, stage):
    script = HERE / f'check-{name}.py'
    if not script.is_file():
        return ERROR, f'缺少检查脚本 {script.name}'
    cmd = [sys.executable, '-X', 'utf8', str(script), str(directory)]
    if name == 'symbols':
        cmd.extend(['--stage', stage])
    if name == 'thesis':
        cmd.append('--all')
    process = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace')
    return process.returncode, (process.stdout + process.stderr).strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dirs', nargs='+')
    parser.add_argument('--stage', required=True, choices=STAGES)
    parser.add_argument('--hard-only', action='store_true')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    dirs = []
    for item in args.dirs:
        matches = glob.glob(item) if glob.has_magic(item) else [item]
        if not matches:
            parser.error(f'没有匹配的草稿目录 {item}')
        for path in matches:
            if not (Path(path) / 'draft.md').is_file():
                parser.error(f'缺少 draft.md：{path}')
            if path not in dirs:
                dirs.append(path)

    results = []
    for directory in dirs:
        for name in STAGES[args.stage]:
            hard = CHECKS[name]
            if args.hard_only and not hard:
                continue
            rc, detail = run_one(name, directory, args.stage)
            status = {PASS: 'passed', FAIL: 'failed' if hard else 'review',
                      NOT_APPLICABLE: 'not_applicable', UNVERIFIED: 'unverified',
                      REVIEW: 'review'}.get(rc, 'error')
            results.append(dict(check=name, dir=directory, hard=hard, rc=rc,
                                status=status, ok=status == 'passed', detail=detail))
            if not args.json:
                print(f'\n{directory} · {name} · {LABEL[status]}\n{detail}')
    failed = list(dict.fromkeys(r['check'] for r in results if r['hard'] and
                                r['status'] in {'error', 'failed', 'unverified'}))
    report = dict(stage=args.stage, dirs=dirs, results=results, hard_failed=failed,
                  passed=not failed, all_checked=all(r['status'] == 'passed' for r in results))
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif failed:
        print('\n硬门禁未满足：' + '、'.join(failed))
    else:
        print('\n已执行的硬检查未发现阻断项。各项核验范围和待复看内容见上。')
    return int(bool(failed))


if __name__ == '__main__':
    sys.exit(main())
