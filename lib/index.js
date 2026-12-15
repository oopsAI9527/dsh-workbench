// dsh-workbench · node 半（cordis 插件）
//
// 职责：把界面（client 半）的读写，接到 SQLite 数据层上。
//
// 为什么用 connection.fetch.register 而不是 webServer.register：
//   · webServer 是底层 HTTP 路由，**不做鉴权**（源码里 token 零命中）
//   · connection.fetch 是官方「可被客户端 fetch」的通道，自带 403(Host/Origin 围栏) / 401(浏览器鉴权)
//   · ctx.remote.<service> 那套 RPC 底层就是它
//   形状（源码出处 @deepseek-ai/dsh-client-connection/lib/index.js 的 registerFetchRoute）：
//     { path, methods: [...], requestBody: 'buffered', fetch: (request) => Promise<Response> }
//   它是 **Web Fetch 签名**，不是 node 的 (req, res)。
//
// 关于 Config：cordis 的 resolveConfig 是
//     if (!runtime.Config) return config
//     runtime.Config["~standard"].validate(config)
// 所以要么不导出 Config，要么导出 Standard Schema（schemastery）。本插件没有配置项，不导出。
//
// SQLite 访问走 tools/workbench-db.py 的 `api` 子命令（JSON 进 / JSON 出），
// 这样不必给 Electron 编译原生模块（better-sqlite3 会有 ABI 问题）。
// 将来要提速可以换成 node:sqlite（Node 22.5+ 内置）。

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const name = 'dsh-moyu-workbench'

/** 需要宿主的 connection 服务（提供带鉴权的 fetch 路由注册）。 */
export const inject = ['connection']

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(HERE, '..')
/**
 * 工作区根目录。**规则与 tools/ws_path.py 逐条对齐**，两边必须同时改。
 *
 * 为什么不能直接 join(HERE,'..','..')：那假设插件永远在 <workspace>/dsh-workbench/
 * 下（开发环境才成立）。用户把插件装到别处时，工作区会被算成插件的父目录，
 * 于是读稿、存稿、图片输出全落到包外面，全部失败。
 *
 * 解析顺序（与 ws_path.resolve_workspace 一致）：
 *   1. 环境变量 DSH_WORKBENCH_HOME —— 显式指定，最高优先级
 *   2. PLUGIN_ROOT/.. 下有 drafts/ 或 workbench/ —— 开发环境，沿用原行为
 *   3. 都不满足 —— 安装环境，用 PLUGIN_ROOT 自己（数据落在插件目录内）
 */
function resolveWorkspace() {
  const env = (process.env.DSH_WORKBENCH_HOME || '').trim()
  if (env) return resolve(env)

  const parent = resolve(PLUGIN_ROOT, '..')
  for (const marker of ['drafts', 'workbench']) {
    try {
      if (statSync(join(parent, marker)).isDirectory()) return parent
    } catch { /* 不存在就试下一个 */ }
  }
  return PLUGIN_ROOT
}

const WORKSPACE = resolveWorkspace()
const DB_SCRIPT = join(PLUGIN_ROOT, 'tools', 'workbench-db.py')
const MATERIALS_SCRIPT = join(PLUGIN_ROOT, 'tools', 'gen-materials.py')
const SNAPSHOT_PATH = join(PLUGIN_ROOT, 'lib', 'materials.snapshot.json')

// ── 对标账号采集 ──
// 按账号名去 redfox 搜候选，给界面选一个再入库。
// 单独一个脚本、不并进 workbench-db.py：数据库脚本是纯 SQLite 层，
// 不该在每次界面读写的路径上多挂一个外网超时点。
const BENCH_COLLECT_SCRIPT = join(PLUGIN_ROOT, 'tools', 'bench-collect.py')

// ── 首页数据（2026-11-26）──
// 一次请求汇总：今日状态、运营账号、带统计的推荐选题、今日成稿、近 7 天趋势。
// 推荐规则跑在 tools/home-data.py（它借 pick-daily.py 的同一套规则），
// 不在前端算：前端算出来的排序一旦和每天 07:15 自动创作挑的对不上，
// 用户就会觉得首页在乱推。
const HOME_DATA_SCRIPT = join(PLUGIN_ROOT, 'tools', 'home-data.py')

// ── 公众号爆文库 ──
// 单独脚本、单独快照，**不并进 materials**：爆文带正文（实测最长 9534 字），
// 塞进 materials.snapshot.json 会被 gen-catalog.py 烘焙进 client.js，把前端产物撑到几 MB。
// 热榜和爆文的字段、刷新频率、数据量都不一样，分开存、分开取。
const GZH_SCRIPT = join(PLUGIN_ROOT, 'tools', 'collect-gzh.py')
const GZH_SNAPSHOT_PATH = join(PLUGIN_ROOT, 'lib', 'gzh-hot.snapshot.json')

// ── 小红书爆文库 ──
// 同上：25 分类 × 50 条 ≈ 1200 行/天，也必须走独立快照，不能烘进 client.js。
const XHS_SCRIPT = join(PLUGIN_ROOT, 'tools', 'collect-xhs.py')
const XHS_SNAPSHOT_PATH = join(PLUGIN_ROOT, 'lib', 'xhs-hot.snapshot.json')

// ── 资讯雷达（RSS 订阅）──
// 与「每日热榜」**分开放**（2026-11-24 定）：
//   热榜 = 7 平台榜单，有排名、只有标题、天天变；
//   RSS  = 订阅流，带正文摘要、可能含旧文、按信源组织。
// 两者数据形态和用法不同，混在一起会让热榜列表失真，
// 也做不了「按信源筛选 / 只看有摘要的」这类 RSS 专属操作。
// 快照独立存（lib/rss.snapshot.json），同样不进 client.js —— 带摘要，体积会涨。
const RSS_SCRIPT = join(PLUGIN_ROOT, 'tools', 'gen-rss.py')
const RSS_SNAPSHOT_PATH = join(PLUGIN_ROOT, 'lib', 'rss.snapshot.json')

// ── 执行台账 ──
// 定时任务/Agent 每次执行留一行痕迹，首页据此显示「今天跑没跑」。
// 只读这条路由；写入由 run-log.py 在定时任务里直接做（不经过 HTTP）。
const RUN_LOG_SCRIPT = join(PLUGIN_ROOT, 'tools', 'run-log.py')

// ── 生图工作台 ──
const IMAGE_DB_SCRIPT = join(PLUGIN_ROOT, 'tools', 'image-db.py')
// 一键定稿排版：引号修正 → strip-citations → 插图片 → 排版 → 符号校验。
// 保存手动编辑后自动跑它，否则改了 draft.md 预览还是旧的。
const FINALIZE_SCRIPT = join(PLUGIN_ROOT, 'tools', 'finalize.py')
const IMAGE_GEN_SCRIPT = join(PLUGIN_ROOT, 'tools', 'image-gen.py')
const IMAGE_OUT_ROOT = join(WORKSPACE, 'image-studio')

/**
 * handraw-style 的安装目录。**不要写死绝对路径**：技能随 git pull / 重装会变位置。
 * 解析顺序：环境变量覆盖 > DSH_HOME/skills/handraw-style > ~/.dsh/skills/handraw-style
 */
function imageSkillRoot() {
  const env = process.env.DSH_WORKBENCH_SKILL_ROOT
  if (env) return env
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'skills', 'handraw-style')
}

/** 归一化索引只在装好技能后变一次，进程内缓存即可。 */
let imageCatalogCache = null
let imageCatalogCacheKey = ''

/**
 * 技能库文件的指纹（mtime + size）。
 *
 * **缓存必须带失效条件。** 原来只缓存、不看源文件，后果是：
 * 技能在 GitHub 更新、用户 pull 下来之后，界面照旧显示旧的风格/图型，
 * **刷新页面也没用** —— 缓存活在 node 进程里，只有重启 DSH 才清。
 * 用户看到的症状是"我明明更新了，怎么没有新风格"。踩过一次。
 *
 * 指纹覆盖 catalog 真正读的那几个文件；改动任何一个都会让缓存作废。
 */
function catalogFingerprint() {
  const base = join(imageSkillRoot(), 'skills', 'handdraw-style-prompter', 'references')
  // 自建风格 / 自建资产**不在 references 下**，但它们同样改变索引内容。
  // 少了这两条：加一个 CS-002 之后界面照旧没有它 —— 改了却像没改，
  // 而且症状和「技能更新没生效」一模一样，很难查。
  const files = [
    join(base, 'styles.json'),
    join(base, 'layouts.json'),
    join(base, 'colors.json'),
    join(base, 'model_capabilities.json'),
    join(imageSkillRoot(), 'images', 'custom', 'styles', 'custom_styles.json'),
    join(imageSkillRoot(), 'images', 'custom', 'custom_assets.js')
  ]
  return files
    .map((p) => {
      try {
        const st = statSync(p)
        return `${Math.round(st.mtimeMs)}:${st.size}`
      } catch {
        return '-'   // 文件不在也计入指纹：从有到无同样必须让缓存失效
      }
    })
    .join('|')
}


/** 每日自动采集的钟点（本地时间）。可用 DSH_WORKBENCH_FETCH_HOUR 覆盖。 */
const FETCH_HOUR = Number(process.env.DSH_WORKBENCH_FETCH_HOUR ?? 22)

/** 本地日期 YYYY-MM-DD（不能用 toISOString：那是 UTC，跨时区会差一天）。 */
function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 把 HTML 里的本地图片读成 data URL 内联进去。
 *
 * 为什么需要：排版面板用 iframe `srcDoc` 显示预览，iframe 没有真实地址，
 * 而 format.py 产出的 `<img src="imgs/img-01.png">` 是相对路径 ——
 * 在 srcDoc 里必然裂图。用户看到的就是「预览没有图」。
 *
 * 限制：
 *   · 只处理**本稿目录下**的相对路径，越界的一律跳过（防目录穿越）
 *   · 单张超过 8MB 跳过（2200x 大图转 base64 会让 JSON 体积翻 4/3，
 *     几张就把 postMessage 撑爆了；这种情况提示用户去用「查看全文」看）
 */
async function inlineLocalImages(html, dir) {
  const MIME = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp'
  }
  // 原图上限：超过这个大小连压都不试，直接跳过。
  // 压过的数据流走得通，但**读取原图**仍要整份进内存，太大的没必要冒险。
  const MAX_SRC_BYTES = 24 * 1024 * 1024
  const SHRINK = join(PLUGIN_ROOT, 'tools', 'shrink-image.py')

  // 先收集所有本地相对路径（跳过 http/https/data 与协议相对 //）
  const refs = new Set()
  const reSrc = /(<img\b[^>]*?\bsrc=")([^"]+)(")/gi
  let m
  while ((m = reSrc.exec(html)) !== null) {
    const u = m[2].trim()
    if (!u || /^(https?:|data:|\/\/|#)/i.test(u)) continue
    refs.add(u)
  }

  const info = { total: refs.size, inlined: 0, skipped: [], shrunk: 0 }
  let out = html

  /**
   * 压图 + 转 data URL。
   *
   * **为什么不用 execFile 调脚本**（2026-12-09 踩过）：
   * DSH 的沙箱不允许外部程序在捕获 stdio 管道的情况下派生进程，
   * `execFile(python, ...)` 会直接 `spawn EPERM`。
   * 而排版这条链路本来就要跑 format.py（那条是放行的），
   * 所以把「压图」并进同一次 Python 调用最稳：一次进程，两个产出。
   *
   * 做法：把图片清单写成 JSON 交给 shrink-images.py，
   * 它一次性压好所有图、输出 {原相对路径: dataURL} 的映射，
   * 这里再做字符串替换。
   */
  async function toDataUrl(abs, ext) {
    // SVG 不该压（矢量，压了变糊），直接内联原文
    if (ext === '.svg') {
      const buf = await readFile(abs)
      return `data:${MIME[ext]};base64,${buf.toString('base64')}`
    }
    // 非 SVG 走批量压缩，见下方 batchShrink
    return null
  }

  // ── 批量压图：一次 Python 调用搞定所有 ──
  //
  // 注意：**必须整批一起做**。逐张调就意味着每张一次进程派生，
  // 既慢又容易撞沙箱限制。
  const needShrink = []
  const resolved = []
  for (const ref of refs) {
    let abs
    try {
      abs = resolve(dir, decodeURIComponent(ref.split('?')[0].split('#')[0]))
    } catch {
      info.skipped.push(ref); continue
    }
    if (!abs.startsWith(dir + sep)) { info.skipped.push(ref); continue }
    if (!existsSync(abs)) { info.skipped.push(ref); continue }
    const ext = abs.slice(abs.lastIndexOf('.')).toLowerCase()
    if (!MIME[ext]) { info.skipped.push(ref); continue }
    try {
      const st = statSync(abs)
      if (!st.isFile() || st.size > MAX_SRC_BYTES) { info.skipped.push(ref); continue }
    } catch { info.skipped.push(ref); continue }
    resolved.push({ ref, abs, ext })
    if (ext !== '.svg') needShrink.push(abs)
  }

  const dataMap = new Map()   // abs → dataURL
  if (needShrink.length) {
    for (const python of PY_CANDIDATES) {
      try {
        // 用 execFileStdin：图片路径走 stdin，不走命令行
        // （几十张图的绝对路径拼进命令行会撞 32767 字符上限）
        const { stdout } = await execFileStdin(
          python,
          ['-X', 'utf8', SHRINK, '--width', '828', '--quality', '82'],
          { timeout: 120000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
          JSON.stringify(needShrink)
        )
        const parsed = JSON.parse((stdout || '').trim().split('\n').pop() || '{}')
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.startsWith('data:')) dataMap.set(k, v)
        }
        break
      } catch { /* 换下一个候选 */ }
    }
  }

  for (const { ref, abs, ext } of resolved) {
    try {
      let dataUrl = dataMap.get(abs)
      if (!dataUrl) {
        if (ext === '.svg') {
          const buf = await readFile(abs)
          dataUrl = `data:${MIME[ext]};base64,${buf.toString('base64')}`
        } else {
          // 压缩没成功：退回原图（保证能看到图，只是体积大）
          const buf = await readFile(abs)
          dataUrl = `data:${MIME[ext]};base64,${buf.toString('base64')}`
        }
      } else {
        info.shrunk++
      }
      out = out.split(`"${ref}"`).join(`"${dataUrl}"`)
      info.inlined++
    } catch {
      info.skipped.push(ref)
    }
  }
  return { html: out, info }
}

/**
 * 公众号排版技能（aws-wechat-article-formatting）的目录。
 *
 * **不写死绝对路径**，理由同 imageSkillRoot：技能随 git pull / 重装会换位置。
 * 解析顺序：环境变量覆盖 > DSH_HOME/skills/... > ~/.dsh/skills/...
 *
 * 为什么排版要单独接一个技能：工作台的 finalize.py 本来就在调它的 format.py
 * （见 FINALIZE_SCRIPT 注释），只是以前没有界面。2026-12-09 起给「我的创作」
 * 加排版面板，需要直接读它的主题清单、并带参数跑渲染。
 */
function formatSkillRoot() {
  const env = process.env.DSH_WORKBENCH_FORMAT_SKILL_ROOT
  if (env) return env
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'skills', 'aws-wechat-article-formatting')
}

function formatScriptPath() {
  return join(formatSkillRoot(), 'scripts', 'format.py')
}

/**
 * 解析 `format.py --list-themes` 的文本输出。
 *
 * 为什么解析文本而不是读 YAML：主题清单里有 `[内置]` / `[默认]` 标记、
 * 以及「适合 / 不适合」这些**只有 CLI 才汇总得出来**的信息
 * （比如哪些配色是默认、哪个模版在别的目录里被覆盖过）。
 * 直接读 YAML 会把 CLI 的合并逻辑重写一遍，迟早两边不一致。
 *
 * 输出形如：
 *     ■ 亲和 [内置]
 *         长相：...
 *         适合：...
 *         不适合：...
 *         配色 [默认] 黛紫 #6B5B95  沉静偏商务...
 *         配色 [    ] 松绿 #4E7D6B  ...
 *         预览：format.py --preview 亲和  或 https://...
 */
function parseThemesList(text) {
  const themes = []
  let cur = null
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    const head = line.match(/^■\s*(\S+)(.*)$/)
    if (head) {
      cur = {
        name: head[1],
        builtin: /\[内置\]/.test(head[2]),
        desc: '',
        fit: '',
        unfit: '',
        schemes: []
      }
      themes.push(cur)
      continue
    }
    if (!cur) continue
    // 续行（缩进但没有新标签）接到上一个字段末尾
    const kv = line.match(/^\s{4,}(长相|适合|不适合|预览)[：:]\s*(.*)$/)
    if (kv) {
      const key = kv[1]
      const val = kv[2].trim()
      if (key === '长相') cur.desc = val
      else if (key === '适合') cur.fit = val
      else if (key === '不适合') cur.unfit = val
      continue
    }
    const sch = line.match(/^\s{4,}配色\s*\[([^\]]*)\]\s*(\S+)\s*(#[0-9A-Fa-f]{3,8})\s*(.*)$/)
    if (sch) {
      cur.schemes.push({
        name: sch[2],
        color: sch[3],
        desc: (sch[4] || '').trim(),
        def: sch[1].trim() === '默认'
      })
      continue
    }
    // 「不适合」经常折行，缩进对齐正文时接上
    if (cur.unfit && /^\s{8,}\S/.test(line) && !/[:：]/.test(line)) {
      cur.unfit += line.trim()
    }
  }
  return themes
}

/** Python 候选：环境变量 > PATH > 常见安装位置。 */
const PY_CANDIDATES = [
  process.env.DSH_WORKBENCH_PY,
  'python',
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python', 'Python312', 'python.exe')
].filter(Boolean)

/**
 * 请求体走 stdin，**不再拼进命令行**。
 *
 * 2026-11-17 修：原先三条桥接都把 JSON 转 base64 后当 --payload 传给 execFile。
 * Windows 的 CreateProcessW 命令行上限是 32767 字符（UNICODE_STRING 的字节上限），
 * 超过时 libuv 直接返回 ENAMETOOLONG，进程根本起不来。而 base64 会把体积放大 4/3，
 * 所以只要传的东西够大就必炸 —— 漫画流一次下发十几镜分镜就够：
 *   10 镜 × 1000 字 ≈ 41004 字符，20 镜 × 500 字 ≈ 41948 字符。
 * 报错还特别难查：界面只看到 "spawn ENAMETOOLONG"，跟图片、跟模型都无关。
 * image-db.py / workbench-db.py 的 api 子命令本来就支持 stdin（`--payload` 只是备选），
 * 所以这里改成 stdin 是纯收益：命令行恒定只有脚本路径，多长的 payload 都不受影响。
 */
function execFileStdin(python, args, options, inputText) {
  return new Promise((resolve, reject) => {
    const child = execFile(python, args, options, (error, stdout, stderr) => {
      if (error) {
        // callDb / callImageDb 的 catch 要读 error.stdout 抢救半截输出，这里补上
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
        return
      }
      resolve({ stdout, stderr })
    })
    if (child.stdin) {
      // 子进程早退时写端会 EPIPE，吞掉，别让它变成未捕获异常盖掉真正的错因
      child.stdin.on('error', () => {})
      child.stdin.end(inputText ?? '')
    }
  })
}

/**
 * 哪些草稿可以拿来「选文章拆封面/拆配图」。
 *
 * 门槛是**正文已经生成完**（formatted 及之后），不是「已经配过图」。
 * 配图/封面本来就可以重做多版 —— 拿它当门槛会把「想给老文章换个封面」
 * 这个最正常的诉求挡在门外。
 *
 * 排除的只有 queued / draft / polished / reviewed：那时正文还没定稿，
 * 现在给它做的封面等稿子改完就不作数了，白花一次出图的钱。
 *
 * 状态是单向推进的（queued → draft → polished → reviewed → formatted →
 * illustrated → draftbox → published），所以判据用「在 formatted 之后」
 * 而不是白名单 —— 以后再加阶段不用回来改这里。
 */
const ARTICLE_READY_STAGES = ['formatted', 'illustrated', 'draftbox']
function articleReady(d) {
  if (!d) return false
  return ARTICLE_READY_STAGES.includes(String(d.status || ''))
}

async function callDb(request) {
  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout } = await execFileStdin(
        python,
        ['-X', 'utf8', DB_SCRIPT, 'api'],
        { timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        JSON.stringify(request)
      )
      const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '{}'
      return JSON.parse(line)
    } catch (error) {
      lastError = error
      if (error && typeof error.stdout === 'string' && error.stdout.trim()) {
        try {
          return JSON.parse(error.stdout.trim().split('\n').filter(Boolean).pop())
        } catch { /* 继续换候选 */ }
      }
    }
  }
  throw lastError ?? new Error('workbench: no python interpreter found')
}

/** 调一次生图数据层 CLI（与 callDb 同构，只换脚本）。 */
async function callImageDb(request) {
  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout } = await execFileStdin(
        python,
        ['-X', 'utf8', IMAGE_DB_SCRIPT, 'api'],
        { timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        JSON.stringify(request)
      )
      const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '{}'
      return JSON.parse(line)
    } catch (error) {
      lastError = error
      if (error && typeof error.stdout === 'string' && error.stdout.trim()) {
        try {
          return JSON.parse(error.stdout.trim().split('\n').filter(Boolean).pop())
        } catch { /* 继续换候选 */ }
      }
    }
  }
  throw lastError ?? new Error('workbench: no python interpreter found')
}

/**
 * 调一次对标账号/文章采集脚本（与 callDb 同构，只换脚本）。
 *
 * 超时比 callDb 长：它要往外网发请求，redfox 偶尔要几秒。
 * 20 秒不够 —— 实测搜一个常见名字有时 6-8 秒，加上 python 冷启动
 * 和网络抖动，撞超时的概率不低，而超时后界面看到的是「采集失败」，
 * 用户会以为是自己名字打错了。
 *
 * 45 秒覆盖三类请求：search（搜账号，6-8 秒）、articles（列 20 篇，约 1 秒）、
 * article（取单篇正文，实测 3.4 秒）。**批量取正文不走这里一次调多篇** ——
 * 前端逐篇调，每篇一个独立请求，慢了只慢那一篇，失败也只失败那一篇。
 */
async function callBenchCollect(request) {
  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout } = await execFileStdin(
        python,
        ['-X', 'utf8', BENCH_COLLECT_SCRIPT, 'api'],
        { timeout: 45000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        JSON.stringify(request)
      )
      const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '{}'
      return JSON.parse(line)
    } catch (error) {
      lastError = error
      if (error && typeof error.stdout === 'string' && error.stdout.trim()) {
        try {
          return JSON.parse(error.stdout.trim().split('\n').filter(Boolean).pop())
        } catch { /* 继续换候选 */ }
      }
    }
  }
  throw lastError ?? new Error('workbench: no python interpreter found')
}

/**
 * 跑首页数据脚本（tools/home-data.py），返回它打出来的 JSON。
 *
 * 单独一个进程的原因：它要 import pick-daily.py 复用推荐规则，
 * 而 pick-daily 那边会连带把 workbench-db.py 也加载一遍（约 200ms）。
 * 放进 callDb 的常驻进程里会让每次数据库读写都背着这份开销。
 */
async function callHomeData() {
  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout } = await execFileStdin(
        python,
        ['-X', 'utf8', HOME_DATA_SCRIPT],
        { timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        ''
      )
      const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '{}'
      return JSON.parse(line)
    } catch (error) {
      lastError = error
      if (error && typeof error.stdout === 'string' && error.stdout.trim()) {
        try {
          return JSON.parse(error.stdout.trim().split('\n').filter(Boolean).pop())
        } catch { /* 继续换候选 */ }
      }
    }
  }
  throw lastError ?? new Error('workbench: no python interpreter found')
}

/**
 * 后台起一个生成进程并立即返回。
 *
 * 为什么必须异步：单张出图 30–70 秒（实测），而 fetch 路由不能挂着等这么久，
 * 界面靠轮询 /api/workbench/image-jobs 看进度。
 *
 * stdio 用 'ignore'：生成器自己把日志写进 image-studio/<job>/generation.log，
 * 不靠管道回传（也避开受限环境里管道 stdio 的问题）。
 */
function spawnImageGenerator(jobId) {
  const python = process.env.DSH_WORKBENCH_PY || PY_CANDIDATES[0] || 'python'
  const child = spawn(
    python,
    ['-X', 'utf8', IMAGE_GEN_SCRIPT, 'run', '--job', String(jobId)],
    { cwd: WORKSPACE, detached: true, stdio: 'ignore', windowsHide: true }
  )
  child.unref()
  return child.pid
}

/**
 * 跑一整组分镜（漫画流）。
 * **一个进程跑完整组**，不是每个分镜 spawn 一个：N 个进程各自要重载索引、逐张读盘，
 * 而且串行能让日志按镜序连成一条，出问题好查。
 */
/**
 * 删掉生成物的磁盘文件。
 * **删数据不等于删干净**：数据库行删掉后，image-studio/<jobId>/*.png 会变成孤儿文件 ——
 * 界面上看不见、磁盘上一直留着。所以删除必须同时回收文件，且**只删工作区内的路径**。
 */
async function removeAssetFiles(paths) {
  let n = 0
  for (const p of paths || []) {
    const abs = resolve(String(p || ''))
    if (!abs.startsWith(WORKSPACE + sep)) continue      // 越界一律不碰
    try { await unlink(abs); n += 1 } catch { /* 文件可能已经不在了 */ }
  }
  return n
}

/**
 * 任务已从库里删掉时，把它的整个产物目录也清掉。
 * **只删图片是不够的**：image-studio/<jobId>/ 里还有 generation.log，
 * 目录空不掉，磁盘上会积一堆再也没有入口的残留。
 */
async function removeJobDirs(jobIds) {
  let n = 0
  for (const id of jobIds || []) {
    if (!/^\d+$/.test(String(id))) continue
    const dir = join(WORKSPACE, 'image-studio', String(id))
    if (dir !== WORKSPACE && !dir.startsWith(WORKSPACE + sep)) continue
    try { await rm(dir, { recursive: true, force: true }); n += 1 } catch { /* 忽略 */ }
  }
  return n
}

function spawnSeriesRunner(seriesId) {
  const python = process.env.DSH_WORKBENCH_PY || PY_CANDIDATES[0] || 'python'
  const child = spawn(
    python,
    ['-X', 'utf8', IMAGE_GEN_SCRIPT, 'run-series', '--series', String(seriesId)],
    { cwd: WORKSPACE, detached: true, stdio: 'ignore', windowsHide: true }
  )
  child.unref()
  return child.pid
}

/**
 * 回收卡死的任务：进程被杀 / DSH 重启后，running 会永远挂着。
 * 规则与公众号那条一致（见 ANALYSIS_PROMPT 的 10 分钟复位）。
 * 带节流：轮询会反复进这里，但没必要每次真的查一遍库。
 */
let lastReapAt = 0
/**
 * 回收「卡住」的生图任务。
 *
 * **阈值必须大于单任务最坏耗时**（2026-11-16 从 15 分钟改成 45 分钟）：
 * 加了重试之后，一次任务最坏是 `POLL_TIMEOUT(420s) × 重试次数(3)` ≈ 21 分钟，
 * 再加上排队与下载，15 分钟会**误杀正在重试的任务** —— 进程还在跑，任务却被标成
 * 超时失败，用户看到「失败」但账已经记了。
 * 45 分钟 = 21 分钟最坏 × 2 余量，足够宽松；真正的死进程仍会被回收，只是晚一点。
 * 宁可晚回收（用户能手动重跑），不要误杀（白花钱还看不到图）。
 */
async function reapStaleImageJobs(minutes = 45) {
  if (Date.now() - lastReapAt < 60000) return 0
  lastReapAt = Date.now()
  const cutoff = new Date(Date.now() - minutes * 60000)
  const p = (n) => String(n).padStart(2, '0')
  const stamp = `${cutoff.getFullYear()}-${p(cutoff.getMonth() + 1)}-${p(cutoff.getDate())} ` +
    `${p(cutoff.getHours())}:${p(cutoff.getMinutes())}:${p(cutoff.getSeconds())}`
  try {
    const r = await callImageDb({ op: 'image-reap', cutoff: stamp, minutes })
    return r.reaped ?? 0
  } catch {
    return 0
  }
}

/**
 * 极简 Markdown → HTML。只覆盖本套件会产出的子集：
 *   # / ## / ### 标题、**加粗**、*斜体*、> 引用块、- 列表、
 *   ![alt](src "title") 图片占位、段落。
 * 先转义 HTML 再做标记替换，避免正文里的尖括号变成标签。
 * 排版阶段产出的 article.html 会直接走另一条路径（真排版），不经过这里。
 */
function mdToHtml(md) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const inline = (s) => esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')

  const out = []
  const lines = md.split(/\r?\n/)
  let para = []
  let quote = []
  let list = []

  const flushPara = () => { if (para.length) { out.push('<p>' + inline(para.join('')) + '</p>'); para = [] } }
  const flushQuote = () => {
    if (quote.length) {
      out.push('<blockquote>' + quote.map((q) => '<p>' + inline(q) + '</p>').join('') + '</blockquote>')
      quote = []
    }
  }
  const flushList = () => {
    if (list.length) {
      out.push('<ul>' + list.map((q) => '<li>' + inline(q) + '</li>').join('') + '</ul>')
      list = []
    }
  }
  const flushAll = () => { flushPara(); flushQuote(); flushList() }

  for (const raw of lines) {
    const line = raw.trimEnd()
    if (line.trim() === '') { flushAll(); continue }

    const img = line.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/)
    if (img) {
      flushAll()
      const alt = img[1] || ''
      const caption = img[3] || ''
      out.push('<figure class="wb-ph"><div class="wb-ph-box">配图占位</div><figcaption>'
        + inline(alt) + (caption ? '<span class="wb-cap">' + inline(caption) + '</span>' : '')
        + '</figcaption></figure>')
      continue
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) { flushAll(); out.push(`<h${h[1].length}>` + inline(h[2]) + `</h${h[1].length}>`); continue }

    if (line.startsWith('>')) { flushPara(); flushList(); quote.push(line.replace(/^>\s?/, '')); continue }
    if (/^[-*+]\s+/.test(line)) { flushPara(); flushQuote(); list.push(line.replace(/^[-*+]\s+/, '')); continue }

    flushQuote(); flushList(); para.push(line)
  }
  flushAll()
  return out.join('\n')
}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml'
}

/**
 * 把 HTML 里的相对图片路径改写成走资源路由，否则浏览器读不到宿主磁盘上的文件。
 *
 * **placeholder 必须跳过**（2026-11-18 修）：
 * `finalize.py` 在「图位已插、图还没生成」时会留 `src="placeholder"`。
 * 原来这里一律重写成 `/api/workbench/asset?p=…/placeholder`，
 * 那个文件当然不存在 → 404 → 浏览器显示破图。
 *
 * 更糟的是它把 placeholder 这个**语义标记**改没了：前端本来可以据此渲染
 * 「待配图」占位框，改完之后前端再也认不出来（实测踩到）。
 * 所以这里原样保留，交给前端处理。
 */
function rewriteAssetUrls(html, draftPath) {
  const base = draftPath.endsWith('/') ? draftPath : draftPath + '/'
  return html.replace(/(src|href)="(?!https?:|\/|data:)([^"]+)"/g,
    (mm, attr, rel) => {
      // placeholder 是「还没图」的标记，不是文件路径 —— 不重写
      if (rel === 'placeholder') return mm
      return `${attr}="/api/workbench/asset?p=${encodeURIComponent(base + rel)}"`
    })
}

/**
 * 抓一次热榜归档（跑 tools/gen-materials.py），返回结果与最新快照。
 * 热点是动态更新的：同一天不同时刻抓到的榜单不一样，所以这里允许反复调用，
 * 每次都会覆盖当天的归档并刷新 fetchedAt。
 */
async function runMaterialsFetch() {
  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout, stderr } = await execFileAsync(
        python, ['-X', 'utf8', MATERIALS_SCRIPT],
        { timeout: 180000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, cwd: WORKSPACE }
      )
      const log = `${stdout || ''}${stderr || ''}`.trim().split('\n').filter(Boolean).slice(-8)
      let snapshot = null
      try {
        snapshot = JSON.parse(await readFile(SNAPSHOT_PATH, 'utf8'))
      } catch { /* 没产出快照也不要紧，下面照样返回日志 */ }
      return { ok: true, log, snapshot }
    } catch (error) {
      lastError = error
    }
  }
  return {
    ok: false,
    error: String((lastError && lastError.message) || lastError || 'no python interpreter found'),
    log: String((lastError && lastError.stdout) || '').split('\n').filter(Boolean).slice(-6)
  }
}

/**
 * 抓一次公众号 10w+ 爆文（跑 tools/collect-gzh.py），返回结果与最新快照。
 *
 * 与热榜的区别：公众号榜单每天 18:30 才同步**前一天**的数据，同一天重复抓结果不变，
 * 所以不需要"同一天反复覆盖"的语义；但允许用户手动重抓（补抓漏掉的分类）。
 * 22 个分类串行请求，实测约 98 秒，超时给到 300 秒。
 */
async function runGzhFetch(opts = {}) {
  const args = ['-X', 'utf8', GZH_SCRIPT]
  const payload = {}
  if (opts.days) payload.days = Number(opts.days)
  if (Array.isArray(opts.categories) && opts.categories.length) payload.categories = opts.categories
  if (Object.keys(payload).length) args.push(JSON.stringify(payload))

  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout, stderr } = await execFileAsync(
        python, args,
        { timeout: 300000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, cwd: WORKSPACE }
      )
      const log = `${stdout || ''}${stderr || ''}`.trim().split('\n').filter(Boolean).slice(-8)
      let snapshot = null
      try {
        snapshot = JSON.parse(await readFile(GZH_SNAPSHOT_PATH, 'utf8'))
      } catch { /* 没产出快照也不要紧，下面照样返回日志 */ }
      return { ok: true, log, snapshot }
    } catch (error) {
      lastError = error
    }
  }
  return {
    ok: false,
    error: String((lastError && lastError.message) || lastError || 'no python interpreter found'),
    log: String((lastError && lastError.stdout) || '').split('\n').filter(Boolean).slice(-6)
  }
}

/**
 * 采集小红书每日爆款 → lib/xhs-hot.snapshot.json
 *
 * 和公众号爆文一样，单独一个快照文件而不是并进 materials：
 * 25 个分类 × 50 条 ≈ 1200 行，烘进 client.js 会把前端产物再撑大 1~2 MB。
 * 接口按「日期 + 分类」直接给榜单，25 个分类串行实测约 90 秒（单次请求约 3.5 秒）。
 * 超时给到 600 秒：默认只采 1 天，但补采 7 天时是 175 次请求、实测 616 秒，
 * 300 秒会在补历史时直接掐断，而那时已经采到的部分会被丢掉。
 */
async function runXhsFetch(opts = {}) {
  const args = ['-X', 'utf8', XHS_SCRIPT]
  const payload = {}
  if (opts.days) payload.days = Number(opts.days)
  if (Array.isArray(opts.categories) && opts.categories.length) payload.categories = opts.categories
  if (Object.keys(payload).length) args.push(JSON.stringify(payload))

  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout, stderr } = await execFileAsync(
        python, args,
        { timeout: 600000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, cwd: WORKSPACE }
      )
      const log = `${stdout || ''}${stderr || ''}`.trim().split('\n').filter(Boolean).slice(-8)
      let snapshot = null
      try {
        snapshot = JSON.parse(await readFile(XHS_SNAPSHOT_PATH, 'utf8'))
      } catch { /* 没产出快照也不要紧，下面照样返回日志 */ }
      return { ok: true, log, snapshot }
    } catch (error) {
      lastError = error
    }
  }
  return {
    ok: false,
    error: String((lastError && lastError.message) || lastError || 'no python interpreter found'),
    log: String((lastError && lastError.stdout) || '').split('\n').filter(Boolean).slice(-6)
  }
}

/**
 * 抓一次 RSS 订阅源 → lib/rss.snapshot.json
 *
 * 10 个源并发抓（gen-rss.py 内部按源顺序跑，单源约 1-3 秒），实测整体 5-15 秒。
 * 超时给 180 秒：源多、或某个源慢（ConnectTimeout 15s 重试）时留足余量。
 */
async function runRssFetch(opts = {}) {
  const args = ['-X', 'utf8', RSS_SCRIPT]
  if (opts.limit) args.push('--limit', String(Number(opts.limit)))

  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout, stderr } = await execFileAsync(
        python, args,
        { timeout: 180000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, cwd: WORKSPACE }
      )
      const log = `${stdout || ''}${stderr || ''}`.trim().split('\n').filter(Boolean).slice(-12)
      let snapshot = null
      try {
        snapshot = JSON.parse(await readFile(RSS_SNAPSHOT_PATH, 'utf8'))
      } catch { /* 没产出快照也不要紧，下面照样返回日志 */ }
      return { ok: true, log, snapshot }
    } catch (error) {
      lastError = error
    }
  }
  return {
    ok: false,
    error: String((lastError && lastError.message) || lastError || 'no python interpreter found'),
    log: String((lastError && lastError.stdout) || '').split('\n').filter(Boolean).slice(-8)
  }
}

/**
 * 爆文库快照的读取（公众号 / 小红书共用）。
 *
 * **为什么分三种模式**：小红书 7 天全量是 8399 行 / 8.3 MB。整份塞给浏览器会
 * 卡住首屏（JSON.parse 8 MB 在主线程上是肉眼可见的停顿），也没法进 localStorage
 * （配额 ~5 MB，setItem 直接抛 QuotaExceededError）。所以：
 *   ?meta=1   → 只给日期清单 + 每天条数（几百字节），驱动日期选择器
 *   ?date=X   → 只给这一天的行，表格用
 *   不带参数  → 整份快照（兼容老调用方 / 调试）
 * 三种模式都统一返回 `ok:true`，没采过时给空骨架而不是 404，界面才好渲染空态。
 */
async function viralGet(request, snapshotPath, label) {
  const url = new URL(request.url, 'http://x')
  const wantMeta = url.searchParams.get('meta') === '1'
  const wantDate = url.searchParams.get('date') || ''

  let snapshot = null
  try {
    snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'))
  } catch (error) {
    const empty = { byDate: {}, dates: [], categories: [], fetchedAt: '', today: localDate() }
    if (wantMeta) return json({ ok: true, meta: { dates: [], counts: {}, latest: '', fetchedAt: '' }, empty: true, today: localDate() })
    if (wantDate) return json({ ok: true, rows: [], date: wantDate, empty: true, today: localDate() })
    return json({
      ok: true, snapshot: empty, empty: true, today: localDate(),
      hint: `还没有${label}快照（${String(error?.code || 'ENOENT')}），点「采集爆文」抓昨天的榜单`
    })
  }

  const byDate = snapshot.byDate || {}
  const dates = (snapshot.dates || Object.keys(byDate)).slice().sort()
  const counts = {}
  dates.forEach((d) => { counts[d] = (byDate[d] || []).length })
  const meta = {
    dates, counts,
    latest: dates.length ? dates[dates.length - 1] : '',
    fetchedAt: snapshot.fetchedAt || '',
    categories: snapshot.categories || []
  }

  if (wantMeta) return json({ ok: true, meta, today: localDate() })
  if (wantDate) return json({ ok: true, rows: byDate[wantDate] || [], date: wantDate, meta, today: localDate() })
  return json({ ok: true, snapshot, meta, today: localDate() })
}

/**
 *
 * **日常的定时采集交给 DSH 的「自动化任务」**（见 README 第五节）：
 *   · DSH 的调度是**存盘的**，重启后仍在，且能补投递错过的发生
 *   · 插件进程内的 setTimeout 是纯内存的，DSH 一关就没了
 * 所以这里只保留"打开就保证今天有数据"这一件事——零成本、静默，
 * 补上"DSH 在采集时刻没开"的缺口。真正的每日仪式由自动化任务负责（它还能做对比分析）。
 */
function ensureTodayArchive(ctx) {
  const log = (msg) => ctx.logger?.info?.(`dsh-workbench: ${msg}`)
  readFile(SNAPSHOT_PATH, 'utf8').then((t) => {
    const last = ((JSON.parse(t).dates) || []).slice(-1)[0]
    if (last && last < localDate()) {
      log(`快照最新是 ${last}，今天 ${localDate()}，20 秒后补采一次`)
      const timer = setTimeout(async () => {
        const r = await runMaterialsFetch()
        log(r.ok
          ? `补采完成 fetchedAt=${(r.snapshot && r.snapshot.fetchedAt) || '?'}`
          : `补采失败: ${r.error}`)
      }, 20000)
      if (timer.unref) timer.unref()
    } else {
      log(`快照已是今天（${last}），跳过补采`)
    }
  }).catch(() => { /* 还没有快照，等自动化任务或手动采集 */ })
}

/**
 * 跑一次 Python 脚本并拿回 stdout（带解释器候选回退）。
 * 生图相关的两个脚本都走这里，避免每个路由各写一遍候选循环。
 */
async function execPython(script, args, timeout = 120000) {
  // 命令行总长守卫。Windows CreateProcessW 上限 32767 字符，超了 libuv 只给一个
  // "spawn ENAMETOOLONG"，既看不出是哪个参数撑爆的，也看不出该改哪里。
  // 数据层那两条桥接已经改走 stdin，这里剩的都是业务参数（--text / --constraint 等），
  // 正常远到不了；真到了就是有人贴了超长内容，报清楚比报 ENAMETOOLONG 有用。
  const argvLen = ['-X', 'utf8', script, ...args]
    .reduce((n, a) => n + String(a).length + 1, 0)
  if (argvLen > 30000) {
    throw new Error(`命令行过长（${argvLen} 字符，上限 32767）：请把内容拆短一些再试`)
  }
  let lastError
  for (const python of PY_CANDIDATES) {
    try {
      const { stdout } = await execFileAsync(
        python, ['-X', 'utf8', script, ...args],
        { timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024, cwd: WORKSPACE }
      )
      return stdout
    } catch (error) {
      // 脚本以非 0 退出时的两条信息通道都要读：
      //   · stdout —— 脚本自己写的结构化错误 JSON（业务错误，如「图型不存在」）
      //   · stderr —— **argparse 的用法错误只写这里**（如「--theme: expected one argument」）
      // 只读 stdout 会让最常见的一类错误（参数没填 / 参数写错）退化成
      // 「Command failed: <整条命令行>」—— 用户看到一条命令行，既不知道错在哪也看不懂。
      const out = (error && typeof error.stdout === 'string') ? error.stdout.trim() : ''
      if (out) return out
      const err = (error && typeof error.stderr === 'string') ? error.stderr.trim() : ''
      if (err) {
        const lines = err.split('\n').map((l) => l.trim()).filter(Boolean)
        // argparse 最后一行是真正的错因，前面是 usage；两个都给，界面按需展示
        return JSON.stringify({ ok: false, error: lines[lines.length - 1] || err, usage: err })
      }
      lastError = error
    }
  }
  throw lastError ?? new Error('workbench: no python interpreter found')
}

function lastJson(stdout) {
  const text = String(stdout || '').trim()
  // 优先整段解析（脚本可能缩进输出）；失败再退到「最后一行」，
  // 因为有些脚本会先打日志、最后一行才是 JSON。
  try { return JSON.parse(text) } catch { /* 继续 */ }
  const line = text.split('\n').filter(Boolean).pop() ?? '{}'
  return JSON.parse(line)
}

/**
 * 组装 image-gen.py preview 的参数。
 * **单图创作与漫画流共用这一份** —— 两条路各写一遍参数转发，必然有一条先漏字段。
 */
function previewArgsFor(body) {
  const args = ['preview', '--theme', String(body.theme || ''),
                '--with-ref', body.withRef === false ? '0' : '1']
  if (body.styleId) args.push('--style', String(body.styleId))
  if (body.colorId) args.push('--color', String(body.colorId))
  if (body.layoutId) args.push('--layout', String(body.layoutId))
  if (body.mode) args.push('--mode', String(body.mode))
  if (body.ratio) args.push('--ratio', String(body.ratio))
  if (body.whitespace) args.push('--whitespace', String(body.whitespace))
  if (body.mood) args.push('--mood', String(body.mood))
  if (body.textReq) args.push('--text', String(body.textReq))
  if (body.subject) args.push('--subject', String(body.subject))
  if (body.constraint) args.push('--constraint', String(body.constraint))
  if (body.textLayout) args.push('--text-layout', String(body.textLayout))
  // 风格融合：给了场景风格就走融合路径（独立技能、独立拼装，不是加几行）
  if (body.fusionOn && body.sceneStyle) args.push('--scene-style', String(body.sceneStyle))
  // 角色/道具/场景基准图：不依赖风格库（见 build_bare_prompt）
  if (body.noStyle) args.push('--no-style')
  if (body.model) args.push('--model', String(body.model))
  if (body.redraw) args.push('--redraw')
  // 资产垫图可多选，来源有两处：技能目录（自建资产基准图）与工作区（本次上传的商品图）。
  // ⚠️ **必须同时做越界检查和存在性检查**：只查越界是不够的 ——
  //    上传图的相对路径是工作区相对的（image-studio/_uploads/x.png），
  //    而它在技能根下**同样"越界合法"却并不存在**；只查越界会把它解析到技能根，
  //    任务随后以一个莫名其妙的错误失败。先按存在性挑，挑不到就不传（宁可不传，不传错）。
  const assetImgs = Array.isArray(body.assetImgs) ? body.assetImgs : []
  if (assetImgs.length) {
    const base = imageSkillRoot()
    for (const img of assetImgs) {
      const s = String(img)
      const cands = isAbsolute(s) ? [s] : [resolve(base, s), resolve(WORKSPACE, s)]
      for (const abs of cands) {
        const inSkill = abs !== base && abs.startsWith(base + sep)
        const inWs = abs !== WORKSPACE && abs.startsWith(WORKSPACE + sep)
        if (!inSkill && !inWs) continue
        if (!existsSync(abs)) continue
        args.push('--asset-ref', abs)
        break
      }
    }
  }
  return args
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  })
}

export function apply(ctx) {
  const connection = ctx.get('connection')
  if (connection?.fetch?.register === undefined) {
    ctx.logger?.warn?.('dsh-workbench: connection.fetch 不可用，数据层路由未挂载')
    return
  }

  /** 准入校验：连接层已鉴权，这里再查一次作为防御（签名不匹配时不阻断）。
   *  这个函数被下面 21 条路由的第一行调用，删掉它会让所有路由抛 ReferenceError，
   *  表现为整站 400。2026-11-16 就因为清理无用代码时误删了它，导致生图台和热榜全部 400。
   */
  const rejected = (request) => {
    try {
      const verdict = connection.admit(request)
      return verdict && verdict.rejection !== undefined ? verdict.rejection : undefined
    } catch {
      return undefined
    }
  }

  // 首页数据（2026-11-26 加）。
  // 一次请求把「今天该干什么」全给出来：状态、账号、带统计的推荐选题、今日成稿、7 天趋势。
  // 只读，不改任何状态 —— 推荐被写进 topics 的 status 是 07:15 那条自动流水线的事，
  // 首页刷新不能顺手把选题标成 writing，否则用户点两次「刷新」就把今天的稿子锁走了。
  connection.fetch.register({
    path: '/api/workbench/home',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const out = await callHomeData()
        return json(out, out.ok ? 200 : 500)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  connection.fetch.register({
    path: '/api/workbench/topics',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          return json(await callDb({ op: 'list-topics' }))
        }
        const body = await request.json()
        if (body.action === 'delete') {
          return json(await callDb({ op: 'delete-topic', id: body.id }))
        }
        if (body.action === 'set-status') {
          return json(await callDb({ op: 'set-topic', id: body.id, status: body.status }))
        }
        // 手工加一个选题方案（更常见的是经 jobs 队列由选题 skill 分析产出）
        return json(await callDb({
          op: 'add-topic',
          title: body.title,
          track: body.track,
          skill: body.skill,
          persona: body.persona,
          kind: body.kind,
          angle: body.angle,
          bestTitle: body.bestTitle
        }))
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 待分析队列（两段式的第一段）：素材库点【入选题库】只写这里，不当场产生选题
  connection.fetch.register({
    path: '/api/workbench/jobs',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          return json(await callDb({ op: 'list-jobs' }))
        }
        const body = await request.json()
        if (body.action === 'take') {
          // 指定 id 时精确取那一条（用户在界面上点的那条），否则 FIFO
          return json(await callDb({ op: 'take-job', id: body.id }))
        }
        return json(await callDb({
          op: 'enqueue-job',
          title: body.title,
          platform: body.platform,
          hot: body.hot,
          url: body.url,
          materialDate: body.date,
          sourceKey: body.key,
          track: body.track,
          preset: body.preset,          // ← 弹窗里填的预设，必须转发给数据层
          note: body.note
        }))
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 文字风格库：GET 列表（?kind=personal|system|sub|all）；POST 新建 / 更新 / 删除 / 投票 / 计数
  //
  // 与生图工作台的「风格库」区分：那个是**图片画风**（367 个 handraw 风格，按 style_id 引用），
  // 这个是**文字语气**（写作 skill 之下的变体）。两者都叫「风格库」但维度不同，
  // 所以路由与表都独立，不做合并。

  // 把 settings 里的微信凭证同步进 aws.env。
  //
  // 为什么这么绕：publish.py 是第三方技能脚本，读的是 aws.env 的
  // WECHAT_N_APPID/APPSECRET。改它风险大（升级会覆盖），所以在调用前
  // 把 settings 的值写回 aws.env —— 设置页仍然能改，脚本行为不变。
  async function syncWechatEnv() {
    try {
      const r = await callDb({ op: 'get-settings' })
      const items = (r && r.settings) || []
      const val = (k) => {
        const it = items.find((x) => x.key === k)
        return it && it.value ? String(it.value) : ''
      }
      const patch = {
        WECHAT_1_APPID: val('wechat1AppId'),
        WECHAT_2_APPID: val('wechat2AppId'),
      }
      // 密钥类 get-settings 只回打码值，不能直接回写。
      // 所以这里只同步非密钥项；密钥仍以 aws.env 为准（设置页写的时候会同时落文件）。
      const envPath = join(WORKSPACE, 'aws.env')
      let txt = ''
      try { txt = await readFile(envPath, 'utf8') } catch { return { ok: false, error: 'no aws.env' } }
      const lines = txt.split(/\r?\n/)
      const seen = new Set()
      const out = lines.map((ln) => {
        const m = /^\s*(WECHAT_\d+_APPID)\s*=/.exec(ln)
        if (m && patch[m[1]]) { seen.add(m[1]); return `${m[1]}=${patch[m[1]]}` }
        return ln
      })
      for (const [k, v] of Object.entries(patch)) {
        if (v && !seen.has(k)) out.push(`${k}=${v}`)
      }
      await writeFile(envPath, out.join('\n'), 'utf8')
      return { ok: true }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  }

  // 设置：GET 读全部配置项（密钥打码）/ POST 批量写
  //
  // 为什么密钥只回打码值：界面只需要知道「配没配」，不需要拿到明文。
  // 真要改，用户重填一次就行，不必先把旧的读出来。
  connection.fetch.register({
    path: '/api/workbench/settings',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      if (request.method === 'POST') {
        let body = {}
        try { body = await request.json() } catch { /* 空 body 合法 */ }
        // 公众号账号的增改走独立 op（2026-12-01 加）：
        // 账号现在是「按需新增的列表」，不是固定的 wechat1~5。
        // 新增要由后端算下一个槽号并建齐该槽的字段行，
        // 前端不该自己拼 wechat{N}xxx 的 key（容易和后端规则漂移）。
        const action = body && body.action
        if (action === 'account-add') {
          const r = await callDb({ op: 'account-add', name: body.name })
          return json(r, r.ok === false ? 400 : 200)
        }
        if (action === 'account-set') {
          const r = await callDb({ op: 'account-set', slot: body.slot, values: body.values })
          return json(r, r.ok === false ? 400 : 200)
        }
        const r = await callDb({ op: 'set-settings', values: (body && body.values) || {} })
        return json(r, r.ok === false ? 500 : 200)
      }
      // group=image|gzh 只返回该工作台的设置项；不传则返回全部（兼容老调用）
      const url = new URL(request.url, 'http://x')
      const group = url.searchParams.get('group') || ''
      const r = await callDb({ op: 'get-settings', group })
      return json(r, r.ok === false ? 500 : 200)
    }
  })

  connection.fetch.register({
    path: '/api/workbench/styles',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          const url = new URL(request.url, 'http://x')
          const kind = url.searchParams.get('kind') || 'all'
          const code = url.searchParams.get('code')
          if (code) return json(await callDb({ op: 'get-style', code }))
          return json(await callDb({ op: 'list-styles', kind }))
        }
        const body = await request.json()
        if (body.action === 'delete') {
          return json(await callDb({ op: 'delete-style', code: body.code }))
        }
        if (body.action === 'vote') {
          return json(await callDb({ op: 'vote-style', code: body.code, up: !!body.up }))
        }
        if (body.action === 'use') {
          return json(await callDb({ op: 'use-style', code: body.code }))
        }
        // 新建 / 更新：带 code 就是更新，不带就是新建
        // 2026-11-05 起风格正文只有一项：bodyMd（一整段 Markdown）。
        // 之前那堆 metrics/profile/lexicons/canon 字段已废弃，不再透传。
        return json(await callDb({
          op: 'save-style',
          code: body.code,
          name: body.name,
          kind: body.kind,
          desc: body.desc,
          track: body.track,
          bodyMd: body.bodyMd,
          source: body.source
        }))
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // ── 灵感笔记（2026-11-21 加）──────────────────────────────────
  //
  // 一条灵感可以带图。图走 materials/inbox/ 落盘（与旧的手动投料同一目录），
  // 但记录写进 inspirations 表 —— 旧投料只落 json 文件，查不了也管不了。
  connection.fetch.register({
    path: '/api/workbench/inspirations',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          const url = new URL(request.url, 'http://x')
          const status = url.searchParams.get('status') || undefined
          return json(await callDb({ op: 'list-inspirations', status }))
        }
        const body = await request.json()
        if (body.action === 'delete') {
          return json(await callDb({ op: 'delete-inspiration', id: body.id }))
        }
        if (body.action === 'set') {
          return json(await callDb({
            op: 'set-inspiration', id: body.id, status: body.status,
            track: body.track, tags: body.tags, note: body.note,
            topicIds: body.topicIds, jobId: body.jobId,
            // 2026-11-21：参考图与灵感来源可改可清空。
            // source 传 null = 取消关联；images 传数组 = 整组替换。
            source: body.source, images: body.images
          }))
        }
        // 新增：先把图落盘，再写库（图存失败就整条不落，避免库里指不到文件）
        const images = Array.isArray(body.images) ? body.images : []
        const saved = []
        if (images.length) {
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const dir = join(WORKSPACE, 'materials', 'inbox')
          await mkdir(dir, { recursive: true })
          for (let i = 0; i < images.length; i++) {
            const img = images[i] || {}
            const m = String(img.dataUrl || '').match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i)
            if (!m) continue
            const buf = Buffer.from(m[2], 'base64')
            if (buf.length > 12 * 1024 * 1024) continue
            const ext = m[1].toLowerCase().replace('jpeg', 'jpg')
            const name = `insp-${stamp}-${i + 1}.${ext}`
            const full = join(dir, name)
            await writeFile(full, buf)
            saved.push({ name, path: full, bytes: buf.length })
          }
        }
        // 服务端日志（2026-11-21）：前端说「有关联」但库里没有时，
        // 看这条日志就能判断是「请求没带 source」还是「带了下游丢了」。
        console.log('[inspirations] 新增请求:', JSON.stringify({
          text: String(body.text || '').slice(0, 20),
          images: saved.length,
          hasSource: !!body.source,
          sourceTitle: body.source && body.source.title
        }))
        const outAdd = await callDb({
          op: 'add-inspiration', text: body.text, images: saved,
          track: body.track, tags: body.tags,
          // 灵感来源：只能关联一篇爆文（后端也会再拦一道，传数组只取第一篇）
          source: body.source
        })
        console.log('[inspirations] 入库结果:', JSON.stringify(outAdd))
        return json(outAdd)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // ── 对标账号与对标文章（2026-11-21 加）──────────────────────────

  // 按账号名去 redfox 搜候选（2026-11-22 加）。
  // 只读、不落库：把「搜到哪些号」和「存哪一个」分开，
  // 用户看到候选（头像/简介/认证/地区）再决定，避免同名号存错。
  connection.fetch.register({
    path: '/api/workbench/bench-lookup',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json()
        const name = String(body.name || '').trim()
        if (!name) return json({ ok: false, error: '账号名不能为空' }, 400)
        const out = await callBenchCollect({
          action: 'search', name, limit: Number(body.limit) || 10
        })
        // 采集脚本自己会把失败原因（Key 失效 / 上游 3203 / 连不上）写在 error 里，
        // 原样透出：界面显示的就是真实原因，不要在这里改写成笼统的「采集失败」。
        return json(out, out.ok ? 200 : 502)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })


  // 列一个对标账号的文章（2026-11-22 加）。
  // 只返回标题/时间/阅读点赞，不含正文 —— 正文要另走 bench-article，
  // 因为取正文实测 ~3.4 秒/篇，20 篇串起来 70 秒，不能塞进列表请求里等。
  connection.fetch.register({
    path: '/api/workbench/bench-article-list',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json()
        const account = String(body.account || body.accountId || '').trim()
        if (!account) return json({ ok: false, error: '这个账号还没有账号 ID，先点【采集资料】把号对上' }, 400)
        const out = await callBenchCollect({
          action: 'articles', account,
          offset: Number(body.offset) || 0,
          limit: Number(body.limit) || 20,
          sort: body.sort,
          start: String(body.start || body.publishTimeStart || '').trim(),
          end: String(body.end || body.publishTimeEnd || '').trim()
        })
        return json(out, out.ok ? 200 : 502)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 取一篇文章的正文（2026-11-22 加）。
  // 单篇一次请求：前端按用户勾选逐篇调，进度看得见，某篇失败不影响其他篇。
  connection.fetch.register({
    path: '/api/workbench/bench-article',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json()
        const uuid = String(body.uuid || body.workUuid || '').trim()
        if (!uuid) return json({ ok: false, error: '缺少 workUuid' }, 400)
        const out = await callBenchCollect({ action: 'article', uuid })
        // 正文取不到时脚本会给 ok:false + 原因（上游 3203 未收录 / 正文为空）。
        // 原样透出：界面据此跳过这篇并记下来，不写空壳进库。
        return json(out, out.ok ? 200 : 502)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })


  // 按文章链接取正文（2026-11-22 加）。
  // 手上只有一篇转来的链接时用这条，不用为了它先把整个账号采进来。
  // 实测 10.4 秒/篇（比按 uuid 的 3.4 秒慢，它要现场抓页面），所以超时给到 45 秒。
  connection.fetch.register({
    path: '/api/workbench/bench-article-url',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json()
        const url = String(body.url || body.articleUrl || '').trim()
        if (!url) return json({ ok: false, error: '缺少文章链接' }, 400)
        const out = await callBenchCollect({ action: 'article-url', url })
        // 链接不是公众号的、正文为空、上游报错，都由脚本写明原因，原样透出。
        return json(out, out.ok ? 200 : 502)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 按一篇文章的链接认出一个账号（2026-11-22 加）。
  // 为什么需要：bench-lookup 是按名字搜，redfox 的 searchUser 是模糊匹配 ——
  // 搜「洞见」会一起返回 枣庄洞见 / 洞见资本 / 洞见叔，名字打得不全就认错号，
  // 而认错号的代价是之后采的文章、蒸溜出的风格全是别人的。
  // 文章链接是硬标识：按 URL 取正文的接口直接回 accountId / accountName，
  // 一条链接只可能属于一个号。拿到 ID 之后再按名字搜一次，只认 ID 完全一致的
  // 那条来补 redfoxIndex / tags / 认证 / 二维码 —— 那是补资料，不是认号。
  // 同一次调用顺带把这篇正文也带回来，保存账号后可以直接入库，不重复扣积分。
  connection.fetch.register({
    path: '/api/workbench/bench-account-url',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json()
        const url = String(body.url || body.articleUrl || '').trim()
        if (!url) return json({ ok: false, error: '缺少文章链接' }, 400)
        const out = await callBenchCollect({ action: 'account-url', url })
        // 不是公众号链接 / 上游报错，由脚本写明原因，原样透出。
        return json(out, out.ok ? 200 : 502)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  connection.fetch.register({
    path: '/api/workbench/bench-accounts',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          return json(await callDb({ op: 'list-bench-accounts' }))
        }
        const body = await request.json()
        if (body.action === 'delete') {
          return json(await callDb({ op: 'delete-bench-account', id: body.id }))
        }
        // 采集资料字段原样透传：数据层按「请求里有没有这个 key」决定写不写，
        // 所以这里**不能**用 `|| ''` 兜底 —— 兜了就等于每次保存都声称「采集字段为空」，
        // 会把头像简介冲掉。undefined 在 JSON.stringify 时会被丢掉，正好是「没带」。
        return json(await callDb({
          op: 'save-bench-account', id: body.id, platform: body.platform,
          accountId: body.accountId, name: body.name, track: body.track,
          isSelf: body.isSelf, enabled: body.enabled, note: body.note,
          avatar: body.avatar, desc: body.desc, verify: body.verify,
          province: body.province, city: body.city, apiType: body.apiType,
          rfIndex: body.rfIndex, tags: body.tags, qrcode: body.qrcode,
          lastPublishAt: body.lastPublishAt
        }))
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  connection.fetch.register({
    path: '/api/workbench/bench-articles',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          const url = new URL(request.url, 'http://x')
          const id = url.searchParams.get('id')
          if (id) return json(await callDb({ op: 'get-bench-article', id }))
          return json(await callDb({
            op: 'list-bench-articles',
            accountId: url.searchParams.get('accountId') || undefined,
            status: url.searchParams.get('status') || undefined
          }))
        }
        const body = await request.json()
        if (body.action === 'delete') {
          return json(await callDb({ op: 'delete-bench-article', id: body.id }))
        }
        if (body.action === 'set') {
          return json(await callDb({
            op: 'set-bench-article', id: body.id, status: body.status,
            digest: body.digest, topicIds: body.topicIds
          }))
        }
        return json(await callDb({
          op: 'add-bench-article', accountId: body.accountId, title: body.title,
          url: body.url, publishedAt: body.publishedAt, body: body.body,
          digest: body.digest, facts: body.facts,
          // 阅读数：上游列表接口给的，可能为 null（不是每篇都有）。
          // 原样透传，不做 `|| 0` —— null 是「没有这个数」，0 是「有且为零」。
          readCount: body.readCount,
          // 疑似贴图：采集脚本在取回正文时算好的标记，这里只负责搬进库。
          isImagePost: body.isImagePost
        }))
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 创作库：GET 列表；POST 建草稿 / 回写（状态推进、字数、封面、审稿结果…）
  connection.fetch.register({
    path: '/api/workbench/drafts',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          const url = new URL(request.url, 'http://x')
          const status = url.searchParams.get('status') || undefined
          return json(await callDb({ op: 'list-drafts', status }))
        }
        const body = await request.json()
        if (body.action === 'delete') {
          return json(await callDb({ op: 'delete-draft', id: body.id }))
        }
        if (body.action === 'create') {
          // 建草稿：skill 可以前端手工指定（创作配置里选），也可以留空由数据层按赛道自动路由。
          // theme / materials / requirement 是创作配置的三段原文，必须原样透传——
          // 数据层会把它们存进 drafts 表，写作 skill 从表里读，不经过任何摘要改写。
          return json(await callDb({
            op: 'create-draft',
            topicId: body.topicId,
            title: body.title,
            digest: body.digest,
            viewpoint: body.viewpoint,
            track: body.track,
            // 发布账号（2026-12-01 加）：草稿归哪个公众号，配图靠它取角色。
            // 漏这一行 = 创作台里选的账号白选，drafts.account_slot 永远是空。
            accountSlot: body.accountSlot,
            skill: body.skill,
            skillClass: body.skillClass,
            theme: body.theme,
            materials: body.materials,
            requirement: body.requirement,
            config: body.config
          }))
        }
        // 其余按回写处理（status / words / path / cover / digest / reviewIssues…）
        return json(await callDb(Object.assign({ op: 'set-draft' }, body)))
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 发布管理：先只读
  connection.fetch.register({
    path: '/api/workbench/publishes',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        return json(await callDb({ op: 'list-publishes' }))
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 草稿全文：界面点「全文」时读宿主上的 markdown（前端读不了本地文件）
  connection.fetch.register({
    path: '/api/workbench/draft-content',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)

      // ── POST：保存手动编辑的正文（只写 draft.md）──
      // 为什么只写 draft.md：article.html 是 finalize 生成出来的产物，
      // 改了它下次排版就被覆盖，等于白改。改源头才有意义。
      if (request.method === 'POST') {
        try {
          const body = await request.json()
          const pid = body && body.id
          const text = body && typeof body.text === 'string' ? body.text : null
          if (!pid) return json({ ok: false, error: '缺少 id' }, 400)
          if (text === null) return json({ ok: false, error: '缺少 text' }, 400)

          const listed0 = await callDb({ op: 'list-drafts' })
          const d0 = (listed0.drafts || []).find((d) => String(d.id) === String(pid))
          if (!d0) return json({ ok: false, error: `草稿 #${pid} 不存在` }, 404)
          if (!d0.path) return json({ ok: false, error: '这篇还没有草稿目录' }, 404)

          // 路径穿越防护：只能落在 WORKSPACE/drafts 下
          const dir0 = resolve(WORKSPACE, d0.path)
          const draftsRoot = join(WORKSPACE, 'drafts')
          if (!dir0.startsWith(draftsRoot + sep)) {
            return json({ ok: false, error: '只允许写 drafts/ 下的稿子' }, 403)
          }
          const target = join(dir0, 'draft.md')

          // 写前备份：写坏了能手动还原
          const bakPath = join(dir0, 'draft.md.bak')
          let hasBak = false
          try {
            await writeFile(bakPath, await readFile(target, 'utf8'), 'utf8')
            hasBak = true
          } catch { /* 首次保存没有旧文件，正常 */ }

          await writeFile(target, text, 'utf8')

          // 回读校验：写空或写串就回滚，别把好稿毁了
          const after = await readFile(target, 'utf8')
          const cn = (after.match(/[\u4e00-\u9fff]/g) || []).length
          if (cn === 0) {
            if (hasBak) {
              try { await writeFile(target, await readFile(bakPath, 'utf8'), 'utf8') } catch { /* ignore */ }
            }
            return json({ ok: false, error: '保存的内容没有中文正文，已回滚' }, 400)
          }

          // 顺带把字数写回数据库，列表不用等下次扫描
          try { await callDb({ op: 'set-draft', id: d0.id, words: cn }) } catch { /* 不影响保存 */ }

          // 自动重排：用户改完源文件就该立刻看到新预览，
          // 不该还要自己记得去点【排版】。finalize 失败不影响保存结果，
          // 把失败原因带回去让前端提示，正文已经存好了。
          let relayout = null
          let relayoutError = null
          try {
            const args = [d0.path]
            if (!['illustrated', 'draftbox'].includes(d0.status)) args.push('--allow-placeholder')
            await execPython(FINALIZE_SCRIPT, args, 180000)
            relayout = 'ok'
          } catch (e) {
            relayoutError = String(e?.message ?? e).slice(0, 300)
          }

          return json({ ok: true, words: cn, bytes: Buffer.byteLength(after, 'utf8'),
                        backup: hasBak ? d0.path + 'draft.md.bak' : null,
                        relayout, relayoutError })
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 500)
        }
      }

      // ── GET：读正文 ──
      try {
        const id = new URL(request.url, 'http://x').searchParams.get('id')
        const listed = await callDb({ op: 'list-drafts' })
        const draft = (listed.drafts || []).find((d) => String(d.id) === String(id))
        if (!draft) return json({ ok: false, error: `草稿 #${id} 不存在` }, 404)
        if (!draft.path) return json({ ok: false, error: '这篇还没有草稿目录' }, 404)

        // 路径穿越防护：必须在工作区内
        const dir = resolve(WORKSPACE, draft.path)
        if (dir !== WORKSPACE && !dir.startsWith(WORKSPACE + sep)) {
          return json({ ok: false, error: '路径越界，拒绝读取' }, 403)
        }
        // 源码读取顺序：draft.md 必须排第一。
        //
        // 2026-11-13 修：原来是 ['article.md', 'draft.md']，而保存只写 draft.md，
        // 于是编辑器读到 article.md、改动写进 draft.md，读和写不是同一个文件，
        // 用户看到的现象就是「保存了但内容没变」。
        //
        // draft.md 是唯一源文件；article.md / draft-stripped.md 都是它排版过程中的派生物。
        let source = null
        let sourceName = ''
        for (const name of ['draft.md', 'article.md']) {
          try {
            source = await readFile(join(dir, name), 'utf8')
            sourceName = draft.path + name
            break
          } catch { /* 换下一个候选文件名 */ }
        }
        // 再读排版产物：有 article.html 用它（真排版），否则用 markdown 现场转
        try {
          const htmlPath = join(dir, 'article.html')
          if (sourceName && statSync(htmlPath).mtimeMs < statSync(join(dir, sourceName.endsWith('draft.md') ? 'draft.md' : 'article.md')).mtimeMs) {
            return json({ ok: true, kind: 'markdown', layoutStale: true, file: sourceName,
              html: mdToHtml(source), text: source, sourceFile: sourceName, words: draft.word_count })
          }
          const raw = await readFile(htmlPath, 'utf8')
          return json({
            ok: true, file: draft.path + 'article.html', kind: 'html',
            html: rewriteAssetUrls(raw, draft.path),
            text: source || '', sourceFile: sourceName, words: draft.word_count
          })
        } catch { /* 还没排版，走 markdown 渲染 */ }
        if (source !== null) {
          return json({
            ok: true, file: sourceName, kind: 'markdown', layoutStale: true,
            html: mdToHtml(source), text: source, sourceFile: sourceName, words: draft.word_count
          })
        }
        return json({ ok: false, error: '目录里找不到 article.html / article.md / draft.md' }, 404)
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 草稿资源（配图）：浏览器读不到宿主磁盘文件，由这里按路径读出二进制
  connection.fetch.register({
    path: '/api/workbench/asset',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const rel = new URL(request.url, 'http://x').searchParams.get('p') || ''
        const full = resolve(WORKSPACE, rel)
        if (full !== WORKSPACE && !full.startsWith(WORKSPACE + sep)) {
          return new Response('forbidden', { status: 403 })
        }
        const ext = full.slice(full.lastIndexOf('.')).toLowerCase()
        const buf = await readFile(full)
        return new Response(buf, {
          headers: { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-cache' }
        })
      } catch (error) {
        return new Response('not found', { status: 404 })
      }
    }
  })

  // 素材库归档：GET 读快照（实时，不再依赖构建时烘焙），POST 立刻抓一次
  connection.fetch.register({
    path: '/api/workbench/materials',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const snapshot = JSON.parse(await readFile(SNAPSHOT_PATH, 'utf8'))
        return json({ ok: true, snapshot, scheduleHour: FETCH_HOUR, today: localDate() })
      } catch (error) {
        return json({ ok: false, error: `读不到素材快照：${String(error?.message ?? error)}` }, 404)
      }
    }
  })

  // 资讯雷达（RSS 订阅）：GET 读快照 / POST 触发一次采集
  //
  // 与 /materials（每日热榜）并列但独立：热榜是「今天大家在搜什么」的榜单，
  // 资讯雷达是「我订阅的源又发了什么」的订阅流。字段不同（RSS 有 summary 摘要），
  // 页面不同（可按信源筛选），所以快照也分开存。
  connection.fetch.register({
    path: '/api/workbench/rss',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      if (request.method === 'POST') {
        let body = {}
        try { body = await request.json() } catch { /* 空 body 合法：用默认 limit */ }
        const r = await runRssFetch({ limit: body && body.limit })
        return json(Object.assign({ today: localDate() }, r), r.ok ? 200 : 500)
      }
      // GET：快照不存在时返回空骨架 + empty:true（不是 404）——
      // 首屏据此显示「还没抓过，点一下采集」，而不是报错。
      try {
        const snapshot = JSON.parse(await readFile(RSS_SNAPSHOT_PATH, 'utf8'))
        return json({ ok: true, snapshot, today: localDate() })
      } catch {
        return json({
          ok: true,
          empty: true,
          snapshot: { fetchedAt: '', today: localDate(), feeds: [], items: [] },
          today: localDate()
        })
      }
    }
  })

  // ── 排版：主题清单 + 渲染（2026-12-09 加）────────────────────────
  //
  //   GET  /api/workbench/typeset?themes=1        → 主题清单（模版 + 每套配色）
  //   POST /api/workbench/typeset { draftId, theme, scheme, color, fontSize,
  //                                 lineHeight, radius, h2Style }
  //        → 读这篇的 article.md（没有就退 draft.md）→ 渲染 → 返回 HTML
  //
  // 为什么单独一条路由而不是走 finalize.py：
  //   finalize 是「定稿流水线」（改引号 → 插图 → 排版 → 校验），一次跑十几秒，
  //   而且会**改写磁盘上的 article.html**。
  //   排版面板要做的是「改个颜色马上看效果」，几秒一次的预览不能落地成文件，
  //   否则用户只是在试样式，却把真正的排版产物覆盖了。
  //   所以这里直接调 format.py 到临时文件，只把 HTML 读回来给界面预览。
  connection.fetch.register({
    path: '/api/workbench/typeset',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      const script = formatScriptPath()

      // ── GET：主题清单 ──
      if (request.method === 'GET') {
        let lastError
        for (const python of PY_CANDIDATES) {
          try {
            const { stdout } = await execFileAsync(
              python, ['-X', 'utf8', script, '--list-themes'],
              { timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, cwd: WORKSPACE }
            )
            const themes = parseThemesList(stdout)
            if (!themes.length) throw new Error('未能解析出主题清单')
            return json({ ok: true, themes, skillDir: formatSkillRoot() })
          } catch (error) {
            lastError = error
          }
        }
        return json({
          ok: false,
          error: '排版技能不可用：' + String((lastError && lastError.message) || lastError || ''),
          hint: '需要安装 aws-wechat-article-formatting 技能到 ' + formatSkillRoot(),
          themes: []
        }, 500)
      }

      // ── POST：渲染一篇 ──
      let body = {}
      try { body = await request.json() } catch { /* 下面统一校验 */ }
      const draftId = body && body.id
      if (!draftId) return json({ ok: false, error: '缺少草稿 id' }, 400)

      // 找到这篇的目录，并挑源文件：article.md 优先（已插过图），没有就 draft.md
      let dir = ''
      try {
        const listed = await callDb({ op: 'list-drafts' })
        const d = (listed.drafts || []).find((x) => String(x.id) === String(draftId))
        if (!d) return json({ ok: false, error: `草稿 #${draftId} 不存在` }, 404)
        if (!d.path) return json({ ok: false, error: '这篇还没有草稿目录' }, 404)
        dir = resolve(WORKSPACE, d.path)
      } catch (e) {
        return json({ ok: false, error: '读取草稿失败：' + String(e && e.message || e) }, 500)
      }
      // 路径穿越防护：只允许 drafts/ 下的稿子
      const draftsRoot = join(WORKSPACE, 'drafts')
      if (!dir.startsWith(draftsRoot + sep)) {
        return json({ ok: false, error: '只允许排版 drafts/ 下的稿子' }, 403)
      }

      let src = ''
      for (const name of ['article.md', 'draft.md']) {
        const p = join(dir, name)
        if (existsSync(p)) { src = p; break }
      }
      if (!src) return json({ ok: false, error: '这篇没有 article.md 也没有 draft.md' }, 404)

      // 参数拼装：只传用户真正选了的，不传就完全走模版原样
      const args = ['-X', 'utf8', script, src]
      if (body.theme) args.push('--theme', String(body.theme))
      if (body.scheme) args.push('--scheme', String(body.scheme))
      if (body.color) args.push('--color', String(body.color))
      if (body.fontSize) args.push('--font-size', String(body.fontSize))
      if (body.lineHeight) args.push('--line-height', String(body.lineHeight))
      if (body.radius !== undefined && body.radius !== null && body.radius !== '') {
        args.push('--radius', String(body.radius))
      }
      if (body.h2Style) args.push('--h2-style', String(body.h2Style))

      // 输出到**临时文件**：预览不该覆盖磁盘上的 article.html
      const outPath = join(dir, `.__typeset_preview_${process.pid}.html`)
      args.push('-o', outPath)

      let lastError
      for (const python of PY_CANDIDATES) {
        try {
          const { stdout, stderr } = await execFileAsync(
            python, args,
            { timeout: 60000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, cwd: WORKSPACE }
          )
          const html = await readFile(outPath, 'utf8')
          try { await unlink(outPath) } catch { /* 清不掉也不影响结果 */ }
          const log = `${stdout || ''}${stderr || ''}`.trim().split('\n').filter(Boolean).slice(-12)

          // ── 图片内联（2026-12-09 修）──
          //
          // 排版结果里的图片是**相对路径**（`imgs/img-01.png`）。
          // 面板用 iframe srcDoc 渲染 —— iframe 没有真实地址，
          // 相对路径无从解析，于是图片全是裂图（用户看到的就是「图片无法回显」）。
          //
          // 这里把每张图读成 data URL 直接嵌进 HTML：
          //   · 不依赖 iframe 的 base 地址，一定显示
          //   · 也不额外开一条静态文件路由（那会多一个可被遍历的读文件入口）
          // 图片就在草稿目录里，路径已经过 drafts/ 范围校验，不存在越界读取。
          const inlined = await inlineLocalImages(html, dir)

          // ── 包成完整文档（2026-12-10 加）──
          //
          // format.py 的产物是**片段**（一个 <section>），不是完整网页。
          // 直接塞进 iframe srcDoc，浏览器会自动补 html/body，
          // 但补出来的 body 没有高度，内部内容撑不开 —— 表现为
          // 「预览框很高，内容只占上面一截」。
          //
          // 这里显式补 <!doctype> + html/body 并给足高度，
          // 让正文按真实高度铺开，外部容器负责滚动。
          // viewport meta 也要有，否则手机模式下字号会被当成桌面页缩小。
          const doc = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
            + '<meta name="viewport" content="width=device-width, initial-scale=1">'
            + '<style>html,body{margin:0;padding:0;background:transparent}'
            + 'body{-webkit-text-size-adjust:100%}</style>'
            + '</head><body>' + inlined.html + '</body></html>'
          // 源正文（「复制正文」按钮用）：直接把渲染用的那份 Markdown 带回去，
          // 省得前端再开一条读文件的接口
          let sourceText = ''
          try { sourceText = await readFile(src, 'utf8') } catch { /* 读不到就不带 */ }
          return json({
            ok: true,
            html: doc,
            sourceText,
            source: src.slice(WORKSPACE.length + 1),
            log,
            images: inlined.info
          })
        } catch (error) {
          lastError = error
        }
      }
      try { await unlink(outPath) } catch { /* 忽略 */ }
      return json({
        ok: false,
        error: '排版失败：' + String((lastError && lastError.message) || lastError || ''),
        log: String((lastError && lastError.stdout) || '').split('\n').filter(Boolean).slice(-8)
      }, 500)
    }
  })

  // ── 执行台账（2026-11-28 加）────────────────────────────────────
  //
  // GET /api/workbench/run-logs?days=1&limit=30  → 最近执行记录
  //
  // 为什么单独一条路由而不是并进 /api/workbench/drafts：
  //   台账是「定时任务跑没跑」的记录，跟草稿不是一个东西，
  //   也不该跟着草稿列表一起被频繁拉取（草稿页 3 秒刷一次）。
  //   单独一条，只有首页/概览需要时才请求。
  connection.fetch.register({
    path: '/api/workbench/run-logs',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      const url = new URL(request.url, 'http://x')
      const days = Math.max(0, Math.min(30, Number(url.searchParams.get('days')) || 1))
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 30))

      const args = ['-X', 'utf8', RUN_LOG_SCRIPT, 'list', '--json', '--limit', String(limit)]
      if (days > 0) args.push('--days', String(days))

      let lastError
      for (const python of PY_CANDIDATES) {
        try {
          const { stdout } = await execFileAsync(
            python, args,
            { timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, cwd: WORKSPACE }
          )
          const text = String(stdout || '').trim()
          const line = text.split('\n').filter(Boolean).pop() || '{}'
          const parsed = JSON.parse(line)
          return json(Object.assign({ today: localDate() }, parsed))
        } catch (error) {
          lastError = error
        }
      }
      // 台账读不到不该让首页报错 —— 返回空列表 + 提示，界面照常显示
      return json({
        ok: true,
        empty: true,
        runs: [],
        warning: '台账读取失败：' + String((lastError && lastError.message) || lastError || 'unknown')
      })
    }
  })

  // 公众号爆文库：GET 读快照（列表页首屏就有数据），POST 触发一次采集
  //
  // 为什么不做成「打开就自动抓」：22 个分类串行要 98 秒、且是付费额度，
  // 每次进素材库都抓一遍既慢又费钱。榜单每天 18:30 才更新一次，
  // 同一天抓第二次拿到的还是一模一样的数据 —— 所以只给手动按钮 + 快照缓存。
  connection.fetch.register({
    path: '/api/workbench/gzh',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      if (request.method === 'POST') {
        let body = {}
        try { body = await request.json() } catch { /* 空 body 合法：全量抓 */ }
        const r = await runGzhFetch({
          days: body && body.days,
          categories: body && body.categories
        })
        return json(Object.assign({ today: localDate() }, r), r.ok ? 200 : 500)
      }
      return viralGet(request, GZH_SNAPSHOT_PATH, '公众号爆文')
    }
  })

  // 小红书爆文库：GET 读快照 / POST 采集。与 /gzh 同构。
  connection.fetch.register({
    path: '/api/workbench/xhs',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      if (request.method === 'POST') {
        let body = {}
        try { body = await request.json() } catch { /* 空 body 合法：全量抓 */ }
        const r = await runXhsFetch({
          days: body && body.days,
          categories: body && body.categories
        })
        return json(Object.assign({ today: localDate() }, r), r.ok ? 200 : 500)
      }
      return viralGet(request, XHS_SNAPSHOT_PATH, '小红书爆文')
    }
  })


  // 手动采集：热点是动态的，同一天可以重复抓，覆盖当天归档
  connection.fetch.register({
    path: '/api/workbench/fetch',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      const r = await runMaterialsFetch()
      return json(Object.assign({ today: localDate(), scheduleHour: FETCH_HOUR }, r),
                  r.ok ? 200 : 500)
    }
  })

  // 手动投料：用户贴一段文字 / 传截图 → 落盘 → 由界面触发 Agent 分析
  connection.fetch.register({
    path: '/api/workbench/inbox',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json()
        const text = String((body && body.text) || '').trim()
        const images = Array.isArray(body && body.images) ? body.images : []
        if (!text && images.length === 0) {
          return json({ ok: false, error: '文字和图片至少给一样' }, 400)
        }
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
        const dir = join(WORKSPACE, 'materials', 'inbox')
        await mkdir(dir, { recursive: true })
        const saved = []
        for (let i = 0; i < images.length; i++) {
          const img = images[i] || {}
          const m = String(img.dataUrl || '').match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i)
          if (!m) continue
          const buf = Buffer.from(m[2], 'base64')
          if (buf.length > 12 * 1024 * 1024) continue          // 单张上限 12MB
          const ext = m[1].toLowerCase().replace('jpeg', 'jpg')
          const name = `${stamp}-${i + 1}.${ext}`
          const full = join(dir, name)
          await writeFile(full, buf)
          saved.push({ name, path: full, bytes: buf.length, original: String(img.name || '') })
        }
        const record = { id: stamp, createdAt: new Date().toISOString(), text, images: saved, dir }
        await writeFile(join(dir, stamp + '.json'), JSON.stringify(record, null, 2), 'utf8')
        return json({ ok: true, record })
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    }
  })

  // 自检：数据层是否可达
  connection.fetch.register({
    path: '/api/workbench/health',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const res = await callDb({ op: 'counts' })
        return json({ ok: true, db: DB_SCRIPT, counts: res.counts })
      } catch (error) {
        return json({ ok: false, error: String(error?.message ?? error), db: DB_SCRIPT }, 500)
      }
    }
  })

  // ── 生图工作台 ──────────────────────────────────────────────────────
  //
  // 与公众号那套的关系：**同一份 SQLite、同一套鉴权路由机制，另外三个表**。
  // 生图与写稿是两条流水线，共用宿主能力，不共用业务表。

  // 1) 归一化索引：风格 324 / 图型 161 / 色卡 36 / 角色。
  //    路径解析（gallery 相对路径 → 技能根相对路径）只在 image-gen.py 里做一次，
  //    界面与生成器共用，避免两处各写一套换算而慢慢漂移。
  connection.fetch.register({
    path: '/api/workbench/image-catalog',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      // ?layout=SC-001 → 只回这一个图型的完整资料（中英原文 + 实际会追加的后缀）。
      // 挂在这里而不是新开路由：161 个图型原文共 165 KB，全塞进初始索引会让首屏包体翻倍，
      // 而用户一次只看一个。
      const reqUrl = new URL(request.url, 'http://x')
      // ?decision=FA-018&model=… → 能力判定（要不要特征词 / 要不要垫图）。
      // 界面在选中风格后自动查这个，不该让人点按钮才看得到。
      const decisionStyle = reqUrl.searchParams.get('decision')
      if (decisionStyle) {
        if (!/^[A-Za-z]{2}-\d{3}$/.test(decisionStyle)) {
          return json({ ok: false, error: 'bad style id' }, 400)
        }
        const args = ['decision', '--style', decisionStyle]
        const mdl = reqUrl.searchParams.get('model')
        if (mdl) args.push('--model', mdl)
        try {
          return json(lastJson(await execPython(IMAGE_GEN_SCRIPT, args, 30000)))
        } catch (error) {
          return json({ ok: false, error: String((error && error.message) || error) }, 404)
        }
      }
      const layoutId = reqUrl.searchParams.get('layout')
      if (layoutId) {
        if (!/^[A-Za-z]{2}-\d{3}$/.test(layoutId)) {
          return json({ ok: false, error: 'bad layout id' }, 400)
        }
        try {
          const out = await execPython(IMAGE_GEN_SCRIPT, ['layout', '--id', layoutId], 30000)
          return json(lastJson(out))
        } catch (error) {
          return json({ ok: false, error: String((error && error.message) || error) }, 404)
        }
      }
      // 指纹变了就作废缓存 —— 技能更新后不必重启 DSH（见 catalogFingerprint）
      const catalogFp = catalogFingerprint()
      if (imageCatalogCache && imageCatalogCacheKey === catalogFp) return json(imageCatalogCache)
      try {
        const out = await execPython(IMAGE_GEN_SCRIPT, ['catalog'], 60000)
        const catalog = lastJson(out)
        if (catalog && catalog.ok) {
          imageCatalogCache = catalog
          imageCatalogCacheKey = catalogFp
        }
        return json(catalog)
      } catch (error) {
        return json({ ok: false, error: String((error && error.message) || error),
                      skillRoot: imageSkillRoot() }, 500)
      }
    }
  })

  // 2) 图片二进制。浏览器读不到宿主磁盘，必须由这里读出来。
  //    from=skill 读技能安装目录（编号参考图、图型缩略图、色卡），
  //    from=workspace 读工作区（生成物）。
  //    ⚠️ 两个根都要做越界检查——只查一个根等于没查。
  connection.fetch.register({
    path: '/api/workbench/image-asset',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const u = new URL(request.url, 'http://x')
        const rel = u.searchParams.get('p') || ''
        const from = u.searchParams.get('from') || 'skill'
        const bases = { skill: imageSkillRoot(), workspace: WORKSPACE }
        const base = bases[from]
        if (!base) return new Response('bad origin', { status: 400 })
        const full = resolve(base, rel)
        if (full !== base && !full.startsWith(base + sep)) {
          return new Response('forbidden', { status: 403 })
        }
        const ext = full.slice(full.lastIndexOf('.')).toLowerCase()
        const buf = await readFile(full)
        // 技能参考图在一次安装内是不可变的，让浏览器缓存住：
        // 风格库一屏几十张缩略图，每次开面板都重新读盘会很钝。
        // 生成物（workspace）不缓存——同一个 job 目录可能被重跑覆盖。
        const cc = from === 'skill' ? 'public, max-age=3600' : 'no-cache'
        return new Response(buf, {
          headers: { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': cc }
        })
      } catch (error) {
        return new Response('not found', { status: 404 })
      }
    }
  })

  // 3) 生图任务：GET 列表（连资产与用量一起给，界面只轮询这一个口），
  //    POST action=preview 只组提示词，action=enqueue 入队。
  connection.fetch.register({
    path: '/api/workbench/image-jobs',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          const u = new URL(request.url, 'http://x')
          const jobId = u.searchParams.get('id')
          const reaped = await reapStaleImageJobs()
          const jr = await callImageDb({ op: 'image-list-jobs', limit: 60 })
          const ar = await callImageDb(jobId
            ? { op: 'image-list-assets', jobId: Number(jobId), limit: 40 }
            : { op: 'image-list-assets', limit: 120 })
          let usage = null
          try { usage = await callImageDb({ op: 'image-usage' }) } catch { /* 用量拿不到不算失败 */ }
          return json({ ok: true, jobs: jr.jobs || [], assets: ar.assets || [], usage, reaped })
        }

        const body = await request.json()
        const action = body.action || 'enqueue'

        // 删除：数据库删行 + 回收磁盘文件。两者缺一都会留下垃圾 ——
        // 只删库会留下看不见的孤儿 PNG，只删文件会让列表里挂着打不开的条目。
        if (action === 'delete-asset') {
          const r = await callImageDb({ op: 'asset-delete', assetId: Number(body.assetId || 0) })
          if (!r.ok) return json(r, 400)
          const filesRemoved = await removeAssetFiles(r.files)
          // 任务的最后一张被删掉时，连产物目录一起清（里面还有 generation.log）
          if (r.jobRemoved) await removeJobDirs([r.jobId])
          imageCatalogCache = null
          return json({ ok: true, filesRemoved, jobRemoved: !!r.jobRemoved })
        }
        if (action === 'delete-series') {
          const r = await callImageDb({ op: 'series-delete', seriesId: Number(body.seriesId || 0) })
          if (!r.ok) return json(r, 400)
          const filesRemoved = await removeAssetFiles(r.files)
          await removeJobDirs(r.jobIds)
          imageCatalogCache = null
          return json({ ok: true, filesRemoved, jobCount: r.jobCount })
        }

        // ── 主题润色：**只返回建议，由界面让用户确认** ──
        // 必须放在组提示词之前：润色不需要风格/图型，还没选风格时也该能用。
        // 自动替换主题等于把用户写的东西悄悄改掉 —— 那比不润色更糟，
        // 用户会以为"模型理解错了"，而其实是我们在中途换掉了他的输入。
        if (action === 'polish-theme') {
          const src = String(body.theme || '').trim()
          if (!src) return json({ ok: false, error: 'theme required' }, 400)
          try {
            return json(lastJson(await execPython(
              IMAGE_GEN_SCRIPT, ['polish', '--theme', src], 90000)))
          } catch (error) {
            return json({ ok: false, error: String((error && error.message) || error) }, 500)
          }
        }

        // ── 文章拆解：读一篇草稿，产出一句封面画面描述 ──
        // 和 polish-theme 一样是「只给建议」的定位，但输入完全不同：
        // 润色拿的是用户已经想好的主题，拆解拿的是**整篇文章**，要通读后从零提炼。
        // 拆出来的东西由界面直接写进主题框，用户看过再点生成 —— 不自动出图。
        if (action === 'article-brief') {
          const id = String(body.draftId || '').trim()
          if (!id) return json({ ok: false, error: 'draftId required' }, 400)
          // 正文走 @文件 而不是 --text：一篇三千字的文章塞进 argv 会撞 Windows 的
          // 32767 字符上限（见 execPython 里的 argvLen 守卫），且路径写进日志更好排查。
          // callDb 返回的**已经是解析好的对象**，不能再套 lastJson ——
          // lastJson 期望字符串，收到对象会 String() 成 "[object Object]"，
          // 然后在 JSON.parse 里炸出「"[object Object]" is not valid JSON」。
          const listed = await callDb({ op: 'list-drafts' })
          const draft = (listed.drafts || []).find((d) => String(d.id) === id)
          if (!draft) return json({ ok: false, error: `草稿 #${id} 不存在` }, 404)
          // 服务端也拦一道：界面已经过滤过下拉选项，但请求体是浏览器发来的，
          // 不能只靠界面。未完成的稿子正文还会被改写，做封面是白花钱。
          if (!articleReady(draft)) {
            return json({ ok: false,
              error: `这篇正文还没写完（当前 ${draft.status}），等写完定稿后再来拆封面` }, 400)
          }
          const rel = String(draft.path || '').trim().replace(/\\/g, '/').replace(/\/$/, '')
          if (!rel) return json({ ok: false, error: `草稿 #${id} 还没有草稿目录` }, 400)
          // 正文取 draft.md 优先，退回 article.md —— 与 draft-content 的 GET 一致
          let textPath = ''
          for (const cand of ['draft.md', 'article.md']) {
            const abs = resolve(WORKSPACE, rel, cand)
            if (abs !== WORKSPACE && !abs.startsWith(WORKSPACE + sep)) continue
            if (existsSync(abs)) { textPath = `${rel}/${cand}`; break }
          }
          if (!textPath) return json({ ok: false, error: '这篇还没有正文（找不到 draft.md）' }, 400)
          try {
            const r = lastJson(await execPython(
              IMAGE_GEN_SCRIPT, ['article-brief', '--text', '@' + textPath], 90000))
            // 把草稿标题一并带回去，界面据此显示「拆自《…》」
            r.draftId = id
            r.title = String(draft.title || '')
            return json(r)
          } catch (error) {
            return json({ ok: false, error: String((error && error.message) || error) }, 500)
          }
        }

        // 提示词只在 Python 里组一次，preview 与真实出图共用，避免两套模板
        const built = lastJson(await execPython(IMAGE_GEN_SCRIPT, previewArgsFor(body), 60000))

        if (action === 'preview') return json(built)

        if (!String(body.theme || '').trim()) {
          return json({ ok: false, error: 'theme required' }, 400)
        }
        if (!body.styleId && !body.noStyle) {
          return json({ ok: false, error: 'styleId required（先到风格库选一个编号）' }, 400)
        }

        const saved = await callImageDb({
          op: 'image-enqueue',
          theme: String(body.theme).trim(),
          styleId: body.styleId,
          layoutId: body.layoutId || null,
          colorId: body.colorId || null,
          promptZh: built.promptZh,
          promptEn: built.promptEn,
          refPath: built.refPath || null,
          assetRefPaths: built.assetRefs || [],
          params: {
            mode: built.mode || body.mode || 'pure-image',
            ratio: body.ratio || '', whitespace: body.whitespace || '',
            mood: body.mood || '', subject: body.subject || '',
            textReq: body.textReq || '', constraint: body.constraint || '',
            fusionOn: !!body.fusionOn, sceneStyle: body.sceneStyle || '',
            noStyle: !!body.noStyle,
            textLayout: body.textLayout || '',
            outMode: body.outMode || '',
            redraw: !!body.redraw,
            // 封面回写：只有「文章封面 + 选了某篇文章」才带这两个字段。
            // 存在 params_json 里而不是给 image_assets 加列 —— 回写是**任务的意图**，
            // 不是图的属性；加列等于让每张图都背一个「我是不是封面」的冗余标记。
            // 真正的消费方是 image-gen.py 的 _write_back_from_job。
            draftId: body.draftId ? String(body.draftId) : '',
            coverWriteBack: !!body.coverWriteBack
          },
          model: built.model,
          size: body.size || built.size,
          quality: body.quality || built.quality,
          withRef: body.withRef !== false,
          arms: body.arms === 'both' ? 'both' : (body.withRef === false ? 'text' : 'ref'),
          note: body.note || null
        })
        if (!saved.ok) return json(saved, 400)
        // 同时给出 jobId：调用方不必猜 id 藏在返回结构的哪一层。
        // 少给这一个字段，就会有人写成 `r.jobId` 拿到 undefined —— 已经踩过。
        return json({ ok: true, jobId: saved.job.id, job: saved.job,
                      promptZh: built.promptZh, promptEn: built.promptEn })
      } catch (error) {
        return json({ ok: false, error: String((error && error.message) || error) }, 500)
      }
    }
  })

  // 生成切入角度 + 作者人设 + 观点（对标文章 → 创作台，2026-11-28）。
  // 独立路由，不并进 image-jobs：这是「同步调文本模型」，不是「生图任务」，
  // 混进 image-jobs 会让前端调 /api/workbench/image 时 404（前端原本没有这个路径，
  // 这里单独开一条干净的）。
  connection.fetch.register({
    path: '/api/workbench/gen-angle',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json().catch(() => ({}))
        const topic = String(body.topic || '').trim()
        const thesis = String(body.thesis || '').trim()
        if (!topic) return json({ ok: false, error: 'topic required' }, 400)
        const material = String(body.material || '').trim()
        return json(lastJson(await execPython(
          IMAGE_GEN_SCRIPT, ['gen-angle', '--topic', topic,
            '--thesis', thesis, '--material', material.slice(0, 5000)], 90000)))
      } catch (error) {
        return json({ ok: false, error: String((error && error.message) || error) }, 500)
      }
    }
  })

  // 4) 真正出图。**这一步是异步的**：单张 30–70 秒，不能挂在请求里等。
  //    起一个后台进程，界面靠轮询 image-jobs 看状态。
  connection.fetch.register({
    path: '/api/workbench/image-run',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        const body = await request.json()
        const jobId = Number(body.jobId || 0)
        if (!jobId) return json({ ok: false, error: 'jobId required' }, 400)
        const taken = await callImageDb({ op: 'image-take', jobId })
        if (!taken.ok) return json(taken, 400)
        const pid = spawnImageGenerator(jobId)
        return json({ ok: true, jobId, pid })
      } catch (error) {
        return json({ ok: false, error: String((error && error.message) || error) }, 500)
      }
    }
  })

  // 6) 资产库（角色 / 道具 / 场景）。
  //    数据源是**技能自带的 custom_library_manager**（全局配置 ~/.handraw-style/config.json
  //    + 外部图库目录 + library.json），**不落 SQLite** —— 同一份资产存两处，迟早对不上。
  //    这里只做转发：init 挂载目录、save 把工作区里的生成物归档进去。
  connection.fetch.register({
    path: '/api/workbench/image-assets',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          return json(lastJson(await execPython(IMAGE_GEN_SCRIPT, ['assets'], 60000)))
        }
        // 请求体解析单独兜住：上传的商品图可能很大，解析失败时要给出**能指向原因**的报错，
        // 而不是让它掉进下面的 catch 变成一句笼统的 500。
        let body
        try {
          body = await request.json()
        } catch (e) {
          return json({
            ok: false,
            error: '请求体不是合法 JSON（上传图片时通常是体积过大）',
            detail: String((e && e.message) || e)
          }, 400)
        }
        const action = body.action || ''
        const KNOWN_ACTIONS = ['init', 'save', 'upload']

        if (action === 'init') {
          const dir = String(body.path || '').trim()
          if (!dir) return json({ ok: false, error: 'path required' }, 400)
          const out = lastJson(await execPython(
            IMAGE_GEN_SCRIPT, ['asset-init', '--path', dir], 120000))
          imageCatalogCache = null
          return json(out)
        }

        if (action === 'save') {
          const category = String(body.category || '')
          const name = String(body.name || '').trim()
          if (!['characters', 'props', 'scenes'].includes(category)) {
            return json({ ok: false, error: 'bad category' }, 400)
          }
          if (!name) return json({ ok: false, error: 'name required' }, 400)
          // 生成物的 relPath 是相对工作区的，先转绝对路径并做越界检查，再交给技能的数据层
          const abs = resolve(WORKSPACE, String(body.relPath || ''))
          if (abs !== WORKSPACE && !abs.startsWith(WORKSPACE + sep)) {
            return json({ ok: false, error: 'forbidden' }, 403)
          }
          // save_asset 会转 webp、写外部图库、同步镜像并刷新画廊
          const out = lastJson(await execPython(IMAGE_GEN_SCRIPT,
            ['asset-save', '--category', category, '--name', name, '--image', abs], 120000))
          return json(out)
        }

        // 删除自建资产：复用技能自带 delete_asset（它会同步 library.json、镜像与画廊）
        if (action === 'remove') {
          const id = String(body.id || '').trim().toUpperCase()
          if (!/^[A-Z]{2,3}-\d{3}$/.test(id)) return json({ ok: false, error: 'bad asset id' }, 400)
          const out = lastJson(await execPython(
            IMAGE_GEN_SCRIPT, ['asset-delete', '--id', id], 120000))
          imageCatalogCache = null
          return json(out)
        }

        // 「本次上传」参考图：商品图 / 临时参考图。
        // **与「存入资产库」是两件事**：这里只落盘到工作区的一个临时目录，不进图库、不进索引、
        // 不进挑选器。电商单品图这种「就用这一次」的素材不该污染长期资产库。
        if (action === 'upload') {
          const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(body.data || ''))
          if (!m) return json({ ok: false, error: 'data 必须是 dataURL 图片' }, 400)
          const ext = m[1].toLowerCase().replace('jpeg', 'jpg')
          const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64')
          if (!buf.length) return json({ ok: false, error: '图片是空的' }, 400)
          if (buf.length > 12 * 1024 * 1024) return json({ ok: false, error: '图片过大（上限 12MB）' }, 400)
          const dir = join(WORKSPACE, 'image-studio', '_uploads')
          await mkdir(dir, { recursive: true })
          // 文件名只保留中文/字母/数字/点/横线，长度截断 —— 不信任浏览器给的名字
          const stem = String(body.name || 'upload').replace(/\.[a-z0-9]+$/i, '')
            .replace(/[^\w\u4e00-\u9fa5.-]/g, '_').slice(0, 36) || 'upload'
          const file = join(dir, `${Date.now()}-${stem}.${ext}`)
          await writeFile(file, buf)
          return json({ ok: true, relPath: relative(WORKSPACE, file).split(sep).join('/'),
                        bytes: buf.length, name: stem })
        }

        // 走到这里说明 action 不认识。**最常见的原因是 node 半没重启**：
        // 客户端 bundle 会随页面刷新更新，而 node 半是 DSH 启动时载入的 ——
        // 于是界面是新的、服务端是旧的，表现就是「界面有按钮、点了报 unknown action」。
        // 所以这里把已知动作和该怎么做都写出来，别让人对着三个字猜。
        return json({
          ok: false,
          error: 'unknown action: ' + (action || '(空)'),
          knownActions: KNOWN_ACTIONS,
          hint: '如果你刚更新过插件：请**完全退出 DSH 再启动**（只刷新页面不够 —— node 半不会重新载入）。'
        }, 400)
      } catch (error) {
        return json({ ok: false, error: String((error && error.message) || error) }, 500)
      }
    }
  })

  // 7) 漫画流：一次创作 = 一组分镜。
  //    拆解（确定性切分）与执行（一个进程跑完整组）都在 Python 侧，
  //    这里只负责把分镜写成任务、把跑批进程拉起来。
  //    ⚠️ 确定性切分解决不了「一句话拆 5 个场景」——那是语义创作，得让 Agent 做；
  //       拆不够时 sp.meta.short 为真，界面据此提示，而不是假装拆成功了。
  connection.fetch.register({
    path: '/api/workbench/image-series',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        if (request.method === 'GET') {
          const u = new URL(request.url, 'http://x')
          const id = u.searchParams.get('id')
          return json(await callImageDb(id
            ? { op: 'series-get', seriesId: Number(id) }
            : { op: 'series-list', limit: 20 }))
        }

        const body = await request.json()
        const action = body.action || 'preview'

        if (action === 'run') {
          const sid = Number(body.seriesId || 0)
          if (!sid) return json({ ok: false, error: 'seriesId required' }, 400)
          return json({ ok: true, seriesId: sid, pid: spawnSeriesRunner(sid) })
        }

        // 插图回写：把这一篇文章已经出完的图按 panel 顺序摆成 imgs/img-NN，
        // 再交给 finalize.py 替换正文占位符 + 重排版。
        // **必须放在 sourceText 那些分支之前** —— 回写只看 draftId，不需要原文；
        // 放在后面会被「sourceText required」拦住，而那跟回写毫无关系。
        if (action === 'illustrate-writeback') {
          const did = String(body.draftId || '').trim()
          if (!did) return json({ ok: false, error: 'draftId required' }, 400)
          const r = lastJson(await execPython(
            IMAGE_GEN_SCRIPT, ['illustrate-writeback', '--draft', did], 200000))
          return json(r, r.ok ? 200 : 400)
        }

        // sourceText **不能在这里就拦** —— 显式面板（客户端已经把分镜拆好了：
        // 智能分镜、电商配方的多图）根本不需要原文，它把每一格的文字直接交过来。
        // 原来这道检查挡在所有分支前面，于是「用智能分镜拆完再开始创作」
        // 必然报 sourceText required：明明分镜就在手上，却被告知「先贴文案」。
        const source = String(body.sourceText || '').trim()

        // 文章配图：sourceText 可以是「选了某篇草稿」而不是用户贴的文案。
        // 在这里统一解析成正文 —— 下面所有分支（确定性切分 / 智能分镜 / 建系列）
        // 都只认 sourceText，**不为文章单开一条路**，否则多一条就多一份会走偏的逻辑。
        // 只读正文，不改草稿；分镜拆完由用户看过再决定出图。
        let articleSource = ''
        if (body.draftId && !source) {
          const listed = await callDb({ op: 'list-drafts' })
          const draft = (listed.drafts || []).find((d) => String(d.id) === String(body.draftId))
          if (!draft) return json({ ok: false, error: `草稿 #${body.draftId} 不存在` }, 404)
          if (!articleReady(draft)) {
            return json({ ok: false,
              error: `这篇正文还没写完（当前 ${draft.status}），等写完定稿后再来拆分镜` }, 400)
          }
          const rel = String(draft.path || '').trim().replace(/\\/g, '/').replace(/\/$/, '')
          if (!rel) return json({ ok: false, error: '这篇还没有草稿目录' }, 400)
          for (const cand of ['draft.md', 'article.md']) {
            const abs = resolve(WORKSPACE, rel, cand)
            if (abs === WORKSPACE || !abs.startsWith(WORKSPACE + sep)) continue
            if (!existsSync(abs)) continue
            try {
              articleSource = String(await readFile(abs, 'utf8')).trim()
            } catch { articleSource = '' }
            break
          }
          if (!articleSource) {
            return json({ ok: false, error: '这篇还没有正文（找不到 draft.md）' }, 400)
          }
        }
        const srcText = source || articleSource

        // 分镜的两种来源：
        //   · 显式面板 —— 电商详情页多图：**配方是技能自带的 EC 图型序列**，
        //     商品信息不是要"切开的文本"，而是要"换图型逐一呈现的内容"，
        //     所以由客户端给出每张的文案 + 图型，不走文本切分。
        //   · 文本切分 —— 漫画流：按空行段落 / 句子确定性拆分。
        const explicit = Array.isArray(body.panels)
          ? body.panels.filter((p) => p && String(p.text || '').trim()) : null
        let panels, splitMeta
        if (explicit && explicit.length) {
          panels = explicit.map((p, i) => ({
            index: i + 1,
            // 对白**并入画面描述**：技能侧的提示词只有一个「主题」入口，
            // 不为它新开通道；要显示的字就写成这一格的内容要求。
            // 客户端已经把「要不要画进格子」决定过了，这里只负责转成文本。
            // 去掉画面描述末尾已有的句号再拼，否则会出现「生活。。画面里」
            text: String(p.text).replace(/[。.]$/, '') + (String(p.dialogue || '').trim()
              ? '。画面里要显示这句对白：「' + String(p.dialogue).trim() + '」' : ''),
            layoutId: p.layoutId || ''
          }))
          splitMeta = { source: 'recipe', produced: panels.length,
                        requested: panels.length, short: false, auto: false }
          if (action === 'preview') {
            return json({ ok: true, panels: panels.map((p) => p.text), meta: splitMeta,
                          layoutIds: panels.map((p) => p.layoutId) })
          }
        } else {
          // 只有这条路才真的需要原文 —— 检查放在需要它的地方。
          // **必须判 srcText 不是 source**：选了文章时正文在 articleSource 里，
          // source 一直是空的。判 source 会让「用文章拆分镜」永远被这句拦住，
          // 而它恰恰是唯一不需要手贴文案的场景。
          if (!srcText) {
            return json({ ok: false, error: 'sourceText required（先贴商品信息 / 文案）' }, 400)
          }
          // 拆解两条路线，**由调用方选**，不在这里替它决定：
          //   默认 = 确定性切分：免费、可复现，但只会在已有句子边界上切。
          //   smart = 语义分镜：让文本模型理解内容后重新组织每一格画面，
          //           能处理「一句话要拍五格」（确定性拆解这时会 meta.short）。
          const splitArgs = ['split', '--text', srcText, '--count', String(body.count || 0)]
          if (body.smart) splitArgs.push('--smart')
          // 语义分镜要走一次文本模型，30 秒不够（实测单次可到 20 秒以上，
          // 内容长时更久），失败会表现为「拆解失败」而不是超时，很难查。
          const sp = lastJson(await execPython(IMAGE_GEN_SCRIPT, splitArgs,
                                                body.smart ? 120000 : 30000))
          if (action === 'preview') return json(sp)
          if (!sp.ok) return json(sp, 400)
          panels = (sp.panels || []).map((t, i) => ({ index: i + 1, text: t, layoutId: '' }))
          splitMeta = sp.meta || {}
        }
        if (!panels.length) return json({ ok: false, error: '内容为空，拆不出分镜' }, 400)
        if (!body.styleId) return json({ ok: false, error: 'styleId required（先选风格）' }, 400)

        // 2) 组词：只为拿 model / size / 解析后的资产垫图；参数转发与单图共用同一份
        // 主题**必须有值**：显式面板路径（智能分镜 / 电商配方）可能没有 sourceText，
        // 这时用第一格的文字当代表。给空串会让组词直接失败，表现为
        // 「开始创作报错」但看不出跟分镜有关。
        const themeForBuild = srcText || String((panels[0] && panels[0].text) || '').slice(0, 200)

        // 人物一致性锚点：cast 是智能分镜提炼出的**全片固定外形**。
        // 并进系列 constraint 就够了 —— 每格任务的 params 是整组共享的
        // （image-db.py: `params_json = s["params_json"]`），8 格自动全带上，
        // 不用改逐格注入。不加角色资产时，这是防「同一个人每格长得不一样」的兜底。
        const castText = (Array.isArray(body.cast) ? body.cast : [])
          .filter((c) => c && String(c.name || '').trim() && String(c.desc || '').trim())
          .map((c) => String(c.name).trim() + '（' + String(c.desc).trim() + '）')
          .join('；')
        const fullConstraint = [String(body.constraint || '').trim(),
                                castText ? '全片人物形象固定为：' + castText : '']
          .filter(Boolean).join('；')

        const built = lastJson(await execPython(IMAGE_GEN_SCRIPT, previewArgsFor(
          Object.assign({}, body, { theme: themeForBuild, constraint: fullConstraint })), 60000))

        // 3) 建系列 + 写分镜任务
        const created = await callImageDb({
          op: 'series-create',
          title: body.title || '', sourceText: srcText,
          panelTotal: panels.length, splitMeta,
          styleId: body.styleId, colorId: body.colorId || null, layoutId: body.layoutId || null,
          params: {
            mode: built.mode || body.mode || 'pure-image',
            ratio: body.ratio || '', whitespace: body.whitespace || '',
            mood: body.mood || '', subject: body.subject || '',
            // 用合并后的 constraint（含人物锚点）：只改组词那处的话，
            // 会出现「预览里有、每格真出图没有」——正是这次要修的问题。
            textReq: body.textReq || '', constraint: fullConstraint,
            fusionOn: !!body.fusionOn, sceneStyle: body.sceneStyle || '',
            noStyle: !!body.noStyle,
            textLayout: body.textLayout || '',
            outMode: body.outMode || '',
            redraw: !!body.redraw,
            // 文章配图的出处与回写意图：跟着系列参数走，自动复制到每一镜任务上
            // （image-db.py 的 series-panels 是整份 params_json 下发的）。
            // 出完图由 image-gen.py write-back-illustrations 按 draftId 找回来。
            draftId: body.draftId ? String(body.draftId) : '',
            role: body.draftId ? 'article-illustration' : '',
            illustrationWriteBack: !!(body.draftId && body.illustrationWriteBack)
          },
          withRef: body.withRef !== false,
          assetRefPaths: built.assetRefs || [],
          model: built.model, size: built.size, quality: built.quality
        })
        if (!created.ok) return json(created, 400)
        const sid = created.series.id
        const queued = await callImageDb({
          op: 'series-panels', seriesId: sid, panels
        })
        if (!queued.ok) return json(queued, 400)
        return json({ ok: true, seriesId: sid, panelCount: panels.length,
                      meta: splitMeta, short: !!splitMeta.short })
      } catch (error) {
        return json({ ok: false, error: String((error && error.message) || error) }, 500)
      }
    }
  })

  // 5) 计费账本：接口没有配额端点（/v1/models 与配额接口都是 404），只能本地记。
  connection.fetch.register({
    path: '/api/workbench/image-usage',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bad = rejected(request)
      if (bad !== undefined) return json({ ok: false, error: 'unauthorized' }, bad)
      try {
        return json(await callImageDb({ op: 'image-usage' }))
      } catch (error) {
        return json({ ok: false, error: String((error && error.message) || error) }, 500)
      }
    }
  })

  // 每日自动采集热点（只在 DSH 运行期间有效）
  ensureTodayArchive(ctx)
}
