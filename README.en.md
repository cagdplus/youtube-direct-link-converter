<div align="center">

# YouTube Direct Link Converter

**Turn your server into a YouTube direct-link generator.**<br>
Paste a link → get a shareable URL → send it to anyone. It just plays.<br>
**No app to install. No login. No VPN.**

[![Node](https://img.shields.io/badge/Node.js-18%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
![deps](https://img.shields.io/badge/npm%20deps-0-brightgreen)
![formats](https://img.shields.io/badge/cache-HLS%20%7C%20DASH%20%7C%20mp4-c96442)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/self--hosted-single%20service-c96442)](#quick-start)

[简体中文](README.md) · English

</div>

---

## The problem

You find a video worth sharing. You send the link. Then the replies start:

> "Doesn't load for me" · "What do I need to install?" · "I need a VPN for that" · "So many ads" · "It's just spinning"

This project makes those replies go away. Your server fetches the video on your friend's behalf, and all they open is **a normal web page on your own domain**.

```
You                        Your server                     Your friend
paste a YouTube link   →   resolve + pre-cache        →   opens the link, watches
                           (starts the moment              nothing installed · no login
                            you generate the link)         no VPN · no ads
```

---

## Screenshots

| Home: generate a link | Player: click and watch |
|:---:|:---:|
| ![home](screenshots/home.png) | ![player](screenshots/watch.png) |

---

## Why this one

**1. Zero friction for whoever gets the link**

They receive `https://your.domain/watch?id=xxx` — an ordinary web page. Phone, laptop, tablet, any browser, 240p through 1080p on a tap. No app, no account, **no VPN**, so it works for people on restricted networks too.

**2. Caching starts when you create the link, not when they click**

Most relay setups wait for a viewer to arrive, then start pulling the stream — which is why the viewer sits there watching a spinner. This one starts downloading in the background **the moment you generate the link**. By the time your friend opens it, a popular video is usually fully cached and served straight off your disk, start to finish, no stalling. Cached and live segments are stitched together automatically, so playback never has to wait for the full download.

Caching covers **HLS segments, merged DASH tracks, and progressive mp4**, picked automatically by quality with nothing to configure.

**3. It actually works on a cloud server**

This is where most alternatives die. Datacenter IPs get flagged by YouTube's bot checks — *"Sign in to confirm you're not a bot"* — and that's exactly what breaks Invidious and Piped instances at scale.

This project uses the **YouTube TV client API with locally-decrypted JS signatures**, sidestepping the WEB client's bot checks entirely. **No po_token required.** Any cheap VPS resolves reliably.

**4. Your domain, your data**

Public instances vanish without warning, and their URLs get blocked. This one runs on **your own domain** — switching domains is a single environment variable. Behind Cloudflare Tunnel the service binds to `127.0.0.1` only, so the public internet sees a CF edge address and **your origin IP stays hidden**. No third-party CDN, no tracking scripts, no ads; every frontend asset is served locally.

---

## Features

**Sharing**
- Accepts every URL shape: `watch?v=`, `youtu.be`, `shorts`, `embed`, `live`, or a bare 11-character ID
- One click copies the shareable link and kicks off cache warming
- Built-in hls.js player with 240p / 360p / 480p / 720p / 1080p quality pills
- Light and dark themes, responsive on mobile

**Cache engine: three formats, best one picked automatically**

The service walks down this list by quality and picks the best available. Nothing to configure:

| Priority | Format | How | When |
|---|---|---|---|
| 1 | **HLS segments** | Segment-level cache with local/live mixing | Video has HLS variants (most cases) |
| 2 | **DASH split tracks** | Video + audio tracks fetched **in parallel**, merged losslessly with ffmpeg `-c copy` | No HLS, but DASH offers higher quality |
| 3 | **Progressive mp4** | Whole-file streaming cache | Neither of the above exists |

- **Segment-level HLS caching with live mixing**: cached segments come off local disk, uncached ones stream from YouTube in real time, with `#EXT-X-DISCONTINUITY` inserted at the boundary. Rewatches start instantly and don't re-spend YouTube bandwidth
- **DASH split-track merging**: YouTube serves high-quality streams as separate video and audio tracks. Both are downloaded **concurrently** (the audio track adds no wall-clock time, so total duration equals the video track alone), then remuxed in seconds via ffmpeg `-c copy` into a single `+faststart` mp4. **This gets HLS-less videos up to 720p with audio** instead of settling for 360p
- **Progressive mp4 fallback**: some older videos (Gangnam Style and Despacito, verified) offer only a progressive mp4. Those fall back to whole-file caching with Range resume support, transparent to the player
- **Smart selection**: DASH merging kicks in only when it actually beats the progressive mp4 on quality — otherwise grabbing the pre-muxed file is simpler
- **High quality unlocks on completion**: once the DASH merge finishes, the player page **adds** the high-quality button without interrupting what you're watching
- **Resume and retry**: interrupted downloads resume from the byte offset instead of starting over, with up to 6 retries and automatic direct-link redirect following
- **LRU eviction**: configurable quota, oldest entries dropped when full
- **Crash-safe**: unfinished downloads resume automatically after a restart; already-merged files are recognized as ready

**Operations**
- One Node.js service, **zero npm dependencies**, no database
- Port, cache directory, cache quota, and public domain all configurable via environment
- Binds `127.0.0.1` only — designed to sit behind Cloudflare Tunnel or Nginx
- Optional YouTube cookie support to reduce bot-check hits further (works fine without it)

---

## Quick start

**Requirements**

- Node.js 18+ (built-in modules only)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) on your PATH (or point `YTDLP` at it)
- [ffmpeg](https://ffmpeg.org/) on your PATH — **required for DASH track merging** (only does a lossless `-c copy` remux, no transcoding). Optional: without it, HLS-less videos fall back to the lower-quality progressive mp4

**Run it**

```bash
git clone https://github.com/cagdplus/youtube-direct-link-converter.git
cd youtube-direct-link-converter
node server.js
# open http://localhost:8787
```

That's it. No `npm install`.

**Environment variables**

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8787` | Listen port (binds `127.0.0.1` only; use a reverse proxy for public access) |
| `PUBLIC_BASE` | `http://localhost:8787` | Public origin used to build shareable links, e.g. `https://yt.example.com` |
| `YT_COOKIES` | empty (anonymous) | Path to a YouTube cookie file in Netscape format, optional |
| `YTDLP` | `yt-dlp` | Path to the yt-dlp executable |
| `YTPROXY_CACHE_DIR` | `./ytproxy-cache` | Cache directory |
| `YTPROXY_CACHE_LIMIT_MB` | `6144` | LRU cache quota in MB |

> **Set `PUBLIC_BASE`** if you want shareable links to carry your domain — otherwise you'll be copying `localhost` URLs.

**Cookies (optional, recommended)**

Anonymous mode works. Adding a logged-in cookie noticeably reduces bot-check hits:

1. Install the **Get cookies.txt LOCALLY** browser extension
2. Sign in on youtube.com, export `cookies.txt` in Netscape format
3. Set `YT_COOKIES=/path/to/cookies.txt` and restart

Cookies usually last a few months. Once expired, the service falls back to anonymous mode or fails to resolve — just export a fresh copy.

---

## Deployment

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

**Exposing it**

The service listens on `127.0.0.1` only. **Don't open the port to the internet directly.** Two good options:

- **Cloudflare Tunnel** (recommended): no inbound ports, origin IP stays hidden, HTTPS handled for you
- **Nginx reverse proxy** with Let's Encrypt

---

## Architecture

```
Visitor's browser
   │  https://your.domain/watch?id=xxx
   ▼
Your server (Node.js + yt-dlp + ffmpeg)
   ├── /api/info        video metadata JSON (title / duration / qualities / DASH pair…)
   ├── /api/cache       cache progress
   ├── /api/cache/start trigger cache warming
   ├── /stream          HLS manifest (cached segments → local, rest → live)
   ├── /hls/            live segment relay
   ├── /cache-seg/      cached segments served locally
   ├── /direct          mp4 proxy / local cache passthrough (incl. merged DASH, Range-capable)
   ├── /thumb           thumbnail proxy (YouTube's image CDN is blocked in some regions)
   └── disk cache       three-tier format selection, LRU eviction, jobs resume on restart
         ├── HLS segs   segment files + mixed manifest
         ├── DASH merge video ‖ audio fetched in parallel → ffmpeg -c copy → single mp4
         └── prog mp4   whole file (Range resume)
   │
   ▼
YouTube (TV client API, JS signatures decrypted locally)
```

---

<details>
<summary><b>Gotchas we hit</b> (click to expand — save yourself the debugging)</summary>

Real bugs from building this, all fixed. Worth skimming if you plan to modify the code:

- **Progressive mp4 403 vs. `web_embedded` SABR limits**: without cookies, `yt-dlp -g` for progressive itag 18 can return 403 unless using `web_embedded`, whereas YouTube's SABR-only experiment on `web_embedded` drops DASH split tracks (e.g. 136/140). DASH caching and cookie-authenticated `/direct` requests now use the default client (matching `/api/info`) and automatically fall back to `web_embedded` when formats are missing or restricted
- **YouTube player JS updates breaking extraction**: if `/api/info` starts failing with `Requested format is not available` alongside JS challenge errors (e.g. `TypeError: ... is not a function`), upgrade `yt-dlp` first (`pipx upgrade yt-dlp` or `yt-dlp -U`)
- **Datacenter IPs get bot-checked** (*"Sign in to confirm you're not a bot"*): the TV client plus locally-decrypted JS signatures gets around it, no po_token needed
- **HTML must send explicit `no-cache`**: a response carrying only `Content-Type` is *heuristically cacheable* under RFC 9111, so browsers cache stale pages on their own. Symptom: you ship a fix, users on old links still see the old build. Check `Cache-Control` and `cf-cache-status` before purging a CDN — `DYNAMIC` means the edge never cached it and purging is pointless
- **`p.finally(...)` needs a trailing `.catch(() => {})`**: the promise `finally` returns inherits the rejection, so catching on the original isn't enough. A yt-dlp error became an unhandled rejection that took down the whole service
- **Regexes inside JS template literals need doubled backslashes** (`\\d`, not `\d`), or the browser receives `d+` and every match silently fails. Verify by `curl`-ing the live page and grepping for the regex to see what the browser actually gets
- **Self-host your frontend assets**: the original loaded hls.js from jsdelivr, and on networks where that's blocked `window.Hls` is undefined and the player page is dead. hls.js now ships in the repo and is served by the app
- **headless Chromium has no H.264/AAC decoders**: a spinning player in a headless browser is a **false alarm** — real devices play fine. One-line check: if `MediaSource.isTypeSupported('video/mp4;codecs="avc1.42001E,mp4a.40.2"')` is false, your environment lacks the codecs; don't go hunting through your files or code. Aliases of the same symptom: `bufferAddCodecError` (hls.js), `DEMUXER_ERROR_NO_SUPPORTED_STREAMS` (native video)
- **Some videos have no HLS at all**: those try DASH split-track merging first (which reaches 720p with audio), then fall back to whole-file mp4 caching. Only when all three are unavailable does the UI report that caching isn't supported
- **ffmpeg output must end in `.mp4`**: otherwise ffmpeg can't infer the container format from the extension and the merge fails outright. The temp file needs the extension too
- **Don't download DASH tracks serially**: queueing audio behind video wastes wall-clock time. Fetched in parallel, total duration equals the video track alone; progress is tracked off video bytes (the audio track only refreshes the liveness timestamp, it doesn't feed the percentage)
- **Retries must not wipe partial downloads**: an early version deleted the directory on forced retry, throwing away 100MB. Now it resumes from the byte offset via Range
- **`itag 18` is not an audio-only track**: it's a 360p muxed file (80MB+), four times the size of the standalone audio track 140 (21MB). To save time, pick the split audio track, not the pre-muxed file

</details>

---

## Disclaimer

This project relies on the **YouTube TV client API plus locally-decrypted JS signatures** to get around datacenter-IP bot checks. **That depends on the TV path not being locked down** — the day YouTube closes it, this project may stop working. We can't promise long-term availability for any version, and we don't have the bandwidth to keep playing cat and mouse.

Assess the risks yourself, follow your local laws and YouTube's Terms of Service, and keep this to **personal, self-hosted, educational use**. This project is not affiliated with YouTube or Google, sells nothing, and guarantees no uptime.

## License

[AGPL-3.0](LICENSE) · Copyright © 2026 [cagdplus](https://github.com/cagdplus)
