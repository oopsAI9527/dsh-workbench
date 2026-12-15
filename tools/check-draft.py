#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按写作技能跑对应的 L1 硬性检查。

为什么需要这一层：不同写作技能的硬性规则是**互斥**的。

    aws-wechat-article-writing          导语 80-128 字、加粗密度、恰好一行金句（write.py check）
    khazix-writer                       禁冒号/破折号、禁小标题、禁大量加粗、8-10 个口语词（check-khazix.py）
    write-entertainment-wechat-articles  （暂无独立检查器）
    A 类 / B 类                         见 README「写作技能路由」

拿 A 类的配额去卡 B 类的稿子，必然失败——那不是稿子的问题，是**用错了尺子**。
所以在 打磨 与 定稿 两个阶段，都要按 `drafts.skill` 选检查器，不能写死一个。

用法：
    python tools/check-draft.py <草稿目录>          # 按目录查数据层，得到该草稿的 skill
    python tools/check-draft.py <草稿目录> --skill khazix-writer   # 手动指定（数据层查不到时）

退出码：0 通过，1 违规，2 环境错误，3 不适用，4 未核验，5 待复看。
"""

import argparse
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
PY = sys.executable


def skill_root():
    """技能安装目录。不要写死绝对路径：换机器 / 换用户名都会变。

    解析顺序：环境变量覆盖 > DSH_HOME/skills > ~/.dsh/skills
    """
    env = os.environ.get("DSH_WORKBENCH_SKILL_ROOT")
    if env and os.path.isdir(env):
        return env
    home = os.environ.get("DSH_HOME") or os.path.join(os.path.expanduser("~"), ".dsh")
    return os.path.join(home, "skills")


SK = skill_root()

KHAZIX = os.path.join(HERE, "check-khazix.py")
MOYU = os.path.join(HERE, "check-moyu.py")
AWS_WRITE = os.path.join(SK, "aws-wechat-article-writing", "scripts", "write.py")

# 写作技能 → 检查器。value 是 (可执行文件, 参数构造器) 或 None（暂无检查器）。
# 这些风格与 A 类配额硬冲突，命中就跳过配额（风格优先）
STYLE_OVERRIDES = {
    "MS-006": "卡兹克体（禁小标题、不大量加粗、金句不硬凑）",
    "MS-008": "墨鱼风格（克制、不大量加粗、金句不硬凑）",
}

TEXTURE = os.path.join(HERE, "check-texture.py")


from check_context import draft_context, article_form, config, ERROR, NOT_APPLICABLE, UNVERIFIED, REVIEW

ROUTES = {
    "khazix-writer": ("khazix", KHAZIX),
    "aws-wechat-article-writing": ("aws", AWS_WRITE),
    "write-entertainment-wechat-articles": (None, None),
    # 墨鱼方法论（2026-11-19 加）：自研技能，有独立检查器。
    # 它查的是「机器能判定的硬规则」——开头禁词、结尾总结、AI 味三特征、
    # 口癖超量、标点。语义判断（读者会不会走）留给自检，机器不做。
    "moyu-writer": ("moyu", MOYU),
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("draft_dir")
    ap.add_argument("--skill", default=None, help="手动指定写作技能（数据层查不到时用）")
    args = ap.parse_args()

    d = os.path.abspath(args.draft_dir)
    md = os.path.join(d, "draft.md")
    if not os.path.exists(md):
        print(f"  ❌ 找不到 {md}")
        return 2

    row, topic = draft_context(d)
    form = article_form(row, topic)
    skill = args.skill or row.get("skill")
    if form == "格言式":
        skill = "moyu-writer"
    if not skill:
        print("  ⚠️  没能确定这篇的写作技能，跳过 L1 检查。")
        print("      传 --skill <技能名> 可手动指定。")
        return UNVERIFIED

    if skill not in ROUTES:
        print(f"  ⚠️  写作技能 {skill} 未登记检查器，跳过。")
        print(f"      已登记：{', '.join(ROUTES)}")
        return NOT_APPLICABLE

    # 风格优先：某些文字风格与 A 类配额是硬冲突的，此时跳过配额改用质感检查。
    #
    # 冲突的具体表现（2026-11-13）：
    #   aws 要求「每 100 字一个加粗落点、至少 15 处、必须有带出处金句」；
    #   MS-008 人格叙事体明令「不大量加粗、金句 0-1 处」。
    # 两者不可能同时满足，按项目规则「风格优先级最高」，以风格为准。
    style_code = config(row).get("styleCode")
    if skill == "aws-wechat-article-writing" and style_code in STYLE_OVERRIDES:
        print(f"  ·  风格 {style_code}：{STYLE_OVERRIDES[style_code]}")
        print(f"     该风格与 aws 加粗/金句配额冲突，跳过配额，改跑质感检查")
        r = subprocess.run([PY, "-X", "utf8", TEXTURE, d],
                           capture_output=True, text=True, encoding="utf-8")
        for line in (r.stdout or "").splitlines():
            print("  " + line.strip())
        return REVIEW if r.returncode == 1 else r.returncode

    kind, exe = ROUTES[skill]
    if exe is None:
        print(f"  ·  {skill} 暂无独立 L1 检查器（只有全局符号门禁兜底），跳过。")
        return NOT_APPLICABLE

    if not os.path.isfile(exe):
        print(f"  缺少检查脚本 {exe}")
        return ERROR
    print(f"  写作技能 {skill} → 用 {os.path.basename(exe)} 检查")
    if kind == "aws":
        cmd = [PY, "-X", "utf8", exe, "check", md]
    elif kind == "khazix":
        # 2026-11-13：本项目允许 KHX 体用 markdown 小标题与适度加粗
        # （用户明确要求「可以用小标题，但风格仍按卡兹克」）。
        # 这两个开关只放行结构与加粗；禁用词、标点、口语词密度仍然照查。
        cmd = [PY, "-X", "utf8", exe, md, "--allow-heading", "--allow-bold"]
    elif kind == "moyu":
        # 墨鱼方法论允许小标题（HEADING_RULES 判过要不要加），
        # 但禁用词、标点、AI 味特征、口癖仍然照查。
        cmd = [PY, "-X", "utf8", exe, md, "--allow-heading", "--allow-bold"]
    else:
        cmd = [PY, "-X", "utf8", exe, md]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    out = (r.stdout or "") + (r.stderr or "")
    # aws 的 check 会把 OK 写在 stdout；khazix/moyu 检查器自带排版，直接转发
    for line in out.splitlines():
        if kind == "aws" and ("OK" in line or "❌" in line):
            print("  " + line.strip())
        elif kind in ("khazix", "moyu"):
            print(line)
    if r.returncode in (NOT_APPLICABLE, UNVERIFIED, REVIEW, ERROR):
        return r.returncode
    if r.returncode != 0:
        print(f"\n  ❌ {skill} 的 L1 硬性规则未通过，停下。")
        return 1
    print(f"  ✅ {skill} 的 L1 硬性规则通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
