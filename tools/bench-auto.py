#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""对标账号自动采集（2026-11-27）

    python tools/bench-auto.py                    # 只看会采什么，不写库（dry run）
    python tools/bench-auto.py --run              # 真的采
    python tools/bench-auto.py --run --limit 5    # 每个号最多采 5 篇
    python tools/bench-auto.py --json             # 机器可读

给「每天自动监测对标账号新文章」用的。挂在定时任务里，每天跑一次：
有新的就采进库，没有就什么都不做。

## 为什么不能简单粗暴「列一遍、全取正文」

redfox 取正文是**按篇扣积分**的（实测约 3.4 秒/篇）。一个号上百篇，
每天全量重取等于每天白花几百次积分，而绝大多数文章早就采过了。

## 省钱的三道闸

    ① 只列不取：先调 queryWorkList 拿标题 + url + 发布时间（列表调用便宜）
    ② url 去重：库里的 url 是完整且唯一的（实测 98 篇 0 重复），
       拿列表的 url 去比重，只挑库里没有的
    ③ 发布时间兜底：只考虑「比该号库里最新一篇还新」的，
       这样即使 url 变了（微信有时会换链接参数）也不会漏、也不会重复取

通过三道闸之后，剩下的才是「真的新文章」，这时才逐篇取正文。

## 为什么不需要额外标记表

`add-bench-article` 本身按正文 SHA1 去重（同账号同正文只更新不新增），
所以万一重复取了也不会脏库。这里的 url 判断是**省钱优化**，不是正确性依赖 ——
就算判断错了，最多多花一次积分，不会写坏数据。
"""
import argparse
import json
import os
import sqlite3
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import ws_path

PLUGIN = os.path.dirname(HERE)
WORKSPACE = ws_path.resolve_workspace(PLUGIN)
DB = os.path.join(WORKSPACE, "workbench", "workbench.db")

BASE = "https://redfox.hk"
UA = "DSHWorkbench/1.0"
TIMEOUT = 40

# 广域库列表接口：优质库对中小账号几乎是空的（见 bench-collect.py 里的实测对比）
LIST_API = "/story/api/gzh/data/queryWorkList"
WORK_API = "/story/api/gzh/data/workDetail"


def api_key():
    try:
        import appconfig
        v = appconfig.get_secret("redfoxKey")
        if v:
            return v
    except Exception:
        pass
    v = (os.environ.get("REDFOX_API_KEY") or "").strip()
    if v:
        return v
    raise RuntimeError("缺少 REDFOX_API_KEY（settings 表 / 环境变量都没有）")


def post(path, body):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "REDFOX_API_KEY": api_key(),
            "User-Agent": UA,
        },
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        raw = r.read().decode("utf-8", "replace")
    res = json.loads(raw)
    code = res.get("code")
    if code is not None and code != 2000:
        raise RuntimeError("redfox %s: %s" % (code, res.get("msg") or ""))
    return res.get("data") or {}


def norm_url(u):
    """把 url 归一成可比对的稳定形式。

    **不能简单切掉 `?` 后面全部** —— 微信文章的链接长这样：
        https://mp.weixin.qq.com/s?__biz=MzI1&mid=2247487946&idx=1&sn=8a79#rd
    唯一性在查询串里的 __biz / mid / idx，切掉就全变成
    `https://mp.weixin.qq.com/s`，所有文章被当成同一篇。
    （实测踩过：切完洞见 40 篇只认出 1 篇，其余全被误判成「已存在」。）

    所以只去掉**真正会变的**部分：#锚点、sn / scene / from 这类追踪参数。
    __biz+mid+idx 是文章本身的三元组，必须留着。
    """
    s = str(u or "").strip()
    if not s:
        return ""
    s = s.split("#")[0]
    if "?" not in s:
        return s.rstrip("/")
    head, _, q = s.partition("?")
    keep = []
    for part in q.split("&"):
        if not part:
            continue
        k = part.split("=")[0].lower()
        if k in ("sn", "scene", "from", "frommsgid", "isappinstalled", "clicktime",
                 "enterid", "ascene", "devicetype", "version", "nettype", "lang",
                 "exportkey", "pass_ticket", "wx_header", "share_token", "chksm"):
            continue
        keep.append(part)
    return (head + ("?" + "&".join(keep) if keep else "")).rstrip("/")


def cn_len(s):
    return len([c for c in (s or "") if "\u4e00" <= c <= "\u9fff"])


def known_urls(conn, acc_pk, wx_id):
    """库里这个账号已存的 url。

    **两个 id 都要用**：bench_articles.account_id 存的是 bench_accounts 的
    **本地主键**（实测是 3/9/11/12），不是 redfox 的微信号（gh_xxx）。
    一开始只按微信号查，结果每个号都显示「库里 0 篇」、全部 40 篇都算新文章 ——
    差点把 98 篇已采的文章全重采一遍（每篇都扣积分）。
    所以这里按本地主键查，微信 ID 只用于调上游接口。
    """
    out = set()
    sql = ("SELECT url FROM bench_articles WHERE url IS NOT NULL AND url != '' AND "
           "(account_id=? OR account_id=?)")
    for (u,) in conn.execute(sql, (acc_pk, wx_id)):
        n = norm_url(u)
        if n:
            out.add(n)
    return out


def latest_published(conn, acc_pk, wx_id):
    r = conn.execute(
        "SELECT MAX(published_at) FROM bench_articles WHERE account_id=? OR account_id=?",
        (acc_pk, wx_id)).fetchone()
    return (r[0] or "") if r else ""


def list_new(account_id, known, since_date, max_list_pages=3):
    """列该号最近的文章，返回「since_date 当天及之后发布、且库里没有的」那些。

    ## 按日期卡死，不按「库里最新一篇」追

    用户的原话：「我们采集的是最新那几篇就行了，不是账号下全部都采。
    比如昨天发的没入库的都采集下来，如果每天都跑，就相当于 T-1 发布的采就行。」

    所以判据是**发布日期 >= since_date（默认昨天）**，而不是「比库里最新一篇还新」。
    后者的问题：如果库里断了几天（比如停了几天没跑），一跑就会把这几天的
    积压全补采进来，每篇都扣积分 —— 那不是「采最新几篇」，是「补窟窿」。
    按日期卡死后，无论断多久，一次最多只补 since_date 之后发的那些。

    known 仍然要先过一遍：同一天发的可能之前已经采过（手动采过、或者当天跑了两轮）。
    """
    fresh = []
    for page in range(max_list_pages):
        data = post(LIST_API, {"account": account_id, "offset": page * 20, "sort_type": "2"})
        lst = data.get("list") or []
        if not lst:
            break
        hit_older = False
        for x in lst:
            day = str(x.get("publishTime") or "")[:10]      # YYYY-MM-DD
            # 倒序返回：一旦早于 since_date，后面的只会更早，整轮可以停
            if since_date and day and day < since_date:
                hit_older = True
                break
            if norm_url(x.get("workUrl")) in known:
                continue
            fresh.append(x)
        if hit_older or len(lst) < 20:
            break
    return fresh


def save_article(conn, acc_pk, wx_id, item):
    """取正文并入库。acc_pk 是 bench_accounts 的本地主键（bench_articles 用它）。"""
    uuid = item.get("workUuid") or ""
    if not uuid:
        return ("skip", None, "没有 workUuid")
    data = post(WORK_API, {"work_uuid": uuid})
    body = (data.get("content") or "").strip()
    title = (data.get("title") or item.get("title") or "").strip()
    if not body:
        return ("skip", None, "正文为空（可能已删除或需要付费）")
    n = cn_len(body)
    if n < 40:
        # 太短的正文对蒸溜没用，但也不丢：标成贴图入库，蒸溜会排除
        pass

    import hashlib
    h = hashlib.sha1(body.encode("utf-8")).hexdigest()
    # 查重也必须用本地主键（bench_articles.account_id 存的就是它）
    dup = conn.execute(
        "SELECT id FROM bench_articles WHERE account_id=? AND origin_hash=?",
        (acc_pk, h)).fetchone()
    now_s = _now()
    # 疑似贴图判据与 bench-collect.py 一致：正文 ≈ summary 就说明只有预览
    is_img = _looks_image_post(body, n, data.get("summary") or "")

    if dup:
        conn.execute(
            "UPDATE bench_articles SET title=?, url=?, published_at=?, word_count=?, "
            "body_md=?, read_count=?, is_image_post=?, updated_at=? WHERE id=?",
            (title, data.get("workUrl") or item.get("workUrl") or "",
             data.get("publishTime") or item.get("publishTime") or "", n, body,
             _int(data.get("readCount")), 1 if is_img else 0, now_s, dup[0]))
        conn.commit()
        return ("updated", dup[0], "")

    cur = conn.execute(
        "INSERT INTO bench_articles (account_id, title, url, published_at, word_count, "
        "body_md, digest, facts_json, status, origin_hash, read_count, is_image_post, crawled_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (acc_pk, title, data.get("workUrl") or item.get("workUrl") or "",
         data.get("publishTime") or item.get("publishTime") or "", n, body,
         "", "[]", "new", h, _int(data.get("readCount")), 1 if is_img else 0, now_s))
    new_id = cur.lastrowid
    conn.execute(
        "UPDATE bench_accounts SET article_count=(SELECT COUNT(*) FROM bench_articles WHERE account_id=?), "
        "last_crawl_at=?, collected_at=? WHERE account_id=?",
        (acc_pk, now_s, now_s, wx_id))
    conn.commit()
    return ("new", new_id, "")


def _looks_image_post(body, n, summary):
    import re
    REF = re.compile(
        r"以上是|如下图|如图所示|如上图|见下图|见上图|上图|下图|看图"
        r"|点击图片|滑动查看|左右滑动|长按识别|查看图片|文中图片")
    if n < 300 and REF.search(body or ""):
        return True
    sc = cn_len(summary)
    if sc >= 100 and n < 600 and n <= sc * 1.5:
        return True
    return False


def _int(v):
    try:
        return int(float(str(v).strip() or 0))
    except (TypeError, ValueError):
        return None


# ── 失败台账 ──────────────────────────────────────────────────────
#
# 为什么需要：取正文会失败（已删除 / 需要付费 / 上游没索引到正文），
# 这种文章**不会入库**，于是下一轮又被当成「新文章」重新取一次 ——
# 每轮都白花一次积分，而且永远不会成功。
#
# 实测就遇到了：相伴十点读书有 2 篇正文取空，重跑时它们又出现在待采列表里。
#
# 用一个小 JSON 记下「这个 uuid 取失败了」，同一篇最多再试 MAX_RETRY 次后跳过。
# 不写进数据库表：这是采集侧的运行状态，不是业务数据，
# 加表要迁移、还会污染 bench_articles 的语义（那里面都是真文章）。
RETRY_FILE = os.path.join(WORKSPACE, "workbench", "bench-auto-failed.json") \
    if os.path.isdir(os.path.join(WORKSPACE, "workbench")) \
    else os.path.join(PLUGIN, "lib", "bench-auto-failed.json")
MAX_RETRY = 2


def load_failed():
    try:
        with open(RETRY_FILE, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def save_failed(d):
    try:
        os.makedirs(os.path.dirname(RETRY_FILE), exist_ok=True)
        tmp = RETRY_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
        os.replace(tmp, RETRY_FILE)
    except Exception:
        pass          # 台账写不进去不该影响主流程


def _bump_failed(log, wx_id, item, reason):
    k = failed_key(wx_id, item)
    rec = log.get(k) or {"tries": 0, "title": (item.get("title") or "")[:60],
                         "uuid": item.get("workUuid") or ""}
    rec["tries"] = int(rec.get("tries") or 0) + 1
    rec["reason"] = str(reason)[:120]
    import datetime
    rec["lastAt"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    log[k] = rec


def failed_key(wx_id, item):
    return "%s|%s" % (wx_id, item.get("workUuid") or norm_url(item.get("workUrl")))


def _now():
    import datetime
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def run(dry=True, limit_per_account=10, days_back=1, quiet=False):
    """days_back=1 表示采「今天 + 昨天」发布的（默认）。

    用户口径：「当前发布的也可采，那你就改为今天、昨天的采集吧」——
    每天跑一次，窗口是今天和昨天，既能抓到刚发的，也能补上昨天漏的。
    days_back=7 这种只在手动补数据时用，定时任务不要动它。
    """
    if not os.path.isfile(DB):
        return {"ok": False, "error": "数据库不存在：" + DB}
    import datetime
    today = datetime.date.today()
    since_date = (today - datetime.timedelta(days=max(0, int(days_back)))).isoformat()
    until_date = today.isoformat()

    failed_log = load_failed()
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    try:
        accs = [dict(r) for r in conn.execute(
            "SELECT id, account_id, name FROM bench_accounts "
            "WHERE account_id IS NOT NULL AND account_id != '' ORDER BY id")]
        if not accs:
            return {"ok": True, "dryRun": dry, "accounts": [], "totalNew": 0,
                    "window": {"since": since_date, "until": until_date},
                    "note": "没有配好 account_id 的对标账号"}

        report = []
        total_new = 0
        for a in accs:
            wx_id = a["account_id"]        # redfox 微信号，只用于调上游
            acc_pk = a["id"]               # 本地主键，bench_articles 用它
            known = known_urls(conn, acc_pk, wx_id)
            try:
                cand = list_new(wx_id, known, since_date)
            except Exception as e:
                report.append({"account": a["name"], "accountId": wx_id, "error": str(e)})
                continue

            # 只留「since_date ~ 今天」这个窗口内的（上游偶有未来时间的脏数据）
            cand = [x for x in cand
                    if since_date <= str(x.get("publishTime") or "")[:10] <= until_date]

            # 取正文一直失败的，试够 MAX_RETRY 次就别再花钱了
            skipped_failed = []
            kept = []
            for x in cand:
                k = failed_key(wx_id, x)
                rec = failed_log.get(k) or {}
                if (rec.get("tries") or 0) >= MAX_RETRY:
                    skipped_failed.append((x.get("title") or "")[:36])
                    continue
                kept.append(x)
            cand = kept

            took = min(len(cand), max(0, limit_per_account))
            saved = {"new": 0, "updated": 0, "skip": 0}
            items = []
            if not dry:
                for it in cand[:took]:
                    try:
                        kind, rid, note = save_article(conn, acc_pk, wx_id, it)
                    except Exception as e:
                        items.append({"title": (it.get("title") or "")[:40], "status": "error", "note": str(e)})
                        _bump_failed(failed_log, wx_id, it, str(e))
                        continue
                    if kind == "skip":
                        # 正文取空这类失败也要记账，否则下轮还会为它再花一次积分
                        _bump_failed(failed_log, wx_id, it, note or "skip")
                    else:
                        # 采成功了就把旧账销掉（之前可能因为上游抖动失败过）
                        failed_log.pop(failed_key(wx_id, it), None)
                    saved[kind] = saved.get(kind, 0) + 1
                    items.append({"id": rid, "title": (it.get("title") or "")[:40],
                                  "status": kind, "note": note})
                total_new += saved["new"]

            report.append({
                "account": a["name"], "accountId": wx_id,
                "known": len(known), "since": since_date,
                "found": len(cand), "planned": took,
                "skippedFailed": skipped_failed,
                "saved": saved if not dry else None,
                "items": items,
            })

        return {"ok": True, "dryRun": dry, "accounts": report, "totalNew": total_new,
                "window": {"since": since_date, "until": until_date}}
    finally:
        save_failed(failed_log)
        conn.close()


def main():
    ap = argparse.ArgumentParser(description="对标账号自动采集")
    ap.add_argument("--run", action="store_true", help="真的采集并写库（默认只演练）")
    ap.add_argument("--limit", type=int, default=10, help="每个号最多采几篇（默认 10）")
    ap.add_argument("--days", type=int, default=1,
                    help="采集窗口：今天 + 往前几天（默认 1 = 今天和昨天）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    out = run(dry=not args.run, limit_per_account=args.limit, days_back=args.days)
    if args.json:
        print(json.dumps(out, ensure_ascii=False))
        return 0 if out.get("ok") else 1

    if not out.get("ok"):
        print("❌ " + str(out.get("error")))
        return 1
    mode = "演练（不写库）" if out["dryRun"] else "实际采集"
    w = out.get("window") or {}
    print("对标账号自动采集 · %s · 窗口 %s ~ %s" % (mode, w.get("since"), w.get("until")))
    print("=" * 64)
    for a in out["accounts"]:
        if a.get("error"):
            print("  ❌ %-10s %s" % (a["account"], a["error"]))
            continue
        print("  %-10s 库里 %3d 篇，最新 %s" % (a["account"], a["known"], a["since"] or "—"))
        print("             新文章 %d 篇%s" % (
            a["found"], "" if out["dryRun"] else "，计划处理 %d 篇" % a["planned"]))
        for it in (a.get("items") or []):
            print("               [%s] #%s %s %s" % (it.get("status"), it.get("id"), it["title"], it.get("note") or ""))
    print()
    if out["dryRun"]:
        print("以上是演练结果，加 --run 才会真的采集（会按篇扣积分）")
    else:
        print("新增 %d 篇" % out["totalNew"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
