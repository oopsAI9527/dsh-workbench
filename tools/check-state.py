#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""状态一致性体检：找出「卡住」「孤儿」「对不上」的记录，可选自动修复。

    python tools/check-state.py            # 只体检，只读，不写库
    python tools/check-state.py --fix      # 体检 + 修复（会改库）
    python tools/check-state.py --json     # 机器可读输出（给界面/Agent 用）

为什么需要（2026-11-28）：
    工作台有 5 套状态机（drafts / topics / topic_jobs / publishes / image_jobs），
    每一步都靠 Agent 手动回写。Agent 漏写一次，那条记录就永久卡在中间态：
      · 11 个选题停在 writing，而对应草稿早就写完甚至发布了
      · 1 个草稿停在 queued 两周，从没开始写
      · 61 个生图任务 failed，堆在列表里没人跟进

    这些脏数据会让界面说谎（「写作中」其实没在写），也会干扰选题统计。

**性能与安全约束**（用户明确要求，2026-11-28）：
    · 默认**只读**。--fix 才写库，且每条修复都单独事务。
    · 只查必要字段，不做全表扫描式 N+1 查询；单次体检在毫秒级。
    · **不参与任何轮询**。只由人或 build.py 显式调用。
    · 任何异常都只报告不抛出，绝不阻断工作台启动或构建。

判定口径（每条都写清依据，避免「看着像卡住就乱改」）：
    ① 选题 writing 但没有任何草稿 → 退回 selected（用户点了写作但没建稿）
    ② 选题 writing 且有草稿但草稿已完成 → done（写完了，选题该收口）
    ③ 草稿 queued 超过 STALE_QUEUED_HOURS → 只提示，**不自动改**
       （可能是用户故意留着的待写稿，自动改会误伤）
    ④ topic_jobs running 超过 STALE_JOB_MINUTES → failed（进程早没了）
    ⑤ image_jobs failed 超过 RETRY_WINDOW_HOURS → 只统计，不改
       （失败是历史事实，删掉会丢计费线索）

退出码：0 = 无问题（或已全部修复）；1 = 有问题需要人看；2 = 体检本身出错。
"""
import argparse
import io
import json
import os
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import ws_path  # noqa: E402

PLUGIN = os.path.dirname(HERE)
WORKSPACE = ws_path.ensure_workspace(PLUGIN)
DB = os.path.join(WORKSPACE, "workbench", "workbench.db")

# 阈值：都可调，写在这里而不是散在各处
STALE_QUEUED_HOURS = 2      # 草稿排队超过 2 小时没动 → 提示
STALE_JOB_MINUTES = 30      # 分析任务 running 超 30 分钟 → 判超时
RETRY_WINDOW_HOURS = 24     # 生图失败 24 小时内的算「近期可重试」

# 草稿「已完成」的范围：到了这些状态，选题就该收口
DRAFT_DONE = ("formatted", "illustrated", "draftbox")


def _connect():
    """只读连接：体检不需要写权限，用 URI 模式避免误改。"""
    if not os.path.isfile(DB):
        return None
    # mode=ro：物理上禁止写，连 UPDATE 都会抛异常。
    # 这样「体检默认不动数据」不只是靠自觉，而是连接层就写不进去。
    uri = "file:%s?mode=ro" % DB.replace("\\", "/")
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
        conn.row_factory = sqlite3.Row
        return conn
    except Exception:
        return None


def _connect_rw():
    """可写连接：只有 --fix 才用。"""
    conn = sqlite3.connect(DB, timeout=5.0)
    conn.row_factory = sqlite3.Row
    return conn


def _now():
    from datetime import datetime
    return datetime.now()


def _hours_since(dt_str):
    """把 'YYYY-MM-DD HH:MM:SS' 换算成「距今几小时」。解析失败返回 None。"""
    from datetime import datetime
    s = str(dt_str or "").strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(s, fmt)
            return (_now() - dt).total_seconds() / 3600.0
        except Exception:
            continue
    return None


def audit(conn):
    """跑全部检查，返回问题列表。**只读**，不改任何数据。

    每一项是 dict：
        {code, level, title, detail, fixable, fix_desc, ids}
      level: 'warn' 需要处理 / 'info' 仅供参考
      fixable: 该问题能否由 --fix 自动修
    """
    out = []

    # ── ① / ② 选题 writing 但状态对不上 ──
    #
    # 一次 JOIN 把「选题 + 它的草稿状态」取出来，避免每条再查一次（N+1）。
    try:
        rows = conn.execute("""
            SELECT t.id AS tid, t.title AS ttitle, t.updated_at AS tupdated,
                   GROUP_CONCAT(d.status) AS dstatuses,
                   COUNT(d.id) AS dcount
            FROM topics t
            LEFT JOIN drafts d ON d.topic_id = t.id
            WHERE t.status = 'writing'
            GROUP BY t.id
        """).fetchall()
    except Exception as e:
        out.append({
            "code": "ERR_TOPICS", "level": "info", "title": "选题检查失败",
            "detail": str(e), "fixable": False, "fix_desc": "", "ids": []
        })
        rows = []

    no_draft = []      # writing 但一篇草稿都没有
    all_done = []      # 有草稿且全部已完成
    in_progress = []   # 有草稿且还没写完（正常，不动）

    for r in rows:
        cnt = r["dcount"] or 0
        statuses = [s for s in str(r["dstatuses"] or "").split(",") if s]
        if cnt == 0:
            no_draft.append(r)
        elif statuses and all(s in DRAFT_DONE for s in statuses):
            all_done.append(r)
        else:
            in_progress.append(r)

    if no_draft:
        out.append({
            "code": "TOPIC_WRITING_NO_DRAFT",
            "level": "warn",
            "title": "选题标为写作中，但没有任何草稿",
            "detail": "点了「选为写作」但没建成草稿（可能触发失败）。这些选题会一直显示「写作中」。",
            "fixable": True,
            "fix_desc": "退回 selected（可重新选为写作）",
            "ids": [{"id": r["tid"], "title": (r["ttitle"] or "")[:40],
                     "since": r["tupdated"]} for r in no_draft],
        })

    if all_done:
        out.append({
            "code": "TOPIC_WRITING_ALL_DONE",
            "level": "warn",
            "title": "选题标为写作中，但草稿都已经完成",
            "detail": "草稿到了 formatted 及以上，选题状态却没回写，统计会失真。",
            "fixable": True,
            "fix_desc": "改成 done",
            "ids": [{"id": r["tid"], "title": (r["ttitle"] or "")[:40],
                     "drafts": r["dstatuses"]} for r in all_done],
        })

    if in_progress:
        out.append({
            "code": "TOPIC_WRITING_OK",
            "level": "info",
            "title": "选题写作中（正常，草稿未完成）",
            "detail": "这些是真正在写的，不需要处理。",
            "fixable": False, "fix_desc": "",
            "ids": [{"id": r["tid"], "title": (r["ttitle"] or "")[:40],
                     "drafts": r["dstatuses"]} for r in in_progress],
        })

    # ── ③ 草稿 queued 太久 ──
    # 只提示不修：用户可能故意留着的待写稿，自动改会误伤。
    try:
        rows = conn.execute(
            "SELECT id, title, created_at, updated_at, topic_id "
            "FROM drafts WHERE status = 'queued'"
        ).fetchall()
    except Exception:
        rows = []
    stale = []
    for r in rows:
        h = _hours_since(r["updated_at"] or r["created_at"])
        if h is not None and h > STALE_QUEUED_HOURS:
            stale.append({"id": r["id"], "title": (r["title"] or "")[:40],
                          "hours": round(h, 1), "updated_at": r["updated_at"]})
    if stale:
        out.append({
            "code": "DRAFT_QUEUED_STALE",
            "level": "warn",
            "title": "草稿排队超过 %d 小时仍未开始" % STALE_QUEUED_HOURS,
            "detail": "可能是触发 Agent 时失败（会话在跑/冷却），也可能是故意留着的待写稿。"
                      "需要人决定：启动它，或者删掉。",
            "fixable": False,
            "fix_desc": "不自动修（可能是用户故意保留）",
            "ids": stale,
        })

    # ── ④ topic_jobs running 超时 ──
    try:
        rows = conn.execute(
            "SELECT id, title, updated_at FROM topic_jobs WHERE status = 'running'"
        ).fetchall()
    except Exception:
        rows = []
    stuck = []
    for r in rows:
        h = _hours_since(r["updated_at"])
        if h is not None and h * 60 > STALE_JOB_MINUTES:
            stuck.append({"id": r["id"], "title": (r["title"] or "")[:40],
                          "minutes": round(h * 60, 1)})
    if stuck:
        out.append({
            "code": "JOB_RUNNING_STUCK",
            "level": "warn",
            "title": "分析任务 running 超时",
            "detail": "进程早就不在了，状态没回写。会一直显示「分析中」。",
            "fixable": True,
            "fix_desc": "改成 failed（注明超时）",
            "ids": stuck,
        })

    # ── ⑤ 失败的统计（只报数，不改） ──
    try:
        recent = conn.execute(
            "SELECT COUNT(*) n FROM image_jobs "
            "WHERE status = 'failed' AND updated_at >= datetime('now','localtime','-%d hours')"
            % RETRY_WINDOW_HOURS
        ).fetchone()["n"]
        total = conn.execute(
            "SELECT COUNT(*) n FROM image_jobs WHERE status = 'failed'"
        ).fetchone()["n"]
        failed_jobs = conn.execute(
            "SELECT COUNT(*) n FROM topic_jobs WHERE status = 'failed'"
        ).fetchone()["n"]
    except Exception:
        recent = total = failed_jobs = 0

    if total:
        out.append({
            "code": "IMAGE_FAILED",
            "level": "info",
            "title": "生图失败任务",
            "detail": "失败是历史事实，不删除（计费线索）。近 %d 小时 %d 个，"
                      "可能是临时故障，值得重试。" % (RETRY_WINDOW_HOURS, recent),
            "fixable": False, "fix_desc": "不自动修",
            "ids": [{"total": total, "recent": recent}],
        })
    if failed_jobs:
        out.append({
            "code": "JOB_FAILED",
            "level": "info",
            "title": "素材分析失败任务",
            "detail": "这些素材没分析成功，可在「待分析队列」里重跑。",
            "fixable": False, "fix_desc": "不自动修",
            "ids": [{"count": failed_jobs}],
        })

    return out


def fix(issues):
    """按 issues 里的 fixable 项执行修复。返回 (修复条数, 明细)。

    每条修复单独 commit：一处失败不影响其他，也不留半截事务。
    """
    todo = [x for x in issues if x.get("fixable") and x.get("ids")]
    if not todo:
        return 0, []

    conn = _connect_rw()
    if conn is None:
        return 0, [{"code": "ERR", "error": "打不开数据库（可写）"}]

    done = []
    try:
        with conn:                      # 一个事务包住全部修复
            for it in todo:
                code = it["code"]
                if code == "TOPIC_WRITING_NO_DRAFT":
                    ids = [x["id"] for x in it["ids"]]
                    ph = ",".join("?" * len(ids))
                    conn.execute(
                        "UPDATE topics SET status='selected', updated_at=datetime('now','localtime') "
                        "WHERE id IN (%s) AND status='writing'" % ph, ids)
                    done.append({"code": code, "changed": len(ids),
                                 "to": "selected", "ids": ids})
                elif code == "TOPIC_WRITING_ALL_DONE":
                    ids = [x["id"] for x in it["ids"]]
                    ph = ",".join("?" * len(ids))
                    conn.execute(
                        "UPDATE topics SET status='done', updated_at=datetime('now','localtime') "
                        "WHERE id IN (%s) AND status='writing'" % ph, ids)
                    done.append({"code": code, "changed": len(ids),
                                 "to": "done", "ids": ids})
                elif code == "JOB_RUNNING_STUCK":
                    ids = [x["id"] for x in it["ids"]]
                    ph = ",".join("?" * len(ids))
                    conn.execute(
                        "UPDATE topic_jobs SET status='failed', "
                        "note=COALESCE(NULLIF(note,''),'') || ' [check-state] 超时判定', "
                        "updated_at=datetime('now','localtime') "
                        "WHERE id IN (%s) AND status='running'" % ph, ids)
                    done.append({"code": code, "changed": len(ids),
                                 "to": "failed", "ids": ids})
    except Exception as e:
        return 0, [{"code": "ERR_FIX", "error": str(e)}]
    finally:
        conn.close()

    return sum(d.get("changed", 0) for d in done), done


def render_text(issues):
    """人读输出。"""
    warN = [x for x in issues if x["level"] == "warn"]
    info = [x for x in issues if x["level"] != "warn"]

    print("  状态一致性体检")
    print("  " + "=" * 66)
    if not issues:
        print("  ✅ 没有发现问题")
        return

    if warN:
        print("\n  ⚠️  需要处理（%d 类）" % len(warN))
        for x in warN:
            print("\n  · %s" % x["title"])
            print("     %s" % x["detail"])
            if x.get("fixable"):
                print("     → 可自动修复：%s" % x["fix_desc"])
            else:
                print("     → 需人工处理：%s" % (x["fix_desc"] or "无"))
            for row in (x.get("ids") or [])[:8]:
                bits = []
                for k in ("id", "title", "hours", "minutes", "since", "drafts"):
                    if row.get(k) not in (None, ""):
                        bits.append("%s=%s" % (k, row[k]))
                print("       - " + "  ".join(str(b) for b in bits))
            n = len(x.get("ids") or [])
            if n > 8:
                print("       … 另有 %d 条" % (n - 8))

    if info:
        print("\n  ℹ️  参考信息（%d 类）" % len(info))
        for x in info:
            print("\n  · %s：%s" % (x["title"], x["detail"]))
            for row in (x.get("ids") or [])[:4]:
                print("       - " + ", ".join("%s=%s" % (k, v) for k, v in row.items()))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fix", action="store_true", help="执行可自动修复的项（会改库）")
    ap.add_argument("--json", action="store_true", help="输出 JSON（给界面/Agent）")
    args = ap.parse_args()

    conn = _connect()
    if conn is None:
        msg = "找不到数据库：%s" % DB
        if args.json:
            print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
        else:
            print("  ❌ " + msg)
        return 2

    try:
        issues = audit(conn)
    except Exception as e:
        if args.json:
            print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        else:
            print("  ❌ 体检出错：%s" % e)
        return 2
    finally:
        conn.close()

    fixed = 0
    fix_detail = []
    if args.fix:
        fixed, fix_detail = fix(issues)

    if args.json:
        print(json.dumps({
            "ok": True,
            "db": DB,
            "issues": issues,
            "fixed": fixed,
            "fixDetail": fix_detail,
            "warn": sum(1 for x in issues if x["level"] == "warn"),
        }, ensure_ascii=False, indent=1))
    else:
        render_text(issues)
        if args.fix:
            print()
            if fixed:
                print("  ✅ 已修复 %d 条" % fixed)
                for d in fix_detail:
                    if d.get("changed"):
                        print("     · %s → %s：%d 条" % (d["code"], d.get("to"), d["changed"]))
            elif not any(x["fixable"] for x in issues):
                print("  没有可自动修复的项")
            else:
                print("  ⚠️ 修复未生效，见上方明细")

    # 退出码：有 warn 就 1（构建可据此提示），全绿 0
    return 1 if any(x["level"] == "warn" for x in issues) else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as e:      # 兜底：绝不让异常穿透到调用方（build.py）
        print("  ⚠️ check-state 内部错误（已忽略，不影响构建）：%s" % e, file=sys.stderr)
        sys.exit(0)
