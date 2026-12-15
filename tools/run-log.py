#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""执行台账读写：定时任务/Agent 用来留痕，界面用来查「今天跑了什么」。

    # 开始（返回 run_id，调用方自己保存）
    python tools/run-log.py start --task auto-write --kind schedule \
        --title "每日自动创作流水线" --source schedule-d52a9737

    # 成功结束
    python tools/run-log.py finish --run-id <id> --status done \
        --summary "写了 2 篇" --detail '{"drafts":[9049,9050]}'

    # 失败结束
    python tools/run-log.py finish --run-id <id> --status failed --error "采集接口 502"

    # 查：今天的执行记录
    python tools/run-log.py list --today
    python tools/run-log.py list --days 3 --json

    # 查：某个 run 的状态
    python tools/run-log.py get --run-id <id>

为什么要有这个（2026-11-28）：
    定时任务跑在 DSH 调度器里，工作台完全看不见执行结果。用户反映
    「不知道今天到底跑没跑、成没成」，只能去会话里翻。

    **只记录，不调度**：触发仍由 DSH 负责（它持久化、能补错过的投递），
    这个脚本只往 run_logs 表写一行痕迹。

设计约束（用户要求：不能影响运作和性能）：
    · 每次调用只写/读一行，毫秒级。
    · 任何异常都以退出码 0 + 提示返回 —— **台账写失败绝不能拖垮定时任务本身**。
      一个记账工具不该有权限让主业务失败。
    · 不参与轮询：只在任务开头/结尾各调一次。
"""
import argparse
import io
import json
import os
import sqlite3
import sys
import uuid
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import ws_path  # noqa: E402

PLUGIN = os.path.dirname(HERE)
WORKSPACE = ws_path.ensure_workspace(PLUGIN)
DB = os.path.join(WORKSPACE, "workbench", "workbench.db")

VALID_TASKS = ("collect", "topic", "auto-write", "bench", "write", "image", "rss", "other")
VALID_STATUS = ("running", "done", "failed", "skipped", "cancelled")


def _now():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _connect():
    """可写连接。表不存在时顺手建出来（防止在旧库上首次调用就崩）。"""
    conn = sqlite3.connect(DB, timeout=5.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS run_logs (
              id          INTEGER PRIMARY KEY AUTOINCREMENT,
              run_id      TEXT NOT NULL, kind TEXT NOT NULL, task TEXT NOT NULL,
              title       TEXT, status TEXT NOT NULL DEFAULT 'running',
              summary     TEXT, detail_json TEXT, error TEXT, source TEXT,
              started_at  TEXT NOT NULL, finished_at TEXT, updated_at TEXT
            )
        """)
        conn.commit()
    except Exception:
        pass
    return conn


def cmd_start(args):
    rid = args.run_id or uuid.uuid4().hex[:16]
    now = _now()
    conn = _connect()
    conn.execute(
        "INSERT INTO run_logs (run_id, kind, task, title, status, source, started_at, updated_at) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (rid, args.kind, args.task, args.title or "", "running",
         args.source or "", now, now))
    conn.commit()
    total = conn.execute("SELECT COUNT(*) n FROM run_logs").fetchone()["n"]
    conn.close()
    if args.json:
        print(json.dumps({"ok": True, "runId": rid, "startedAt": now}, ensure_ascii=False))
    else:
        print(rid)          # 只打 run_id，方便 shell 里 $(...) 取
    return 0


def cmd_finish(args):
    st = args.status
    if st not in VALID_STATUS:
        st = "done"
    now = _now()
    detail = args.detail or ""
    if detail:
        # 允许传 JSON 字符串；不是合法 JSON 就原样存进 detail 的 text 字段
        try:
            json.loads(detail)
        except Exception:
            detail = json.dumps({"text": detail}, ensure_ascii=False)

    conn = _connect()
    row = conn.execute(
        "SELECT id, started_at FROM run_logs WHERE run_id=? ORDER BY id DESC LIMIT 1",
        (args.run_id,)).fetchone()
    if row is None:
        # 没有 start 记录：补一条完整的，别把这次执行弄丢
        conn.execute(
            "INSERT INTO run_logs (run_id, kind, task, title, status, summary, "
            "detail_json, error, source, started_at, finished_at, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (args.run_id, args.kind or "schedule", args.task or "other",
             args.title or "", st, args.summary or "", detail, args.error or "",
             args.source or "", now, now, now))
        conn.commit()
        conn.close()
        if args.json:
            print(json.dumps({"ok": True, "runId": args.run_id, "created": True},
                             ensure_ascii=False))
        else:
            print("已记录（原 run_id 无 start 记录，补建）")
        return 0

    # 算耗时（只写进 summary 前缀，不新增列 —— 加列要迁移，不值当）
    dur = ""
    try:
        t0 = datetime.strptime(row["started_at"], "%Y-%m-%d %H:%M:%S")
        secs = int((datetime.now() - t0).total_seconds())
        dur = "%d分%d秒" % (secs // 60, secs % 60) if secs >= 60 else "%d秒" % secs
    except Exception:
        dur = ""

    conn.execute(
        "UPDATE run_logs SET status=?, summary=?, detail_json=?, error=?, "
        "finished_at=?, updated_at=? WHERE id=?",
        (st, args.summary or "", detail or "", args.error or "", now, now, row["id"]))
    conn.commit()
    conn.close()

    if args.json:
        print(json.dumps({"ok": True, "runId": args.run_id, "status": st,
                          "elapsed": dur}, ensure_ascii=False))
    else:
        print("已记录：%s%s" % (st, ("（" + dur + "）") if dur else ""))
    return 0


def _row_out(r):
    d = dict(r)
    dj = d.pop("detail_json", "") or ""
    if dj:
        try:
            d["detail"] = json.loads(dj)
        except Exception:
            d["detail"] = dj
    return d


def cmd_list(args):
    conn = _connect()
    sql = "SELECT * FROM run_logs"
    params = []
    if args.today:
        sql += " WHERE date(started_at) = date('now','localtime')"
    elif args.days:
        cutoff = (datetime.now() - timedelta(days=args.days)).strftime("%Y-%m-%d 00:00:00")
        sql += " WHERE started_at >= ?"
        params.append(cutoff)
    sql += " ORDER BY started_at DESC LIMIT ?"
    params.append(args.limit)
    rows = [_row_out(r) for r in conn.execute(sql, params)]
    conn.close()

    if args.json:
        print(json.dumps({"ok": True, "runs": rows}, ensure_ascii=False, indent=1))
        return 0

    if not rows:
        print("  （没有执行记录）")
        return 0
    print("  执行记录（%d 条）" % len(rows))
    print("  " + "=" * 74)
    for r in rows:
        mark = {"done": "✅", "failed": "❌", "running": "⏳",
                "skipped": "⏭", "cancelled": "🚫"}.get(r["status"], "·")
        print("  %s %s  %-12s %s" % (mark, r["started_at"][5:16], r["task"], r["title"] or ""))
        if r["summary"]:
            print("       %s" % r["summary"])
        if r["error"]:
            print("       错误：%s" % r["error"][:90])
    return 0


def cmd_get(args):
    conn = _connect()
    row = conn.execute(
        "SELECT * FROM run_logs WHERE run_id=? ORDER BY id DESC LIMIT 1",
        (args.run_id,)).fetchone()
    conn.close()
    if row is None:
        if args.json:
            print(json.dumps({"ok": False, "error": "not found"}, ensure_ascii=False))
        else:
            print("  找不到 run_id=%s" % args.run_id)
        return 1
    d = _row_out(row)
    if args.json:
        print(json.dumps({"ok": True, "run": d}, ensure_ascii=False, indent=1))
    else:
        for k in ("run_id", "task", "title", "status", "summary",
                  "error", "started_at", "finished_at"):
            print("  %-12s %s" % (k, d.get(k) or "—"))
    return 0


def main():
    ap = argparse.ArgumentParser(description="执行台账")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("start", help="开始一次执行，输出 run_id")
    s.add_argument("--run-id", default="")
    s.add_argument("--task", default="other", choices=VALID_TASKS)
    s.add_argument("--kind", default="schedule", choices=("schedule", "manual", "agent"))
    s.add_argument("--title", default="")
    s.add_argument("--source", default="")
    s.add_argument("--json", action="store_true")

    f = sub.add_parser("finish", help="结束一次执行")
    f.add_argument("--run-id", required=True)
    f.add_argument("--status", default="done", choices=VALID_STATUS)
    f.add_argument("--summary", default="")
    f.add_argument("--detail", default="", help="JSON 字符串或普通文本")
    f.add_argument("--error", default="")
    f.add_argument("--task", default="")
    f.add_argument("--kind", default="")
    f.add_argument("--title", default="")
    f.add_argument("--source", default="")
    f.add_argument("--json", action="store_true")

    l = sub.add_parser("list", help="列出执行记录")
    l.add_argument("--today", action="store_true")
    l.add_argument("--days", type=int, default=0)
    l.add_argument("--limit", type=int, default=30)
    l.add_argument("--json", action="store_true")

    g = sub.add_parser("get", help="查单次执行")
    g.add_argument("--run-id", required=True)
    g.add_argument("--json", action="store_true")

    args = ap.parse_args()
    fn = {"start": cmd_start, "finish": cmd_finish,
          "list": cmd_list, "get": cmd_get}[args.cmd]
    return fn(args)


if __name__ == "__main__":
    # 台账写失败不能让定时任务失败：兜底吞掉异常，只提示。
    # 这是「不影响主业务」的硬保证 —— 记账工具没有资格拖垮正事。
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as e:      # noqa: BLE001
        print("⚠️ run-log 内部错误（已忽略，不影响主任务）：%s" % e, file=sys.stderr)
        sys.exit(0)
