#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""选题对齐检查：文章有没有用上选题设计的读者三问。

    python tools/check-topic-align.py drafts/20260801-slug

为什么需要（2026-11-08，复盘 v11 后）：
    选题加工时产出了三个字段：
      · reader_why_click  读者为什么点
      · reader_what_get   读完多知道什么
      · reader_why_share  为什么会转发

    materials 里也带给了 Agent。但**没有任何环节验证文章用了没有**。
    v11 的选题写「我妈天天转发长寿文章」，正文里「我妈」一次没出现。

查法（2026-11-23 重写）：
    旧版用固定正则（亲属称谓+文章/视频+转发/刷到），覆盖率极低，
    绝大多数读者三问直接跳过。

    新版用通用实义词 n-gram 方法：
      ① 从读者三问原文里提取 2-4 字中文实义片段（滑窗切词）
      ② 过滤停用词和纯虚词
      ③ 检查正文里有没有出现这些片段
      ④ 命中率 < 30% 就报警

    这不是精确语义匹配——只是一个提醒器。查出来不一定错（比如角度换了），
    但每一条都该被看见。
"""
import io
import os
import re
import sys

from check_context import draft_context, NOT_APPLICABLE

# 停用词：纯虚词、代词、助词、连词、常见无实义片段
STOP = set(
    "的了是在有和就都而及与或一个不也很还又更这那之为于从到把被让当对因为所以如果虽然但是不过"
    "可以需要应该已经正在没有自己我们你们他们它们什么怎么为什么哪些哪个多少几件个条次天年月日"
    "事情问题办法方法方式原因结果情况状态时候东西内容是否能否别只盯就做别别再又再"
    "读者文章正文选题方向角度切入观点承诺收益收获转发分享点开看完读完理解知道"
    "这个那个一种一些这样那样如此非常特别比较更加最很挺蛮"
)


def extract_signals(text, min_len=2, max_len=4):
    """从文本里提取有辨识度的实义片段（2-4 字滑窗）。

    借鉴 find_similar_bench 的切词方法，但针对短句优化：
    - 读者三问通常 10-40 字，实义词密度高
    - 去掉标点和空白后滑窗
    - 过滤纯停用词片段
    """
    s = re.sub(r"[^\u4e00-\u9fff]", "", text or "")
    if len(s) < min_len:
        return set()
    toks = set()
    for w in range(min_len, max_len + 1):
        for i in range(0, len(s) - w + 1):
            seg = s[i:i + w]
            # 跳过纯停用词
            if seg in STOP:
                continue
            # 跳过全是单字停用词的组合
            if all(c in STOP for c in seg):
                continue
            toks.add(seg)
    return toks


def check(draft_dir):
    md = os.path.join(draft_dir, "draft.md")
    if not os.path.isfile(md):
        print(f"  ❌ 找不到 {md}")
        return None
    body = io.open(md, encoding="utf-8").read()
    name = os.path.basename(os.path.normpath(draft_dir))

    _, t = draft_context(draft_dir)
    if not t:
        print(f"  ⚠️  {name}: 数据层没有关联选题，跳过")
        return None

    FIELDS = [
        ("reader_why_click", "读者为什么点"),
        ("reader_what_get", "读完得到什么"),
        ("reader_why_share", "为什么会转发"),
    ]
    problems = []
    compared = 0
    for key, label in FIELDS:
        val = t.get(key)
        if not val:
            continue
        sigs = extract_signals(val)
        # 没有可识别信号就跳过（字段写得太抽象或太短，没法查）
        if not sigs:
            continue
        compared += 1
        hit = [x for x in sigs if x in body]
        rate = len(hit) / len(sigs)
        if rate < 0.3:
            # 只展示前 5 个命中的，避免输出过长
            hit_show = "、".join(sorted(hit, key=len, reverse=True)[:5]) if hit else "无"
            problems.append(
                f"{label} 未落地（原句「{val[:34]}…」，"
                f"正文只命中 {len(hit)}/{len(sigs)} 个信号：{hit_show}）")

    if not compared:
        print("  不适用：关联选题没有可比对的读者信号")
        return None
    mark = "OK " if not problems else "XX "
    print(f"  {mark}{name:<34} 选题#{t['id']}")
    for p in problems:
        print(f"       · {p}")
    return problems


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 1
    dirs = [a for a in args if os.path.isdir(a)]
    if not dirs:
        print("  没有找到草稿目录")
        return 1
    print("  选题对齐检查（文章有没有用上读者三问）")
    print("  " + "=" * 70)
    bad = 0
    skipped = False
    for d in dirs:
        r = check(d)
        skipped |= r is None
        if r:
            bad += 1
    print()
    print(f"  {bad} / {len(dirs)} 篇有问题")
    print()
    print("  说明：查出来不一定错（如角度换了、或该字段本来就不适合本篇）。")
    print("        但每一条都该被看见——选题白设计了才是真浪费。")
    return 1 if bad else NOT_APPLICABLE if skipped else 0


if __name__ == "__main__":
    sys.exit(main())
