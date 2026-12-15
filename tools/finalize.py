#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""定稿流水线（幂等，一条命令做完，不允许中间手工步骤）。

    python tools/finalize.py <draft_dir> [--publish] [--delete-draft <media_id>]

做的六件事，顺序固定：
    1. 直引号 → 中文双引号（draft.md）
    2. strip-citations → draft-stripped.md
    3. **把占位符换成 imgs/ 里的实际图片路径** → article.md（封面行移除，不进正文）
    4. format.py 排版 → article.html
    5. check-symbols.py 校验（含 article.html）—— 不通过就停下
    6. 可选：发布到微信草稿箱

为什么要有这个脚本：2026-10-06 手工分步时出过一次事故——
修引号时把 `article.md` 用 `draft.md` 的内容覆盖了，于是占位符回到了定稿里，
排版产物变成 4 张裂图，并发布进了草稿箱。
**根因是 `article.md` 是派生文件（草稿 + 图片路径），却被当成草稿的副本处理。**
把链路固化成脚本，就不存在"漏做某一步"或"用错源文件"。
"""

import io
import tempfile
from contextlib import ExitStack
from pathlib import Path
from ws_path import resolve_workspace
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
ROOT = resolve_workspace(PLUGIN)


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
PY = sys.executable
FMT = os.path.join(SK, "aws-wechat-article-formatting", "scripts", "format.py")
STRIP = os.path.join(SK, "aws-wechat-article-writing", "scripts", "write.py")
PUB = os.path.join(SK, "aws-wechat-article-publish", "scripts", "publish.py")
SYMCHK = os.path.join(HERE, "check-symbols.py")
DB = os.path.join(HERE, "workbench-db.py")

QUOTE_L, QUOTE_R = "\u201c", "\u201d"


def rd(p):
    return io.open(p, encoding="utf-8").read()


def wr(p, t):
    io.open(p, "w", encoding="utf-8", newline="\n").write(t)


def fix_quotes(text):
    out, n = [], 0
    for ch in text:
        if ch == '"':
            out.append(QUOTE_L if n % 2 == 0 else QUOTE_R)
            n += 1
        else:
            out.append(ch)
    return "".join(out), n


def current_wechat_account():
    """取当前发布账号的展示名，取不到返回空串。

    2026-12-01 修：这里原来**硬编码 '测试号'**，于是无论发到哪个号，
    publishes.account 都记成「测试号」。用户把槽 1 命名为「墨鱼图解」，
    首页待办按当前账号名反查 publishes 就对不上，界面上像是账号被改成了测试号
    （其实数据没错，是这条记录写错了名字）。
    更麻烦的是它污染历史：每上传一次草稿箱就多一条假的「测试号」记录。

    取值顺序与 publish.py 的 _current_account_name 保持一致：
      ① 设置里的 wechatPublishSlot
      ② .aws-article/config.yaml 的 wechat_publish_slot（**publish.py 真正读的那份**）
      ③ 只有一个账号时用槽 1
      ④ 都没有就不猜，返回空串（调用方据此跳过 account 字段，而不是瞎填）
    """
    import base64
    import json
    try:
        r = subprocess.run(
            [PY, '-X', 'utf8', DB, 'api', '--payload',
             base64.b64encode(json.dumps({"op": "get-settings"}).encode()).decode()],
            capture_output=True, text=True, encoding='utf-8', check=True)
        items = (json.loads(r.stdout or '{}') or {}).get('settings') or []
    except Exception:
        return ""
    # get-settings 返回的是**数组** [{"key":..., "value":...}]，不是字典。
    # 直接 dict.get('wechat1Name') 会拿到 None —— 这里先摊平成字典。
    vals = {}
    for it in items:
        if isinstance(it, dict) and it.get('key'):
            vals[it['key']] = it.get('value')
    try:
        n = int(str(vals.get('wechatAccounts') or '0').strip() or 0)
    except ValueError:
        n = 0
    slot_i = 0
    slot = str(vals.get('wechatPublishSlot') or '').strip()
    if slot:
        try:
            slot_i = int(slot)
        except ValueError:
            slot_i = 0
    # 设置里没指定槽位时，读 publish.py 真正用的 config.yaml。
    # 不读这份就会「2 个账号 + 设置为空 → 返回空名字」，
    # 而实际发布是照 config.yaml 的 wechat_publish_slot 发到槽 1 的，两边对不上。
    if not slot_i:
        try:
            import yaml
            cfg_path = os.path.join(ROOT, '.aws-article', 'config.yaml')
            if os.path.exists(cfg_path):
                cfg = yaml.safe_load(io.open(cfg_path, encoding='utf-8')) or {}
                v = cfg.get('wechat_publish_slot')
                if v is not None and str(v).strip() != '':
                    slot_i = int(v)
                elif str(cfg.get('wechat_accounts') or '').strip() == '1':
                    slot_i = 1
        except Exception:
            slot_i = 0
    if not slot_i and n == 1:
        slot_i = 1
    if slot_i and 1 <= slot_i <= max(n, slot_i):
        return str(vals.get('wechat%dName' % slot_i) or '').strip()
    return ""


def main():
    with ExitStack() as cleanup:
        return finalize(cleanup)


def finalize(cleanup):
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        print(__doc__)
        return 2
    d = os.path.abspath(args[0])
    do_publish = "--publish" in sys.argv
    allow_ph = "--allow-placeholder" in sys.argv   # 配图之前先排版预览时用
    draft_md = os.path.join(d, "draft.md")
    if not os.path.exists(draft_md):
        print(f"  ❌ 找不到 {draft_md}")
        return 2

    # 0. 按写作技能跑 L1 硬性检查（**不同技能的硬性规则互斥，必须按 skill 选尺子**）
    #    A 类（aws）：导语 80-128 字、加粗密度、金句行
    #    B 类（khazix）：禁冒号/破折号、禁小标题、禁大量加粗、口语词密度
    #    拿 A 类的配额去卡 B 类的稿子必然失败，那不是稿子的问题。
    if "--skip-skill-check" not in sys.argv:
        r = subprocess.run([PY, "-X", "utf8", os.path.join(HERE, "check-draft.py"), d],
                           capture_output=True, text=True, encoding="utf-8")
        tail = [l for l in ((r.stdout or "") + (r.stderr or "")).splitlines() if l.strip()]
        for line in tail[-2:]:
            print("  " + line.strip())
        if r.returncode not in (0, 3, 5):
            print("\n  ❌ 写作技能的 L1 硬性规则未通过，停下（定稿前必须过）。")
            print("     · 确认要跳过：加 --skip-skill-check")
            return 1
        print({0: "技能硬项通过", 3: "技能检查不适用", 5: "技能检查有复看项"}[r.returncode])

    # 暂存文件与稿件同目录，排版器仍能找到 imgs、closing.md 和稿件配置。
    def staging(suffix):
        with tempfile.NamedTemporaryFile(dir=d, suffix=suffix, delete=False) as tmp:
            path = Path(tmp.name)
        cleanup.callback(path.unlink, missing_ok=True)
        return path

    source = rd(draft_md)
    fixed, nq = fix_quotes(source)
    source_tmp = staging('.md')
    wr(source_tmp, fixed)
    stripped_tmp = staging('.md')
    article_tmp = staging('.md')
    html_tmp = staging('.html')
    r = subprocess.run([PY, '-X', 'utf8', STRIP, 'strip-citations', source_tmp,
                        '-o', stripped_tmp], capture_output=True, text=True, encoding='utf-8')
    if r.returncode or not (stripped := rd(stripped_tmp)).strip():
        print('剥离引用失败或输出为空：', r.stderr or r.stdout)
        return 1

    # 3. 占位符 → 实际图片路径（**这一步以前是手动的，也是最容易漏的**）
    marks = list(re.finditer(r"!\[([^\]]+)\]\(placeholder\)", stripped))
    img_dir = os.path.join(d, "imgs")
    # 后缀不能只认 .png：上游同一批任务会混着返回 PNG / WEBP（2026-11-17 实测 #417 就是
    # WEBP）。只认 .png 会让「图明明生成了、却报图片数 0 与图位数不一致」，
    # 而报错点完全看不出是格式问题。
    photos = (sorted(f for f in os.listdir(img_dir)
                     if os.path.splitext(f)[1].lower() in (".png", ".webp", ".jpg", ".jpeg")
                     and f.startswith("img-"))
              if os.path.isdir(img_dir) else [])
    body = [m for m in marks if not m.group(1).startswith("封面")]
    n_inserted = 0

    if len(photos) != len(body) and not allow_ph:
        print(f"  ❌ 图片数({len(photos)}) 与正文图位数({len(body)}) 不一致，停下。")
        print("     配图还没生成、只想先排版预览：加 --allow-placeholder")
        return 1

    if len(photos) != len(body):
        # 预览模式：保留占位符，不插图
        wr(article_tmp, stripped)
        print(f"  2) 剥离引用标注 → 3) 跳过插图（--allow-placeholder："
              f"图位 {len(body)} / 已有图 {len(photos)}，产物里仍是裂图预览）")
    else:
        out, last, i = [], 0, 0
        for m in marks:
            out.append(stripped[last:m.start()])
            if m.group(1).startswith("封面"):
                out.append("")                  # 封面不进正文
            else:
                out.append(f"![{m.group(1)}](imgs/{photos[i]})")
                i += 1
            last = m.end()
        out.append(stripped[last:])
        article = re.sub(r"\n{3,}", "\n\n", "".join(out))
        wr(article_tmp, article)
        n_inserted = i
        print(f"  2) 剥离引用标注 → 3) 插入 {i} 张正文图（封面不进正文）")

    # 4. 排版
    r = subprocess.run([PY, "-X", "utf8", FMT, article_tmp,
                        "--theme", "资讯", "--scheme", "藏青",
                        "-o", html_tmp],
                       capture_output=True, text=True, encoding="utf-8")
    if r.returncode or not (html := rd(html_tmp)).strip():
        print("排版失败或 HTML 为空：", r.stderr or r.stdout)
        return 1
    imgs = re.findall(r'<img[^>]*src="([^"]+)"', html)
    bad = [s for s in imgs if "placeholder" in s]
    print(f"  4) 排版 → <img> {len(imgs)} 个"
          + (f"，其中 placeholder {len(bad)} 个（预览，未配图）" if bad else " ✅"))
    if allow_ph and not photos:
        pass                                    # 预览模式允许裂图
    elif bad or len(imgs) != len(photos):
        print("  ❌ 排版产物里的图片不对，停下（不发布）")
        return 1
    if bad and do_publish:
        print("  ❌ 产物里还有 placeholder，禁止发布")
        return 1

    # 4b. 清掉负边距 —— 微信编辑器认不了这种写法，会报「存在溢出问题」
    #     （详见文件头注释里 2026-11-15 那条）
    if html:
        fixed, nneg = re.subn(r"margin:\s*0\s+-\d+px", "margin:0 0", html)
        if nneg:
            html = fixed
            wr(html_tmp, html)
            print(f"  4b) 清掉 {nneg} 处负边距（微信会判为溢出）")

    # 5. 符号校验
    r = subprocess.run([PY, "-X", "utf8", SYMCHK, d, "--files", source_tmp, stripped_tmp, article_tmp, html_tmp], capture_output=True,
                       text=True, encoding="utf-8")
    print(f"  5) 符号校验 → {'通过 ✅' if r.returncode == 0 else '不通过 ❌'}")
    if r.returncode != 0:
        for line in (r.stdout or "").splitlines():
            if "❌" in line:
                print("       " + line.strip())
        return 1

    if do_publish and 'placeholder' in html:
        print('产物仍有占位符，停止发布')
        return 1
    if rd(draft_md) != source:
        print('定稿期间源稿已变化，请重新定稿')
        return 1
    if nq:
        source_tmp.replace(draft_md)
    for tmp, name in ((stripped_tmp, 'draft-stripped.md'), (article_tmp, 'article.md'),
                      (html_tmp, 'article.html')):
        tmp.replace(os.path.join(d, name))

    # 6. 发布
    if do_publish:
        # 发布前的最后一道闸门：产物里不许还有 placeholder。
        # 为什么必须有：`--allow-placeholder`（排版预览用）会故意留下 <img src="placeholder">，
        # 而 publish.py 本身**不检查**这一点，直接上传——这条链路就是 2026-10-06
        # 那次「4 张裂图进草稿箱」事故的复现路径。
        html = os.path.join(d, "article.html")
        if os.path.exists(html):
            n_ph = rd(html).count("placeholder")
            if n_ph:
                print(f"  ❌ article.html 里还有 {n_ph} 处 placeholder，拒绝发布。")
                print("     原因：--allow-placeholder 只用于排版预览，产物是裂图。")
                print("     修法：先配图（生成 imgs/），再不带 --allow-placeholder 重跑 finalize.py，")
                print("           确认 <img> 全部指向实际图片后再发布。")
                return 1
        r = subprocess.run([PY, "-X", "utf8", PUB, "full",
                            os.path.relpath(d, ROOT)],
                           capture_output=True, text=True, encoding="utf-8", cwd=ROOT)
        wr(os.path.join(d, "publish.log"), (r.stdout or "") + (r.stderr or ""))
        m = re.search(r"草稿创建成功: media_id=(\S+)", r.stdout or "")
        print(f"  6) 发布 → {'media_id ' + m.group(1)[:26] + '…' if m and not r.returncode else '失败 ❌'}")
        if r.returncode or not m:
            return 1
        # 记一条 publishes（method=draft 表示只进草稿箱）并回写状态
        import base64
        import json
        try:
            drafts = json.loads(subprocess.run(
                [PY, "-X", "utf8", DB, "api", "--payload",
                 base64.b64encode(json.dumps({"op": "list-drafts"}).encode()).decode()],
                capture_output=True, text=True, encoding="utf-8", check=True).stdout)["drafts"]
            target = next((row for row in drafts if row.get('path') and
                           (Path(ROOT) / row['path']).resolve() == Path(d).resolve()), None)
            if not target:
                raise ValueError('未找到对应的草稿记录')
            tid = target['id']
            # 账号名从设置里读，不再硬编码「测试号」。
            # 取不到就不传 --account（add-publish 允许空），宁可不记也不记错。
            acct = current_wechat_account()
            pub_args = [PY, '-X', 'utf8', DB, 'add-publish', '--draft-id', str(tid),
                        '--method', 'draft', '--status', 'uploaded',
                        f'--media-id={m.group(1)}', '--note', 'finalize.py 自动记录草稿箱上传']
            if acct:
                pub_args[-1:-1] = ['--account', acct]
            subprocess.run(pub_args,
                           capture_output=True, text=True, encoding='utf-8', check=True)
            payload = {'op': 'set-draft', 'id': tid, 'status': 'draftbox', 'imagesCount': len(photos)}
            updated = subprocess.run([PY, '-X', 'utf8', DB, 'api', '--payload',
                                      base64.b64encode(json.dumps(payload).encode()).decode()],
                                     capture_output=True, text=True, encoding='utf-8', check=True)
            response = json.loads(updated.stdout)
            if not response.get('ok') or (response.get('draft') or {}).get('status') != 'draftbox':
                raise ValueError(response.get('error') or '草稿状态未更新')
            print(f'     已记录 publishes 并回写 draft #{tid} → draftbox')
        except Exception as e:
            print(f"     微信已创建草稿，数据库回写失败：{e}。请用 publish.log 对账，避免重复上传。")
            return 1

    print("\n  完成。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
