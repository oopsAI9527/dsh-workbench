#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""配图位置检查：数量、均匀性、结尾覆盖。

用法：
    python tools/check-image-layout.py drafts/20261107-cunshang-aws
    python tools/check-image-layout.py drafts/*/            # 批量

为什么需要（2026-11-07）：
    旧规范只说「跨度 ≥400 字」，没有数量标准与均匀性要求。实测四篇全部不合格：
    最严重的一篇两张图间隔 0 字，后半段连续 1324 字无图。
    这类问题靠肉眼数不出来，必须机器查。

判据（与 配图路线.md「图位数量与位置」逐条对应）：
    图位数 = clamp(ceil(字数/500), 1, 5)
    平均间隔 = 字数 / (图位数 + 1)
    合格区间 = [平均×0.7, 平均×1.5]
    硬禁止：两图间隔 <200；任何连续无图 >800
"""
import io
import os
import re
import sys
import glob
from check_context import draft_context, NOT_APPLICABLE, REVIEW

HERE = os.path.dirname(os.path.abspath(__file__))
# 草稿根目录不是插件目录：插件在 <工作区>/dsh-workbench/，草稿在 <工作区>/drafts/。
# 第一版写成 dirname(HERE)/drafts 指向 dsh-workbench/drafts（不存在），
# 于是每篇都「找不到目录 → 跳过」，17 篇全部误报成「prompt 齐全」。
WORKSPACE = os.path.dirname(os.path.dirname(HERE))
DRAFTS_ROOT = os.path.join(WORKSPACE, "drafts")

# 本规则上线时刻。早于此时刻配的图不查 prompt —— 那时候流程里还没有这一步。
# 写死一个时间戳而不是「今天」，否则今天之前的所有稿子都会被追责。
PROMPT_RULE_AT = "2026-11-17T12:30"


def body_chars(text):
    """正文字数：去掉 H1 标题行、图位行、引用块。"""
    lines = []
    for ln in text.split("\n"):
        st = ln.strip()
        if st.startswith("!["):
            continue
        if re.match(r"^#\s", st):
            continue
        lines.append(ln)
    return len(re.findall(r"[\u4e00-\u9fff]", "\n".join(lines)))


def analyze(path):
    text = io.open(path, encoding="utf-8").read()

    # 逐行累计汉字，记录每个图位之前的字数
    cum = 0
    positions = []
    for ln in text.split("\n"):
        st = ln.strip()
        if st.startswith("![") and "placeholder" in st:
            # 封面标记不计入正文图位：按 aws 规范它放在 # 行之前，
            # 排版时会单独抽出来当文章封面，不进正文。
            # 这里如果算进去，就会多算一张图，还报「首图前 0 字」。
            if not st.startswith("![封面"):
                positions.append(cum)
        elif re.match(r"^#\s", st):
            continue
        else:
            cum += len(re.findall(r"[\u4e00-\u9fff]", ln))
    total = cum

    return total, positions


def check(path, verbose=True):
    total, pos = analyze(path)
    name = os.path.basename(os.path.dirname(path))
    problems = []

    # 字数太少不检查
    if total < 800:
        if verbose:
            print(f"  {name:<34} {total:>5}字  {len(pos)}图  —  (短于800字，跳过)")
        return []

    expect = max(1, min(5, -(-total // 500)))   # ceil
    n = len(pos)

    if n != expect:
        problems.append(f"图位数 {n}，按公式应为 {expect}（{total}字/{500}）")

    if n > 0:
        avg = total / (n + 1)
        lo, hi = avg * 0.7, avg * 1.5
        gaps = []
        prev = 0
        for x in pos:
            gaps.append(x - prev)
            prev = x
        gaps.append(total - prev)

        for i, g in enumerate(gaps):
            label = ("首图前" if i == 0 else
                     ("结尾" if i == len(gaps) - 1 else f"第{i}与第{i+1}图间"))
            if g < 200 and len(gaps) > 1:
                problems.append(f"{label} {g}字 < 200（挤在一起）")
            elif g > 800 and len(gaps) > 1:
                problems.append(f"{label} {g}字 > 800（读者划过整屏无图）")
            elif not (lo <= g <= hi) and len(gaps) > 1:
                problems.append(f"{label} {g}字 超出 {lo:.0f}~{hi:.0f}")

        # 两张图完全贴一起
        for i in range(len(pos) - 1):
            if pos[i + 1] - pos[i] < 200:
                problems.append(f"第{i+1}与第{i+2}张仅隔 {pos[i+1]-pos[i]} 字")
                break

    if verbose:
        mark = "✅" if not problems else "❌"
        print(f"  {name:<34} {total:>5}字  {n}图(应{expect})  {mark}")
        if problems:
            for p in problems[:4]:
                print(f"       · {p}")
    return problems


def has_placeholder(path):
    """稿子里有没有图位。没有就说明还没到配图阶段，不归这个检查管。"""
    try:
        text = io.open(path, encoding="utf-8").read()
    except Exception:
        return False
    return "](placeholder)" in text


def check_prompts(d):
    """检查每个正文图位有没有对应的 prompt 文件，前缀是否合规。

    为什么放在这个检查里（2026-11-17）：
      SKILL.md 第 147 行要求「每张正文图各有一个 prompts/*.md，先落 prompt 再生成」。
      实测 18 篇已配图草稿的 imgs/prompts/ **全部为空**，无一例外 —— 因为旧流程
      从没让 Agent 写，也没人查。没有 prompt 就没有复现能力，想只重跑一张也做不到。

      前缀同理：前缀决定走摄影还是插画/图表，写错了出来的东西跟正文对不上。
      所以这两条都变成构建期硬检查，不再靠自觉。

    只查「已配图」（status=illustrated）的稿子：还没到配图阶段的稿子没 prompt 是正常的。
    """
    tool = os.path.join(HERE, "article-images.py")
    if not os.path.isfile(tool):
        return ["缺少 article-images.py"]
    try:
        import json
        import subprocess
        r = subprocess.run([sys.executable, "-X", "utf8", tool, "check", d],
                           capture_output=True, text=True, encoding="utf-8")
        out = json.loads(r.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError, OSError) as exc:
        return [f"无法完成图位 prompt 核查：{exc}"]
    if r.returncode or not isinstance(out.get("problems"), list):
        return out.get("problems") or ["prompt 检查器未成功返回结果"]
    return out["problems"]


def main():
    paths = []
    for item in sys.argv[1:]:
        for path in glob.glob(item) if glob.has_magic(item) else [item]:
            path = os.path.join(path, 'draft.md') if os.path.isdir(path) else path
            if not os.path.isfile(path):
                print(f'缺少稿件 {path}')
                return 2
            paths.append(path)
    if not paths:
        print('没有指定稿件')
        return 2
    checked, problems, reviews = 0, [], []
    for path in paths:
        directory = os.path.dirname(os.path.abspath(path))
        row, _ = draft_context(directory)
        if has_placeholder(path) and analyze(path)[0] >= 800:
            checked += 1
            reviews.extend(check(path))
        else:
            print(f'{directory}：位置统计不适用（无图位或短稿）')
        if row.get('status') == 'illustrated' and (row.get('created_at') or '').replace(' ', 'T') >= PROMPT_RULE_AT:
            checked += 1
            problems.extend(check_prompts(directory))
    for issue in problems:
        print('配图检查失败：' + issue)
    if problems:
        return 1
    if reviews:
        print('图位数量和间距需按阅读节奏复看')
        return REVIEW
    return 0 if checked else NOT_APPLICABLE


if __name__ == '__main__':
    sys.exit(main())
