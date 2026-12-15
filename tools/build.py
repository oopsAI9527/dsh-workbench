#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一条命令刷新界面数据 + 校验文档一致性。

    python tools/build.py                  # 抓热榜 + 导出快照 + 生成 client.js + 文档对账
    python tools/build.py --no-fetch       # 不抓热榜，只重新导出与生成（改完数据常用这个）
    python tools/build.py --skip-doc-check # 明确跳过文档对账（不建议）

流程：
    gen-materials.py       抓 7 天热榜归档 → lib/materials.snapshot.json
    workbench-db.py export 导出 SQLite 快照 → lib/db.snapshot.json
    gen-catalog.py          把技能包 + 素材 + 数据库 注入 → lib/client.js
    check-docs.py           把 README 的声明当断言，跟代码实际状态对账 ⛔ 不一致则中止

**文档对账放在最后且会中止构建**：它是"文档不落后于代码"的机器闸门。
2026-10-06 出现过两次文档与代码不符（README 停留在「数据层还没接」、
写进 README 的「6 张表」是 grep 数错的），靠"记得改文档"管不住，所以做成闸门。
改了代码就要同步 README；确实要临时跳过时用 --skip-doc-check，但要清楚为什么。

改完界面后必须重启 DSH（client 半按模块 id 加载）。
"""

import glob
import io
import os
import shutil
import subprocess
import sys
from datetime import datetime
from check_context import draft_context, NOT_APPLICABLE, REVIEW
from ws_path import resolve_workspace

HERE = os.path.dirname(os.path.abspath(__file__))
PY = sys.executable


def run_quiet(script, *args):
    """跟 run 一样，但失败不中止构建——只把输出转发出来。"""
    path = os.path.join(HERE, script)
    if not os.path.isfile(path):
        print(f"  缺少 {script}")
        return 2
    r = subprocess.run([PY, "-X", "utf8", path, *args],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = ((r.stdout or "") + (r.stderr or "")).strip()
    if out:
        for ln in out.splitlines():
            print("  " + ln)
    return r.returncode


def run(script, *args, fatal=False):
    path = os.path.join(HERE, script)
    print(f"\n=== {script} {' '.join(args)} ===")
    rc = subprocess.call([PY, "-X", "utf8", path, *args])
    if rc != 0:
        mark = "❌" if fatal else "⚠️"
        print(f"  {mark} {script} 退出码 {rc}")
    return rc


def check_writing_skills():
    """WRITING_SKILLS 里的每个 name 都必须在 skills 目录下真实存在。

    为什么做成闸门：2026-11-06 发现创作配置里混进了 5 个编出来的技能名，
    界面照常显示、能选中，但 Agent 找不到对应 skill，静默失效。
    这类错误人眼看不出，必须机器校验。
    """
    import glob
    import re

    plugin = os.path.dirname(HERE)          # build.py 在 tools/ 下，上一级即插件根
    tpl = os.path.join(plugin, "lib", "client.template.js")
    if not os.path.isfile(tpl):
        print("  ⚠️ 找不到 client.template.js，无法校验")
        return 2
    src = io.open(tpl, encoding="utf-8").read()

    # 只取 WRITING_SKILLS 数组那一段。
    # ⚠️ 不能用 find("]") 截断：每项里的 covers: [...] 会先遇到 ]，
    #    结果只解析到第一个技能。2026-11-07 就这么把 8 个错报成 1 个。
    #    改为按括号配对找到真正闭合的那个 ]。
    i = src.find("const WRITING_SKILLS = [")
    if i < 0:
        print("  ⚠️ 没找到 WRITING_SKILLS 定义")
        return 2
    depth, j = 0, i
    while j < len(src):
        if src[j] == "[":
            depth += 1
        elif src[j] == "]":
            depth -= 1
            if depth == 0:
                break
        j += 1
    block = src[i:j + 1]
    # 每项是 { name: '...', ... }，用 name 切段逐项校验
    items = re.findall(r"\{\s*name:\s*'([^']+)'(.*?)\}", block, re.S)
    names = [n for n, _ in items]

    roots = [
        # 插件自带 skills/ 优先：发行包把技能打在插件里，
        # 只查 ..\.dsh\skills 会在纯净安装环境下把技能全判成缺失。
        os.path.join(plugin, "skills"),
        os.path.join(plugin, "..", ".dsh", "skills"),
        os.path.join(plugin, "..", ".dsh", "redfox-skills"),
        os.path.expanduser(os.path.join("~", ".dsh", "skills")),
    ]

    if not names:
        print("无法解析写作技能清单")
        return 2
    missing = []
    for n in names:
        found = any(os.path.isfile(os.path.join(r, n, "SKILL.md")) for r in roots)
        if not found:
            missing.append(n)

    # 字段校验：以后自己加技能时，这是第一道闸门
    valid_keys = {"load", "digest", "angle", "outline", "write", "check", "deliver"}
    bad = []
    for n, rest in items:
        m_klass = re.search(r"klass:\s*'([^']+)'", rest)
        if not m_klass or m_klass.group(1) not in ("A", "B"):
            bad.append(f"{n}: klass 必须是 A 或 B（当前 {m_klass.group(1) if m_klass else '缺失'}）")
        m_kind = re.search(r"kind:\s*'([^']+)'", rest)
        if not m_kind or m_kind.group(1) not in ("from_zero", "rewrite", "other"):
            bad.append(f"{n}: kind 必须是 from_zero/rewrite/other"
                       f"（当前 {m_kind.group(1) if m_kind else '缺失'}）")
        m_cov = re.search(r"covers:\s*\[([^\]]*)\]", rest)
        if m_cov:
            keys = re.findall(r"'([^']+)'", m_cov.group(1))
            unknown = [k for k in keys if k not in valid_keys]
            if unknown:
                bad.append(f"{n}: covers 里有未知阶段 {unknown}（合法值：{sorted(valid_keys)}）")
        elif "from_zero" in rest:
            bad.append(f"{n}: from_zero 技能必须填 covers，否则骨架不知道该补哪几步")
        m_def = re.search(r"defaultStyle:\s*'([^']+)'", rest)
        if m_def and not re.match(r"^MS-\d+$", m_def.group(1)):
            bad.append(f"{n}: defaultStyle 应形如 'MS-006'（当前 {m_def.group(1)}）")

    print(f"  写作技能清单 {len(names)} 个")
    if missing:
        print(f"  ❌ 以下技能在 skills 目录里不存在：{', '.join(missing)}")
        print("     · 修法：改 lib/client.template.js 的 WRITING_SKILLS，只留真实存在的")
        return 1
    if bad:
        print(f"  ❌ 字段不合规 {len(bad)} 处：")
        for b in bad:
            print(f"     · {b}")
        print("     · 字段含义见 client.template.js 顶部的 REQUIRED_SKILL_FIELDS")
        return 1
    print(f"  ✅ 全部真实存在，字段合规")
    return 0


def workspace_drafts():
    """草稿根目录。build.py 在 <插件>/tools/ 下，草稿在 <workspace>/drafts/。"""
    plugin = os.path.dirname(HERE)
    return os.path.join(resolve_workspace(plugin), "drafts")


def main():
    if "--no-fetch" not in sys.argv:
        run("gen-materials.py")
        # 素材抓完 → 生成选题加工指令（不直接产出选题）。
        # 2026-11-08 改造：选题改由 Agent 按四步流程加工（拆解→定命题→定方向→出选题），
        # 脚本只负责挑素材 + 写加工指令，因为「从素材能提炼什么命题」纯规则做不到。
        # 每日 10 条素材 × 2 个方向不同的选题 = 20 个选题。
        run("topic-pipeline.py", "--date", datetime.now().strftime("%Y-%m-%d"))
    else:
        print("（跳过抓取与选题生成）")
    # 图片相关的 4 张表（image_jobs/series/assets/usage）由 image-db.py 建，
    # workbench-db.py 不管它们。build 时不先建，新装的环境里就缺这 4 张表，
    # README 的「9 张业务表」对不上（2026-11-08 打包验证时发现）。
    for cmd in [("image-db.py", "init"), ("workbench-db.py", "init"),
                ("workbench-db.py", "export"), ("gen-catalog.py",)]:
        if run(*cmd):
            return 1

    # ══════════════════════════════════════════════════════
    # 代码自身的两道闸门（2026-11-13 加）
    #
    # 为什么放在 check-docs 之前：这两项查的是「代码会不会在运行时挂」，
    # 比文档一致性更根本 —— 文档对不上还能用，代码挂了界面直接白屏。
    #
    # 两个都是 `node --check` 查不出来的：语法合法、运行时崩溃。
    # ══════════════════════════════════════════════════════

    # ① 路由重复注册：DSH 对同一 path 只认第一次，第二条静默丢弃 → 那个方法永远 404
    print("\n=== check_routes ===")
    rc = run("check-routes.py")
    if rc != 0:
        print("\n❌ 有路由重复注册，构建中止。")
        print("   · 原因：同一 path 注册两次，后一条被丢弃，对应方法报 404")
        print("   · 修法：合并成一条 register，methods 加全，handler 里按 method 分流")
        return 1

    # ② 顶层常量写错名：运行时 ReferenceError，整个半边 JS 挂掉（白屏 / 面板消失）
    print("\n=== check_symbols_defined ===")
    rc = run("check-symbols-defined.py")
    if rc != 0:
        print("\n❌ 有未定义常量，构建中止。")
        print("   · 原因：路径拼接里用了不存在的常量名（如 TOOLS_DIR 应为 PLUGIN_ROOT）")
        print("   · 后果：运行时 ReferenceError，node 半边挂 → 界面白屏")
        return 1

    # ③ 生成物语法校验（2026-11-17 加）
    #
    # 为什么要加：当天改绘图工作台时，client.template.js 里多写了一个 ')'，
    # 上面两道闸门全过（路由没重复、常量都有定义），build 也打印「完成，重启后生效」，
    # 但重启后**整个工作台消失** —— 客户端脚本解析失败，组件树一行都没渲染。
    # 手工括号计数查不出，node --check 一秒就指到行。
    # 语法错误是「零容忍」类：不是某个功能坏，是整个面板没了，必须挡在构建期。
    print("\n=== check_syntax（node --check）===")
    node = shutil.which("node")
    if not node:
        print("  ⚠️ 没找到 node，生成物语法未核验，构建中止")
        return 1
    else:
        for f in ("client.js", "index.js"):
            fp = os.path.join(HERE, "..", "lib", f)
            r = subprocess.run([node, "--check", fp], capture_output=True, text=True)
            if r.returncode != 0:
                print(f"\n❌ lib/{f} 有语法错误，构建中止。")
                print((r.stderr or "").strip()[:1600])
                print("   · 后果：客户端解析失败 → 整个工作台白屏/消失")
                print("   · 修法：按上面报的行号找回 client.template.js 里对应的括号")
                return 1
            print(f"  ✅ lib/{f} 语法通过")

    rc = run("check-docs.py")
    if rc != 0 and "--skip-doc-check" not in sys.argv:
        print("\n❌ 文档与代码不一致，构建中止（界面数据其实已刷新，但请先修文档）。")
        print("   · 同步 README 里的表清单 / 路由清单 / 状态机 / 数字 / 命令 / 文件结构")
        print("   · 确认要临时跳过：python tools/build.py --skip-doc-check")
        return 1

    # 写作技能必须真实存在：编出来的名字在界面上看不出问题，但 Agent 会静默失效。
    print("\n=== check_writing_skills ===")
    if check_writing_skills() != 0:
        print("\n❌ 写作技能清单里有不存在的技能，构建中止。")
        return 1

    # 草稿的技能是按建草稿那一刻的路由算的；路由表一改就会与赛道对不上。
    # 还没写的（queued）必须改，否则写作阶段会照旧技能写，与赛道不符。
    rc = run("check-drafts.py")
    if rc != 0:
        print("\n❌ 有 queued 草稿的技能与当前赛道路由不一致，构建中止。")
        print("   · 修法：python tools/check-drafts.py --fix")
        print("   · 原因：skill/skill_class 在建草稿时写死；改了路由表就要顺手同步")
        return 1

    active = []
    for source in sorted(glob.glob(os.path.join(workspace_drafts(), '*', 'draft.md'))):
        directory = os.path.dirname(source)
        row, _ = draft_context(directory)
        if row.get('status') in ('draft', 'polished', 'reviewed', 'formatted', 'illustrated'):
            active.append(directory)
    if not active:
        print('没有创作中的源稿，稿件检查不适用。')
    for name, hard, skip in [
        ('facts', True, '--skip-facts-check'), ('structure', True, '--skip-structure-check'),
        ('quality', False, None), ('topic-align', False, None), ('thesis', False, None),
        ('cover', True, '--skip-cover-check'), ('image-layout', True, '--skip-layout-check'),
    ]:
        if not active or skip and skip in sys.argv:
            continue
        rc = run('check-' + name + '.py', *active)
        if hard and rc not in (0, NOT_APPLICABLE, REVIEW):
            print(f'{name} 硬门禁未满足，构建中止。')
            return 1

    # 状态一致性体检（2026-11-28 加）：**只提示，绝不阻断构建**。
    #
    # 为什么不设成硬门禁：这套检查针对的是「Agent 漏写状态」造成的脏数据，
    # 属于历史遗留 + 运行期问题，跟「这次改的代码对不对」无关。
    # 设成硬门禁会让「改了界面但库里有旧脏数据」变成构建失败，那是拿错尺子量人。
    # 所以只跑一次、把问题打出来，让人知道该 --fix。
    print("\n=== check-state.py ===")
    rc = run('check-state.py')
    if rc == 1:
        print("   ⚠️ 发现状态不一致（不阻断构建）。修法：python tools/check-state.py --fix")
    elif rc not in (0, 1):
        # 2 = 体检自身出错。同样不阻断 —— 一个诊断工具的故障
        # 不该让构建停下来，但要看得到。
        print("   ⚠️ 状态体检未能完成（不阻断构建），可单独运行排查。")

    print("\n完成。重启 DSH 后生效。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
