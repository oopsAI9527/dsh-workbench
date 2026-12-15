#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""bench-collect · 对标账号采集（redfox 数据接口）

只做一件事，走 redfox.hk 的 /story/api：

  articles —— 列一个账号的文章（只有标题/时间/阅读点赞，不含正文）
     POST /story/api/gzhData/queryWorkList  {account, offset, sort_type}
     返回 {hasMore, list, total}；实测「洞见」total=1017，一页 20 条约 1 秒

  article —— 取单篇正文
     POST /story/api/gzhData/queryWork     {work_uuid}
     返回 data.content（纯文本）+ contentKeywords；实测 3.4 秒/篇

为什么列表和正文分成两个 action、而不是一次全取：
  正文 3.4 秒/篇，一个号上千篇 —— 全取要一小时，且绝大多数用不上。
  列表 1 秒能回来，先把标题摆给用户挑；挑中的再逐篇取，
  进度和失败都落在单篇上。批量塞进一个请求会让界面一直转圈，
  还没法告诉用户卡在第几篇。

为什么**不做** queryUser（按微信号取详情）：
  实测它返回的字段是 search 的子集 —— 没有 redfoxIndex，也没有 lastPublishTime，
  只有 search 没有的 updateTime / verifyStatus / verifyType。
  拿它去「刷新已有账号」会把搜索能拿到的真实字段覆盖成空，
  为了一个 updateTime 丢两个字段不划算。要刷新就重新按名字搜、
  按 accountId 命中那一条，走同一条路径，字段不会缩水。

为什么单独一个脚本、而不是在 workbench-db.py 里发请求：
  · 数据库脚本是纯 SQLite 层，不该联网 —— 它跑在每次界面读写路径上，
    多一个网络超时点就多一种「界面卡住」的故障。
  · 采集失败要能单独重试、单独看日志，不该把失败混进数据库事务。

为什么只做公众号：
  抖音 / 小红书的搜账号接口实测也能用，但它们的字段模型和公众号不一样
  （粉丝数 vs 无、作品数 vs 总作品、认证 vs 无），
  现在账号登记表只有一套字段。**先把一个平台做对，再按平台分流**，
  否则要为一个还没验证的需求给表加一堆一半为空的列。
  头条接口稳定报 3203（上游任务提交失败），不是参数问题，已实测 3 次。

用法：
  python tools/bench-collect.py search --name 洞见 [--limit 10]
  python tools/bench-collect.py articles --account DJ00123987 [--offset 0] [--limit 20]
           [--start 2026-11-01] [--end 2026-11-30]
  python tools/bench-collect.py article-url --url https://mp.weixin.qq.com/s/xxxx
  python tools/bench-collect.py article  --uuid 2BDA18E9E822C96018719768A82BEB79
  python tools/bench-collect.py api            # stdin 进 JSON，stdout 出 JSON

输出约定（和 workbench-db.py api 一致）：{"ok": bool, ...}，失败带 error。
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

BASE = "https://redfox.hk"
UA = "DSHWorkbench/1.0"
TIMEOUT = 25

# 搜索接口 source 标识：redfox 侧按它统计调用来源，别乱填成别人的名字。
SOURCE_SEARCH = "对标账号采集-按名称搜账号-GitHub"

# 按 URL 取正文的 source 标识（和列表/正文两条分开，便于在 redfox 后台分辨调用来源）
SOURCE_URL_WORK = "对标账号采集-按URL取正文-GitHub"


# ── 取 Key ────────────────────────────────────────────────────────
# 和 collect-gzh.py / gzh-fetch.py 同一套：settings 表 → 环境变量 → aws.env → 注册表。
# 不复用 appconfig 的 import 会在 tools 目录外跑时失败，所以这里做本地兜底。
def api_key() -> str:
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import appconfig
        v = appconfig.get_secret("redfoxKey")
        if v:
            return v
    except Exception:
        pass
    key = (os.environ.get("REDFOX_API_KEY") or "").strip()
    if key:
        return key
    try:
        import winreg
        for root, path, name in [
            (winreg.HKEY_CURRENT_USER, "Environment", "REDFOX_API_KEY"),
            (winreg.HKEY_LOCAL_MACHINE,
             r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
             "REDFOX_API_KEY"),
        ]:
            try:
                with winreg.OpenKey(root, path) as h:
                    v = (winreg.QueryValueEx(h, name)[0] or "").strip()
                    if v:
                        return v
            except OSError:
                continue
    except ImportError:
        pass
    raise RuntimeError("缺少 REDFOX_API_KEY（settings 表 / 环境变量 / 注册表都没有）")


class RedfoxError(RuntimeError):
    """redfox 返回了非 2000 的业务错误码。

    为什么要带 code：有的错误码要按场景特殊处理（比如 3203 在
    queryWorkList 里其实是「该时间段没有文章」，不是账号不存在），
    只抛一句人话就没法在调用处区分了。
    """

    def __init__(self, code, msg):
        super().__init__("redfox 返回 %s：%s" % (code, msg))
        self.code = code
        self.msg = msg


# ── 列文章走「广域库」而不是「优质库」（2026-11-25 改）──────────────
#
# 起因：用户反馈「明明最近一直在更新，为什么只拿到 2 篇」。
# 实测同一批账号，两个库的 total 差一个量级：
#   洞见 641 → 3591、闲煮光阴 4 → 252、相伴十点读书 394 → 3326、人间的猫 2 → 620
# 优质库（gzhData）对中小账号几乎是空的，广域库（gzh/data）才是全量。
#
# 代价：广域库**忽略 publishTimeStart/End**（实测传了 total 不变、首末篇也不变），
# 所以日期范围只能自己本地筛。好在它按发布时间倒序给，
# 翻到比 start 更早的那条就可以停，页数另有上限兜底。
WIDE_LIST_API = "/story/api/gzh/data/queryWorkList"
WIDE_WORK_API = "/story/api/gzh/data/workDetail"
WIDE_PAGE = 20        # 接口固定一页 20 条
WIDE_MAX_PAGES = 10   # 最多翻 10 页（200 篇）。只列标题不取正文，成本可控。
                      # 区间开得过大时会截断，返回里的 truncated=True 会告诉上层。


def post(path: str, body: dict, source: str) -> dict:
    """POST 一个 /story/api 接口，返回 data 段。错误统一抛 RedfoxError。"""
    body = dict(body)
    body["source"] = source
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
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            raw = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:200]
        if e.code == 401:
            raise RuntimeError("redfox API Key 无效或已过期（401）")
        raise RuntimeError("redfox HTTP %s: %s" % (e.code, detail))
    except urllib.error.URLError as e:
        raise RuntimeError("连不上 redfox.hk：%s" % (e.reason,))
    except Exception as e:                     # 超时等
        raise RuntimeError("请求 redfox 失败：%s" % (e,))

    try:
        res = json.loads(raw)
    except ValueError:
        raise RuntimeError("redfox 返回的不是 JSON：%s" % raw[:160])

    code = res.get("code")
    # 2000 是成功；没有 code 字段的接口按成功处理。
    if code is not None and code != 2000:
        msg = res.get("msg") or "未知错误"
        raise RedfoxError(code, msg)
    return res.get("data")


# ── 字段清洗 ──────────────────────────────────────────────────────
def s(v, limit: int = 0) -> str:
    """转成干净字符串：None → ''，压空白，可选截断。"""
    if v is None:
        return ""
    out = " ".join(str(v).split())
    return out[:limit] if limit else out


def num(v) -> int:
    """redfoxIndex 有时是字符串，统一成数字（保留 2 位）。"""
    try:
        return round(float(v or 0), 2)
    except (TypeError, ValueError):
        return 0


def cnt(v) -> int:
    """阅读/点赞这类计数：取整。

    别用 num() —— 它给 redfoxIndex 保留两位小数，
    阅读数经它一转就成了「100001.0」，界面上看着像脏数据。
    """
    try:
        return int(float(v or 0))
    except (TypeError, ValueError):
        return 0


def tags_of(v) -> list:
    """tags 是 JSON 字符串（'["自媒体","文化"]'），解不开就当空。"""
    if not v:
        return []
    if isinstance(v, list):
        return [s(x) for x in v if s(x)]
    try:
        got = json.loads(v)
        if isinstance(got, list):
            return [s(x) for x in got if s(x)]
    except (ValueError, TypeError):
        pass
    return []


def norm_candidate(raw: dict) -> dict:
    """把 redfox 的一个账号对象，转成界面/入库都能直接用的形状。

    字段全部来自接口，**没有就不给空壳**：province/city 常常是 null，
    这里照样返回 None 让上层决定显示「—」，而不是编一个「未知地区」。
    """
    acc = s(raw.get("account"))
    return {
        "platform": "gzh",
        "accountId": acc,
        "name": s(raw.get("accountName")),
        "track": "",                       # 赛道由用户选，接口的 accountType 不等于我们的赛道词表
        "apiType": s(raw.get("accountType")),   # 接口自带的分类（人文资讯…），只展示，不入 track
        "avatar": s(raw.get("avatarUrl")),
        "desc": s(raw.get("description"), 200),
        "province": s(raw.get("province")) or None,
        "city": s(raw.get("city")) or None,
        "verify": s(raw.get("verifyInfo"), 120),
        "tags": tags_of(raw.get("tags")),
        "index": num(raw.get("redfoxIndex")),
        "lastPublishAt": s(raw.get("lastPublishTime")) or None,
        "qrcode": s(raw.get("qrcodeUrl")),
    }


# ── 两个动作 ──────────────────────────────────────────────────────
def do_search(name: str, limit: int = 10) -> dict:
    name = s(name)
    if not name:
        return {"ok": False, "error": "账号名不能为空"}
    data = post("/story/api/gzhData/searchUser", {"keyword": name}, SOURCE_SEARCH)
    raw_list = (data or {}).get("list") or []
    items = [norm_candidate(x) for x in raw_list]
    # 名字完全一致的排前面：搜「洞见」时正主必须排在「枣庄洞见」「洞见资本」之前。
    # 不能用 startswith —— 「洞见叔」也 startswith，但用户要的是叫这个名字的号。
    exact = [c for c in items if c["name"] == name]
    rest = [c for c in items if c["name"] != name]
    items = (exact + rest)[:limit]
    return {"ok": True, "keyword": name, "total": len(raw_list), "items": items}


# ── 文章：列表与正文 ──────────────────────────────────────────────
# 为什么列表和正文分成两个接口、两个 action：
#   queryWorkList 一次 20 条只要 ~1 秒，但 queryWork（取正文）实测 ~3.4 秒/篇。
#   20 篇串起来 70 秒，界面点一下要等一分多钟，还得担心中途超时。
#   所以先让用户看标题、阅读数、点赞数挑几篇，再只为挑中的去取正文。
#   这也符合「不替用户决定采哪篇」——一个号 1000 多篇，全采既慢又没用。
SOURCE_LIST = "对标文章采集-按账号取文章列表-GitHub"
SOURCE_WORK = "对标文章采集-取文章正文-GitHub"

# 微信正文里的排版空白：全角空格、不换行空格、行尾成串空格。
# 不清掉的话蒸溜出来的句长节奏全被空白带偏，二创复制过去也是一堆洞。
_RE_SPACES = re.compile(r"[ \t\u3000\u00a0]+")

# 「疑似贴图」判据（2026-11-22 加；60 篇真实样本实测：命中 1 篇、误判 0 篇）。
#
# 为什么不能「查询时就过滤」：queryWorkList 返回的字段是固定的
#   accountType author collectCount commentCount coverUrl isOriginal likeCount
#   memo orderNum originalAuthor publishLocation publishTime readCount
#   rewardCount shareCount sourceUrl summary syncTime title watchCount
#   workUrl workUuid
# 里面没有任何 workType / itemType / contentType，也没有图片标记；
# 接口也不接受这类筛选参数。所以「列列表时把贴图筛掉」在接口层面做不到，
# 只能在**取回正文之后**判断 —— 也就是说这一篇的积分已经花掉了。
#
# 为什么不能靠 HTML 判：redfox 的 content 已经是纯文本，图片标签被上游剥掉了。
# 实测一篇确认是纯贴图的文章，content 是 109 字纯文字、0 个 <img / ![] / http://。
#
# 为什么不能只看字数：实测 #65（76 汉字，一篇完整的算式短文）和
# #63（81 汉字，干货全在图里）字数几乎一样，结论却相反。
# 单看字数会把真正的短文章判死。
#
# 所以判据是**两条同时成立**：正文短（< IMG_POST_MAX_WORDS 汉字）
# 且正文里出现指向图片的指代词。长文里出现「下图」「长按识别」很正常
# （实测 #12 2450 字、#18 1808 字都带这些词），所以字数门槛不能去掉。
_RE_IMG_REF = re.compile(
    r"以上是|如下图|如图所示|如上图|见下图|见上图|上图|下图|看图"
    r"|点击图片|滑动查看|左右滑动|长按识别|查看图片|文中图片")
IMG_POST_MAX_WORDS = 300


def clean_body(text: str) -> str:
    """把 redfox 返回的纯文本正文压成干净的段落文本。

    只做空白归一，**不动任何字**：不删广告语、不删「作者：」、不截断。
    这些是原文的一部分，判断「这篇值不值得对标」要用到；
    真要剔除是蒸溜/二创阶段的事，采集阶段擅自删就是改人家原文。
    """
    t = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = []
    blank = 0
    for raw in t.split("\n"):
        line = _RE_SPACES.sub(" ", raw).strip()
        if not line:
            blank += 1
            if blank > 1:          # 连续空行压成一个，段间距保留
                continue
        else:
            blank = 0
        lines.append(line)
    return "\n".join(lines).strip()


def looks_image_post(body: str, word_count: int = None, summary: str = "") -> bool:
    """正文像不像「贴图 / 没有全文」（文字撑不起样本）。

    **这是提示，不是判决**：命中也照样入库，只是打个标记，
    蒸溜时把这类排除掉（它们的文字撑不起风格样本），
    用户想留着看随时能看。绝不因为命中了就丢数据 ——
    积分已经花掉了，丢掉只会让人白花一次。

    两条判据，命中任一即算：

    ① 原有：正文短（<300 汉字）**且**出现图片指代词（下图/滑动查看…）。
       两条同时要，因为长文里出现「如下图」很正常，字数门槛不能去掉。

    ② 新增（2026-11-25）：正文汉字数 ≈ summary 汉字数。
       实测「人间的猫」这类号会把同一篇发两遍，后发那条 redfox **只索引到预览文本**，
       表现为 content 和 summary 一模一样：
         残稿 正文 239 字 / summary 239 字 → 比值 1.00
         完整版 正文 919~1477 字 / summary 28~56 字 → 比值 16~53
       差距极大，判据很干净。这条能抓住 ① 抓不到的残稿——
       实测那条 239 字残稿正文里没有任何图片指代词，旧判据判不出来，
       结果它被当成正常样本进了蒸溜。

       为什么要求 summary ≥ 100 字：一篇本来就很短的真文章（实测 #65 76 字）
       summary 也可能等于正文，加上这个下限才不会误杀。
    """
    if not body:
        # 正文为空是「纯图无字」的硬信号，但这条路径上层直接算失败、
        # 不会入库，所以这里给 False，免得库里出现「空正文 + 贴图标」。
        return False
    n = word_count
    if n is None:
        n = len([c for c in body if "\u4e00" <= c <= "\u9fff"])
    if n < IMG_POST_MAX_WORDS and _RE_IMG_REF.search(body):
        return True
    sc = len([c for c in (summary or "") if "\u4e00" <= c <= "\u9fff"])
    if sc >= 100 and n < 600 and n <= sc * 1.5:
        return True
    return False


def norm_article(raw: dict, with_body: bool = False) -> dict:
    """一篇 redfox 文章 → 入库/界面可直接用的形状。

    只给接口真有的字段。summary 常常是账号简介而不是文章摘要（实测「洞见」
    每篇的 summary 都是「不是每一种观点，都可以叫洞见」），所以**不拿它当 digest**，
    留给上层决定要不要用正文首段。
    """
    out = {
        "workUuid": s(raw.get("workUuid")),
        "title": s(raw.get("title"), 300),
        "url": s(raw.get("workUrl")),
        "author": s(raw.get("author")),
        "publishedAt": s(raw.get("publishTime")),
        "coverUrl": s(raw.get("coverUrl")),
        "isOriginal": raw.get("isOriginal"),
        "readCount": cnt(raw.get("readCount")),
        "likeCount": cnt(raw.get("likeCount")),
        "commentCount": cnt(raw.get("commentCount")),
        "collectCount": cnt(raw.get("collectCount")),
    }
    if with_body:
        body = clean_body(raw.get("content"))
        out["body"] = body
        # 汉字数：和 workbench-db.py 的 add-bench-article 同一口径，
        # 别一边按 len() 一边按汉字数，两处显示对不上。
        out["wordCount"] = len([c for c in body if "\u4e00" <= c <= "\u9fff"])
        # 疑似贴图/无全文：在采集这一刻算，标记跟着 item 一路入库，
        # 前端不用再为同一件事重算一遍判据（判据改一处就够）。
        # 要把 summary 一起传进去：判据②靠「正文≈summary」认出只剩预览的残稿。
        out["isImagePost"] = looks_image_post(
            body, out["wordCount"], raw.get("summary") or "")
    return out


def _pub_ts(v: str):
    """'2026-11-24 11:15:30' → 时间戳；解析不了给 None（不参与近似判断）。"""
    try:
        return time.mktime(time.strptime((v or "")[:19], "%Y-%m-%d %H:%M:%S"))
    except Exception:
        return None


# 判「同一篇被收录两条」的时间窗：实测两条相差 4-6 分钟
DUP_WINDOW_SEC = 90 * 60


def _better_article(a, b):
    """两条里挑「更完整」的那条：优先原创标记，其次标题更长（被截断那条更短）。"""
    ao, bo = bool(a.get("isOriginal")), bool(b.get("isOriginal"))
    if ao != bo:
        return a if ao else b
    return a if len(a.get("title") or "") > len(b.get("title") or "") else b


def _dedupe_merge(keep, it):
    """把一条并进 keep：认出是同一篇就替换成更完整的那条，否则追加。

    边扫边合并（而不是扫完再整体去重），是因为翻页的「凑够 N 条」必须按
    **去重后**的条数算：这个号的 620 条里近一半是残稿，若按原始条数凑页，
    第二页会算出 0 条。
    """
    t = (it.get("title") or "").strip()
    tp = _pub_ts(it.get("publishedAt"))
    for i, k in enumerate(keep):
        kt = (k.get("title") or "").strip()
        if not t or not kt:
            continue
        if not (t == kt or t.startswith(kt) or kt.startswith(t)):
            continue
        kp = _pub_ts(k.get("publishedAt"))
        if tp is not None and kp is not None and abs(tp - kp) > DUP_WINDOW_SEC:
            continue
        keep[i] = _better_article(it, k)
        return
    keep.append(it)


def dedupe_articles(items):
    """同一篇文章被 redfox 收录成两条时，只留完整那条。

    实测（人间的猫，2026-11-25）：这个号会把同一篇发两遍 ——
      · isOriginal=1：完整全文（正文 1000~1500 汉字），标题完整，发得早几分钟；
      · isOriginal=0：正文只有 220 字左右（摘要级），标题**被截断成前缀**，发得晚。
    两条标题是「前缀」关系。留原创版（=完整）的那条，避免：
      ① 白扣一次正文积分；② 库里混进 200 字残稿，蒸溜时拉低样本质量。

    为什么要加「发布时间相近」：只看前缀会把「长期缺钱的男人」和
    「长期缺钱的男人，其实一眼就能看出来，大多有这4个穷习惯」这种
    系列文误判成同一篇。真正的重复对只差几分钟。
    """
    keep = []
    for it in items:
        _dedupe_merge(keep, it)
    return keep


def do_articles(account: str, offset: int = 0, limit: int = 20, sort: str = "2",
                start: str = "", end: str = "") -> dict:
    """列一个账号的文章。offset 翻页，limit 截断。

    start / end 是发布时间范围（YYYY-MM-DD，闭区间）。

    走**广域库**（原因见 WIDE_LIST_API 上面的注释：优质库对中小账号几乎空）。
    因为广域库不认日期参数，日期范围在这里本地筛：它按发布时间倒序返回，
    遇到比 start 更早的一条就整轮停止，不必翻完全部历史。

    offset 的语义是「跳过多少条**范围内的**文章」——因为本地筛过之后，
    原始 offset 和界面上看到的条数已经不对应了。
    """
    account = s(account)
    if not account:
        return {"ok": False, "error": "缺少账号 ID（account_id / 微信号）"}

    want_start = s(start)[:10]
    want_end = s(end)[:10]
    limit_n = max(1, int(limit))
    skip = max(0, int(offset))
    need = skip + limit_n          # 要凑够「跳过 + 本页」这么多条才够用

    collected = []
    total_hint = None
    scanned = 0
    hit_older = False
    page = 0
    filtered = bool(want_start or want_end)
    try:
        while page < WIDE_MAX_PAGES and not hit_older:
            data = post(WIDE_LIST_API, {
                "account": account,
                # 固定按最新倒序：本地按日期筛依赖这个顺序，不能由调用方改成别的排序
                "offset": page * WIDE_PAGE,
                "sort_type": "2",
            }, SOURCE_LIST)
            if total_hint is None:
                total_hint = (data or {}).get("total")
            raw = (data or {}).get("list") or []
            if not raw:
                break
            for x in raw:
                it = norm_article(x)
                pub = (it.get("publishedAt") or "")[:10]
                # 倒序：一旦早于 start，后面只会更早，整轮可以停
                if want_start and pub and pub < want_start:
                    hit_older = True
                    break
                if want_end and pub and pub > want_end:
                    continue
                # 边扫边合并：collected 里始终是「已去重」的条数，
                # 下面按 need（=skip+limit）判断够不够才有意义。
                _dedupe_merge(collected, it)
            scanned += len(raw)
            page += 1
            # 不带日期时总数由接口给，凑够这一页就够，没必要继续翻
            if not filtered and len(collected) >= need:
                break
            if len(raw) < WIDE_PAGE:
                break
    except RedfoxError as e:
        # 广域库实测不会因「空结果」报错；但万一上游变了，按无数据处理，
        # 而不是把 3203 那句「账号库内不存在」的误导文案甩给用户。
        if e.code == 3203:
            return {
                "ok": True, "account": account, "total": 0, "hasMore": False,
                "offset": skip, "items": [], "scanned": scanned,
                "note": "redfox 返回 3203（按「这个时间段没有文章」处理）",
            }
        raise

    if filtered:
        # 区间内真实条数已在 collected 里，还有更多才让翻页
        has_more = len(collected) > need
        total_out = len(collected)
    else:
        # 不带日期：总数由接口给，翻页判断按「已跳过 + 本页」和总数比
        has_more = (skip + limit_n) < (int(total_hint) if total_hint is not None else 0)
        total_out = total_hint
    return {
        "ok": True,
        "account": account,
        # 带日期筛选时，这里是「该区间内的真实条数」；不带时是账号总篇数
        "total": total_out,
        # totalAll 是**上游原始条数**，包含这个号重复发的残稿版（近一半）。
        # 去重后的真实篇数只有翻完所有页才知道，代价太高（31 页）。
        # 界面上「共 N 篇」用的是它，会比实际可采篇数偏大，属已知偏差。
        "totalAll": total_hint,
        "hasMore": has_more,
        "offset": skip,
        "items": collected[skip:need],
        "scanned": scanned,
        # 页数顶到上限还没扫完：这个 total 只是下限，区间开得太大时会有
        "truncated": bool(page >= WIDE_MAX_PAGES and not hit_older and filtered),
    }


def do_article(uuid: str) -> dict:
    """取一篇的正文。uuid 是列表里的 workUuid。

    **走广域库**（2026-11-25 改）：优质库 gzhData/queryWork 对多数账号直接
    返回 3203「优质库暂未收录该内容」，正文一篇都取不到。广域库
    gzh/data/workDetail 同一篇能正常返回全文。
    """
    uuid = s(uuid)
    if not uuid:
        return {"ok": False, "error": "缺少 workUuid"}
    try:
        data = post(WIDE_WORK_API, {"work_uuid": uuid}, SOURCE_WORK)
    except RedfoxError as e:
        # 优质库那条路还可能兜住个别广域库没有的老文章，失败就再试一次
        if e.code == 3203:
            data = post("/story/api/gzhData/queryWork", {"work_uuid": uuid}, SOURCE_WORK)
        else:
            raise
    if not data:
        return {"ok": False, "error": "redfox 没返回这篇的内容（workUuid=%s）" % uuid}
    item = norm_article(data, with_body=True)
    if not item["body"]:
        # 正文为空必须明说：入库一个只有标题的空壳，后面蒸溜会静默少样本。
        return {"ok": False, "error": "redfox 返回的正文是空的（workUuid=%s），这篇没有全文" % uuid,
                "item": item}
    return {"ok": True, "item": item}


def norm_article_by_url(raw: dict) -> dict:
    """按 URL 取正文的接口 → 和 norm_article 同一形状。

    这个接口（/story/api/gzh/ability/temp/article/content）的字段名和
    queryWork 完全不一样：articleTitle / articleContent / publishDate /
    uniqueId，不是 title / content / publishTime / workUuid。
    所以单独写一个归一化函数，别硬塞进 norm_article 里加一堆 or 分支。
    """
    body = clean_body(raw.get("articleContent"))
    return {
        # uniqueId 就是 workUuid 的另一种写法（同一个 32 位十六进制串），
        # 留着让上层能拿它当去重键。
        "workUuid": s(raw.get("uniqueId")),
        "title": s(raw.get("articleTitle"), 300),
        "url": s(raw.get("articleUrl")),
        "author": s(raw.get("authorName")),
        # publishDate 带时分秒（2026-11-16 20:20:00），入库时上层只取前 10 位。
        "publishedAt": s(raw.get("publishDate")),
        "coverUrl": s(raw.get("coverImageUrl")),
        # 认账号要用：文章链接接口顺带给了号的头像/简介/省份，
        # 有就带出去，省得为了这几格再搜一次。
        "avatar": s(raw.get("avatarUrl")),
        "desc": s(raw.get("accountDesc"), 200),
        "province": s(raw.get("provinceName")) or None,
        "accountName": s(raw.get("accountName")),
        "accountId": s(raw.get("accountId")),
        "body": body,
        "wordCount": len([c for c in body if "\u4e00" <= c <= "\u9fff"]),
        "isImagePost": looks_image_post(body),
    }


def _url_article(url: str):
    """按链接取一篇 → (item, error)。只负责取回和归一，不判断正文空不空。

    抽出来是因为两个动作都要它，但对「正文为空」的态度不同：
      · 采文章（do_article_by_url）—— 空正文算失败，不写空壳进库；
      · 认账号（do_account_by_url）—— 空正文不算失败，文章删了账号信息还是真的。
    实测 10.4 秒（比 queryWork 的 ~3.4 秒慢，因为它要现场抓页面），
    所以调用方的超时得给够。
    """
    url = s(url)
    if not url:
        return None, "缺少文章链接"
    if "mp.weixin.qq.com" not in url:
        # 这个接口只吃公众号文章链接。提前拦掉，省一次必失败的扣费调用。
        return None, "只支持公众号文章链接（mp.weixin.qq.com），这条不是：%s" % url[:80]
    data = post("/story/api/gzh/ability/temp/article/content",
                {"articleUrl": url}, SOURCE_URL_WORK)
    if not data:
        return None, "redfox 没返回这篇的内容（%s）" % url[:80]
    return norm_article_by_url(data), ""


def do_article_by_url(url: str) -> dict:
    """按文章链接直接取正文。

    用途：手上只有一篇别人转来的文章链接，不想为了它先把整个账号采进来。
    """
    item, err = _url_article(url)
    if err:
        return {"ok": False, "error": err}
    if not item["body"]:
        # 和 do_article 同一口径：正文为空不写空壳进库，明说是哪一篇。
        return {"ok": False,
                "error": "redfox 返回的正文是空的（%s），这篇可能已删除或需要付费" % s(url)[:80],
                "item": item}
    return {"ok": True, "item": item}


def _pick(cur, new):
    """补全资料用：new 有值就用 new，否则保留 cur。

    为什么不无脑覆盖：URL 接口给了头像和简介，但 searchUser 对某些号
    这两项是空的；直接覆盖会把已经拿到的东西冲掉。
    0 也算「没有」—— redfoxIndex=0 是「不知道」，不是「零分」。
    """
    if new in (None, "", [], 0):
        return cur
    return new


def do_account_by_url(url: str) -> dict:
    """按一篇文章的链接认出一个账号。

    为什么需要它：searchUser 是模糊匹配 —— 搜「洞见」会返回 洞见 / 枣庄洞见 /
    洞见资本 / 洞见叔 …… 名字打得不全就认错号，而认错号的代价是后面采的文章、
    蒸溜出来的风格全是别人的。文章链接是硬标识：按 URL 取正文的接口直接返回
    accountId / accountName，一个链接只可能属于一个号，没有猜的成分。

    拿到 accountId 之后**再按账号名搜一遍，只认 ID 完全一致的那条**，把搜索
    独有的字段（redfoxIndex / tags / 认证 / 二维码）补齐 —— 这是补全资料，
    不是认号；补不齐也照样返回，URL 接口自己已经给了名字、头像、简介、省份。

    正文是顺带的：这个接口本来就把正文一起返回，所以一并给出去。上层保存账号
    后可以直接入库，不用为同一篇文章再扣一次积分。正文为空（已删除 / 付费）
    不影响认号。
    """
    item, err = _url_article(url)
    if err:
        return {"ok": False, "error": err}

    acc = {
        "platform": "gzh",
        "accountId": item["accountId"],
        # authorName 一般就是账号名；极少数文章写的是作者本人（「洞见·姜榆木」），
        # 所以只当兜底，优先用 accountName。
        "name": item["accountName"] or item["author"],
        "track": "",        # 赛道由用户选，接口的分类不等于我们的词表
        "apiType": "",
        "avatar": item["avatar"],
        "desc": item["desc"],
        "province": item["province"],
        "city": None,
        "verify": "",
        "tags": [],
        "index": 0,
        "lastPublishAt": None,
        "qrcode": "",
    }

    notes = []
    enriched = False
    if not acc["accountId"]:
        notes.append("redfox 没给这个号的 ID（文章可能来自未入库的号），只能先按名字登记；"
                     "之后要采它的文章还得补上 ID。")
    elif not acc["name"]:
        notes.append("redfox 没给这个号的名字，只能按 ID 登记。")
    else:
        try:
            found = do_search(acc["name"], 20)
            same = None
            for c in (found.get("items") or []):
                if str(c.get("accountId") or "") == acc["accountId"]:
                    same = c
                    break
            if same:
                for k in list(acc.keys()):
                    if k in ("platform", "track"):
                        continue
                    acc[k] = _pick(acc[k], same.get(k))
                enriched = True
            else:
                # 搜索没命中同一个 ID —— **不按名字猜**，只用文章里带的资料。
                notes.append("按名字搜到 %d 个号，但没有 ID 完全一致的那条，"
                             "资料只用了文章里带的。" % len(found.get("items") or []))
        except RuntimeError as e:
            # 补全失败不算认号失败：ID 和名字 URL 接口已经给了。
            notes.append("按名字补全资料失败（%s），资料只用了文章里带的。" % e)

    return {
        "ok": True,
        "account": acc,
        "item": item,
        "enriched": enriched,
        "notes": notes,
    }


# ── 入口 ──────────────────────────────────────────────────────────
def run(req: dict) -> dict:
    action = s(req.get("action") or req.get("op"))
    try:
        if action == "search":
            return do_search(req.get("name") or req.get("keyword"),
                             int(req.get("limit") or 10))
        if action == "articles":
            return do_articles(req.get("account") or req.get("accountId"),
                              int(req.get("offset") or 0),
                              int(req.get("limit") or 20),
                              req.get("sort"),
                              req.get("start") or req.get("publishTimeStart"),
                              req.get("end") or req.get("publishTimeEnd"))
        if action == "article":
            return do_article(req.get("uuid") or req.get("workUuid"))
        if action == "article-url":
            return do_article_by_url(req.get("url") or req.get("articleUrl"))
        if action == "account-url":
            return do_account_by_url(req.get("url") or req.get("articleUrl"))
        return {"ok": False,
                "error": "未知 action：%s（支持 search / articles / article / article-url / account-url）" % action}
    except RuntimeError as e:
        return {"ok": False, "error": str(e)}
    except Exception as e:                    # 兜底：任何异常都转成 JSON，别让界面拿空响应
        return {"ok": False, "error": "%s: %s" % (type(e).__name__, e)}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="对标账号采集（redfox）")
    sub = ap.add_subparsers(dest="cmd")

    p1 = sub.add_parser("search", help="按账号名搜候选")
    p1.add_argument("--name", required=True)
    p1.add_argument("--limit", type=int, default=10)

    p2 = sub.add_parser("articles", help="按账号列文章（不含正文）")
    p2.add_argument("--account", required=True)
    p2.add_argument("--offset", type=int, default=0)
    p2.add_argument("--limit", type=int, default=20)
    p2.add_argument("--start", default="", help="发布时间起 YYYY-MM-DD（含）")
    p2.add_argument("--end", default="", help="发布时间止 YYYY-MM-DD（含）")

    p3 = sub.add_parser("article", help="取一篇的正文")
    p3.add_argument("--uuid", required=True)

    p4 = sub.add_parser("article-url", help="按文章链接取正文")
    p4.add_argument("--url", required=True)

    p5 = sub.add_parser("account-url", help="按一篇文章链接认出账号")
    p5.add_argument("--url", required=True)

    sub.add_parser("api", help="stdin 进 JSON / stdout 出 JSON")

    a = ap.parse_args(argv)

    if a.cmd == "api":
        raw = sys.stdin.read()
        try:
            req = json.loads(raw or "{}")
        except ValueError as e:
            out = {"ok": False, "error": "入参不是 JSON：%s" % e}
        else:
            out = run(req)
    elif a.cmd == "search":
        out = run({"action": "search", "name": a.name, "limit": a.limit})
    elif a.cmd == "articles":
        out = run({"action": "articles", "account": a.account,
                   "offset": a.offset, "limit": a.limit,
                   "start": a.start, "end": a.end})
    elif a.cmd == "article":
        out = run({"action": "article", "uuid": a.uuid})
    elif a.cmd == "article-url":
        out = run({"action": "article-url", "url": a.url})
    elif a.cmd == "account-url":
        out = run({"action": "account-url", "url": a.url})
    else:
        ap.print_help()
        return 2

    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
