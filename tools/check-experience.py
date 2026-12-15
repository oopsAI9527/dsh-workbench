#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""查没有记录支撑的第一人称亲历。

    python tools/check-experience.py drafts/20261121-slug

为什么需要（2026-11-21 加）：
    当天 07:15 的自动稿开头写「11 月 21 日早上，我坐在桌前刷手机……我的判断
    已经翻了两回」，而库里给这篇的素材只有榜单和报道事实，没有任何作者记录。
    这类句子读起来最像活人，也最容易被当成合格开头，但没有一条能对上来源。
    说明书里早已写明：第一人称观点可以用公开材料，第一人称动作、对话、场景、
    感受必须由作者明确提供。此前没有任何机器检查，只能靠人读。

查法：
    只在稿件确实出现了「我 + 动作 / 场景 / 当下感受」时介入；
    素材里带【作者亲历】这类标记就交给人工，不判；
    素材为空则报「未核验」，不冒充通过。
"""
import io
import os
import re
import sys

from check_context import PASS, FAIL, NOT_APPLICABLE, UNVERIFIED, draft_context

# 见证场景的动作。宁可少收，也不把「我觉得」「我不同意」这类观点算进来。
SCENE = re.compile(
    r"(坐|站|躺|蹲|走|跑|刷|吃|喝|摸|掏|打开|关掉|拿起|放下|看着|盯着|听到|闻到"
    r"|去了|回到|上班|下班|出差|排队|点开|刷到|点进|滑动|抬头|低头|转身|推开"
    r"|挤|笑|哭|愣|懵)")
FEELING = re.compile(r"我当时|我有点|我感到|我愣|我懵|我傻|我说真的|我沉默|我盯着")
OPINION = re.compile(r"觉得|认为|相信|知道|猜|建议|希望|宁愿|不同意|同意|支持|反对|判断|怀疑|担心|期待|理解|宁愿")
ATTRIB = re.compile(r"他说|她说|报道|原文|引述|据.{0,6}说|转述")
TIME_PLACE = re.compile(r"早上|上午|中午|下午|晚上|夜里|凌晨|那天|今天|昨天|前天|当时|桌前|办公室|地铁|路上|家里|床上|现场|车里|的时候|会儿|一会儿|之后|以后|那次|上周|去年|今年|周末|假期")
PROVIDED = ("作者亲历", "亲历记录", "作者提供", "作者记录", "我自己的记录")

# 共情类「虚构亲历」的露馅词：出现这些，等于提醒读者「这是编的」。
# 事实类不查这个（它查的是有没有出处，不是像不像真的）。
GIVEAWAY = re.compile(
    r"如果我没记错|我记不清|我忘了是|大概是|好像是|应该是|或许是|兴许是|"
    r"可能是我|我也说不好|记不太清|印象里|依稀记得|好像记得|具体我不太记得")


def sentences(text):
    """按句号、问号、感叹号和换行切句，保留行号。"""
    for i, line in enumerate(text.split("\n"), 1):
        for piece in re.split(r"(?<=[。！？!?])", line):
            piece = piece.strip()
            if piece:
                yield i, piece


def check(directory):
    path = os.path.join(directory, "draft.md")
    if not os.path.isfile(path):
        print(f"  ❌ 找不到 {path}")
        return None
    body = io.open(path, encoding="utf-8").read()
    draft, topic = draft_context(directory)
    materials = (draft.get("materials") or "").strip()
    # 素材性质：事实类查真伪（有没有出处），共情类查合理性（读者会不会出戏）。
    # material_kind 来自选题阶段（topics 表），写作阶段据此决定亲历检查怎么走。
    material_kind = (topic.get("material_kind") if topic else None) or \
                    (draft.get("material_kind") if draft else None) or ""
    material_kind = material_kind.strip().lower()

    hits = []
    for line_no, sentence in sentences(body):
        if sentence.startswith("#") or sentence.startswith("!["):
            continue
        if "我" not in sentence:
            continue
        if ATTRIB.search(sentence):
            continue
        scene = SCENE.search(sentence)
        feeling = FEELING.search(sentence)
        if not (scene or feeling):
            continue
        # 必须有时间/地点或当下感受作锚点：只出现一个动作词（「该走了」）不算亲历场景
        if not (TIME_PLACE.search(sentence) or feeling):
            continue
        # 光有观点动词、没有场景与当下感受的，不判
        if OPINION.search(sentence) and not feeling:
            continue
        hits.append((line_no, sentence))

    # ── 共情类：不查「真的假的」，查「像不像真的」 ──────────────
    # 共情类素材（material_kind = empathy）允许虚构亲历，所以不能像事实类那样
    # 「没有作者记录就拦」。这里改查两件事：
    #   ① 露馅词（机器判）：出现「如果我没记错 / 大概是 / 记不太清」这类词，
    #      等于告诉读者「这是编的」，破坏代入感，判 FAIL。
    #   ② 合理性（Agent 自检，机器只提示不判）：合人设、合常识、不自相矛盾、
    #      不编具体可查的人。这些机器判不了，打印提示让写稿侧人工过。
    if material_kind in ("empathy", "共情", "共情类"):
        giveaways = [(n, s) for n, s in hits if GIVEAWAY.search(s)]
        if giveaways:
            print(f"  XX 共情类：{len(giveaways)} 处虚构亲历露馅（提醒读者这是编的）：")
            for line_no, sentence in giveaways[:6]:
                print(f"       第 {line_no} 行 {sentence[:44]}")
            print("     · 处理：删掉「如果我没记错 / 大概是 / 记不太清」这类露馅词，")
            print("       直接笃定地写，让读者觉得这就是作者的亲身经历。")
            return FAIL
        print("  OK 共情类：允许虚构亲历，未发现露馅词")
        print("     · 仍需人工自检合理性：合人设（52岁普通人）、合常识、不自相矛盾、不编具体可查的人")
        for line_no, sentence in hits[:3]:
            print(f"       第 {line_no} 行 {sentence[:40]}")
        return 0

    if not hits:
        print("  OK 没有出现无记录支撑的第一人称亲历")
        return 0
    if any(mark in materials for mark in PROVIDED):
        print("  ·  素材里标了作者亲历，交人工核对是否与记录一致，本次不判")
        for line_no, sentence in hits[:3]:
            print(f"       第 {line_no} 行 {sentence[:40]}")
        return 0
    if not materials:
        print("  未核验：稿件有第一人称亲历，但库里没有素材可对照")
        for line_no, sentence in hits[:3]:
            print(f"       第 {line_no} 行 {sentence[:40]}")
        return UNVERIFIED

    print(f"  XX 发现 {len(hits)} 处第一人称亲历，素材里没有对应记录：")
    for line_no, sentence in hits[:6]:
        print(f"       第 {line_no} 行 {sentence[:44]}")
    print("     · 处理：写成公开材料里的第三人称事实，或删掉场景只留判断；")
    print("       作者确实提供过记录，就把记录放进素材并标【作者亲历】。")
    return FAIL


def main():
    dirs = [a for a in sys.argv[1:] if os.path.isdir(a)]
    if not dirs:
        print(__doc__)
        return 2
    print("  第一人称亲历检查（动作、场景、当下感受要有作者记录）")
    print("  " + "=" * 66)
    codes = [check(d) for d in dirs]
    bad = sum(1 for c in codes if c == FAIL)
    unknown = sum(1 for c in codes if c == UNVERIFIED)
    print()
    print(f"  {bad} / {len(dirs)} 篇有未提供的第一人称亲历"
          + (f"，{unknown} 篇没有素材可对照" if unknown else ""))
    if bad:
        return FAIL
    return UNVERIFIED if unknown else PASS


if __name__ == "__main__":
    sys.exit(main())
