#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""主线复看。按文章类型提示读者承诺，报告词汇重合和有多个小节时的篇幅分布。

    python tools/check-thesis.py drafts/20261109-slug --all

词频、首尾重合和小节占比仅是复看线索。退出码 5 表示待复看，3 表示不适用。
"""
import glob
import io
import os
import re
import sys

from check_context import draft_context, article_form, REVIEW, NOT_APPLICABLE

PROMISE = {
    '教程型': '读者能否按步骤操作，并判断自己做对了？',
    '故事式': '读者能否跟随人物行动，看见转折和结果？',
    '判断式': '例证能否支撑文章的判断，适用边界是否清楚？',
    '辟谣式': '原说法、证据与更正能否一一对应？',
    '实测式': '条件、过程和结果能否让读者判断参考价值？',
    '清单式': '读者能否找到适合自己的条目并理解取舍？',
    '介绍型': '读者能否看清用途、代价与适用人群？',
    '共鸣式': '读者能否从具体情境辨认自己的感受？',
}

# 功能字：含这些字的 bigram 不算内容词
FUNC = set("的了着是在也就都还又和与把被从对为以之其而且但却因所如若虽然则个么什一"
           "我你他她它们这那哪谁甚怎多少几")

# 结尾回扣开头的判据：共享内容 bigram 数
ECHO_MIN = 3
# 主论点落地率的及格线
THESIS_COVER_MIN = 0.50
# 单节占比上限（超过就像在写另一篇文章）
SECTION_MAX_SHARE = 0.35

def bigrams(text):
    """中文 bigram，去掉标点与纯功能字组合。"""
    t = re.sub(r"[^\u4e00-\u9fff]", "", text or "")
    out = set()
    for i in range(len(t) - 1):
        bg = t[i:i + 2]
        if bg[0] in FUNC or bg[1] in FUNC:
            continue
        out.add(bg)
    return out


def cjk_len(t):
    return len(re.findall(r"[\u4e00-\u9fff]", t or ""))


def split_sections(text):
    """按 H2 切节。返回 (head, [(title, body), ...])。"""
    parts = re.split(r"^## (.+)$", text, flags=re.M)
    head = parts[0]
    secs = []
    for i in range(1, len(parts), 2):
        secs.append((parts[i].strip(), parts[i + 1] if i + 1 < len(parts) else ""))
    return head, secs


def check(path):
    text = io.open(path, encoding="utf-8").read()
    # 去掉图位与摘要行，它们不参与正文判断
    body = re.sub(r"^!\[[^\]]*\]\([^)]*\)\s*$", "", text, flags=re.M)
    body_noq = "\n".join(l for l in body.split("\n") if not l.strip().startswith(">"))

    draft_dir = os.path.dirname(path)
    name = os.path.basename(os.path.normpath(draft_dir))
    total = cjk_len(body_noq)
    draft, topic = draft_context(draft_dir)
    form = article_form(draft, topic)
    if form == '格言式':
        print('不适用：格言式走技能专用检查')
        return None
    if form in PROMISE:
        print(f'人工复看（{form}）{PROMISE[form]}')
    if total < 800:
        print(f"  -- {name:<32} {total:>5}字  (短于800字，跳过)")
        return [PROMISE[form]] if form in PROMISE else None

    thesis = draft.get("viewpoint") or topic.get("viewpoint") or ""
    head, secs = split_sections(body_noq)
    head_text = re.sub(r"^#\s.*$", "", head, flags=re.M)
    problems = []

    # ① 主论点落地率
    if thesis:
        tb = bigrams(thesis)
        db_ = bigrams(body_noq)
        if tb:
            hit = tb & db_
            rate = len(hit) / len(tb)
            if rate < THESIS_COVER_MIN:
                missing = "、".join(sorted(tb - hit)[:6])
                problems.append(
                    f"主论点只落地了 {rate*100:.0f}%（{len(hit)}/{len(tb)} 个核心词）。"
                    f"没写到的：{missing}，请核对观点是否以不同措辞兑现")
    # 没有主论点不算本检查器的错：缺观点是选题层的问题，由选题提示词负责。
    # 这里只在输出里标注，不阻断——否则所有历史稿都会卡住。
    # ①④ 两项依赖主论点，无观点时自动跳过。

    # ② 结尾回扣开头
    if secs:
        tail = secs[-1][1]
    else:
        tail = body_noq
    lead = head_text
    if not secs:
        lead, tail = head_text[:200], head_text[-200:]
    if cjk_len(lead) > 80 and cjk_len(tail) > 80:
        shared = bigrams(lead) & bigrams(tail)
        if len(shared) < ECHO_MIN:
            problems.append(
                f"首尾词汇重叠较少（共享核心词只有 {len(shared)} 个）。"
                f"开头讲的是：{re.sub(chr(10), '', lead)[:30]}…，"
                f"结尾讲的是：{re.sub(chr(10), '', tail)[:30]}…，请复看收束")

    # ③ 单节占比
    if len(secs) >= 2:
        sizes = [(t, cjk_len(b)) for t, b in secs]
        body_total = sum(n for _, n in sizes) or 1
        for t, n in sizes:
            share = n / body_total
            if share > SECTION_MAX_SHARE:
                problems.append(
                    f"「{t}」一节占正文 {share*100:.0f}%（{n} 字），"
                    f"超过 {SECTION_MAX_SHARE*100:.0f}% —— 一节吃掉近半篇幅，像在写另一篇文章")

    # ④ 每节与主论点的关联度
    # 判据不是「各节之间像不像」——讲不同侧面时本来就该用不同的词，那样必然误报。
    # 而是「每节跟主论点有没有关系」：零重叠的节，就是在讲另一件事。
    # 实测依据：v16 的「三、这些建议适合谁」= 0/19 个核心词，正是那节跑题的确证。
    if thesis and secs:
        tb2 = bigrams(thesis)
        body_total2 = sum(cjk_len(b) for _, b in secs) or 1
        for t, b in secs:
            hit2 = tb2 & bigrams(b)
            share2 = cjk_len(b) / body_total2
            if len(hit2) == 0 and cjk_len(b) >= 100:
                problems.append(
                    f"「{t}」一节跟主论点之间一个核心词都没有（0/{len(tb2)}），"
                    f"而它占正文 {share2*100:.0f}% —— 请复看与主线的关系")
            elif len(hit2) <= 1 and share2 > 0.30:
                problems.append(
                    f"「{t}」一节占正文 {share2*100:.0f}%，但只碰到主论点的 {len(hit2)} 个核心词 —— "
                    f"篇幅大而关联弱，容易被读成另一篇文章")

    mark = "OK" if not problems else "XX"
    tag = "" if thesis else "（无主论点）"
    print(f"  {mark} {name:<32} {total:>5}字  主论点{len(bigrams(thesis)) if thesis else 0}词{tag}")
    for p in problems:
        print(f"       · {p}")
    return problems or ([PROMISE[form]] if form in PROMISE else [])


def main():
    args = [a for a in sys.argv[1:] if a != "--all"]
    check_all = "--all" in sys.argv[1:]
    if not args:
        print(__doc__)
        return 1

    dirs = []
    for a in args:
        if os.path.isdir(a):
            dirs.append(a)
        else:
            dirs.extend(sorted(d for d in glob.glob(a) if os.path.isdir(d)))

    print("  论点一致性检查（这篇文章有没有在讲同一件事）")
    print("  " + "=" * 68)
    bad = 0
    checked = 0
    for d in dirs:
        p = os.path.join(d, "draft.md")
        if not os.path.isfile(p):
            print(f"  -- {os.path.basename(d):<32} 无 draft.md，跳过")
            continue
        if not check_all:
            row, _ = draft_context(d)
            if row and row.get('status') not in {'draft','polished','reviewed','formatted'}:
                continue
        result = check(p)
        if result is None:
            continue
        checked += 1
        if result:
            bad += 1
    print()
    print(f"  {bad} / {checked} 篇待复看")
    return REVIEW if bad else 0 if checked else NOT_APPLICABLE


if __name__ == "__main__":
    sys.exit(main())
