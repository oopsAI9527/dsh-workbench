#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""抓一次热榜快照，供「素材库」表格展示。

用法：
    python tools/gen-materials.py

输出：lib/materials.snapshot.json（再由 gen-catalog.py 一起注入 client.js）

数据来源分两类（详见 collect-source-material/references/platforms.md 的实测记录）：
  · 直取（能拿到真实原文链接）：今日头条、百度热搜、抖音热榜
  · 聚合兜底（拿不到原文链接，用平台搜索链接代替）：微博、知乎 走 60s API

注意：热榜数据是**某一时刻的快照**，不是实时。表格里会显示抓取日期。
"""

import datetime
import io
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
OUT = os.path.join(PLUGIN, "lib", "materials.snapshot.json")

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")


def _load_track_fn():
    """从 topic-pipeline.py 借 guess_tracks，**模块级加载一次**。

    为什么不在 normalize 里每次现加载：188 条素材每条都 exec_module 一次
    （约 7900 行），实测慢到不可接受。加载一次复用，成本可以忽略。

    借而不是另写一份：赛道词表只在 topic-pipeline 维护，
    这里再抄一份必然出现「采集说 A、选题说 B」的漂移。
    """
    try:
        import importlib.util as _ilu
        p = os.path.join(HERE, "topic-pipeline.py")
        sp = _ilu.spec_from_file_location("_tp_for_tracks", p)
        mod = _ilu.module_from_spec(sp)
        sp.loader.exec_module(mod)
        return getattr(mod, "guess_tracks", None)
    except Exception:
        return None


_GUESS_TRACKS = _load_track_fn()

# 原文链接拿不到就留空（不用搜索链接冒充原文）——表格里会显示「—」

DIRECT = [
    # (平台名, 接口, 条目数组路径, 标题键, 热度键, 链接键, (id键, 链接模板))
    ("今日头条", "https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc",
     ["data"], ["Title", "title"], ["HotValue", "hot_value"], ["Url", "url"], None),
    ("百度", "https://top.baidu.com/api/board?platform=wise&tab=realtime",
     ["data", "cards", "0", "content", "0", "content"],
     ["word", "query", "title"], ["hotScore", "hot"], ["url", "rawUrl"], None),
    ("抖音", "https://www.douyin.com/aweme/v1/web/hot/search/list/",
     ["data", "word_list"], ["word", "sentence"], ["hot_value", "hot"],
     ["url", "share_url"], ("sentence_id", "https://www.douyin.com/hot/{}")),
]

# ── 微博 / 知乎：直连官方热搜接口（2026-12-03 改写）──
#
# 原来这两个渠道走 60s.viki.moe 聚合（代码里叫 AGG）。2026-12-03 起那个站
# 被 Cloudflare 停用：HTTP 429，body 是 "error code: 1027"
# （This website has been suspended），微博/知乎连续几天全空 ——
# 而代码里只是 try/except 记一条 note，界面上什么都看不出来，
# 表现就是「7 个渠道只有 2~3 个有数据」。
#
# 改成直连官方接口，顺带解决另一个老问题：**聚合接口不给原文链接**，
# 素材表那两列一直是「—」。直连能拿到真实原文地址。
WEIBO_HOT = "https://weibo.com/ajax/side/hotSearch"
ZHIHU_HOT = "https://api.zhihu.com/topstory/hot-lists/total?limit=50"


def _hot_num(text):
    """「944 万热度」→ 9440000。解析不出数字就返回空串（宁可空，不要假数字）。"""
    s = str(text or "")
    m = re.search(r"([\d.]+)\s*万", s)
    if m:
        try:
            return str(int(float(m.group(1)) * 10000))
        except Exception:
            return ""
    m = re.search(r"(\d+)", s)
    return m.group(1) if m else ""


def _row(platform, date, rank, title, hot, url, kind, tracks_fn):
    """统一的行结构，跟 normalize() 产出的字段完全一致。"""
    tracks = []
    if tracks_fn:
        try:
            tracks = tracks_fn(title, top=3)
        except Exception:
            tracks = []
    return {
        "key": f"{platform}@{date}#{rank}",
        "platform": platform,
        "rank": rank,
        "title": title,
        "hot": str(hot) if str(hot).isdigit() else "",
        "url": url,
        "date": date,
        "urlKind": kind,
        "tracks": tracks,
    }

# ── AIHOT（AI 与 IT 渠道）──
# 60s 聚合没有 AI/IT 频道（实测 36kr / hackernews / github / v2ex / ithome … 全部 404），
# AIHOT 是多源聚合，覆盖 IT之家(RSS)、Hacker News、TechCrunch、X、技术博客等，
# 一条接入同时补上 AI 与 IT 两类渠道。
# 用 JSON 接口（/api/v1/*），不用 /agent/*（返回给人读的 Markdown）；
# AIHOT 使用说明写明：做定时同步或本地副本请用 JSON 接口，UA 用 aihot-api/2.0.0。
AIHOT_BASE = "https://aihot.news"
AIHOT_UA = "aihot-api/2.0.0"
AIHOT = [
    ("AI·热点", "/api/v1/hot-topics", "hot"),                 # 多源交叉的热点事件
    ("AI·资讯", "/api/v1/items?limit=50&window=24h", "feed"),  # 24 小时内的 AI 资讯，带摘要
]


def _maybe_decompress(raw, ctype_header):
    """按 Content-Encoding 解压。AIHOT 强制压缩传输（不压缩直接 406）。"""
    enc = (ctype_header or "").lower().strip()
    if enc == "gzip":
        import gzip as _gz
        return _gz.decompress(raw)
    if enc == "br":
        try:
            import brotli as _br
            return _br.decompress(raw)
        except ImportError:
            raise RuntimeError("接口用了 brotli 压缩，但没装 brotli 库（pip install brotli）")
    if enc == "deflate":
        import zlib as _zl
        return _zl.decompress(raw, -_zl.MAX_WBITS)
    return raw


def fetch_json_gzip(url, headers, timeout=30, retries=2):
    """取 JSON，带 gzip 协商。

    为什么要单独一个函数（2026-12-03 加）
    ------------------------------------
    AIHOT 改了接口规则：它的 /api/v1/* **只发压缩后的内容**，
    不带头部的请求一律返回 406，body 里写着：
      {"title":"Compression required",
       "detail":"AIHOT 的接口和 RSS 只发压缩后的内容：请求头加上 Accept-Encoding: gzip 或 br"}
    我们原来不带 Accept-Encoding，于是 AI·热点 / AI·资讯 两个渠道
    每天都采集失败、静默留空（实测 2026-12-03：7 个渠道只有 3 个有数据）。
    """
    last = None
    for _ in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
                enc = r.headers.get("Content-Encoding", "")
            raw = _maybe_decompress(raw, enc)
            for ch in ("utf-8", "gb18030"):
                try:
                    return json.loads(raw.decode(ch))
                except Exception:
                    continue
            raise ValueError("response is not JSON")
        except Exception as e:      # noqa: BLE001
            last = e
    raise last


def fetch_json(url, timeout=25, retries=2, referer=None):
    """取 JSON。抖音等站偶发 SSL 瞬时失败，所以重试一次。

    referer：默认用 url 自己。但有些站会因此拒绝 —— 微博热搜接口就是，
    Referer 填接口地址会 403，必须填站点首页（2026-12-03 踩过）。
    """
    last = None
    for _ in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA,
                "Accept": "application/json,text/html,*/*",
                "Accept-Language": "zh-CN,zh;q=0.9",
                "Referer": referer or url,
            })
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
            for enc in ("utf-8", "gb18030"):
                try:
                    return json.loads(raw.decode(enc))
                except Exception:
                    continue
            raise ValueError("response is not JSON")
        except Exception as e:      # noqa: BLE001  网络瞬时错误统一重试
            last = e
    raise last


def dig(obj, path):
    cur = obj
    for key in path:
        if isinstance(cur, dict):
            cur = cur.get(key)
        elif isinstance(cur, list) and key.isdigit():
            idx = int(key)
            cur = cur[idx] if idx < len(cur) else None
        else:
            return None
        if cur is None:
            return None
    return cur


def pick(item, keys):
    low = {k.lower(): v for k, v in item.items()}
    for k in keys:
        if k.lower() in low and low[k.lower()] not in (None, ""):
            return low[k.lower()]
    return ""


def normalize(platform, items, title_keys, hot_keys, url_keys, id_rule, date):
    rows = []
    for i, item in enumerate(items, 1):
        if not isinstance(item, dict):
            continue
        title = str(pick(item, title_keys)).strip()
        if not title:
            continue
        hot = pick(item, hot_keys)
        real = str(pick(item, url_keys)).strip()
        url, kind = real, "原文"
        # 平台给的是搜索页而不是原文（百度 board 就是这种），按「拿不到」处理，留空
        if url and re.search(r"(/s\?word=|/search\?|/search/|s\?wd=|baidu\.com/s\?)", url):
            url, kind = "", "无"
        if not url and id_rule is not None:
            # 平台不给链接但有条目 id 时，拼出详情页地址（抖音 /hot/<id>）
            ident = pick(item, [id_rule[0]])
            if ident not in (None, ""):
                url, kind = id_rule[1].format(ident), "原文"
        # 可选赛道（2026-11-19 加）：采集时就给每条素材打上候选赛道标签。
        #
        # 为什么在采集阶段就算，而不是等选题时再判：
        # 用户在热榜页挑素材，第一眼要看到的是「这条能写哪几类」。
        # 等到选题阶段才算，他得先点进去、跑一遍 Agent 才知道，太晚。
        #
        # 用 guess_tracks（多候选打分），不是 guess_track（单赛道）——
        # 实测单赛道判断有 81% 落到兜底「文化与生活」，等于没判。
        # 多候选给出前 3 个 + 命中词，用户一眼能看出靠谱不靠谱。
        #
        # 判不出来就留空列表，**不硬塞兜底值** —— 空着至少诚实，
        # 塞个「文化与生活」会让人以为真判出来了。
        tracks = []
        if _GUESS_TRACKS:
            try:
                tracks = _GUESS_TRACKS(title, top=3)
            except Exception:
                tracks = []

        rows.append({
            "key": f"{platform}@{date}#{i}",
            "platform": platform,
            "rank": i,
            "title": title,
            "hot": str(hot) if str(hot).isdigit() else "",
            "url": url,
            "date": date,
            "urlKind": kind,
            "tracks": tracks,
        })
    return rows


def _keep_days():
    """保留天数：settings.materialKeepDays 优先，兜底 7。

    2026-11-13：原来写死 7，用户没法调。现在界面可配，
    但取值走 appconfig，保证「设置页改了真的生效」。
    """
    try:
        import sys as _sys
        import os as _os
        _sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
        import appconfig
        return max(1, min(appconfig.get_int("materialKeepDays", 7), 30))
    except Exception:
        return 7


def main():
    date = datetime.datetime.now().strftime("%Y-%m-%d")
    all_rows = []
    notes = []
    # 本次抓取成功的平台。合并时只替换这些平台的数据——
    # 抓失败的平台保留当天上一版，避免"一次失败把当天已有的数据抹掉"。
    fetched_ok = set()

    for platform, url, path, tk, hk, uk, id_rule in DIRECT:
        try:
            data = fetch_json(url)
            items = dig(data, path) or []
            rows = normalize(platform, items, tk, hk, uk, id_rule, date)
            all_rows.extend(rows)
            fetched_ok.add(platform)
            notes.append(f"{platform}: {len(rows)} 条（直取）")
        except Exception as e:
            notes.append(f"{platform}: 失败 {type(e).__name__} {e}")

    # ── 微博：直连官方热搜（2026-12-03 换掉已停用的 60s 聚合）──
    try:
        # Referer 必须是站点首页，填接口地址会被 403（2026-12-03 实测）
        d = fetch_json(WEIBO_HOT, timeout=25, referer="https://weibo.com/")
        items = (d.get("data") or {}).get("realtime") or []
        rows = []
        for i, t in enumerate(items, 1):
            if not isinstance(t, dict):
                continue
            # word 是干净标题；word_scheme 带 #...# 包装，不用它
            title = str(t.get("word") or t.get("note") or "").strip()
            if not title:
                continue
            # 微博热搜「词条」直接拼搜索页，读者点开就能看讨论
            rows.append(_row("微博", date, i, title, t.get("num"),
                             "https://s.weibo.com/weibo?q=" + urllib.parse.quote("#" + title + "#"),
                             "原文", _GUESS_TRACKS))
        all_rows.extend(rows)
        fetched_ok.add("微博")
        notes.append(f"微博: {len(rows)} 条（直连）")
    except Exception as e:
        notes.append(f"微博: 失败 {type(e).__name__} {e}")

    # ── 知乎：直连热榜 ──
    try:
        d = fetch_json(ZHIHU_HOT, timeout=30, referer="https://www.zhihu.com/")
        items = d.get("data") or []
        rows = []
        for i, t in enumerate(items, 1):
            if not isinstance(t, dict):
                continue
            tg = t.get("target") or {}
            title = str(tg.get("title") or "").strip()
            if not title:
                continue
            # 接口给的是 api.zhihu.com/questions/<id>，换成网页版地址才点得开
            url = str(tg.get("url") or "").strip()
            m = re.search(r"/questions/(\d+)", url)
            if m:
                url, kind = "https://www.zhihu.com/question/" + m.group(1), "原文"
            else:
                url, kind = "", "无"
            rows.append(_row("知乎", date, i, title, _hot_num(t.get("detail_text")),
                             url, kind, _GUESS_TRACKS))
        all_rows.extend(rows)
        fetched_ok.add("知乎")
        notes.append(f"知乎: {len(rows)} 条（直连）")
    except Exception as e:
        notes.append(f"知乎: 失败 {type(e).__name__} {e}")

    # ── AIHOT：AI 与 IT 渠道 ──
    # 为什么接它：60s 聚合只有微博/知乎/抖音/头条，**没有 AI/IT 频道**（实测全部 404）。
    # AIHOT 是多源聚合，覆盖 IT之家(RSS)、Hacker News、TechCrunch、X、技术博客等，
    # 一条接入就同时补上 AI 与 IT 两类渠道。
    # 用 JSON 接口而非 /agent/*（后者返回给人读的 Markdown，不适合本地归档）——
    # AIHOT 使用说明明确：做定时同步/本地副本请用 JSON 接口，UA 用 aihot-api/2.0.0。
    for platform, path, kind in AIHOT:
        try:
            # Accept-Encoding 必须带（2026-12-03 修）：AIHOT 只发压缩内容，
            # 不带这个头会返回 406 Compression required，两个 AI 渠道直接空着。
            data = fetch_json_gzip(
                AIHOT_BASE + path,
                headers={
                    "User-Agent": AIHOT_UA,
                    "Accept": "application/json",
                    "Accept-Encoding": "gzip",
                },
            )
            items = data.get("items") or []
            rows = []
            for i, it in enumerate(items, 1):
                if not isinstance(it, dict):
                    continue
                title = str(it.get("title") or "").strip()
                if not title:
                    continue
                links = it.get("links") or {}
                src = it.get("source")
                src_name = (src.get("name") if isinstance(src, dict) else str(src or "")) or ""
                if kind == "hot":
                    # 来源数当热度：被越多源同时报道的才是真热点
                    hot = str(it.get("sourceCount") or "")
                    extra = "、".join((it.get("sourceNames") or [])[:3])
                else:
                    hot = str(it.get("score") or "")
                    extra = str(it.get("summary") or "")[:150]
                orig = links.get("original") or ""
                # 赛道标签（2026-12-03 补）：AIHOT 两条频道原来不带 tracks，
                # 于是这批素材在选题/写作时没有赛道可用 —— 而这两个频道
                # **本身就是 AI/IT 内容**，赛道是确定的，不该留空。
                # 先按标题猜（能猜出更细的更好），猜不出来才用频道默认值。
                _tr = []
                if _GUESS_TRACKS:
                    try:
                        _tr = _GUESS_TRACKS(title, top=3)
                    except Exception:
                        _tr = []
                if not _tr:
                    _tr = [{"track": "AI 与科技", "score": 1.0,
                            "hits": ["（AIHOT 频道默认）"]}]
                rows.append({
                    "key": f"{platform}@{date}#{i}",
                    "platform": platform,
                    "rank": i,
                    "title": title,
                    "hot": hot if hot.isdigit() else "",
                    "url": orig or links.get("aihot") or "",
                    "date": date,
                    "urlKind": "原文" if orig else ("AIHOT" if links.get("aihot") else "无"),
                    "summary": extra,
                    "sourceName": src_name,
                    "tracks": _tr,
                })
            all_rows.extend(rows)
            fetched_ok.add(platform)
            notes.append(f"{platform}: {len(rows)} 条（AIHOT）")
        except Exception as e:
            notes.append(f"{platform}: 失败 {type(e).__name__} {e}")

    # 合并进「7 天滚动归档」：同一天重跑就覆盖当天，超过 7 天的日期被裁掉
    archive = {"byDate": {}}
    if os.path.exists(OUT):
        try:
            prev = json.load(io.open(OUT, encoding="utf-8"))
            if isinstance(prev.get("byDate"), dict):
                archive["byDate"] = prev["byDate"]
        except Exception:
            pass
    # 按平台合并：成功的平台用新数据替换，失败的平台保留当天上一版。
    # （以前是整日覆盖 archive[byDate][date] = all_rows——抖音抓失败一次，
    #   当天早先采到的 49 条抖音数据就被一起抹掉了。）
    if all_rows or fetched_ok:
        prev_today = archive["byDate"].get(date) or []
        kept = [r for r in prev_today if r.get("platform") not in fetched_ok]
        if kept:
            stale = sorted({r["platform"] for r in kept})
            notes.append("保留当天上一版（本次未抓到）: " + "、".join(stale))
        archive["byDate"][date] = kept + all_rows

    keep = sorted(archive["byDate"].keys())[-_keep_days():]
    archive["byDate"] = {d: archive["byDate"][d] for d in keep}
    archive["dates"] = keep                        # 升序，最后一个是最新
    archive["platforms"] = sorted({r["platform"] for d in keep for r in archive["byDate"][d]})
    archive["fetchedAt"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    archive["today"] = date

    io.open(OUT, "w", encoding="utf-8", newline="\n").write(
        json.dumps(archive, ensure_ascii=False, indent=1))

    total = sum(len(v) for v in archive["byDate"].values())
    print(f"素材归档写入 {os.path.relpath(OUT, PLUGIN)}：{len(keep)} 天 / 共 {total} 条 / {len(archive['platforms'])} 平台")
    for d in keep:
        n = len(archive["byDate"][d])
        mark = "  ← 今天" if d == date else ""
        print(f"  {d}  {n:>3} 条{mark}")
    for n in notes:
        print("  " + n)
    return 0 if keep else 1


if __name__ == "__main__":
    sys.exit(main())
