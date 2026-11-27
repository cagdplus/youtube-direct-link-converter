<div align="center">

# YouTube Direct Link Converter

**把你的服务器变成 YouTube 直链生成器。**<br>
粘贴链接 → 生成一条直链 → 发给任何人，打开即播。<br>
**对方不用装软件、不用登录、不用开代理。**

[![Node](https://img.shields.io/badge/Node.js-18%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
![deps](https://img.shields.io/badge/npm%20依赖-0-brightgreen)
![formats](https://img.shields.io/badge/缓存格式-HLS%20%7C%20DASH%20%7C%20mp4-c96442)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/自托管-单文件服务-c96442)](#快速开始)

简体中文 · [English](README.en.md)

</div>

---

## 它解决的问题

你在 YouTube 上看到一个视频想分享给朋友。你发过去链接，然后就开始了：

> "打不开啊" · "要装什么？" · "我这儿要开代理才行" · "广告太多了" · "一直在转圈"

这个项目让这些对话消失。你的服务器帮朋友把视频取回来，他们只是打开一个**你自己域名下的普通网页**。

```
你                          你的服务器                      你的朋友
粘贴 YouTube 链接    →    解析 + 提前缓存视频     →    打开链接，直接看
                          (你发链接时就开始了)          零安装 · 免登录 · 无代理 · 无广告
```

---

## 截图

| 首页：生成直链 | 播放页：即点即看 |
|:---:|:---:|
| ![首页](screenshots/home.png) | ![播放页](screenshots/watch.png) |

---

## 四个关键优势

**1. 收到链接的人零门槛**

对方拿到的是 `https://你的域名/watch?id=xxx`，一个普通网页。手机、电脑、平板，任何浏览器打开就能看，240p 到 1080p 随意切。不装 App、不注册、**不需要代理**——网络受限地区的朋友也能直连畅看。

**2. 发链接的瞬间就开始预热缓存**

大多数中转服务是等人点开才现拉流，于是朋友对着转圈等。这个项目在你**生成链接的同时**就在后台下载视频了。等对方点开，热门视频通常已经缓存完毕，全程从你的服务器本地直出，完整看完不卡顿。已缓存的分片和实时拉取的分片还会自动混流拼接，不用等全部下载完才能播。

缓存覆盖 **HLS 分片 / DASH 分离轨合并 / 渐进式 mp4** 三种格式，按画质自动择优，无需任何配置。

**3. 云服务器上真的能跑**

这是大多数同类方案的死亡点。数据中心 IP 访问 YouTube 会被风控拦下来，弹 *"Sign in to confirm you're not a bot"*，Invidious、Piped 这些成熟的替代前端都在这上面大面积翻车。

本项目走 **YouTube TV 客户端接口 + 本地解密 JS 签名**，绕开了 WEB 客户端那套风控，**不需要 po_token**。随便一台 VPS 就能稳定解析。

**4. 网址和数据都归你**

公共实例说没就没，网址今天能用明天被墙。这个跑在**你自己的域名**下，想换域名改一个环境变量就行。搭配 Cloudflare Tunnel 对外时服务只监听 `127.0.0.1`，公网只看得到 CF 边缘地址，**源站 IP 不暴露**。没有第三方 CDN、没有追踪脚本、没有广告，前端资源全部自托管。

---

## 完整特性

**分享体验**
- 输入格式全兼容：`watch?v=`、`youtu.be`、`shorts`、`embed`、`live`、裸 11 位 ID
- 一键复制可分享直链，同时触发缓存预热
- 播放页自带 hls.js 播放器，240p / 360p / 480p / 720p / 1080p 药丸式切换
- 深浅色主题，移动端自适应

**缓存引擎：三层格式覆盖，自动选最优**

服务会按画质从高到低自动挑缓存方式，你什么都不用配：

| 优先级 | 格式 | 怎么做 | 什么时候用 |
|---|---|---|---|
| 1 | **HLS 分片** | 分片级缓存 + 本地/实时混流 | 视频有 HLS 变体时（多数情况） |
| 2 | **DASH 分离轨** | 视频轨 + 音频轨**并发下载**，ffmpeg `-c copy` 无损合并 | 无 HLS，但 DASH 能给更高画质 |
| 3 | **渐进式 mp4** | 整文件流式缓存 | 前两者都没有时兜底 |

- **HLS 分片级缓存 + 混流**：已缓存分片走本地，未缓存分片实时回源，边界自动插 `#EXT-X-DISCONTINUITY`。热门视频二次观看秒开，也不重复消耗 YouTube 带宽
- **DASH 分离轨合并缓存**：YouTube 的高清流是视频、音频分开的。这里把两轨**并发**拉取（音频轨不占用额外时间，总耗时等于视频轨单轨时间），再用 ffmpeg `-c copy` 秒级 remux 成一个带 `+faststart` 的 mp4。**这让没有 HLS 的视频也能缓存到 720p 有声版本**，而不是被迫退回 360p
- **渐进式 mp4 兜底**：部分老视频（实测 Gangnam Style、Despacito 等）只有渐进式 mp4，自动走整文件流式缓存，支持 Range 断点续传，播放器无感切换
- **智能择优**：DASH 只在画质确实高于渐进式 mp4 时才启用，否则直接下合体文件更省事
- **缓存完成即解锁高清**：DASH 合并完成后播放页**增量补出**高清按钮，不打断你正在看的内容
- **断点续传 + 失败重试**：中断后按已下载字节续传，不会清空重下；最多 6 次重试并自动跟随直链重定向
- **LRU 自动淘汰**：配额可配，写满自动清理最旧的
- **重启自恢复**：服务重启后未完成的下载任务自动续上，已合并完成的直接识别为 ready

**运维友好**
- 单个 Node.js 服务，**零 npm 依赖**，无数据库
- 端口、缓存目录、缓存配额、公开域名全部环境变量可调
- 只监听 `127.0.0.1`，天然适合放在 Cloudflare Tunnel 或 Nginx 后面
- 可选配置 YouTube cookie 进一步降低风控命中率（不配也能用）

---

## 快速开始

**环境要求**

- Node.js 18+（仅用内置模块）
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) 在 PATH 中（或用 `YTDLP` 指定路径）
- [ffmpeg](https://ffmpeg.org/) 在 PATH 中 —— **DASH 分离轨合并需要**（只做 `-c copy` 无损 remux，不转码）。不装也能跑，只是无 HLS 的视频会退回渐进式 mp4 的较低画质

**跑起来**

```bash
git clone https://github.com/cagdplus/youtube-direct-link-converter.git
cd youtube-direct-link-converter
node server.js
# 打开 http://localhost:8787
```

就这样，没有 `npm install`。

**环境变量**

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口（只绑 `127.0.0.1`，公网请走反向代理） |
| `PUBLIC_BASE` | `http://localhost:8787` | 对外域名，用于拼装可分享直链，如 `https://yt.example.com` |
| `YT_COOKIES` | 空（匿名） | YouTube cookie 文件路径（Netscape 格式），可选 |
| `YTDLP` | `yt-dlp` | yt-dlp 可执行文件路径 |
| `YTPROXY_CACHE_DIR` | `./ytproxy-cache` | 缓存目录 |
| `YTPROXY_CACHE_LIMIT_MB` | `6144` | LRU 缓存配额（MB） |

> 想让朋友拿到的链接是你的域名，**必须设 `PUBLIC_BASE`**，否则复制出来的是 `localhost`。

**Cookie（可选，但建议配）**

匿名模式就能用。配上登录 cookie 能明显降低被风控的概率：

1. 浏览器装 **Get cookies.txt LOCALLY** 扩展
2. 打开 youtube.com 登录后，导出 Netscape 格式的 `cookies.txt`
3. 设 `YT_COOKIES=/path/to/cookies.txt`，重启服务

cookie 一般能撑几个月。过期后服务会退回匿名模式或解析失败，重新导一份就行。

---

## 生产部署

**systemd**

```ini
[Unit]
Description=ytproxy
After=network.target

[Service]
Environment=PATH=/usr/local/bin:/root/.local/bin
Environment=YT_COOKIES=/etc/ytproxy/cookies.txt
Environment=PUBLIC_BASE=https://yt.example.com
Environment=YTPROXY_CACHE_DIR=/var/lib/ytproxy/cache
ExecStart=/usr/bin/node /opt/ytproxy/server.js
Restart=always

[Install]
WantedBy=multi-user.target
```

**对外暴露**

服务只监听 `127.0.0.1`，**不要直接把端口开到公网**。两个推荐方案：

- **Cloudflare Tunnel**（推荐）：不用开任何入站端口，源站 IP 不暴露，自动 HTTPS
- **Nginx 反向代理** + Let's Encrypt

---

## 架构

```
访客浏览器
   │  https://your.domain/watch?id=xxx
   ▼
你的服务器（Node.js + yt-dlp + ffmpeg）
   ├── /api/info        视频信息 JSON（标题 / 时长 / 清晰度 / DASH 轨组合…）
   ├── /api/cache       缓存进度查询
   ├── /api/cache/start 触发缓存预热
   ├── /stream          HLS 清单（已缓存分片 → 本地，未缓存 → 实时回源）
   ├── /hls/            分片实时中转
   ├── /cache-seg/      缓存分片本地直出
   ├── /direct          mp4 直链代理 / 本地缓存直出（含 DASH 合并产物，支持 Range）
   ├── /thumb           缩略图代理（YouTube 图床在部分地区被墙）
   └── 磁盘缓存         三层格式择优，LRU 淘汰，重启自动恢复下载任务
         ├── HLS 分片   分片文件 + 混流清单
         ├── DASH 合并  视频轨 ‖ 音频轨 并发下载 → ffmpeg -c copy → 单 mp4
         └── 渐进 mp4   整文件（断点续传）
   │
   ▼
YouTube（TV 客户端接口，本地解密 JS 签名）
```

---

<details>
<summary><b>踩坑实录</b>（点开看，帮你少走弯路）</summary>

开发过程中真实踩过的坑，都已修复。如果你要改这个项目，这些值得先看一眼：

- **渐进式 mp4 直链 403 / `web_embedded` SABR 限制**：无 cookie 匿名解析时，`yt-dlp -g` 拿到的 itag 18 直链容易返回 403，需要走 `web_embedded`；但 YouTube 对 `web_embedded` 启用 SABR 实验后会丢掉 DASH 分离轨（如 136/140）。因此现改为：DASH 分离流及带 cookie 的直链优先走默认 client（与 `/api/info` 一致），格式缺失或受限时再自动回退 `web_embedded`
- **YouTube 更新播放器脚本导致解析全挂**：遇到 `Requested format is not available` 且日志里出现 JS challenge 报错（如 `TypeError: ... is not a function`）时，优先升级 `yt-dlp`（如 `pipx upgrade yt-dlp` 或 `yt-dlp -U`）
- **数据中心 IP 被风控**（*"Sign in to confirm you're not a bot"*）：TV 客户端 + 本地解 JS 签名可绕过，不需要 po_token
- **HTML 必须显式发 `no-cache`**：只发 `Content-Type` 的响应按 RFC 9111 属于 *heuristically cacheable*，浏览器会自行缓存旧页面。表现是你修好了 bug，用户点旧链接还是看到旧版。先查 `Cache-Control` 和 `cf-cache-status`，`DYNAMIC` 就说明刷 CDN 缓存是白费功夫
- **`p.finally(...)` 后面必须链 `.catch(() => {})`**：`finally` 返回的新 promise 会继承 rejection，只在原 promise 上 catch 不够——yt-dlp 报错时会 unhandled rejection 直接崩掉整个服务
- **JS 模板字符串里的正则要写双反斜杠**（`\\d` 而不是 `\d`），否则浏览器实收的是 `d+`，匹配全部失效。自查方法：`curl` 线上页面 grep 一下正则，看浏览器实际收到什么
- **前端资源一律自托管**：原版引 jsdelivr 的 hls.js，在被墙的网络里 `window.Hls` 直接 undefined，播放页全废。hls.js 已下到仓库里由服务自己发
- **headless Chromium 不带 H.264/AAC 解码器**：无头浏览器里播放器只转圈是**假问题**，真机正常。一行判据：`MediaSource.isTypeSupported('video/mp4;codecs="avc1.42001E,mp4a.40.2"')` 返回 false 就是环境缺解码器，别去怀疑文件或代码。同类症状别名：`bufferAddCodecError`（hls.js）、`DEMUXER_ERROR_NO_SUPPORTED_STREAMS`（原生 video）
- **部分视频没有 HLS**：优先走 DASH 分离轨合并（能拿到 720p 有声），再退回渐进式 mp4 整文件缓存；三者都没有才提示暂不支持缓存
- **ffmpeg 输出文件必须以 `.mp4` 结尾**：否则 ffmpeg 无法按扩展名推断容器格式，合并直接失败。临时文件也要带扩展名
- **DASH 别串行下两轨**：音频轨排在视频轨后面会白等一段时间。并发下载后总耗时 = 视频轨单轨时间，进度以视频轨字节为准（音频轨只刷活跃时间戳，不参与百分比）
- **重试不要清空已下载文件**：早期版本 force 重试会删目录重下，100MB 白下。改成按已下载字节 Range 续传
- **`itag 18` 不是纯音频**：它是 360p 音视频合一文件（80MB+），比纯音频轨 140（21MB）大 4 倍。想省时间该选分离的音频轨，不是下合体文件

</details>

---

## 免责声明

本项目靠 **YouTube TV 客户端接口 + 本地解密 JS 签名** 绕过数据中心 IP 的风控。**这个前提是 TV 端这条路径还没被官方围堵**——哪天 YouTube 调整策略把它堵上，本项目可能随时失效。我们不承诺任何版本的长期可用性，也没有精力持续跟进对抗。

请自行评估风险，遵守当地法律法规和 YouTube 服务条款，**仅限个人自用 / 学习研究场景**。本项目与 YouTube、Google 无任何关联，不提供付费服务，不保证稳定性。

## License

[AGPL-3.0](LICENSE) · Copyright © 2026 [cagdplus](https://github.com/cagdplus)
