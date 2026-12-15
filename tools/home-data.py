#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""首页数据（2026-11-26）

    python tools/home-data.py

一块屏回答「今天干什么」。五个区域各有各的形态：

    今日战报    横排指标（采集 / RSS / 选题 / 写作 / 发布）
    创作素材推荐 热点 10 条 + 资讯 10 条，按订阅赛道优先，打标赛道·渠道·时间
    选题早报    今天最值得写的 10 条，按订阅赛道
    今日待办    按账号：今天完成到哪、现在该做什么、有没有达「每天 1 篇」
    其它统计    近 7 天趋势 / 成稿状态 / 赛道产出 / 资源库

**推荐规则为什么不在这里重写：**
选题的加权分、时效窗口门槛、素材去过重，全在 pick-daily.py 里定死了。
首页必须用同一套，否则「首页推荐的」和每天 07:15 自动写的会对不上。
所以这里 runpy 把 pick-daily 的常量与函数借过来，一个字都不另立标准。

**素材按赛道推荐的真实限制（必须说清）：**
热榜/资讯的赛道标签由 topic-pipeline.guess_tracks 打，实测覆盖率偏低
（热榜 255 条里约 51 条有标签，RSS 247 条里约 153 条有）。
所以排序策略是「订阅赛道命中优先 → 赛道得分 → 热度/时间」，
不够 10 条时用高热度未标赛道的补上，并如实标成「未匹配」，
而不是假装它们属于某个赛道。
"""
import argparse
import json
import os
import re
import runpy
import sqlite3
import sys
from datetime import date, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

_pd = runpy.run_path(os.path.join(HERE, "pick-daily.py"))

split_tracks = _pd["split_tracks"]
load_settings = _pd["load_settings"]
account_ready = _pd["account_ready"]
score_of = _pd["score_of"]
already_written = _pd["already_written"]
FRESH_SQL = _pd["FRESH_SQL"]
WINDOW_MIN = _pd["WINDOW_MIN"]
WEIGHTS = _pd["WEIGHTS"]
DB = _pd["DB"]
STYLE_CODE = _pd["STYLE_CODE"]
STYLE_NAME = _pd["STYLE_NAME"]

PLUGIN = os.path.dirname(HERE)
MAT_SNAPSHOT = os.path.join(PLUGIN, "lib", "materials.snapshot.json")
RSS_SNAPSHOT = os.path.join(PLUGIN, "lib", "rss.snapshot.json")

REC_N = 10          # 素材/选题各推荐几条
TOPIC_TOP_N = 3     # 每个赛道取前几名参与总排序


def _dicts(rows):
    return [dict(r) for r in rows]


def _num(v):
    try:
        return int(float(str(v or 0).strip() or 0))
    except (TypeError, ValueError):
        return 0


def parse_track_field(v):
    """素材里的 tracks 字段 → [(赛道, 得分)]。

    这三件的可能是 None / '[]' / JSON 字符串（实测都有），
    统一成一个列表，坏数据当空。
    """
    if not v:
        return []
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except Exception:
            return []
    if not isinstance(v, list):
        return []
    out = []
    for it in v:
        if isinstance(it, dict) and it.get("track"):
            out.append((str(it["track"]), float(it.get("score") or 0)))
    return out


def topic_index(conn):
    """素材 key → 已生成的选题（只留最新那条）。

    首页的素材行要能显示「已出选题」并把按钮换成「去创作」，
    所以得知道这条素材是不是已经变成选题了。判据用 source_key —— 和
    pick-daily.py 的 already_written() 同一个口径，不另立标准。
    同一个 key 可能生成过多个选题（不同角度），留 id 最大的那个。
    """
    out = {}
    for r in conn.execute(
            "SELECT id, source_key, title, status FROM topics "
            "WHERE source_key IS NOT NULL AND source_key != ''"):
        k = r[1]
        if k not in out or r[0] > out[k]["id"]:
            out[k] = {"id": r[0], "title": r[2], "status": r[3]}
    return out


def rank_materials(rows, sub_tracks, tidx, limit=REC_N):
    """素材按「订阅赛道优先 → 赛道得分 → 热度/时间」排序，取前 limit 条。

    每条带 matched 标记：True 表示命中了账号订阅的赛道。
    未命中的照样能进榜（靠热度），但会如实标出来 —— 用户需要知道自己
    在看的是「订阅赛道里的」还是「只是今天很热的」。

    同时带上 key/platform/date/url/hot 这些原始字段：
    首页点「生成选题」时会直接把整行交给入队弹窗，弹窗按这些字段入队，
    缺一个就入不了队（或者入队后来源丢失）。
    """
    sub = set(sub_tracks or [])
    scored = []
    for r in rows:
        tracks = parse_track_field(r.get("tracks"))
        hit = [(t, s) for (t, s) in tracks if t in sub]
        best = max([s for (_, s) in hit], default=0.0)
        hot = _num(r.get("hot"))
        ts = _ts(r.get("time"))
        scored.append({
            "row": r,
            "matched": 1 if hit else 0,
            "best": best,
            "hot": hot,
            "ts": ts,
            "track": (hit[0][0] if hit else (tracks[0][0] if tracks else "")),
        })
    # 先按「命中订阅赛道」分组，再按赛道得分、热度、时间
    scored.sort(key=lambda x: (-x["matched"], -x["best"], -x["hot"], -x["ts"]))

    out = []
    for x in scored[:limit]:
        r = x["row"]
        key = r.get("key") or ""
        t = tidx.get(key) or {}
        day = str(r.get("date") or "")[:10] or _date_from(r.get("time"))
        out.append({
            "title": (r.get("title") or "")[:90],
            "channel": r.get("platform") or r.get("source") or "",
            "platform": r.get("platform") or r.get("source") or "",
            "time": _short_time(r),
            "date": day,
            "hot": x["hot"],
            "track": x["track"],
            "matched": bool(x["matched"]),
            "url": r.get("url") or "",
            "key": key,
            # 已出选题：带上 topic id，前端据此把按钮换成「去创作」
            "topicId": t.get("id"),
            "topicStatus": t.get("status") or "",
        })
    return out


def _date_from(v):
    ts = _ts(v)
    if not ts:
        return ""
    import datetime as _dt
    return _dt.date.fromtimestamp(ts).isoformat()


def _ts(v):
    """时间 → 秒。RSS 是 RFC822，热榜只有日期，解析不了当 0。"""
    s = str(v or "").strip()
    if not s:
        return 0
    try:
        import email.utils
        dt = email.utils.parsedate_to_datetime(s)
        if dt is None:
            return 0
        if dt.tzinfo is None:
            import datetime as _dt
            dt = dt.replace(tzinfo=_dt.timezone.utc)
        return dt.timestamp()
    except Exception:
        pass
    try:
        y, m, d = s[:10].split("-")
        import datetime as _dt
        return _dt.datetime(int(y), int(m), int(d)).timestamp()
    except Exception:
        return 0


def _short_time(r):
    s = str(r.get("time") or "").strip()
    if s:
        # RFC822: Wed, 25 Nov 2026 17:48:34 +0800 → 11-25 17:48
        try:
            import email.utils
            dt = email.utils.parsedate_to_datetime(s)
            if dt is not None:
                return dt.strftime("%m-%d %H:%M")
        except Exception:
            pass
        return s[:16]
    # 热榜只有日期
    return str(r.get("date") or "")[5:10]


def load_snapshot(path, key_items="items"):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def materials_rows(snap, today):
    rows = (snap.get("byDate") or {}).get(today) or []
    return rows if isinstance(rows, list) else []


def bench_report(conn, today):
    """对标账号监测（2026-11-27 加）。

    回答三个问题：这个号还在更新吗？最近有什么新料？这些料能用吗？

    **状态必须按 MAX(published_at) 算，不能用 bench_accounts.last_publish_at**：
    那个字段是 redfox 搜索接口顺手返回的，实测严重失真 ——
        人间的猫  字段 2026-05-11  实际最新 2026-11-26（差半年）
        闲煮光阴  字段 2026-01-27  实际最新 2026-11-26
    按那个字段判「近期是否发文」，会把一直在更新的号误判成停更。

    「可二创」三条同时成立：汉字 >= 800、不是贴图、这篇没被二创过。
    太短的撑不起一篇；贴图没有文字可拆；已经二创过的不该再推一遍。
    """
    import datetime
    t0 = datetime.date.today()
    accs = _dicts(conn.execute(
        "SELECT id, account_id, name, track, article_count FROM bench_accounts "
        "WHERE account_id IS NOT NULL AND account_id != '' ORDER BY id").fetchall())

    # 已二创过的文章 id：topics.source_key = 'bench:{id}'
    remixed = set()
    for (k,) in conn.execute(
            "SELECT DISTINCT source_key FROM topics WHERE source_key LIKE 'bench:%'"):
        try:
            remixed.add(int(str(k).split(":", 1)[1]))
        except (ValueError, IndexError):
            pass

    out = []
    for a in accs:
        arts = _dicts(conn.execute(
            "SELECT id, title, url, published_at, word_count, is_image_post, crawled_at, body_md "
            "FROM bench_articles WHERE account_id=? ORDER BY published_at DESC, id DESC",
            (a["id"],)).fetchall())

        latest = (arts[0]["published_at"] if arts else "") or ""
        # 距今几天
        gap = None
        if latest:
            try:
                d = datetime.date.fromisoformat(latest[:10])
                gap = (t0 - d).days
            except ValueError:
                gap = None

        if gap is None:
            state, stateLabel = "unknown", "无数据"
        elif gap <= 3:
            state, stateLabel = "active", "活跃"
        elif gap <= 14:
            state, stateLabel = "slowing", "放缓"
        else:
            state, stateLabel = "stale", "停更"

        # 今日新采（今天入库的）
        fresh = [x for x in arts if str(x.get("crawled_at") or "")[:10] == today]

        # 可二创：>=800 汉字、非贴图、未被二创
        usable = [x for x in arts
                  if (x.get("word_count") or 0) >= 800
                  and not x.get("is_image_post")
                  and x.get("id") not in remixed]

        # 最新的几篇（默认 5 篇，够看又不占地方）
        latest_items = []
        for x in arts[:5]:
            why = []
            if (x.get("word_count") or 0) < 800:
                why.append("太短")
            if x.get("is_image_post"):
                why.append("贴图")
            if x.get("id") in remixed:
                why.append("已二创")
            latest_items.append({
                "id": x["id"],
                # accountId 是 bench_accounts 的**本地主键**（bench_articles.account_id 就用它），
                # 前端二创弹窗靠它回查账号名与赛道。
                "accountId": a["id"],
                "accountName": a["name"],
                "title": (x.get("title") or "")[:70],
                # 正文一并带上：首页/对标账号页的【去创作】要直接拿它当素材，
                # 不带正文就得再查一次接口，或者干脆空着素材开写（等于没关联）。
                "body": (x.get("body_md") or "")[:5000],
                # 带上原文链接：首页点标题要**直接跳公众号原文**，
                # 不是弹站内预览窗（那个窗只显示库里的 body_md，跟真文章排版不一样，
                # 用户原话：「弹窗又看不了文章内容那意义是什么」）。
                "url": x.get("url") or "",
                "publishedAt": (x.get("published_at") or "")[:10],
                "words": x.get("word_count") or 0,
                "isNew": str(x.get("crawled_at") or "")[:10] == today,
                "usable": not why,
                "why": "·".join(why),
            })

        out.append({
            "id": a["id"], "name": a["name"], "accountId": a["account_id"],
            "track": a.get("track") or "",
            "total": len(arts),
            "latestAt": latest[:10],
            "gapDays": gap,
            "state": state, "stateLabel": stateLabel,
            "freshCount": len(fresh),
            "usableCount": len(usable),
            "remixedCount": sum(1 for x in arts if x["id"] in remixed),
            "latest": latest_items,
        })

    # 停更/放缓的排前面（要处理的先看到），其余按最新发文倒序
    order = {"stale": 0, "slowing": 1, "unknown": 2, "active": 3}
    out.sort(key=lambda x: (order.get(x["state"], 9), -(x["gapDays"] if x["gapDays"] is not None else 9999)))
    return out


def pool_for(conn, track):
    """某赛道今天的候选池：总数 / 可写 / 过期 / 已写过，外加前 N 名。"""
    rows = _dicts(conn.execute(
        "SELECT * FROM topics t WHERE (t.status='candidate' OR (t.status='writing' "
        "AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.topic_id=t.id))) AND t.track=? "
        "AND " + FRESH_SQL.format(col="t.created_at"), (track,)).fetchall())

    expired = 0
    written = 0
    cands = []
    for d in rows:
        if (d.get("score_window") or 0) < WINDOW_MIN:
            expired += 1
            continue
        if already_written(conn, d.get("source_key")):
            written += 1
            continue
        d["_score"] = round(score_of(d), 2)
        cands.append(d)
    cands.sort(key=lambda x: (-x["_score"], -(x.get("id") or 0)))

    items = []
    for k, d in enumerate(cands[:TOPIC_TOP_N]):
        items.append({
            "id": d.get("id"),
            "title": d.get("title") or "",
            "score": d["_score"],
            "parts": {
                "emotion": d.get("score_emotion") or 0,
                "difference": d.get("score_difference") or 0,
                "audience": d.get("score_audience") or 0,
                "window": d.get("score_window") or 0,
            },
            "form": d.get("article_form") or "",
            "direction": d.get("direction") or "",
            "url": d.get("source_url") or "",
            "rank": k + 1,
            "reason": "加权分 %.2f（情绪%s 差异%s 受众%s 时效%s），该赛道 %d 个可写候选里第 %d"
                      % (d["_score"],
                         d.get("score_emotion") or 0,
                         d.get("score_difference") or 0,
                         d.get("score_audience") or 0,
                         d.get("score_window") or 0,
                         len(cands), k + 1),
        })
    return {"total": len(rows), "candidates": len(cands),
            "expired": expired, "written": written}, items


def build():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    try:
        st = load_settings(conn)
        today = date.today().isoformat()

        # ── 账号 + 订阅赛道（所有账号的并集，用于素材推荐）──
        accounts = []
        recommend = []
        sub_all = []
        # 遍历范围按 settings 里实际存在的槽号算，**不写死 1~5**（2026-12-01 修）：
        # 账号现在是「按需新增的列表」，第 6 个号用 range(1,6) 会被整个漏掉 ——
        # 首页不显示、素材不推荐、待办也不提示，而且完全没有报错。
        slots = []
        for k in st:
            m = re.match(r'^wechat(\d+)AppId$', k or '')
            if m:
                slots.append(int(m.group(1)))
        slots.sort()
        for i in slots:
            name = (st.get("wechat%dName" % i) or "").strip()
            if not name:
                continue
            # **禁用账号跳过**（2026-12-01 加）：禁用的号不再做任何业务 ——
            # 不出现在首页待办、不参与素材推荐与赛道统计。
            # 历史草稿和发布记录都还在库里，只是不再被催。
            if str(st.get("wechat%dDisabled" % i) or "").strip() in ("1", "true", "True", "on"):
                continue
            tracks = split_tracks(st.get("wechat%dTracks" % i))
            ready, why = account_ready(st, i)
            for t in tracks:
                if t not in sub_all:
                    sub_all.append(t)

            if tracks:
                q = ("SELECT COUNT(*) FROM drafts WHERE date(created_at)=date('now','localtime') "
                     "AND track IN (%s)" % ",".join("?" * len(tracks)))
                drafts_today_n = conn.execute(q, tracks).fetchone()[0]
            else:
                drafts_today_n = 0

            pending_rows = _dicts(conn.execute(
                "SELECT p.id, p.draft_id, p.status, d.title FROM publishes p "
                "JOIN drafts d ON d.id = p.draft_id "
                "WHERE p.published_at IS NULL AND p.account=? ORDER BY p.id DESC", (name,)).fetchall())
            pub_today = conn.execute(
                "SELECT COUNT(*) FROM publishes WHERE account=? AND date(published_at)=date('now','localtime')",
                (name,)).fetchone()[0]

            accounts.append({
                "slot": i, "name": name, "tracks": tracks,
                "autoWrite": (st.get("wechat%dAutoWrite" % i) or "") == "1",
                "ready": ready, "why": why,
                "draftsToday": drafts_today_n,
                "pending": pending_rows,
                "pendingPublish": len(pending_rows),
                "publishedToday": pub_today,
            })

            for track in tracks:
                pool, items = pool_for(conn, track)
                recommend.append({
                    "slot": i, "account": name, "track": track,
                    "pool": pool, "items": items,
                })

        # ── 今日战报（横排指标，每项带可跳转的 target）──
        #
        # 每项都带 go：前端据此决定点它跳到哪个模块。
        # 指标不能点了没反应 —— 看到「待出图 11」却不知道是哪 11 篇，等于没给。
        mat_snap = load_snapshot(MAT_SNAPSHOT)
        rss_snap = load_snapshot(RSS_SNAPSHOT)
        mat_rows = materials_rows(mat_snap, today)
        rss_rows = rss_snap.get("items") or []
        rss_today = [x for x in rss_rows
                     if str(x.get("fetchedAt") or "")[:10] == today
                     or _ts(x.get("time")) >= _ts(today)]

        topics_today = conn.execute(
            "SELECT COUNT(*) FROM topics WHERE date(created_at)=date('now','localtime')").fetchone()[0]
        drafts_today_rows = _dicts(conn.execute(
            "SELECT id, title, track, status, word_count, images_count, created_at FROM drafts "
            "WHERE date(created_at)=date('now','localtime') ORDER BY id DESC").fetchall())
        pubs_today = conn.execute(
            "SELECT COUNT(*) FROM publishes WHERE date(published_at)=date('now','localtime')").fetchone()[0]
        cand_total = conn.execute(
            "SELECT COUNT(*) FROM topics WHERE status='candidate'").fetchone()[0]
        pending_total = conn.execute(
            "SELECT COUNT(*) FROM publishes p JOIN drafts d ON d.id = p.draft_id "
            "WHERE p.published_at IS NULL").fetchone()[0]

        # 绘图口径（问过用户：要「待出图文章」和「已出图数量」）
        #   待出图 = 已排好版但还没有图的（formatted 且 images_count=0）
        #   已出图 = 图位已就绪的（illustrated 及以上，images_count>0）
        # 不用 image_jobs 数：那是一次生成任务的条数（一个任务可能出 4 张），
        # 和「有几篇文章配好图了」不是一回事，混在一起会让人误读。
        wait_img = conn.execute(
            "SELECT COUNT(*) FROM drafts WHERE status='formatted' "
            "AND COALESCE(images_count,0)=0").fetchone()[0]
        has_img = conn.execute(
            "SELECT COUNT(*) FROM drafts WHERE COALESCE(images_count,0)>0").fetchone()[0]
        img_assets = conn.execute("SELECT COUNT(*) FROM image_assets").fetchone()[0]
        img_today = conn.execute(
            "SELECT COUNT(*) FROM image_assets WHERE date(created_at)=date('now','localtime')").fetchone()[0]

        briefing = {
            "materials": len(mat_rows),
            "rss": len(rss_rows),
            "topics": topics_today,
            "drafts": len(drafts_today_rows),
            "published": pubs_today,
            "candidatePool": cand_total,
            "pendingPublish": pending_total,
            "waitImage": wait_img,
            "hasImage": has_img,
            "imageAssets": img_assets,
            "imageToday": img_today,
        }

        # ── 创作素材推荐：热点 / 资讯，各 10 条 ──
        tidx = topic_index(conn)
        material_recs = {
            "hot": rank_materials(mat_rows, sub_all, tidx),
            "news": rank_materials(rss_rows, sub_all, tidx),
        }

        # ── 选题早报：优先订阅赛道，不足 10 条再按加权分补 ──
        #
        # 用户口径（2026-11-27）：「优先匹配订阅的赛道选题，没有再按最值得写
        # 即用户最想看的选题推荐，10条」。
        #
        # 所以是**两段式**，不是单纯按分排：
        #   ① 先把「赛道 ∈ 订阅赛道」的挑出来，按加权分排，最多 10 条；
        #   ② 不够 10 条，再用其余赛道的按加权分补满。
        #
        # **必须从全库候选取，不能只从 recommend 取**：recommend 是按账号订阅
        # 赛道生成的，只含订阅赛道。实测踩过 —— 某天 16 条候选全在
        # 「文化与生活」，而没账号订阅它，于是 recommend 为空、早报一条都推不出来，
        # 可库里明明有一堆能写的。订阅赛道没货时，恰恰最需要「按分补」。
        #
        # 判据与 pick-daily.py 基本一致（candidate 或孤儿 writing、时效窗口 >= WINDOW_MIN、
        # 素材没写过），**但候选范围放宽到近 3 天**（用户 2026-11-27 定）。
        #
        # 为什么放宽：pick-daily 用「只取当天」是为了让自动创作写当天热点；
        # 但早报是给人挑的，今天订阅赛道常常只生成了一两条（实测今天只有 1 条教育），
        # 卡死在当天就会「明明库里有 17 条 AI 与科技候选，早报却推不出来」。
        # 近 3 天是个折中：既让早报有货，又不至于推到一周前的话题
        # （真正的时效底线仍由 score_window >= WINDOW_MIN 守着）。
        sub_set = set(sub_all)
        rows = _dicts(conn.execute(
            "SELECT * FROM topics t WHERE (t.status='candidate' OR (t.status='writing' "
            "AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.topic_id=t.id))) "
            "AND date(t.created_at) >= date('now','localtime','-2 day')").fetchall())
        flat = []
        for d in rows:
            if (d.get("score_window") or 0) < WINDOW_MIN:
                continue
            if already_written(conn, d.get("source_key")):
                continue
            track = (d.get("track") or "").strip()
            if not track:
                continue
            flat.append({
                "id": d.get("id"),
                "title": d.get("title") or "",
                "score": round(score_of(d), 2),
                "parts": {
                    "emotion": d.get("score_emotion") or 0,
                    "difference": d.get("score_difference") or 0,
                    "audience": d.get("score_audience") or 0,
                    "window": d.get("score_window") or 0,
                },
                "form": d.get("article_form") or "",
                "direction": d.get("direction") or "",
                "track": track,
                # 账号名按订阅赛道反查（同一赛道多个号时取第一个，只作展示）
                "account": next((a["name"] for a in accounts if track in (a["tracks"] or [])), ""),
                "url": d.get("source_url") or "",
                "subscribed": track in sub_set,
            })
        flat.sort(key=lambda x: (-x["score"], -(x["id"] or 0)))
        picked = [x for x in flat if x["subscribed"]][:REC_N]
        if len(picked) < REC_N:
            picked += [x for x in flat if not x["subscribed"]][:REC_N - len(picked)]
        topic_recs = picked

        # ── 今日待办：不是「状态描述」，是「还没做什么」的清单 ──
        #
        # 用户口径（2026-11-27）：「今日待办是要告诉我还没做什么，督促我去做」。
        #
        # 所以这里和第一版有三处不同：
        #   ① 判定顺序改成**积压优先**：待发 > 写了一半 > 待选题。
        #      第一版先看「今天有没有稿」，没有就直接判「无可用选题」——
        #      实测墨鱼帝有 4 篇待发，却被显示成「该赛道今天没有可写选题」，
        #      明明有活可干却告诉用户没事干，这是最伤的一种错。
        #   ② 不再只给一个 next，而是**列成待办清单**（最多 3 条），
        #      每条带数量：待发几篇、写了几篇、可选几条。
        #   ③ 每条都有 done 标记，前端据此显示「✓ 已做」还是「待办」。
        #
        # 另外补「欠账」指标（昨天达没达标、本周几天达标），
        # 没有对比就没有督促 —— 单看「今日 0/1」不知道自己是不是连着欠了三天。
        # today 是字符串（上面 .isoformat() 过），这里算周起点要用真正的 date
        _today_d = date.today()
        week_start = (_today_d - timedelta(days=6))
        _yesterday = (_today_d - timedelta(days=1)).isoformat()
        for a in accounts:
            tracks_set = set(a.get("tracks") or [])
            # 该账号赛道下的草稿（全部状态，不只是今天的）
            mine = [d for d in _dicts(conn.execute(
                "SELECT id, title, status, track, created_at FROM drafts "
                "WHERE track IN (%s) ORDER BY id DESC" % ",".join("?" * len(tracks_set)),
                list(tracks_set)).fetchall())] if tracks_set else []
            by_status = {}
            for d in mine:
                by_status.setdefault(d.get("status") or "", []).append(d)

            todos = []

            # ① 待发（最高优先，跨天累积的都算 —— 发了才算今天的成绩）
            pending_rows = a.get("pending") or []
            n_pending = len(pending_rows)
            # 已入草稿箱 vs 待配图/待入箱
            in_box = [x for x in pending_rows if (x.get("status") or "") == "draftbox"]
            if n_pending:
                todos.append({
                    "kind": "publish", "done": False,
                    "title": "发 %d 篇（草稿箱里等着）" % n_pending,
                    "why": ("其中 %d 篇已入草稿箱" % len(in_box)) if in_box else "",
                    "refId": pending_rows[0].get("draft_id"),
                    "count": n_pending,
                    "label": "去发布",
                })

            # ② 今天的成稿目标
            if a["draftsToday"] <= 0:
                # 从它订阅赛道的推荐选题里挑分最高的，说明「有多少可写」
                cands = []
                for r in recommend:
                    if r["slot"] != a["slot"]:
                        continue
                    for it in r["items"]:
                        cands.append(dict(it, track=r["track"]))
                cands.sort(key=lambda x: -x["score"])
                if cands:
                    best = cands[0]
                    todos.append({
                        "kind": "topic", "done": False,
                        "title": "今天还没写稿，库里 %d 条可写" % len(cands),
                        "why": "最高分：" + best["track"] + " · " + str(best["score"]),
                        "refId": best["id"], "track": best["track"],
                        "count": len(cands),
                        "label": "去创作",
                    })
                else:
                    # 说清真实原因，不要只甩一句「没有选题」
                    reasons = []
                    if not tracks_set:
                        reasons.append("账号没订阅赛道")
                    else:
                        for r in recommend:
                            if r["slot"] != a["slot"]:
                                continue
                            p = r["pool"]
                            if p["candidates"] == 0:
                                if p["written"]:
                                    reasons.append("%s 的 %d 条都写过了" % (r["track"], p["written"]))
                                elif p["expired"]:
                                    reasons.append("%s 的 %d 条都过期了" % (r["track"], p["expired"]))
                    todos.append({
                        "kind": "empty", "done": False,
                        "title": "今天还没写稿，且没有可写选题",
                        "why": "；".join(reasons[:2]) or "候选还没生成",
                        "refId": None, "count": 0,
                        "label": "去选题库生成",
                    })
            else:
                todos.append({
                    "kind": "written", "done": True,
                    "title": "今天已成稿 %d 篇" % a["draftsToday"],
                    "why": "", "refId": None, "count": a["draftsToday"],
                    "label": "",
                })

            # ③ 写了一半的（有初稿/打磨完但还没排版的）
            half = (by_status.get("draft") or []) + (by_status.get("polished") or []) + (by_status.get("reviewed") or [])
            if half:
                todos.append({
                    "kind": "draft", "done": False,
                    "title": "%d 篇写到一半没排完" % len(half),
                    "why": "最近一篇 #" + str(half[0]["id"]),
                    "refId": half[0]["id"], "count": len(half),
                    "label": "继续写",
                })

            # ④ 排好版但没配图的
            wait_img = [d for d in mine if (d.get("status") or "") == "formatted" and not (d.get("images_count") or 0)]
            if wait_img:
                todos.append({
                    "kind": "image", "done": False,
                    "title": "%d 篇已排版但没配图" % len(wait_img),
                    "why": "配完图才能进草稿箱",
                    "refId": wait_img[0]["id"], "count": len(wait_img),
                    "label": "去配图",
                })

            a["todos"] = todos
            a["todoOpen"] = sum(1 for t in todos if not t["done"])
            a["target"] = 1
            a["doneToday"] = 1 if a["publishedToday"] >= 1 else 0
            # 兼容旧字段：next = 第一条未完成待办
            first_open = next((t for t in todos if not t["done"]), None)
            a["next"] = ({"kind": first_open["kind"], "refId": first_open["refId"],
                          "track": first_open.get("track"),
                          "label": first_open["label"]} if first_open else None)
            a["phase"] = "done" if a["publishedToday"] >= 1 else ("work" if first_open else "done")
            a["phaseLabel"] = "今天已达标" if a["publishedToday"] >= 1 else ("还有 %d 项没做" % a["todoOpen"] if a["todoOpen"] else "今天已达标")

            # 欠账：昨天 + 本周达标天数
            #
            # 口径说明（实测踩过）：publishes.published_at **当前全是 NULL** ——
            # 那 7 条记录都是 status=uploaded（进草稿箱），不是真发出去。
            # 如果只按 published_at 算，每周都是 0 天，会被读成「一直没干活」。
            # 所以「达标」按**成稿**算（drafts 当天有稿），发布只作为加分项显示。
            a["yesterdayDone"] = conn.execute(
                "SELECT COUNT(*) FROM drafts WHERE date(created_at)=? AND track IN (%s)"
                % ",".join("?" * len(tracks_set)),
                [_yesterday] + list(tracks_set)).fetchone()[0] > 0 if tracks_set else False
            a["weekDays"] = conn.execute(
                "SELECT COUNT(DISTINCT date(created_at)) FROM drafts "
                "WHERE date(created_at) >= ? AND track IN (%s)" % ",".join("?" * len(tracks_set)),
                [week_start.isoformat()] + list(tracks_set)).fetchone()[0] if tracks_set else 0
            # 本周发出去几篇（真发布，不是进草稿箱）
            a["weekPublished"] = conn.execute(
                "SELECT COUNT(*) FROM publishes WHERE account=? AND published_at IS NOT NULL "
                "AND date(published_at) >= ?", (a["name"], week_start.isoformat())).fetchone()[0]

        # ── 其它统计 ──
        days, dser, pser = [], [], []
        for k in range(6, -1, -1):
            day = (date.today() - timedelta(days=k)).isoformat()
            days.append(day[5:])
            dser.append(conn.execute(
                "SELECT COUNT(*) FROM drafts WHERE date(created_at)=?", (day,)).fetchone()[0])
            pser.append(conn.execute(
                "SELECT COUNT(*) FROM publishes WHERE date(published_at)=?", (day,)).fetchone()[0])

        funnel = {r[0]: r[1] for r in conn.execute(
            "SELECT status, COUNT(*) FROM drafts GROUP BY status").fetchall()}
        track_stats = _dicts(conn.execute(
            "SELECT COALESCE(NULLIF(track,''),'未标赛道') AS track, COUNT(*) AS n "
            "FROM drafts WHERE date(created_at) >= date('now','localtime','-6 day') "
            "GROUP BY track ORDER BY n DESC LIMIT 8").fetchall())

        def _count(sql):
            return conn.execute(sql).fetchone()[0]

        library = {
            "benchAccounts": _count("SELECT COUNT(*) FROM bench_accounts"),
            "benchArticles": _count("SELECT COUNT(*) FROM bench_articles"),
            "inspirations": _count("SELECT COUNT(*) FROM inspirations"),
            "styles": _count("SELECT COUNT(*) FROM writing_styles"),
            "lastCrawl": (_count("SELECT COALESCE(MAX(collected_at),'') FROM bench_accounts") or ""),
        }

        return {
            "ok": True,
            "today": today,
            "briefing": briefing,
            "materialRecs": material_recs,
            "bench": bench_report(conn, today),
            "topicRecs": topic_recs,
            "todos": accounts,
            # 今日定时任务执行台账（2026-11-28 加）。
            # 只取今天的几条，读不到就空列表 —— 首页不该因为台账缺失而报错。
            "runs": run_logs_today(conn, today),
            "recommend": recommend,      # 按赛道的完整推荐（旧字段，保留给兼容）
            "stats": {
                "trend": {"days": days, "drafts": dser, "publishes": pser},
                "funnel": funnel,
                "trackStats": track_stats,
                "library": library,
            },
            "rule": {"weights": WEIGHTS, "windowMin": WINDOW_MIN},
            "style": {"code": STYLE_CODE, "name": STYLE_NAME},
            "subscribedTracks": sub_all,
        }
    finally:
        conn.close()


# 定时任务台账里关心的任务类型 → 人读名字。
# 只列这三类：其余（write/image 等）是单篇动作，首页不展示。
RUN_TASK_LABEL = {
    "collect": "素材采集",
    "auto-write": "自动创作",
    "bench": "对标采集",
}


def run_logs_today(conn, today):
    """取今天的定时任务执行记录，按任务类型归并成「每个任务今天最后一次」。

    为什么只留最后一次：同一个任务今天可能手动补跑过，
    首页要回答的是「今天这个任务最终成没成」，不是列出所有尝试。

    全程 try/except：run_logs 表可能不存在（老库），
    那时返回空列表，让首页显示「今天还没有执行记录」，而不是整页报错。
    """
    try:
        rows = conn.execute(
            "SELECT task, title, status, summary, error, started_at, finished_at "
            "FROM run_logs WHERE date(started_at) = ? "
            "ORDER BY started_at DESC", (today,)
        ).fetchall()
    except Exception:
        return []

    seen = {}
    for r in rows:
        t = r["task"] or "other"
        if t in seen:
            continue                      # 已经取到该类最新的一条
        seen[t] = {
            "task": t,
            "label": RUN_TASK_LABEL.get(t, t),
            "title": r["title"] or "",
            "status": r["status"] or "",
            "summary": r["summary"] or "",
            "error": r["error"] or "",
            "startedAt": r["started_at"] or "",
            "finishedAt": r["finished_at"] or "",
        }

    # 按固定顺序输出：采集 → 自动创作 → 对标采集，跟定时任务的实际顺序一致
    order = ["collect", "auto-write", "bench"]
    out = [seen[t] for t in order if t in seen]
    # 其余类型（手动触发的 write/image 等）附在后面
    out.extend(v for k, v in seen.items() if k not in order)
    return out


def main():
    ap = argparse.ArgumentParser(description="首页数据")
    ap.add_argument("cmd", nargs="?", default="")
    ap.parse_args()
    try:
        out = build()
    except Exception as e:
        out = {"ok": False, "error": "%s: %s" % (type(e).__name__, e)}
    print(json.dumps(out, ensure_ascii=False))
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
