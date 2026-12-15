#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""moyu-writer 的机器可判定检查。

    python tools/check-moyu.py <draft.md 或草稿目录>

只查**能机器判定的硬规则**。语义判断（读者会不会走、细节选得对不对、
观点有没有立场）交给自检，机器不碰 —— 那些做不成规则，硬做只会误杀。

查六条：
  ① 开头 100 字禁词（正确的废话）
  ② 结尾禁总结
  ③ 句长是否过于均匀（AI 味特征之一）
  ④ 三点式对称结构（AI 味特征之一）
  ⑤ 「一方面…另一方面」平衡句式（AI 味特征之一）
  ⑥ 口癖超量

为什么不做「钩子数量」：钩子不是配额。按字数算会逼出假钩子，
判断标准是「读者会不会走」，那是语义判断，不是数数。
"""
import io
import os
import re
import sys

# ── 开关 ──
ALLOW_HEADING = "--allow-heading" in sys.argv
ALLOW_BOLD = "--allow-bold" in sys.argv
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
P = ARGS[0] if ARGS else "."

# 传目录就找 draft.md
if os.path.isdir(P):
    cand = os.path.join(P, "draft.md")
    if os.path.isfile(cand):
        P = cand
    else:
        print("  ❌ 目录里没有 draft.md：%s" % P)
        sys.exit(2)

if not os.path.isfile(P):
    print("  ❌ 文件不存在：%s" % P)
    sys.exit(2)

t = io.open(P, encoding="utf-8").read()
lines = t.splitlines()

# 正文净字数：去掉图位标记、一级标题、小标题
body_lines = [l for l in lines
              if not l.strip().startswith("![")
              and not l.strip().startswith("# ")
              and not l.strip().startswith("## ")]
body = "\n".join(body_lines)
n = len(re.sub(r"\s|\*", "", body))

print("  正文净字数 %d" % n)
paras = [p.strip() for p in body.split("\n\n") if p.strip()]
print("  段落数 %d" % len(paras))

fails = []

# ── 文章类型分流（2026-11-20 加）──
#
# 为什么必须分流：格言式跟其他八种的核心规则是**相反**的。
#   · 其他类型：必须有具体细节、必须有钩子、数字要能验算
#   · 格言式：故意不要细节、不要故事、不要数字
# 用同一套标准查，格言式必然全红；反过来也会让其他类型被误判。
#
# 类型从数据库读（topics.article_form → drafts 关联），读不到就按普通类型。
from check_context import draft_context, article_form, REVIEW

ARTICLE_FORM = article_form(*draft_context(os.path.dirname(os.path.abspath(P))))
reviews = []
IS_APHORISM = ARTICLE_FORM == "格言式"

# ── 格言式专用检查 ──
if IS_APHORISM:
    print("  文章类型：格言式 → 用格言体标准检查（不查细节/钩子）")

    # ① 四字短语密度
    print("\n=== 格① 四字短语密度 ===")
    phrases = [x.strip() for x in re.split(r"[，。！？、；：\n]", body) if x.strip()]
    four = [x for x in phrases if len(x) == 4]
    density = len(four) * 100.0 / n if n else 0
    print("  四字短语 %d 个 / %d 字 → 密度 %.1f 个/100字（参考值 4）" % (len(four), n, density))
    if density < 4:
        reviews.append("四字短语密度不足（%.1f < 4）" % density)
        print("  复看：四字短语较少 → 多加四字短语（人前一套、背后一套这种）")
    else:
        print("  ✅ 密度达标")

    # ② 分句长度
    print("\n=== 格② 分句长度 ===")
    lens = [len(x) for x in phrases if x]
    avg = sum(lens) / len(lens) if lens else 0
    print("  平均分句 %.1f 字（参考值 8）" % avg)
    if avg > 8:
        reviews.append("分句过长（%.1f > 8）" % avg)
        print("  复看：较长的分句是否影响读者理解")
    else:
        print("  ✅ 分句够短")

    # ③ 禁用具体细节
    print("\n=== 格③ 具体细节（这个类型不许有）===")
    DETAIL = [
        ("具体数字", r"\d+"),
        ("具体时间", r"去年|今年|上个月|昨天|今天|那天|\d+年|\d+月"),
        ("具体地名", r"北京|上海|广州|深圳|公司|办公室|饭馆|餐厅"),
        ("第一人称叙事", r"我[认识朋友].{0,4}|我[^们].{0,6}(说|讲|遇|见|去)"),
    ]
    det_hit = False
    for name, pat in DETAIL:
        hits = re.findall(pat, body)
        if hits:
            det_hit = True
            fails.append("%s %d 处（格言式不许有）" % (name, len(hits)))
            print("  ❌ %-12s × %d：%s" % (name, len(hits), hits[:3]))
    if not det_hit:
        print("  ✅ 无具体细节（符合格言式要求）")

    # ④ 结尾排比
    print("\n=== 格④ 结尾排比 ===")
    tail = body[-300:]
    para = re.findall(r"[^。；\n]{4,30}[；。]", tail)
    print("  结尾分句 %d 个" % len(para))
    if len(para) < 3:
        reviews.append("结尾排比不足（%d < 3）" % len(para))
        print("  复看结尾排比（别和X的人吃，他们让你Y；）")
    else:
        print("  ✅ 结尾有排比")

    # ⑤ 解释性词（格言式不许解释）
    print("\n=== 格⑤ 解释性词（不许有）===")
    EXPLAIN = ["因为", "所以", "这是因为", "原因在于", "研究表明", "专家指出", "数据显示"]
    ex_hits = {w: body.count(w) for w in EXPLAIN if body.count(w)}
    if ex_hit_any := bool(ex_hits):
        for w, c in ex_hits.items():
            fails.append("解释性词「%s」× %d" % (w, c))
        print("  ❌ %s" % "、".join("%s×%d" % (k, v) for k, v in ex_hits.items()))
        print("     格言式给判决，不给理由")
    else:
        print("  ✅ 无解释性词")

    # 汇总
    print("\n" + "=" * 56)
    if fails:
        print("  ❌ 未通过 %d 项：" % len(fails))
        for f in fails:
            print("     · " + f)
        sys.exit(1)
    if reviews:
        print('待人工复看：' + '、'.join(reviews))
        sys.exit(REVIEW)
    print("  ✅ 格言式标准全部通过")
    sys.exit(0)

# ── ⓪ 标题（2026-11-19 加）──
#
# 为什么标题也归这里查：实测 #9010 正文质量不错，但标题写成
# 「40元是面馆算出来的价，不是顾客想付的价」—— 正好踩了「不是X是Y」的硬禁。
# 正文的规则管不到标题（标题是 # 行，不算正文），所以单独查一段。
print("\n=== ⓪ 标题 ===")
title = ""
for l in lines:
    if l.startswith("# "):
        title = l[2:].strip()
        break
if not title:
    print("  ⚠️  没有一级标题")
else:
    print("  %s（%d 字）" % (title, len(title)))
    tfails = []

    # 「是A，不是B」/「不是A，是B」结论式 —— 把答案说完了，读者不需要点进去
    #
    # 两种语序都要查：
    #   「不是X，是Y」—— 先否后立
    #   「是X，不是Y」—— 先立后否（#9010 就是这种：40元是A，不是B）
    # 共同点都是**把结论说完了**，读者看完标题就知道你想说什么。
    if re.search(r"不是.{1,20}[，,]\s*(是|而是)", title) \
            or re.search(r"[，,]\s*不是", title) \
            or re.search(r"是.{1,18}不是.{1,18}", title):
        tfails.append("「是A不是B」把答案说完了")
        print("  复看 用了「是A，不是B」结构 → 结论说完了，读者不用点进来")
        print("     改成只给反常现象，判断留到正文")

    # 抽象词收尾
    ABS_TAIL = ["本质", "格局", "心态", "认知", "逻辑", "意义", "价值", "智慧",
                "算过账", "是感动", "的答案", "底层逻辑"]
    for w in ABS_TAIL:
        if w in title[-6:]:
            tfails.append("抽象词收尾「%s」" % w)
            print("  复看 结尾是抽象词「%s」→ 换成具体的人/事/动作" % w)
            break

    # 元叙述（标题在吆喝自己）
    if re.search(r"值得(?:一看|看清|一说|想想)|这四个字|这句话|别不当回事", title):
        tfails.append("元叙述")
        print("  复看 元叙述（在吆喝自己的内容）→ 把那句话直接摆出来")

    # 空问句
    if re.match(r"^(为什么|为何|怎么会)[^，,]{0,6}$", title.rstrip("？?")):
        tfails.append("空问句")
        print("  复看 空问句 → 「为什么XX」后面要跟具体对象")

    # 序数词（第一/第二/第三 这类）——AI 味，尽量不用（2026-11-25 加）
    # 提示级不硬阻断：极少数「N件事」清单类标题可以用，但故事/感悟/共情类
    # 用了就是 AI 味。判据：标题里出现「第X」+ 顿号/逗号分隔的成串列举。
    if re.search(r"第[一二三四五六七八九十\d]+[、，,.．]", title):
        tfails.append("序数词「第X」")
        print("  复看 标题用了「第X、第X」→ AI 味，改成具体对象或去掉序号")

    # 三点式对称（三个顿号并列）——AI 味
    if title.count("、") >= 2 or re.search(r"[，,].{1,12}[，,].{1,12}[，,]", title):
        tfails.append("顿号并列三点")
        print("  复看 标题顿号堆三个并列 → AI 味，拆成一句具体的")

    if tfails:
        reviews.extend(["标题：" + x for x in tfails])
    else:
        print("  ✅ 标题无明显硬伤")

# ── ① 开头 100 字禁词 ──
print("\n=== ① 开头 100 字 ===")
head100 = re.sub(r"\s", "", "".join(body_lines))[:100]
OPEN_BAN = {
    "随着": "直接给场景或事实",
    "众所周知": "删掉，直接说事",
    "近年来": "给具体时间",
    "在当今": "删掉",
    "不难发现": "删掉",
    "毋庸置疑": "删掉",
    "毫无疑问": "删掉",
    "让我们": "删掉",
}
hit_open = False
for w, fix in OPEN_BAN.items():
    if w in head100:
        hit_open = True
        fails.append("开头禁词 %s" % w)
        print("  ❌ 「%s」（→ %s）" % (w, fix))
if not hit_open:
    print("  ✅ 无正确的废话")

# ── ② 结尾禁总结 ──
print("\n=== ② 结尾 ===")
tail = re.sub(r"\s", "", "".join(body_lines[-4:]))[-150:]
END_BAN = ["总之", "综上", "所以说", "总结一下", "总而言之", "归根到底"]
hit_end = False
for w in END_BAN:
    if w in tail:
        hit_end = True
        fails.append("结尾总结 %s" % w)
        print("  ❌ 结尾出现「%s」" % w)
if not hit_end:
    print("  ✅ 没有总结全文")

# ── ③ 句长均匀度 ──
print("\n=== ③ 句长分布（AI 味）===")
sents = [s.strip() for s in re.split(r"[。！？!?]", body) if len(s.strip()) >= 4]
if len(sents) >= 8:
    lens = [len(re.sub(r"\s", "", s)) for s in sents]
    avg = sum(lens) / len(lens)
    var = sum((x - avg) ** 2 for x in lens) / len(lens)
    sd = var ** 0.5
    # 经验值：真人写作句长标准差通常 > 12；AI 生成常在 8 以下
    ratio = sd / avg if avg else 0
    print("  句数 %d  平均 %.1f 字  标准差 %.1f  变异系数 %.2f" % (len(sents), avg, sd, ratio))
    if ratio < 0.35:
        reviews.append("句长过于均匀（变异系数 %.2f）" % ratio)
        print("  复看句长分布，朗读时判断节奏是否合适")
    else:
        print("  ✅ 长短有交替")
    # 长句占比
    long_n = len([x for x in lens if x >= 35])
    print("  ≥35 字长句 %d 句（%.0f%%）" % (long_n, 100.0 * long_n / len(lens)))
else:
    print("  （句子太少，跳过）")

# ── ④ 三点式对称 ──
print("\n=== ④ 三点式对称（AI 味）===")
TRI = [r"首先.{0,200}?其次", r"第一.{0,200}?第二.{0,200}?第三", r"一是.{0,150}?二是.{0,150}?三是"]
hit_tri = False
for pat in TRI:
    m = re.search(pat, body, re.S)
    if m:
        hit_tri = True
        reviews.append("三点式结构")
        print("  复看三点式：%s…" % m.group(0)[:40].replace("\n", " "))
        break
if not hit_tri:
    print("  ✅ 无三点式")

# ── ⑤ 平衡句式 ──
print("\n=== ⑤ 平衡句式（AI 味）===")
BAL = ["一方面", "另一方面", "既要", "也要", "不仅", "而且"]
cnt_bal = {w: t.count(w) for w in BAL if t.count(w)}
if "一方面" in t and "另一方面" in t:
    reviews.append("一方面…另一方面")
    print("  复看一方面…另一方面 → 换成你的判断（我就觉得 / 我不同意）")
elif sum(cnt_bal.values()) >= 4:
    reviews.append("平衡句式过多 %d 处" % sum(cnt_bal.values()))
    print("  ❌ 平衡句式 %d 处 → 立场不中庸才有读者" % sum(cnt_bal.values()))
else:
    print("  ✅ 无过度平衡")

# ── ⑥ 口癖 ──
print("\n=== ⑥ 口癖 ===")
TICS = ["我寻思", "愚钝如我", "说真的", "坦率的讲", "怎么说呢", "其实吧",
        "你想想看", "我一直觉得", "我自己的感受是", "压根没整明白", "翻过车"]
used = {w: t.count(w) for w in TICS if t.count(w)}
total = sum(used.values())
if total > 2:
    fails.append("口癖 %d 处" % total)
    print("  ❌ 口癖合计 %d 处（上限 2）：%s" % (
        total, "、".join("%s×%d" % (k, v) for k, v in used.items())))
    print("     超过就是表演，不是风格")
else:
    print("  ✅ 口癖 %d 处" % total)

# ── ⑦ 特殊符号（2026-11-19 扩充）──
#
# 为什么查这么多种：实测 #9012 只查冒号破折号时全部通过，
# 但正文里还有 4 处直角引号没被发现 —— 这些符号是 AI 味判定器的常见特征。
#
# 书名号《》**故意不查**：提到书名/电影名时必须用，禁了会表述不清。
print("\n=== ⑦ 特殊符号 ===")

# 比分里的冒号不算标点（2026-11-21 修）。
#
# 实测踩到：#9023 正文里 18 处冒号全部是「0:5」「1:1」「2:0」这种比分，
# 检查器一律判违规，稿子卡在 L1 过不去。
# 比分是**数据记录**，不是「用冒号代替逗号」那种标点滥用 ——
# 写成「0比5」反而改变原文表述、也不好扫读。
#
# 判据写成「两侧都是数字的半角冒号」才算例外：
#   · 只放行 ASCII 半角「:」，全角「：」一律照旧查（正文没人用全角冒号写比分）
#   · 两侧必须紧邻数字，中间不留空格
#   · 时间「11:30」、比例「1:5」同样落在这个规则里，都该放行
# 先把这类比分冒号抠掉，再交给通用规则查剩下的。
_SCORE_COLON = re.compile(r"(?<=\d):(?=\d)")


def _strip_score_colons(text):
    """把「数字:数字」里的冒号换成占位符，避免被符号规则误判。"""
    return _SCORE_COLON.sub("\u0000", text)


_sym_body = _strip_score_colons(body)

SYMBOLS = [
    ("冒号", r"[：:]", "正文用逗号替代（列表标签除外）"),
    ("破折号", r"——|—{2,}", "拆句、改逗号、或直接删"),
    ("直角引号", r"[「」『』]", "改用中文双引号"),
    ("ASCII 直引号", r'["]', "改用中文双引号（排版工具会把它转成直角引号）"),
    ("省略号", r"……|\.\.\.", "用句号或直接删"),
    ("全角括号", r"[（）]", "改成逗号插入语"),
    ("箭头", r"[→←↑↓⇒⇐]", "改成文字表述"),
    ("全角分号", r"[；]", "改成句号或逗号"),
]
sym_fail = False
for name, pat, fix in SYMBOLS:
    hits = re.findall(pat, _sym_body)
    if hits:
        sym_fail = True
        fails.append("%s %d 处" % (name, len(hits)))
        print("  ❌ %-14s × %d（%s）" % (name, len(hits), fix))
if not sym_fail:
    print("  ✅ 无特殊符号")

# ── ⑦b 数字递推验算（2026-11-19 加）──
#
# 为什么要查这个：实测写过「一个月省几百，一年一万，十年十万」——
# 一年一万要求月供 833 元，不是「几百」，差了近一倍。
# 这种错误读者一眼能看出来，比不算还糟。
print("\n=== ⑦b 数字递推 ===")
CN_NUM = {"一": 1, "两": 2, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6,
          "七": 7, "八": 8, "九": 9, "十": 10, "百": 100, "千": 1000,
          "万": 10000, "亿": 100000000}


def cn2num(t):
    """中文数字转阿拉伯数字，处理口语省略尾数的习惯。

    口语里「一千二」是 1200（省了「百」），「一万四」是 14000（省了「千」），
    「二十八万」是 280000。末尾单个数字代表下一级单位。

    返回 None 表示无法确定具体数值（如「几百」「好几千」），调用方应跳过。
    """
    t = (t or "").strip()
    if not t:
        return None
    if "几" in t:
        return None
    if t.isdigit():
        return int(t)

    UNITS = {"十": 10, "百": 100, "千": 1000, "万": 10000, "亿": 100000000}
    DIGITS = {"一": 1, "两": 2, "二": 2, "三": 3, "四": 4, "五": 5,
              "六": 6, "七": 7, "八": 8, "九": 9}

    total = 0          # 已完成的大段（万/亿 级）
    section = 0        # 当前段
    num = 0            # 待乘的个位
    last_unit = 0      # 上一个单位，用于处理省略尾数

    for idx, ch in enumerate(t):
        if ch in DIGITS:
            num = DIGITS[ch]
            # 末尾单数字 + 前面有单位 → 省略尾数，按下一级算
            if idx == len(t) - 1 and last_unit >= 100:
                section += num * (last_unit // 10)
                num = 0
        elif ch in UNITS:
            u = UNITS[ch]
            if u >= 10000:
                section += num
                total += (section if section else 1) * u
                section = 0
                num = 0
            else:
                if num == 0:
                    num = 1
                section += num * u
                num = 0
            last_unit = u
        else:
            return None

    return total + section + num



# 抓「一个月省X，一年Y，十年Z」这类递推句。
# 正则要宽松：实际写法有「一个月省几百，一年一万，十年十万」
# 「一个月几百块，一年下来小一万，十年就是十万」等多种变体。
MONEY = r"([0-9一二两三四五六七八九十百千万几]+)\s*(?:块|元|万)?"
pat = re.compile(
    r"一个月[^，,。]{0,4}?" + MONEY +
    r"[，,。]\s*一年[^，,。]{0,4}?" + MONEY +
    r"[，,。]\s*十年[^，,。]{0,4}?" + MONEY)
num_fail = False
for m in pat.finditer(body):
    a, b, c = m.groups()
    va, vb, vc = cn2num(a), cn2num(b), cn2num(c)
    # 月是模糊量（几百/好几千）时，反推月供看是否矛盾
    #
    # 实测错误：「一个月省几百，一年一万」—— 一年一万要求月供 833，
    # 「几百」通常指 200-600，跟 833 差得远。这种前后矛盾读者一眼能看出来。
    if va is None and a in ("几", "几百", "好几百", "几百块"):
        if vb is not None and vb > 0:
            month_need = vb / 12.0
            # 「几百」的合理上限：口语说「几百」通常指 200-600。
            # 超过 700 就该写成「小一千」或直接给准确数，不该说「几百」。
            if month_need > 700:
                num_fail = True
                reviews.append("模糊月金额需结合原文核对")
                print("  ❌「%s」" % m.group(0))
                print("     说「一个月%s」，一年 %d 元折合每月 %.0f 元，请对照来源核实"
                      % (a, vb, month_need))
                print("     改成：一个月 %d，一年 %d，十年 %d"
                      % (round(month_need), round(month_need) * 12, round(month_need) * 120))
                continue
    if va is None:
        if vb is not None and vc is not None and vb > 0:
            if abs(vb * 10 - vc) / max(vc, 1) > 0.15:
                num_fail = True
                fails.append("数字递推对不上（年→十年）")
                print("  ❌「%s」" % m.group(0))
                print("     一年 %d 元 → 十年应是 %d 元（文中写 %d）" % (vb, vb * 10, vc))
        continue
    if None in (vb, vc):
        continue
    # cn2num 已经把「万」算进去了（一万 → 10000），这里直接用
    ya, yb, yc = va, vb, vc
    calc_year = ya * 12
    calc_ten = ya * 120
    ok_year = abs(calc_year - yb) / max(yb, 1) <= 0.15
    ok_ten = abs(calc_ten - yc) / max(yc, 1) <= 0.15
    if not (ok_year and ok_ten):
        num_fail = True
        fails.append("数字递推对不上")
        print("  ❌「%s」" % m.group(0))
        print("     月 %d 元 → 一年应是 %d 元（文中写 %d）" % (ya, calc_year, yb))
        print("     月 %d 元 → 十年应是 %d 元（文中写 %d）" % (ya, calc_ten, yc))
if not num_fail:
    print("  ✅ 未发现明显的数字递推错误")

# ── ⑦c 太顺检测（2026-11-19 加）──
#
# AI 文本的典型毛病是每句都承接上一句，太顺、太干净。
# 真人写东西会有跳跃、短句、不完整句、自问自答。
# 这里只做提示：段落开头连续用同一个承接词，说明可能太顺。
print("\n=== ⑦c 顺滑度（AI 味）===")
CONNECT = ["所以", "因此", "于是", "然后", "接着", "这意味着", "也就是说", "换句话说"]
paras_clean = [p.strip() for p in body.split("\n\n") if p.strip()]
conn_starts = 0
for p in paras_clean:
    for w in CONNECT:
        if p.startswith(w):
            conn_starts += 1
            break
ratio_conn = conn_starts / len(paras_clean) if paras_clean else 0
print("  段落 %d 个，以承接词开头的 %d 个（%.0f%%）" % (
    len(paras_clean), conn_starts, 100 * ratio_conn))
if ratio_conn > 0.25:
    reviews.append("承接词开头过多 %.0f%%" % (100 * ratio_conn))
    print("  复看段落开头用「所以/然后/于是」开头 → 太顺，像 AI")
    print("     核对段与段之间是否真的需要这些连接词")
else:
    print("  ✅ 承接词开头比例正常")

# 跳跃迹象（有则加分，无也不判失败）
JUMP = ["我想起", "不知道", "反正", "怎么说呢", "愣", "突然", "顺便", "对了"]
jump_hits = [w for w in JUMP if w in body]
if jump_hits:
    print("  ✅ 有跳跃迹象：%s" % "、".join(jump_hits[:5]))
else:
    print("  ⚠️  没看到跳跃迹象 → 检查是不是写得太顺了")

# ── ⑦d 内部黑话（2026-11-20 加）──
#
# 「素材」「创作配置」「选题」这些是创作台的内部概念，读者不知道是什么。
# 实测 #9017 出现 4 处「素材里说」「素材里写得很明白」——
# 等于当着客人面讨论后厨。
#
# 这条跟前几条不同：它不分文体、不分题材，任何面向读者的文章都不该出现。
print("\n=== ⑦d 内部黑话 ===")
JARGON = [
    ("素材里", "官方文档里 / 原文里 / 作者说"),
    ("素材中", "同上"),
    ("素材没给", "官方没给 / 原文没提"),
    ("素材写", "原文写 / 文档写"),
    ("创作配置", "（直接删掉，改成说事）"),
    ("我的输入里", "（直接删掉）"),
    ("填写的需求里", "（直接删掉）"),
    ("选题里说", "（直接删掉）"),
    ("根据素材", "（直接删掉，改成说事）"),
]
jar_hits = []
for w, fix in JARGON:
    n = body.count(w)
    if n:
        jar_hits.append((w, n, fix))
if jar_hits:
    for w, n, fix in jar_hits:
        fails.append("内部黑话「%s」× %d" % (w, n))
        print("  ❌ 「%s」× %d → %s" % (w, n, fix))
    print("     读者不知道「素材」是什么，那是创作台的输入框。")
else:
    print("  ✅ 无内部黑话")

# ── ⑧ 抽象大词（2026-11-19 加）──
#
# 这类词不指向任何具体东西，读者看完等于没看。
# 它们也是 AI 味最重的特征之一。
print("\n=== ⑧ 抽象大词 ===")
ABSTRACT = [
    "结构性", "底层逻辑", "多维度", "本质上", "认知层面", "价值体系",
    "方法论", "范式", "生态位", "结构性矛盾", "深层逻辑", "顶层设计",
]
abs_hits = {w: t.count(w) for w in ABSTRACT if t.count(w)}
if abs_hits:
    for w, n in abs_hits.items():
        fails.append("抽象大词「%s」× %d" % (w, n))
        print("  ❌ 「%s」× %d → 换成具体的人/事/动作" % (w, n))
else:
    print("  ✅ 无抽象大词")

# ── ⑨ 术语解释（提示性，不阻断）──
#
# 这条只提示不判失败：术语该不该解释需要看语境，机器判不准。
# 但把可能的术语列出来，让人/Agent 自己过一眼。
print("\n=== ⑨ 术语提示（不阻断）===")
TERMS = [
    "股权稀释", "表决权", "代理声明", "公允价值", "可转债", "市盈率",
    "渗透率", "边际成本", "规模效应", "对赌协议", "优先清算权",
]
term_hits = [w for w in TERMS if w in body]
if term_hits:
    print("  · 出现这些术语，确认第一次出现时有没有跟一句人话：")
    for w in term_hits:
        # 看它前后 40 字内有没有「就是」「简单说」「换句话说」
        for m in re.finditer(re.escape(w), body):
            ctx = body[max(0, m.start() - 40):m.start() + 60]
            if any(k in ctx for k in ("就是", "简单说", "也就是说", "说白了", "意思是")):
                print("    ✅ %s（附近有解释）" % w)
            else:
                print("    ⚠️  %s（附近没看到解释，确认一下）" % w)
            break
else:
    print("  ✅ 无常见术语")

# ── ⑫ 具体的人（2026-11-24 加）──
#
# 风格纪律里反复强调「落到一个有名有姓/有身份的人身上」。
# 全文只有「很多人」「我见过太多人」「多少人」「有人」这种空泛人称，
# 没有一个是具体的（老曹/闺蜜/我同学/我父亲），是 AI 味的最强信号——
# AI 写不出具体的人，只会写泛称。
print("\n=== ⑫ 具体的人 ===")
VAGUE = ["很多人", "太多人", "多少人", "不少人", "有人", "许多人", "有些人", "大家"]
vague_cnt = sum(body.count(w) for w in VAGUE)
# 具体的人：称呼/身份标记
SPECIFIC = ["老", "闺蜜", "同学", "同事", "邻居", "亲戚", "朋友", "我父亲", "我母亲",
            "我爸妈", "我女儿", "我儿子", "表姐", "堂哥", "弟媳", "大姐", "大哥", "阿姨"]
spec_cnt = sum(body.count(w) for w in SPECIFIC)
print("  空泛人称 %d 处，具体称谓 %d 处" % (vague_cnt, spec_cnt))
if vague_cnt >= 3 and spec_cnt == 0:
    reviews.append("空泛人称 %d 处且无具体的人" % vague_cnt)
    print("  ❌ 满篇「很多人/太多人」，没有一个具体的人 → 典型的 AI 写法")
    print("     复看：把至少一处泛称换成一个有身份的人（我父亲/我同学/邻居老曹）")
elif vague_cnt >= 5:
    reviews.append("空泛人称偏多 %d 处" % vague_cnt)
    print("  ⚠️  空泛人称 %d 处偏多 → 能落成具体人的尽量落" % vague_cnt)
else:
    print("  ✅ 人称尚可")

# ── 汇总 ──
print("\n" + "=" * 56)
if fails:
    print("  ❌ 未通过 %d 项：" % len(fails))
    for f in fails:
        print("     · " + f)
    print("\n  说明：这些是机器能判定的硬规则。")
    print("  语义问题（读者会不会走、细节选得对不对、观点有没有立场）需自检，机器不碰。")
    sys.exit(1)
elif reviews:
    print('待人工复看：' + '、'.join(reviews))
    sys.exit(REVIEW)
else:
    print("  ✅ 机器可判定的规则全部通过")
    print("\n  仍需自检的部分（机器不判）：")
    print("     · 逐段过五条流失点判据")
    print("     · 观点位置是否符合所选结构")
    print("     · 细节有没有放错方向")
    print("     · 朗读一遍像不像人话")
    sys.exit(0)
