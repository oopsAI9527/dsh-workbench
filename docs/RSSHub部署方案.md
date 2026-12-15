# RSSHub 部署方案（扩展体育/娱乐等无 RSS 站点）

> **版本**：v1
> **日期**：2026-11-24
> **目标**：为「资讯雷达」补上虎扑、懂球帝、豆瓣小组、微博热搜等**没有官方 RSS** 的来源
> **状态**：待确认后实施

---

## 一、为什么需要 RSSHub

### 现状：官方 RSS 已大面积失效

实测 40+ 个国内体育/娱乐 RSS 地址，**只有 3 个可用**：

| 可用 | 不可用 |
|---|---|
| 中新网体育 | 新浪体育（内容停在 2018 年） |
| 中新网文化 | 新浪 NBA / 新浪娱乐（接口返回空） |
| 豆瓣影评 | 界面娱乐（`cid` 参数无效，返回财经内容） |
| | 凤凰、网易、央视、光明网、环球网、体坛、1905、时光网…（全部 404） |

### RSSHub 能补什么

[RSSHub](https://github.com/DIYgod/RSSHub) 是开源 RSS 生成器，把**没有 RSS 的网站**转成标准 RSS：

| 想要的内容 | RSSHub 路由 | 说明 |
|---|---|---|
| 虎扑步行街 | `/hupu/bbs` | 体育/生活讨论 |
| 虎扑新闻 | `/hupu/news` | 体育新闻 |
| 懂球帝 | `/dongqiudi/news` | 足球垂直 |
| 微博热搜 | `/weibo/search/hot` | 全站热点 |
| 微博用户 | `/weibo/user/:uid` | 指定博主 |
| 豆瓣小组 | `/douban/group/:id` | 小组讨论 |
| 知乎热榜 | `/zhihu/hotlist` | 知乎热点 |
| B站热门 | `/bilibili/hot-search` | 视频热点 |
| 抖音 | `/douyin/trending` | 抖音热点 |

---

## 二、两种部署方式对比

你的机器：**Docker 29.8.2 已装但引擎未启动**，**Node v24.19.0 可用**。

| 方式 | 优点 | 缺点 | 推荐度 |
|---|---|---|---|
| **A. Docker 部署** | 官方推荐、环境隔离、升级简单 | 要先启动 Docker Desktop（占内存约 1-2G） | ⭐⭐⭐ |
| **B. 源码运行（Node）** | 不用 Docker、启动快、内存小 | 要 `npm install`（依赖较多）、升级需手动 | ⭐⭐ |

**建议方式 A（Docker）**：RSSHub 官方主推，且有现成镜像，出问题好排查。

---

## 三、方式 A：Docker 部署（推荐）

### 步骤 1：启动 Docker Desktop

你机器上 Docker 已安装但引擎未运行，先手动启动 Docker Desktop。

验证：
```powershell
docker ps
```
能返回表头（不是报错）就说明引擎起来了。

### 步骤 2：拉取并启动 RSSHub

```powershell
docker run -d --name rsshub -p 1200:1200 `
  -e CACHE_EXPIRE=1800 `
  -e NODE_ENV=production `
  --restart unless-stopped `
  diygod/rsshub:latest
```

参数说明：
- `-p 1200:1200` — 端口映射，RSSHub 监听 1200
- `CACHE_EXPIRE=1800` — 缓存 30 分钟（减少对源站的请求压力）
- `--restart unless-stopped` — 开机自启，崩溃自动重启

### 步骤 3：验证

浏览器打开 `http://localhost:1200`，能看到 RSSHub 首页即成功。

测试一个路由：
```
http://localhost:1200/hupu/news
```

### 步骤 4：加入资讯雷达

在 `user_sources.opml` 加：
```xml
<outline type="rss" text="虎扑新闻" xmlUrl="http://localhost:1200/hupu/news" />
<outline type="rss" text="懂球帝" xmlUrl="http://localhost:1200/dongqiudi/news" />
<outline type="rss" text="知乎热榜" xmlUrl="http://localhost:1200/zhihu/hotlist" />
```

---

## 四、方式 B：源码运行（不装 Docker 时用）

```powershell
# 1. 克隆（注意：你机器访问 GitHub 可能受限，见下方"网络问题"）
git clone https://github.com/DIYgod/RSSHub.git C:\data\rsshub
cd C:\data\rsshub

# 2. 装依赖（pnpm 是官方推荐的包管理器）
npm i -g pnpm
pnpm install

# 3. 启动
pnpm dev
```

默认监听 `http://localhost:1200`。

> ⚠️ **网络问题**：之前实测你的机器 `git clone github.com` 会 TLS 失败。这条路可能走不通，除非代理正常。**所以更推荐方式 A（Docker 镜像可从国内镜像站拉）**。

---

## 五、Docker 拉取慢怎么办

国内拉 Docker Hub 常超时，配置镜像加速：

**Docker Desktop → Settings → Docker Engine**，加入：
```json
{
  "registry-mirrors": [
    "https://docker.mirrors.ustc.edu.cn",
    "https://hub-mirror.c.163.com"
  ]
}
```
保存后重启 Docker。

> 注：以上镜像站可用性会变，失效时搜「docker 镜像加速 2026」找当前可用的。

---

## 六、我这边要改的地方（部署完成后）

| 文件 | 改动 |
|---|---|
| `user_sources.opml` | 加 RSSHub 路由地址（`http://localhost:1200/xxx`） |
| `gen-rss.py` | **无需改动** —— RSSHub 输出的是标准 RSS，现有解析逻辑直接能吃 |

**这是 RSSHub 最大的好处：对工作台零侵入**，它只是个"RSS 生成器"，产物与普通 RSS 完全一样。

---

## 七、注意事项

### 1. RSSHub 路由会失效

RSSHub 的路由依赖目标网站结构，网站改版就会失效。表现为：
- 返回 404 / 502
- 返回空列表
- 返回错误信息 HTML

**应对**：`gen-rss.py` 已有降级（单源失败跳过，不阻断整体）。失效的路由去 [RSSHub 文档](https://docs.rsshub.app) 查新写法。

### 2. 部分路由需要配置

有些路由要求：
- **微博**：需要 cookie（`WEIBO_COOKIE` 环境变量）
- **知乎**：部分需要 cookie
- **B站**：部分需要 cookie

配置方式（Docker 启动时加环境变量）：
```powershell
docker run -d --name rsshub -p 1200:1200 `
  -e CACHE_EXPIRE=1800 `
  -e WEIBO_COOKIE="你的cookie" `
  --restart unless-stopped `
  diygod/rsshub:latest
```

### 3. 不是所有站点都能用

RSSHub 覆盖广但不是万能。实测国内一些站点（如小红书、抖音的部分路由）风控严，可能不稳定。

### 4. 合规边界

RSSHub 抓的是**公开网页**，不做登录绕过、不破解反爬。但：
- 请求频率要克制（`CACHE_EXPIRE` 设 30 分钟，别设太小）
- 内容仅本地素材用，不对外分发
- 遵守目标站点的 robots 和条款

---

## 八、实施步骤

1. **你**：启动 Docker Desktop，验证 `docker ps` 正常
2. **你**：拉取并启动 RSSHub（上面步骤 2）
3. **你**：浏览器验证 `http://localhost:1200` 能打开
4. **我**：实测几个路由（虎扑/懂球帝/知乎热榜）是否可用
5. **我**：把验证可用的路由加进 `user_sources.opml`
6. **我**：跑一次采集，验证端到端

---

## 九、如果你不想装 RSSHub

那当前 13 个源就是上限了。体育/娱乐只有：
- 中新网体育（体育新闻）
- 中新网文化（文娱/文化）
- 豆瓣影评（影视评论）

**够用但不丰富** —— 缺少虎扑那种讨论性内容、缺少明星八卦、缺少微博热搜的即时性。

要不要装，你根据内容需求定。

---

## 十、额外建议：也可以用 redfox 补

你已经有 redfox key（在 `aws.env` 里，`bench-collect.py` 在用）。redfox 的爆文库支持：
- 公众号 10w+ 榜（22 分类）
- 小红书爆款（25 分类）

**娱乐类**如果 redfox 的小红书分类里有「影视娱乐」，可能比 RSSHub 更省事。要不要我先查一下 redfox 有没有体育/娱乐相关数据？
