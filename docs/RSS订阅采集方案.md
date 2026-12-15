# 新闻聚合 skill 对接方案（news-aggregator-skill → 墨鱼工作台）

> **版本**：v1
> **日期**：2026-11-23
> **目标**：把开源 skill `news-aggregator-skill` 装进技能包，采集它 44+ 信源的数据，通过一个**对接层**转成结构化素材卡，进工作台「每日热榜」快照（`materials.snapshot.json`），供选题流水线直接使用。
> **状态**：方案待确认后实施

---

## 一、为什么是这个方案

### 背景

现有 `gen-materials.py` 只有 7 个平台热榜（头条/百度/抖音/微博/知乎/AI·热点/AI·资讯），每天约 1400 条，**全是「标题 + 热度 + 链接」，没有正文、没有作者、没有发布时间**。这是"创作素材单薄"的根因。

### 开源项目定位

`news-aggregator-skill`（github.com/cclank/news-aggregator-skill）是一个**标准 Agent skill**：
- 44+ 信源（科技/AI/中文深度/国际新闻/播客/随笔）
- 支持 OPML 自定义订阅任意 RSS 源
- 依赖极轻（只有 `requests` + `beautifulsoup4`，`--deep` 全文才需要 Playwright）
- `--no-save` 时直接输出 JSON 到 stdout，便于对接

### 关键结论

它**本身可以直接装进技能包**，通过 OPML 配信源就能采集。但它产出的是「给人读的报告」，而工作台要的是「能进选题流水线的结构化素材卡」。所以需要写一个**对接层**，做字段归一化 + 写入快照。

---

## 二、数据流设计

```
news-aggregator-skill（已安装的 skill）
   │  Agent 调用：python scripts/fetch_news.py --source user --no-save
   │  或直接调它的 rss_parser.fetch_rss_feed()
   ▼
JSON（stdout，字段：source/title/url/heat/time/content）
   │
   ▼
对接层 gen-rss.py（新写）
   │  ① 字段归一化 → 映射成 materials 的 row 结构
   │  ② 复用 guess_tracks 打赛道标签
   │  ③ 合并进 materials.snapshot.json 的 byDate 归档
   ▼
materials.snapshot.json（现有快照，sourceType=rss 区分）
   │
   ▼
选题流水线（topic-pipeline）→ 选题库 → 写作
```

---

## 三、字段映射（对接层核心）

`fetch_news.py` 输出的 JSON item → `materials` 的 row：

| fetch_news.py 字段 | materials row 字段 | 转换规则 |
|---|---|---|
| `source` | `platform` | 直接映射（信源名当平台名） |
| `title` | `title` | 直接映射 |
| `url` | `url` | 直接映射；空则留空 |
| `heat` | `hot` | 归一化：去掉 "X points"/"X stars" 等后缀，只留数字；纯数字保留 |
| `time` | `published`（新增） | 归一化："Today"/"实时"/"Hot" → 空；时间戳 → `YYYY-MM-DD HH:MM` |
| `content` | `content`（新增） | 直接映射；无则空（只有 `--deep` 才有） |
| — | `sourceType` | 写死 `"rss"`，区分热榜 |
| — | `urlKind` | 有 url 则 "原文"，否则 "无" |
| — | `key` | `f"{source}@rss#{n}"`（独立命名空间，不与热榜 key 冲突） |
| — | `date` | 采集当天日期 |
| — | `rank` | 该信源内的序号 |
| — | `tracks` | 复用 `guess_tracks(title)` 打赛道标签 |

**新增字段说明**（materials row 目前没有，需扩展 schema）：
- `sourceType`：`"hot"`（热榜，默认）或 `"rss"`（RSS 订阅）
- `content`：正文摘要（事实锚点，写作时直接用）
- `published`：发布时间（时效判断用）

---

## 四、对接层设计（gen-rss.py）

### 定位

`tools/gen-rss.py`，与 `gen-materials.py` 平级。职责单一：**调用 news-aggregator-skill 的采集能力 → 归一化 → 写快照**。

### 关键设计点

1. **复用而不是重写**：直接 `import` news-aggregator-skill 的 `rss_parser.fetch_rss_feed`，不复制它的抓取逻辑（避免"两处各写一份"漂移，这是本仓库反复踩过的坑）。

2. **信源配置存 settings 表**：`rssFeeds` 配置项（JSON 数组），形如：
   ```json
   [{"name": "少数派", "url": "https://sspai.com/feed"},
    {"name": "InfoQ中文", "url": "https://www.infoq.cn/feed.xml"}]
   ```
   复用 `appconfig.get("rssFeeds")` 读取，界面可配置。

3. **兼容两种采集方式**：
   - 方式一（推荐）：调 `rss_parser.fetch_rss_feed(url, name, limit)` 直接抓 RSS
   - 方式二：调 news-aggregator-skill 内置的 `fetch_user_feeds`（读 OPML）

4. **复用现有归档**：`_keep_days()` 滚动归档、按日期合并、平台级覆盖，全部复用 `gen-materials.py` 的逻辑。

---

## 五、首批信源清单（按赛道）

| 赛道 | 信源 | RSS 地址 | 说明 |
|---|---|---|---|
| 深度/常青 | 少数派 | `https://sspai.com/feed` | 效率/工具/方法论 |
| 深度/常青 | InfoQ 中文 | `https://www.infoq.cn/feed.xml` | 技术深度（news-aggregator 已内置） |
| 科技/AI | 36氪 | `https://36kr.com/feed` | 商业科技 |
| 科技/AI | 量子位 | RSSHub 生成 | AI 垂直 |
| 社会/民生 | 澎湃新闻 | RSSHub 生成 | 时政社会 |
| 财经 | 华尔街见闻 | news-aggregator 内置 | 财经快讯 |

> 注：地址实施时逐个实测（RSS 地址会变）。news-aggregator-skill 已内置的源（少数派/InfoQ/华尔街见闻/36氪/HN 等）直接复用它的 key，不用自己配。

---

## 六、改动清单

| 文件 | 改动 |
|---|---|
| **安装** | 把 news-aggregator-skill 装进技能目录（`$DSH_HOME/skills/news-aggregator-skill`） |
| `tools/gen-rss.py` | **新建**：对接层 |
| `tools/appconfig.py` | 无改动（复用 `get()` 读 `rssFeeds`） |
| `tools/gen-materials.py` | 无改动（gen-rss 独立运行，产出合并进同一快照） |
| `tools/gen-catalog.py` | 把 RSS 数据并入 client.js 快照（如果走快照注入） |
| `lib/client.template.js` | 热榜页识别 `sourceType=rss` 的素材（可选，先不做界面） |
| `materials.snapshot.json` 结构 | row 扩展 `sourceType`/`content`/`published` 三个字段 |

---

## 七、实施步骤

1. **安装 skill**：下载 news-aggregator-skill 到技能目录
2. **验证独立采集**：`python scripts/fetch_news.py --source sspai --no-save` 看 JSON 输出
3. **写 gen-rss.py**：对接层，先接 3-5 个源
4. **验证入库**：产出合并进快照，`sourceType=rss` 的素材能被选题流水线识别
5. **跑通选题**：RSS 素材进选题库，验证「带正文」对写作的改善
6. **后续扩展**：信源慢慢加，界面可配置

---

## 八、风险与边界

- **RSS 地址会变**：订阅源可能改版/失效。对接层要有降级（单个源失败跳过，不阻断整体）
- **字段不统一**：news-aggregator 的 `heat`/`time` 格式混乱（"X points"/"Today"/时间戳混用），对接层必须归一化
- **正文非全文**：部分 RSS 只给摘要（150 字），对事实锚点够用，但不是全文。要全文走 `--deep`（需 Playwright）
- **依赖**：`requests` + `beautifulsoup4`（很轻）；`--deep` 才需要 Playwright（可选）
- **版权**：RSS 内容只做本地素材，不对外分发，与现有采集一致

---

## 九、验收标准

1. `python tools/gen-rss.py` 能拉 3+ 个源的条目，每条带 `title + url + content（或摘要）`
2. 产出合并进 `materials.snapshot.json`，不破坏现有 7 平台热榜数据
3. `sourceType=rss` 的素材能被选题流水线识别「有正文」
4. 写作时 RSS 素材的 `content` 能直接作为事实锚点
