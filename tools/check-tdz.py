#!/usr/bin/env python3
"""查「先用后声明」——含**函数作用域**，不只是模块级。

为什么重写
----------
原版只扫模块顶层，抓不到组件内部的局部变量。
2026-11-14 的第三次白屏就是这类：

    const pct = (() => { if (x && !done) ... })()   // 用了 done
    const done = !!(...)                             // done 在后面才声明
    → const 的暂时性死区 → ReferenceError → 整个面板消失

`node --check` 只查语法，这类完全合法，查不出来。

判据（保守，宁少报不误报）
------------------------
对每个函数作用域，收集 `const/let` 的声明位置，
再找这些名字在该作用域内**首次出现的位置**。
若首次出现早于声明位置，且不是：
  · 声明语句本身
  · 对象字面量的键（`{ done: 1 }`）
  · 属性访问（`obj.done`）
  · 字符串/注释里的
则报错。

同时排除：
  · 函数参数
  · 外层作用域已声明的同名变量（那是合法闭包）
"""
import io
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def target_files():
    base = os.getcwd() if os.path.isdir(os.path.join(os.getcwd(), "lib")) else ROOT
    return [os.path.join(base, "lib", "client.js")]


def strip_noise(s):
    """把字符串和注释替换成等长空白，避免误报。"""
    out = list(s)
    n = len(s)
    i = 0
    while i < n:
        c = s[i]
        # 行注释
        if c == "/" and i + 1 < n and s[i + 1] == "/":
            j = s.find("\n", i)
            if j < 0:
                j = n
            for k in range(i, j):
                out[k] = " "
            i = j
            continue
        # 块注释
        if c == "/" and i + 1 < n and s[i + 1] == "*":
            j = s.find("*/", i + 2)
            j = n if j < 0 else j + 2
            for k in range(i, j):
                out[k] = " "
            i = j
            continue
        # 字符串
        if c in "'\"`":
            q = c
            j = i + 1
            while j < n:
                if s[j] == "\\":
                    j += 2
                    continue
                if s[j] == q:
                    j += 1
                    break
                j += 1
            for k in range(i, j):
                if out[k] != "\n":
                    out[k] = " "
            i = j
            continue
        i += 1
    return "".join(out)


def find_blocks(clean):
    """找出所有 function / 箭头函数体的 { 起点，返回 [(start, end)]。"""
    blocks = []
    for m in re.finditer(r"function\s+\w+\s*\([^)]*\)\s*\{", clean):
        blocks.append(m.end() - 1)
    for m in re.finditer(r"\(\s*\)\s*=>\s*\{", clean):
        blocks.append(m.end() - 1)
    for m in re.finditer(r"\w+\s*=>\s*\{", clean):
        blocks.append(m.end() - 1)

    spans = []
    for b in blocks:
        depth = 0
        for k in range(b, len(clean)):
            if clean[k] == "{":
                depth += 1
            elif clean[k] == "}":
                depth -= 1
                if depth == 0:
                    spans.append((b, k))
                    break
    return spans


def collect_params(clean, start):
    """从函数体的 { 往前找参数列表。支持三种写法：
         function foo(a, b) {
         (a, b) => {
         a => {
    """
    params = set()
    head = clean[max(0, start - 400):start]

    # function foo(a, b)
    m = re.search(r"function\s*[\w$]*\s*\(([^()]*)\)\s*$", head)
    if m:
        for part in m.group(1).split(","):
            n = part.strip().split("=")[0].strip()
            if re.match(r"^[A-Za-z_$][\w$]*$", n):
                params.add(n)
        return params

    # (a, b) =>   或   a =>
    m = re.search(r"\(([^()]*)\)\s*=>\s*$", head)
    if m:
        for part in m.group(1).split(","):
            n = part.strip().split("=")[0].strip()
            if re.match(r"^[A-Za-z_$][\w$]*$", n):
                params.add(n)
        return params

    m = re.search(r"([A-Za-z_$][\w$]*)\s*=>\s*$", head)
    if m:
        params.add(m.group(1))
    return params


def check_block(clean, start, end, name, report):
    body = clean[start:end]

    # 收集声明
    decls = {}
    for m in re.finditer(r"\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=", body):
        if m.group(1) not in decls:
            decls[m.group(1)] = m.start()

    if not decls:
        return

    params = collect_params(clean, start)

    for var, dpos in decls.items():
        if var in params:
            continue
        # 单字母 / 两字母变量误报率太高（几乎都是箭头参数或临时变量），跳过。
        # 真正的白屏 bug 用的都是有意义的名字（done / pct / stageText）。
        if len(var) <= 2:
            continue
        for m in re.finditer(r"(?<![.\w$])" + re.escape(var) + r"(?![\w$])", body):
            upos = m.start()
            if upos >= dpos:
                break
            # 排除对象键 `done:` / `done =`（解构）
            tail = body[upos + len(var):upos + len(var) + 3]
            if re.match(r"\s*:", tail):
                continue
            # 排除声明语句本身（`const done =` 里 const 在 dpos 之前出现 var 名）
            head2 = body[max(0, upos - 12):upos]
            if re.search(r"(?:const|let|var)\s+$", head2):
                continue
            line = clean.count("\n", 0, start + upos) + 1
            ctx = body[max(0, upos - 40):upos + 40].replace("\n", " ")
            report.append((name, line, var, ctx))
            break


def main():
    total = 0
    for path in target_files():
        if not os.path.isfile(path):
            continue
        raw = io.open(path, encoding="utf-8", errors="ignore").read()
        clean = strip_noise(raw)
        report = []

        # 模块级：从 0 到末尾算一个大块
        check_block(clean, 0, len(clean), "module", report)
        # 每个函数体
        for idx, (bs, be) in enumerate(find_blocks(clean)):
            check_block(clean, bs, be, f"fn#{idx}", report)

        name = os.path.basename(path)
        if not report:
            print(f"  ✅ {name}：无「先用后声明」")
            continue

        # 去重（同一行同一变量只报一次）
        seen = set()
        uniq = []
        for item in report:
            key = (item[1], item[2])
            if key in seen:
                continue
            seen.add(key)
            uniq.append(item)

        total += len(uniq)
        print(f"  ❌ {name}：{len(uniq)} 处「先用后声明」")
        for _, line, var, ctx in uniq[:25]:
            print(f"     行 {line}  {var}")
            print(f"       …{ctx.strip()[:80]}…")

    if total:
        print("\n  为什么是错：const/let 有暂时性死区，声明前访问直接抛 ReferenceError。")
        print("  组件里出现这种错，整个面板会消失（白屏），而 node --check 查不出来。")
        print("\n  修法：把被引用的声明挪到使用之前。")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
