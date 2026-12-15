#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""资讯雷达 · RSS 订阅采集（独立于每日热榜）。

    python tools/gen-rss.py                    # 抓全部订阅源
    python tools/gen-rss.py --limit 5           # 每个源最多 5 条
    python tools/gen-rss.py --list              # 只列出订阅源，不抓

为什么不塞进 gen-materials.py（2026-11-24 定）：
    「每日热榜」是**榜单**（7 平台、有排名、只有标题、天天变）；
    「资讯雷达」是**订阅流**（RSS、有正文摘要、可能有旧文、按信源组织）。
    两者数据形态和用法完全不同 —— 塞在一起会让热榜列表失真，
    也没法做「按信源筛选 / 只看有摘要的」这类 RSS 专属操作。
    所以独立成一个子菜单 + 独立快照文件。

数据来源：
    复用已安装的 news-aggregator-skill 的采集能力（rss_parser.fetch_rss_feed），
    不自己重写抓取逻辑 —— 两处各写一份必然漂移，这个仓库已经吃过亏。

输出：lib/rss.snapshot.json
    {
      "fetchedAt": "2026-11-24 09:00",
      "today": "2026-11-24",
      "feeds": [{"name": "IT之家", "url": "...", "count": 3, "ok": true}],
      "items": [
        {"key": "rss:IT之家:abc123", "source": "IT之家", "title": "...",
         "url": "...", "time": "...", "heat": "", "summary": "...",
         "tracks": [{"track": "AI 与科技", "score": 2.0, "hits": ["AI"]}],
         "fetchedAt": "2026-11-24 09:00"}
      ]
    }
"""
import argparse
import hashlib
import io
import json
import os
import re
import sys
import warnings
from datetime import datetime

# news-aggregator-skill 的 rss_parser 用 bs4 的 html.parser 解析 XML，
# 每次都会刷一堆 XMLParsedAsHTMLWarning。实测不影响解析结果（它的解析是对的），
# 但会把 stderr 刷满、让退出码变成 1，看起来像抓取失败。这里统一静音。
try:
    from bs4 import XMLParsedAsHTMLWarning
    warnings.filterwarnings("ignore", category=XMLParsedAsHTMLWarning)
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
OUT = os.path.join(PLUGIN, "lib", "rss.snapshot.json")

# 已安装的 news-aggregator-skill（技能目录）
SKILL_CANDIDATES = [
    os.path.join(os.path.dirname(PLUGIN), ".dsh", "skills", "news-aggregator-skill"),
    os.path.join(os.path.expanduser("~"), ".dsh", "skills", "news-aggregator-skill"),
]


def _find_skill():
    """找 news-aggregator-skill 的安装目录。找不到返回 None。"""
    for p in SKILL_CANDIDATES:
        if os.path.isdir(os.path.join(p, "scripts")):
            return p
    return None


def _load_skill():
    """加载 news-aggregator-skill 的 rss_parser 模块。

    返回 (fetch_rss_feed, opml_parser) 或 (None, None)。
    只借它的**抓取与解析**能力，不用它的报告生成/Playwright 那套。
    """
    skill = _find_skill()
    if not skill:
        return None, None
    scripts = os.path.join(skill, "scripts")
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    try:
        from rss_parser import fetch_rss_feed  # noqa: E402
        return fetch_rss_feed, skill
    except Exception as e:  # noqa: BLE001
        print(f"  ❌ 无法加载 news-aggregator-skill 的 rss_parser：{e}", file=sys.stderr)
        return None, None


def parse_opml(path):
    """解析 OPML，返回 [(name, xml_url), ...]。标准库实现，不依赖技能包。"""
    import xml.etree.ElementTree as ET
    try:
        tree = ET.parse(path)
    except Exception as e:  # noqa: BLE001
        print(f"  ⚠️ OPML 解析失败（{path}）：{e}", file=sys.stderr)
        return []
    feeds = []
    for outline in tree.getroot().iter("outline"):
        url = outline.get("xmlUrl")
        if not url:
            continue
        name = outline.get("title") or outline.get("text") or url
        feeds.append((name.strip(), url.strip()))
    return feeds


def find_opml(skill_dir):
    """按优先级找 OPML：用户配置 → 技能根目录 → 示例。"""
    cands = [
        os.path.join(os.path.expanduser("~"), ".config", "news-aggregator", "user_sources.opml"),
    ]
    if skill_dir:
        cands.append(os.path.join(skill_dir, "user_sources.opml"))
    for p in cands:
        if os.path.isfile(p):
            return p
    return None


def _load_track_fn():
    """借 topic-pipeline 的 guess_tracks 打赛道标签（模块级加载一次）。"""
    try:
        import importlib.util as _ilu
        p = os.path.join(HERE, "topic-pipeline.py")
        spec = _ilu.spec_from_file_location("_tp_for_rss", p)
        mod = _ilu.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return getattr(mod, "guess_tracks", None)
    except Exception:
        return None


_GUESS_TRACKS = _load_track_fn()


def parse_item_time(raw):
    """把各源五花八门的时间串解析成 datetime（带时区信息时保留）。

    实测各源格式完全不统一：
      · RFC822:  "Mon, 23 Nov 2026 18:08:29 +0800"   ← 多数 RSS 2.0
      · ISO8601: "2026-11-22T19:45:06+00:00"        ← Atom
      · 中文简写: "2026-11-23 22:40"                  ← 华尔街见闻
      · 相对词:   "Today" / "Real-time" / "Hot"      ← 部分源的偷懒写法
    解析不出来的返回 None —— 由调用方决定「留还是丢」。
    """
    s = str(raw or "").strip()
    if not s:
        return None
    # 相对词：无法定位到具体时刻，返回 None（调用方按"未知时间"处理）
    if s.lower() in ("today", "real-time", "realtime", "hot", "yesterday", "今天", "昨天", "实时"):
        return None
    # RFC822 / RFC2822（email.utils 能正确处理 +0800 这类时区）
    try:
        from email.utils import parsedate_to_datetime
        dt = parsedate_to_datetime(s)
        if dt is not None:
            # 没带时区的按本地时区算（RSS 规范要求带，但实测有源不给）
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.now().astimezone().tzinfo)
            return dt
    except Exception:
        pass
    # ISO8601（Atom 常见）与「YYYY-MM-DD HH:MM」
    for fmt in ("%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S",
                "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(s, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.now().astimezone().tzinfo)
            return dt
        except Exception:
            continue
    # 兜底：从串里抠出 YYYY-MM-DD
    m = re.search(r"(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if m:
        try:
            return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)),
                            tzinfo=datetime.now().astimezone().tzinfo)
        except Exception:
            return None
    return None


def within_days(raw_time, days, now=None):
    """判断一条内容是否在最近 N 天内。

    返回 (keep, reason)：
      keep=True  → 在窗口内，保留
      keep=True  → 时间解析不出来，**保留**（fail-open）
      keep=False → 明确超期，丢弃

    为什么解析不出来要保留、而不是丢：
      「时间未知」和「时间很旧」是两回事。丢掉了可能误杀一条好素材，
      留着最多是让用户自己判断。宁可多留，不可错杀。
    """
    dt = parse_item_time(raw_time)
    if dt is None:
        return True, "时间未知（保留）"
    now = now or datetime.now().astimezone()
    try:
        age_days = (now - dt).total_seconds() / 86400
    except Exception:
        return True, "时间比较失败（保留）"
    if age_days <= days:
        return True, ""
    return False, "超期 %.0f 天" % age_days


def item_key(source, title, url):
    """稳定去重键：同一条内容多次抓取 key 不变。"""
    raw = (url or "") + "|" + (title or "")
    h = hashlib.md5(raw.encode("utf-8", "ignore")).hexdigest()[:12]
    return "rss:%s:%s" % (source or "?", h)


def clean_summary(s):
    """清掉 RSS 摘要里的尾巴噪音。

    实测各源的摘要尾巴五花八门：「查看全文」「点击查看原文>」
    「#欢迎关注爱范儿官方微信公众号…」。这些不是内容，留着只会污染素材。
    """
    if not s:
        return ""
    t = str(s).strip()
    # 去掉常见的「查看全文/阅读原文」尾巴
    t = re.sub(r"[>\s]*(查看全文|阅读全文|点击查看原文|查看原文)[>\s]*$", "", t)
    # 去掉公众号引导语（爱范儿这类）
    t = re.sub(r"#欢迎关注[^#]*#?.*$", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    # 太短的摘要没信息量（如只剩「点击查看原文」被清空后）
    return t if len(t) >= 8 else ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=10, help="每个源最多取几条（默认 10，过滤后截断）")
    ap.add_argument("--days", type=int, default=3,
                    help="只要最近几天的内容（默认 3）。时间解析不出来的条目保留，不误杀")
    ap.add_argument("--list", action="store_true", help="只列出订阅源，不抓取")
    ap.add_argument("--keep-days", type=int, default=7, help="合并旧数据时保留几天")
    args = ap.parse_args()

    fetch_rss_feed, skill_dir = _load_skill()
    if fetch_rss_feed is None:
        print("  ❌ 找不到 news-aggregator-skill。请先安装：", file=sys.stderr)
        print("     把 news-aggregator-skill 放进 <workspace>/.dsh/skills/ 或 ~/.dsh/skills/", file=sys.stderr)
        return 1

    opml = find_opml(skill_dir)
    if not opml:
        print("  ❌ 找不到 OPML 订阅源配置。", file=sys.stderr)
        print("     在 %s 下建 user_sources.opml" % skill_dir, file=sys.stderr)
        return 1

    feeds = parse_opml(opml)
    if not feeds:
        print("  ❌ OPML 里没有可用的 xmlUrl 条目：%s" % opml, file=sys.stderr)
        return 1

    print(f"  订阅源配置：{os.path.relpath(opml, PLUGIN)}（{len(feeds)} 个源）")
    if args.list:
        for name, url in feeds:
            print(f"    · {name:<20} {url}")
        return 0

    # 带时区的 now：within_days 里要和「带 tzinfo 的解析结果」相减，
    # 一个 naive 一个 aware 会直接抛 TypeError（subtract 不支持）。
    now = datetime.now().astimezone()
    stamp = now.strftime("%Y-%m-%d %H:%M")
    today = now.strftime("%Y-%m-%d")

    items = []
    feed_stat = []
    # 抓取量 = 目标条数 × 3，留足余量给时间过滤。
    # 为什么要留余量：RSS 是按发布时间倒序给的，但不同源更新频率差很多。
    # 只抓 limit 条、过滤掉超期后再截断，可能只剩两三条（周更博客尤其明显）。
    fetch_n = max(args.limit * 3, args.limit)
    for name, url in feeds:
        try:
            got = fetch_rss_feed(url, name, fetch_n) or []
        except Exception as e:  # noqa: BLE001
            print(f"    ✗ {name}：{type(e).__name__} {e}")
            feed_stat.append({"name": name, "url": url, "count": 0, "ok": False})
            continue

        rows = []
        dropped = 0
        for it in got:
            title = (it.get("title") or "").strip()
            if not title:
                continue
            raw_time = (it.get("time") or "").strip()
            # 时效过滤：只保留最近 N 天内的（时间解析不出来的保留）
            keep, why = within_days(raw_time, args.days, now)
            if not keep:
                dropped += 1
                continue
            summary = clean_summary(it.get("summary") or it.get("content") or "")
            url_i = (it.get("url") or "").strip()
            tracks = []
            if _GUESS_TRACKS:
                try:
                    tracks = _GUESS_TRACKS(title, top=3)
                except Exception:
                    tracks = []
            rows.append({
                "key": item_key(name, title, url_i),
                "source": name,
                "title": title,
                "url": url_i,
                "time": raw_time,
                "heat": (it.get("heat") or "").strip(),
                "summary": summary,
                "tracks": tracks,
                "fetchedAt": stamp,
            })
            # 过滤后按 limit 截断（RSS 本身是时间倒序，前 N 条就是最新的 N 条）
            if len(rows) >= args.limit:
                break

        items.extend(rows)
        feed_stat.append({"name": name, "url": url, "count": len(rows), "ok": True})
        mark = "✓" if rows else "·"
        extra = ("，超期丢弃 %d 条" % dropped) if dropped else ""
        print(f"    {mark} {name:<20} {len(rows)} 条{extra}")

    # 合并旧数据：同一 key 用新数据覆盖，超期丢弃。
    # 为什么合并而不是整体覆盖：RSS 源通常只给最近 N 条，
    # 今天抓不到的旧条目（比如周更博客）不该立刻消失。
    archive = {}
    if os.path.isfile(OUT):
        try:
            prev = json.load(io.open(OUT, encoding="utf-8"))
            for x in prev.get("items") or []:
                k = x.get("key")
                if k:
                    archive[k] = x
        except Exception:
            archive = {}

    for x in items:
        archive[x["key"]] = x

    # 双重裁剪：
    #   ① 按「抓取日期」裁 → 很久没再出现的条目（源已删/下线）清掉
    #   ② 按「发布时间」裁 → 老文章即使今天还挂在 RSS 里也要清掉
    # 只做 ① 的后果：一篇 3 个月前的文章只要源里还有，就会每天被抓一次、
    # 每次都被"刷新"成今天的 fetchedAt，永远删不掉（实测踩过）。
    cutoff = (now.toordinal() - max(1, args.keep_days))
    kept = []
    for x in archive.values():
        d = (x.get("fetchedAt") or "")[:10]
        try:
            ord_ = datetime.strptime(d, "%Y-%m-%d").toordinal()
        except Exception:
            ord_ = now.toordinal()
        if ord_ < cutoff:
            continue
        # ② 发布时间超期的也丢（时间未知的保留，与采集阶段同口径）
        ok, _ = within_days(x.get("time"), args.days, now)
        if not ok:
            continue
        kept.append(x)

    # 排序：有摘要的优先，其次按时间倒序（字符串比较对 RFC822/ISO 都近似可用）
    def sort_key(x):
        has_sum = 1 if x.get("summary") else 0
        return (has_sum, x.get("time") or "")

    kept.sort(key=sort_key, reverse=True)

    out = {
        "fetchedAt": stamp,
        "today": today,
        "opml": os.path.basename(opml),
        "feeds": feed_stat,
        "items": kept,
    }
    io.open(OUT, "w", encoding="utf-8", newline="\n").write(
        json.dumps(out, ensure_ascii=False, indent=1))

    with_sum = sum(1 for x in kept if x.get("summary"))
    print()
    print(f"  ✅ 写入 {os.path.relpath(OUT, PLUGIN)}")
    print(f"     本次抓取 {len(items)} 条，合并后共 {len(kept)} 条（其中 {with_sum} 条带摘要）")
    print(f"     成功源 {sum(1 for f in feed_stat if f['ok'] and f['count'])}/{len(feed_stat)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
