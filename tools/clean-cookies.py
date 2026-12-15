# -*- coding: utf-8 -*-
"""DSH cookie 清理器：解决 dsh-auth-* cookie 无限堆积导致 Web 认证失败。

问题（2026-11-16 实测确认）：
  DSH 每次启动/会话重建都会 set 一个新的 dsh-auth-<32位随机串> cookie，
  旧的不清除，于是越堆越多：
    71 个 × 约 235 字节 ≈ 16.7KB
  超过 HTTP 服务器 16KB 请求头上限 → 返回非 2xx → Web authentication failed → 页面卡死。

策略：
  只保留最新的 N 个（默认 3，留点余量给并发的多窗口），删掉其余。
  只动 dsh-auth-* ，不碰其它 cookie，所以**不需要重新登录**。

用法：
  python tools/clean-cookies.py            # 执行清理
  python tools/clean-cookies.py --dry-run  # 只看会删多少，不写
  python tools/clean-cookies.py --keep 5   # 保留最新 5 个

要求：DSH 必须完全退出（Electron 独占持有 Cookies 文件，连只读都打不开）。
"""
import glob
import io
import os
import shutil
import sqlite3
import sys
import time

KEEP_DEFAULT = 3
# 16KB 是多数 HTTP 服务器的请求头上限，留出余量
HEADER_LIMIT = 16384
SAFE_LIMIT = 12000   # 超过这个值就该清理了


def find_cookie_files():
    """找所有可能的 DSH Cookies 数据库。"""
    roaming = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    cands = [
        os.path.join(roaming, "@deepseek-ai", "dsh-desktop", "Network", "Cookies"),
        os.path.join(roaming, "dsh-desktop", "Network", "Cookies"),
        os.path.join(os.path.expanduser("~"), ".dsh", "Network", "Cookies"),
    ]
    out = []
    for p in cands:
        if os.path.isfile(p):
            out.append(p)
    # 兜底：再扫一遍 Roaming 下的 dsh 相关
    for pat in (os.path.join(roaming, "*dsh*", "Network", "Cookies"),
                os.path.join(roaming, "@deepseek-ai", "*", "Network", "Cookies")):
        for p in glob.glob(pat):
            if p not in out:
                out.append(p)
    return out


def dsh_running():
    """DSH 是否还在跑（用进程名粗判）。"""
    try:
        import subprocess
        r = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Measure-Object).Count"],
            capture_output=True, text=True, timeout=15)
        n = int((r.stdout or "0").strip() or 0)
        return n > 0, n
    except Exception:
        return False, 0


def stat_cookies(path):
    """返回 (总数, dsh-auth 数, 估算 HTTP 头字节数)。"""
    try:
        c = sqlite3.connect(path, timeout=5)
        rows = c.execute(
            "SELECT name, value FROM cookies WHERE name LIKE 'dsh-auth-%'").fetchall()
        total = c.execute("SELECT COUNT(*) FROM cookies").fetchone()[0]
        c.close()
        size = sum(len((n or "")) + len((v or "")) + 10 for n, v in rows)
        return total, len(rows), size
    except Exception as e:
        # 打不开通常是文件被锁 —— 这本身是有用信息
        raise RuntimeError("打不开数据库（DSH 可能还在运行）：%s" % str(e)[:80])


def clean_one(path, keep, dry):
    total, nauth, size = stat_cookies(path)
    print("  文件: %s" % path)
    print("    总 cookie %d 个，其中 dsh-auth-* %d 个" % (total, nauth))
    print("    HTTP 头估算 %d 字节（安全线 %d，上限 %d）" % (size, SAFE_LIMIT, HEADER_LIMIT))

    if nauth <= keep:
        print("    → 无需清理（%d <= 保留数 %d）" % (nauth, keep))
        return 0

    want = "保留最新 %d 个" % keep
    if dry:
        print("    → [dry-run] 将删除 %d 个（%s）" % (nauth - keep, want))
        return nauth - keep

    # 备份
    stamp = time.strftime("%Y%m%d-%H%M%S")
    bak = path + ".bak-" + stamp
    try:
        shutil.copy2(path, bak)
        print("    ✓ 已备份 → %s" % os.path.basename(bak))
    except Exception as e:
        print("    ⚠ 备份失败（继续执行）：%s" % str(e)[:80])

    c = sqlite3.connect(path, timeout=10)
    try:
        # 按创建时间倒序，保留前 keep 个
        rows = c.execute(
            "SELECT rowid FROM cookies WHERE name LIKE 'dsh-auth-%' "
            "ORDER BY creation_utc DESC").fetchall()
        drop = [r[0] for r in rows[keep:]]
        if drop:
            c.executemany("DELETE FROM cookies WHERE rowid=?", [(i,) for i in drop])
            c.commit()
        print("    ✓ 删除 %d 个，%s" % (len(drop), want))
    finally:
        c.close()

    total2, nauth2, size2 = stat_cookies(path)
    print("    清理后：总 %d 个，dsh-auth %d 个，HTTP 头估算 %d 字节"
          % (total2, nauth2, size2))
    if size2 < SAFE_LIMIT:
        print("    ✓ 已降到安全线以内")
    else:
        print("    ⚠ 仍超过安全线，建议用 --keep 1 再清一次")
    return len(drop)


def main():
    dry = "--dry-run" in sys.argv
    keep = KEEP_DEFAULT
    for i, a in enumerate(sys.argv):
        if a == "--keep" and i + 1 < len(sys.argv):
            try:
                keep = max(1, int(sys.argv[i + 1]))
            except Exception:
                pass

    print("=== DSH cookie 清理 ===")
    running, n = dsh_running()
    if running:
        print("  ✗ DSH 正在运行（%d 个进程），Cookies 文件被独占锁定。" % n)
        print("    请完全退出 DSH（关窗口 + 托盘退出）后再跑本脚本。")
        return 2
    print("  ✓ 没有 DSH 进程，可以清理")

    files = find_cookie_files()
    if not files:
        print("  没找到 Cookies 数据库")
        return 1

    print()
    removed = 0
    failed = 0
    for f in files:
        try:
            removed += clean_one(f, keep, dry)
        except Exception as e:
            print("  文件: %s" % f)
            print("    ✗ %s" % e)
            failed += 1
        print()

    if dry:
        print("dry-run 结束，共将删除 %d 个" % removed)
    else:
        print("清理完成，共删除 %d 个" % removed)
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
