#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一键安装本插件。全部自动化，用户只需运行一次。

    python install.py            # 自动完成所有步骤
    python install.py --check    # 只检查环境，不改任何东西
    python install.py --no-net   # 不联网（跳过技能补下载）

会自动做的事：
    1. 检查 Python 版本与必需目录
    2. 迁移旧版数据（包名变更后）、初始化数据库（10 张业务表）
    3. 安装依赖技能（包内自带，复制即可）
    4. 生成 client.js（界面代码，需先装完技能才能扫出技能库）
    5. 检查 DSH 插件挂载情况，给出精确的下一步指令
    6. 生成一份安装报告 install-report.md

**默认不需要联网**。技能随包分发，装到 $DSH_HOME/skills/。若包内缺某个技能
（精简包或手工删过），会自动按 skills-manifest.json 从上游补下载；断网也不
影响安装完成，只是对应功能会提示缺技能。素材抓取、配图这些需要凭证的，
仍等用户自己按需触发。
"""
import io
import os
import platform
import shutil
import subprocess
import sys
import unicodedata
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.join(HERE, "tools")
PY = sys.executable
# 只有 Windows 用 mklink /J 建目录联接；macOS / Linux 走 ln -sfn。
IS_WIN = platform.system() == "Windows"


def pkg_name():
    """当前包名，从 package.json 读。

    为什么不在代码里写死：同一个 install.py 要同时服务于两个名字 ——
    仓库安装是 dsh-workbench，npm 发布版是 dsh-moyu-workbench。
    写死任何一个，另一个环境的安装指令和横幅就是错的。
    """
    try:
        import json
        with io.open(os.path.join(HERE, "package.json"), encoding="utf-8") as f:
            return (json.load(f).get("name") or "").strip() or "dsh-workbench"
    except Exception:
        return "dsh-workbench"


def say(msg):
    print("  " + msg)


def step(n, title):
    print()
    print(f"[{n}] {title}")
    print("-" * 56)


def run(script, *args, fatal=True):
    """跑 tools 下的脚本，返回 (ok, output)。"""
    path = os.path.join(TOOLS, script)
    if not os.path.isfile(path):
        return False, f"找不到 {script}"
    try:
        r = subprocess.run([PY, "-X", "utf8", path, *args],
                           capture_output=True, text=True,
                           encoding="utf-8", errors="replace", cwd=HERE)
    except Exception as e:
        return False, f"{type(e).__name__}: {e}"
    out = (r.stdout or "") + (r.stderr or "")
    return r.returncode == 0, out


def _detect_mount():
    """本插件是否已经装进某个 DSH profile，并注册到 bundles。

    返回 (状态, profile 名) 或 None：
      "mounted" —— 在 <profile>/node_modules/<包名> 下，且 bundles 里有它 → 启动即加载
      "linked"  —— 位置对，但 bundles 还没注册 → 只差一行
    """
    here = os.path.abspath(HERE)
    nm = os.path.dirname(here)
    if os.path.basename(nm) != "node_modules":
        return None                      # 不是标准的 profile 安装布局
    profile = os.path.dirname(nm)
    manifest = os.path.join(profile, "package.json")
    if not os.path.isfile(manifest):
        return None
    try:
        import json
        with io.open(manifest, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return None
    pkg = pkg_name()
    bundles = ((data.get("dsh") or {}).get("profile") or {}).get("bundles") or []
    deps = data.get("dependencies") or {}
    if pkg in bundles:
        return ("mounted", os.path.basename(profile))
    if pkg in deps or os.path.basename(here) == pkg:
        return ("linked", os.path.basename(profile))
    return None


def _migrate_old_workspace():
    """包名变更后，把旧安装目录里的用户数据搬过来。

    背景：npm 包名是 dsh-moyu-workbench，早期的仓库安装叫 dsh-workbench。
    tools/ws_path.py 的规则是「安装环境下工作区 = 插件目录自己」，所以包名一换，
    工作区路径也跟着换 —— 老用户升级后看到的是一个空工作台（数据没丢，读不到）。

    这里在初始化数据库之前，扫描同级目录里属于本插件的其他安装，把它的
    workbench/ drafts/ image-studio/ 搬过来。判据是「有 tools/ws_path.py，
    且有非空的 workbench/workbench.db」，所以不会误伤 node_modules 里的别的包。

    只搬用户数据，不搬代码；目标已存在的文件一律不覆盖，可反复执行。
    """
    if os.environ.get("DSH_WORKBENCH_HOME", "").strip():
        return []                      # 用户显式指定了工作区，不擅自搬
    parent = os.path.dirname(HERE)
    if not os.path.isdir(parent):
        return []
    cands = []
    for name in sorted(os.listdir(parent)):
        if name.startswith(".") or name.startswith("_"):
            continue
        path = os.path.join(parent, name)
        if not os.path.isdir(path) or os.path.abspath(path) == os.path.abspath(HERE):
            continue
        if not os.path.isfile(os.path.join(path, "tools", "ws_path.py")):
            continue                   # 不是本插件的另一个安装
        db = os.path.join(path, "workbench", "workbench.db")
        if not (os.path.isfile(db) and os.path.getsize(db) > 0):
            continue                   # 空库不算，免得把新装的覆盖成空
        cands.append((path, os.path.getsize(db)))
    if not cands:
        return []
    cands.sort(key=lambda x: -x[1])    # 有多个就挑库最大的（最可能真在用）
    old, size = cands[0]
    moved = []
    for sub in ("workbench", "drafts", "image-studio"):
        src = os.path.join(old, sub)
        if not os.path.isdir(src):
            continue
        dst = os.path.join(HERE, sub)
        os.makedirs(dst, exist_ok=True)
        n = 0
        for child in os.listdir(src):
            s = os.path.join(src, child)
            d = os.path.join(dst, child)
            if os.path.exists(d):
                continue               # 已存在的不覆盖
            try:
                shutil.move(s, d)
                n += 1
            except Exception as e:      # noqa: BLE001
                say(f"⚠️ {sub}/{child} 迁移失败：{e}")
        if n:
            moved.append((sub, n))
    if moved:
        say(f"旧数据来自 {old}（库 {size // 1024} KB）")
    return moved


def main():
    check_only = "--check" in sys.argv
    no_net = "--no-net" in sys.argv or "--offline" in sys.argv
    report = []

    print()
    print("  ╔══════════════════════════════════════════════════╗")
    _inner = f"   {pkg_name()} · 墨鱼创作工作台  一键安装"
    _pad = 50 - sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in _inner)
    print("  ║" + _inner + " " * max(0, _pad) + "║")
    print("  ╚══════════════════════════════════════════════════╝")
    print(f"  安装目录: {HERE}")
    print(f"  时间:     {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")

    # ── 1. 环境检查 ──
    step(1, "环境检查")
    ok_env = True
    pyv = sys.version_info
    say(f"Python {pyv.major}.{pyv.minor}.{pyv.micro}")
    if pyv < (3, 9):
        say("❌ 需要 Python 3.9 或更高")
        ok_env = False
    else:
        say("✅ Python 版本满足")

    for d in ("lib", "tools"):
        p = os.path.join(HERE, d)
        if os.path.isdir(p):
            say(f"✅ {d}/")
        else:
            say(f"❌ 缺少 {d}/ —— 安装包不完整")
            ok_env = False

    # 检查 ws_path 存在（工作区解析依赖它）
    if os.path.isfile(os.path.join(TOOLS, "ws_path.py")):
        say("✅ 工作区解析模块")
    else:
        say("❌ 缺少 tools/ws_path.py")
        ok_env = False

    if not ok_env:
        say("")
        say("环境检查未通过，安装中止。")
        return 1

    if check_only:
        say("")
        say("（--check 模式，不做任何改动）")
        return 0

    # ── 2. 迁移旧版数据 + 初始化数据库 ──
    step(2, "迁移旧版数据 / 初始化数据库")
    moved = _migrate_old_workspace()
    if moved:
        desc = "、".join(f"{s}/（{n} 项）" for s, n in moved)
        say(f"✅ 已迁移旧版数据：{desc}")
        report.append(f"数据迁移：{desc}")
    else:
        say("没有需要迁移的旧数据")
    ok1, out1 = run("image-db.py", "init")
    ok2, out2 = run("workbench-db.py", "init")
    # 设置项要预置骨架，否则设置页是空白、POST 全被跳过（set-settings 只更新已存在的 key）。
    ok3, out3 = run("init-settings.py")
    if ok1 and ok2:
        # 数一下表
        import sqlite3
        sys.path.insert(0, TOOLS)
        try:
            import ws_path
            ws = ws_path.ensure_workspace(HERE)
            dbp = os.path.join(ws, "workbench", "workbench.db")
            conn = sqlite3.connect(dbp)
            tables = sorted(r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' "
                "AND name NOT LIKE 'sqlite_%'"))
            conn.close()
            say(f"✅ 数据库就绪（{len(tables)} 张表）")
            say(f"   {dbp}")
            report.append(f"数据库：{len(tables)} 张表 → {dbp}")
            if ok3:
                conn2 = sqlite3.connect(dbp)
                nset = conn2.execute("SELECT COUNT(*) FROM settings").fetchone()[0]
                conn2.close()
                say(f"✅ 设置项就绪（{nset} 项）")
                report.append(f"设置项：{nset} 项")
        except Exception as e:
            say(f"⚠️ 数据库已建但统计失败：{e}")
    else:
        say("❌ 数据库初始化失败")
        say(out1[-400:] or out2[-400:])
        return 1

    # ── 3. 安装依赖技能 ──
    step(3, "安装依赖技能")
    # 插件硬引用 9 个技能。不装的话界面能开，但写稿/检查/配图全报错。
    # 统一装到 $DSH_HOME/skills/ —— gen-catalog.py 和 lib/index.js 都优先找这里，
    # 不依赖 PLUGIN/..（那个在安装环境是错的）。
    #
    # 完整包自带 skills/，直接复制即可，不需要联网。
    # 万一包内缺了某个技能（精简包 / 手工删过），再按 skills-manifest.json
    # 从上游补下载——属于兜底，不是主路径。
    # 两种来源都是「已存在就跳过」，绝不覆盖用户改过的技能。
    dsh_home = os.environ.get("DSH_HOME", "").strip() or os.path.join(
        os.path.expanduser("~"), ".dsh")
    skills_dst = os.path.join(dsh_home, "skills")
    os.makedirs(skills_dst, exist_ok=True)
    say(f"目标目录: {skills_dst}")

    copied, skipped = 0, 0
    skills_src = os.path.join(HERE, "skills")
    if os.path.isdir(skills_src):
        names = sorted(d for d in os.listdir(skills_src)
                       if os.path.isdir(os.path.join(skills_src, d)))
        for n in names:
            src = os.path.join(skills_src, n)
            dst = os.path.join(skills_dst, n)
            if os.path.isdir(dst):
                # 已存在就不覆盖——用户可能改过，或版本更新过
                skipped += 1
                continue
            try:
                shutil.copytree(src, dst)
                copied += 1
            except Exception as e:
                say(f"⚠️ {n} 复制失败: {type(e).__name__}")
        say(f"✅ 包内技能 {copied} 个" + (f"，跳过已存在 {skipped} 个" if skipped else ""))
        report.append(f"技能：包内新装 {copied} 个，跳过已存在 {skipped} 个")
    else:
        say("· 包内无 skills/，改从上游下载")

    # 兜底：包内缺的技能从上游补下载。下载器自己处理断网/失败，不会让安装中断。
    if no_net:
        say("· --no-net：跳过上游补下载")
    elif os.path.isfile(os.path.join(TOOLS, "fetch-skills.py")):
        ok_dl, out_dl = run("fetch-skills.py")
        tail = [l for l in out_dl.splitlines() if l.strip()][-4:]
        for l in tail:
            say(l.strip())
        if not ok_dl:
            say("   ⚠️ 有技能没下下来，稍后可重试：")
            say(f"   {PY} {os.path.join(TOOLS, 'fetch-skills.py')}")
    else:
        say("· 无 tools/fetch-skills.py，跳过补下载")

    # 检查必需技能是否齐
    REQUIRED = ["aws-wechat-article-writing", "khazix-writer", "lieflat-less-ai-tone"]
    lack = [r for r in REQUIRED if not os.path.isdir(os.path.join(skills_dst, r))]
    if lack:
        say(f"⚠️ 缺少必需技能: {lack}")
        say("   插件能启动，但写稿/检查会失败")
        report.append(f"技能：⚠️ 缺必需技能 {lack}")

    # ── 4. 生成界面代码 ──
    step(4, "生成界面代码 client.js")
    client = os.path.join(HERE, "lib", "client.js")
    if os.path.isfile(client):
        say(f"✅ 已存在（{os.path.getsize(client)//1024}KB），重新生成")
    # 先导出数据快照（界面靠它显示内容），再生成 client.js
    okexp, outexp = run("workbench-db.py", "export")
    snap = os.path.join(HERE, "lib", "db.snapshot.json")
    if okexp and os.path.isfile(snap):
        say(f"✅ 数据快照（{os.path.getsize(snap)//1024}KB）")
    else:
        say("⚠️ 数据快照生成失败，界面可能显示为空")
        say(outexp[-300:])

    ok3, out3 = run("gen-catalog.py")
    if ok3 and os.path.isfile(client):
        say(f"✅ 生成成功（{os.path.getsize(client)//1024}KB）")
        report.append(f"界面代码：{os.path.getsize(client)//1024}KB")
        if os.path.isfile(snap):
            report.append(f"数据快照：{os.path.getsize(snap)//1024}KB")
    elif os.path.isfile(client):
        # 包里自带占位版 client.js，DSH 靠它才能加载客户端模块。
        # 生成失败不致命：技能库会是空的，但工作台照常能开。
        say("⚠️ 重新生成失败，沿用包内自带的 client.js")
        say("   界面能打开，但技能库可能是空的；可稍后单独重跑：")
        say(f"   {PY} {os.path.join(TOOLS, 'gen-catalog.py')}")
        say(out3[-400:])
        report.append("界面代码：沿用包内自带版本（重新生成失败）")
    else:
        say("❌ 生成失败，且包内没有 client.js")
        say("   DSH 启动时会报 “exports no ./client bundle”，插件加载不了。")
        say(out3[-600:])
        return 1

    # ── 5. 检查 DSH 挂载 ──
    step(5, "检查 DSH 挂载")
    # 插件靠 package.json + cordis.patch.yml 被 DSH 识别
    pj = os.path.join(HERE, "package.json")
    cp = os.path.join(HERE, "cordis.patch.yml")
    mount_ok = True
    if os.path.isfile(pj):
        say("✅ package.json")
    else:
        say("❌ 缺少 package.json")
        mount_ok = False
    if os.path.isfile(cp):
        say("✅ cordis.patch.yml")
    else:
        say("❌ 缺少 cordis.patch.yml")
        mount_ok = False

    mounted = False
    if mount_ok:
        state = _detect_mount()
        if state and state[0] == "mounted":
            mounted = True
            say("")
            say(f"✅ 已挂载到 profile「{state[1]}」，DSH 启动时会加载它。")
            say("   完全退出 DSH 再启动（托盘也退），左侧栏就会出现「墨鱼创作工作台」。")
            report.append(f"挂载：已注册到 profile「{state[1]}」")
        elif state and state[0] == "linked":
            mounted = True
            say("")
            say(f"⚠️ 文件已在 profile「{state[1]}」里，但 bundles 还没注册。")
            say(f'   在它的 package.json 里把 "{pkg_name()}" 追加进 dsh.profile.bundles，')
            say(f"   或者直接跑：dsh plugin --profile {state[1]} add {pkg_name()}")
            report.append(f"挂载：文件就位，bundles 未注册（profile「{state[1]}」）")

    if mount_ok and not mounted:
        say("")
        say("这个插件需要 DSH 加载才生效。最省事的一条命令：")
        say(f"   dsh plugin --profile desktop add {pkg_name()}")
        say("")
        say("也可以手动挂载，三步：")
        say("")
        say("  1) 完全退出 DSH（托盘也退，任务管理器确认无进程）")
        say("     运行中的 DSH 会占用 profile 目录，不停掉下一步会写文件失败")
        say("")
        say("  2) 改 profile 的 package.json（两处）：")
        say(f'     dependencies 加  "{pkg_name()}": "link:' + HERE.replace("\\", "/") + '"')
        say(f'     dsh.profile.bundles 追加 "{pkg_name()}"')
        say("")
        say("  3) 建链接（二选一）：")
        say("     A) 在 profile 目录跑 pnpm install（各平台通用，推荐）")
        say("     B) 免 pnpm（本插件零运行时依赖，手动建软链）：")
        if IS_WIN:
            say("        cmd /c mklink /J \"%USERPROFILE%\\.dsh\\profiles\\desktop\\node_modules\\" + pkg_name() + "\" \"" + HERE + "\"")
        else:
            say("        mkdir -p ~/.dsh/profiles/desktop/node_modules")
            say("        ln -sfn \"" + HERE + "\" ~/.dsh/profiles/desktop/node_modules/" + pkg_name())
        say("")
        say(f"  装完启动 DSH，左侧栏会出现「墨鱼创作工作台」入口。")
        say("")
        if IS_WIN:
            say("  若 pnpm 报 [EPERM] rename ...package.json：不是权限坏了，是文件被占用。")
            say("  先确认 DSH 退干净，或直接用上面的方式 B 绕开 pnpm。")

    # ── 6. 生成报告 ──
    step(6, "生成安装报告")
    rep = os.path.join(HERE, "install-report.md")
    lines = [
        "# 安装报告",
        "",
        f"- 时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 目录：`{HERE}`",
        f"- Python：{pyv.major}.{pyv.minor}.{pyv.micro}",
        f"- 系统：{platform.system()} {platform.release()}",
        "",
        "## 已完成",
        "",
    ] + [f"- {x}" for x in report] + [
        "",
        "## 依赖技能",
        "",
        f"- 安装位置：`{os.path.join(os.environ.get('DSH_HOME', '').strip() or os.path.join(os.path.expanduser('~'), '.dsh'), 'skills')}`",
        "- 50 个技能随包分发，安装时复制到上述目录",
        "- 这些技能**不是本项目原创**，版权归各自作者，按各自许可证使用；",
        "  本项目只是集成引用，未做二次开发",
        "- 若你的 DSH 已有同名技能，安装器会跳过不覆盖",
        "- 上游来源与许可证见 `SKILLS-CREDITS.md`",
        "",
        "包内缺技能时可从上游补下载：",
        "",
        "```bash",
        "python tools/fetch-skills.py --list     # 看清单",
        "python tools/fetch-skills.py            # 下载缺的",
        "python tools/fetch-skills.py --only aihot",
        "```",
        "",
        "## 下一步",
        "",
        "1. **让 DSH 加载插件**（见上面第 5 步的说明）",
        "2. 重启 DSH，侧边栏会出现「技能库」「公众号工作台」「生图工作台」",
        "3. 首次使用前，可选：抓一次热榜素材",
        "",
        "```bash",
        "python tools/gen-materials.py   # 抓 7 平台热榜（需要网络）",
        "python tools/gen-topics.py      # 从素材生成选题",
        "```",
        "",
        "## 可选配置",
        "",
        "需要图片生成？在环境变量或 `aws.env` 里配：",
        "",
        "```",
        "IMAGE_MODEL_API_KEY=你的key",
        "```",
        "",
        "数据默认放在插件目录内。想换位置就设环境变量：",
        "",
        "```",
        "DSH_WORKBENCH_HOME=" + ("D:\\my-workbench" if IS_WIN else "/Users/you/my-workbench"),
        "```",
        "",
    ]
    io.open(rep, "w", encoding="utf-8").write("\n".join(lines))
    say(f"✅ 已写入 {os.path.basename(rep)}")

    # ── 完成 ──
    print()
    print("  ══════════════════════════════════════════════════")
    print("   ✅ 安装完成")
    print("  ══════════════════════════════════════════════════")
    print()
    print("   最后一步：让 DSH 加载这个插件，然后重启 DSH。")
    print("   不确定怎么装？把上面第 5 步那段话发给 AI 就行。")
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
