#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把图片压成预览用的小图（JPEG），输出 {原路径: dataURL} 的 JSON。

    echo '["C:/a.png","C:/b.png"]' | python shrink-image.py [--width 828] [--quality 82]
    python shrink-image.py --width 828 < paths.json

为什么需要
----------
排版预览要把图片内联进 HTML（iframe srcDoc 解析不了相对路径）。
但原图动辄 2MB，转 base64 再膨胀 4/3 —— 三张图就是 9MB 的 JSON，
浏览器这边光解析就卡住，面板像死了一样。

手机端公众号正文宽度 414px，按 2 倍屏取 828px 已经绰绰有余。
1536px 的图压到 828px JPEG，通常从 2MB 降到 100KB 上下。

**只用于预览**：真正发布用的还是原图，这里绝不改写磁盘上的文件。

为什么是批量的
--------------
2026-12-09 踩过：最初做成「一次调一张」，由 Node 逐张派生进程。
DSH 沙箱直接 `spawn EPERM`（不允许捕获 stdio 的外部派生）。
改成一次调用处理全部图片：路径走 stdin，结果一次输出。
既绕开沙箱限制，也快得多。
"""
import argparse
import base64
import io
import json
import os
import sys


def shrink_one(path, width, quality):
    """压一张，返回 dataURL 字符串；失败抛异常由调用方兜。"""
    from PIL import Image

    im = Image.open(path)
    im.load()

    # 等比缩到目标宽度；本来就窄的不放大
    if im.width > width:
        h = max(1, round(im.height * width / im.width))
        im = im.resize((width, h), Image.LANCZOS)

    # 带透明通道的先铺白底，否则转 JPEG 会变全黑
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        bg = Image.new("RGB", im.size, (255, 255, 255))
        bg.paste(im, mask=im.split()[-1])
        im = bg
    elif im.mode != "RGB":
        im = im.convert("RGB")

    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=quality, optimize=True, progressive=True)
    data = buf.getvalue()

    # 原图本来就是小 JPEG 的，直接用原图更清楚
    try:
        if os.path.getsize(path) <= len(data) and path.lower().endswith((".jpg", ".jpeg")):
            data = open(path, "rb").read()
    except Exception:
        pass

    return "data:image/jpeg;base64," + base64.b64encode(data).decode("ascii")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--width", type=int, default=828)
    ap.add_argument("--quality", type=int, default=82)
    ap.add_argument("paths", nargs="*", help="图片路径（也可从 stdin 读 JSON 数组）")
    args = ap.parse_args()

    paths = list(args.paths)
    if not paths:
        raw = sys.stdin.read().strip()
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, list):
                    paths = [str(x) for x in parsed]
            except Exception:
                # 也接受一行一个路径
                paths = [ln.strip() for ln in raw.splitlines() if ln.strip()]

    try:
        from PIL import Image  # noqa: F401
    except ImportError:
        # 没装 Pillow：输出空对象，调用方会退回用原图
        sys.stdout.write("{}")
        return 0

    out = {}
    for p in paths:
        try:
            out[p] = shrink_one(p, args.width, args.quality)
        except Exception:
            # 单张失败不影响其它；调用方对缺失的退回原图
            continue

    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
