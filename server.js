// ytproxy - YouTube 无广告免登录播放直链服务
// 基于 yt-dlp 解析 + HLS/直链中转
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const cache = require('./cache');

const PORT = process.env.PORT || 8787;
// 可选：YouTube 登录 cookie（Netscape 格式），降低风控命中率；不配置则匿名解析
const COOKIES = process.env.YT_COOKIES || '';
function cookieArgs() {
  return (COOKIES && fs.existsSync(COOKIES)) ? ['--cookies', COOKIES] : [];
}
const YTDLP = process.env.YTDLP || 'yt-dlp';
// 对外公开域名，用于拼装可分享的直链（部署时设为你的对外域名）
const PUBLIC_BASE = (process.env.PUBLIC_BASE || 'http://localhost:8787').replace(/\/+$/, '');

// HLS 质量 → itag（95=720p, 96=1080p, 92=240p 等含音视频的 m3u8 格式）
const HLS_ITAGS = { '240': '92', '360': '93', '480': '94', '720': '95', '1080': '96' };
const DEFAULT_HLS = '720';

// HTML 页面响应头：显式禁止缓存。
// 之前只发 Content-Type、完全没有 Cache-Control，按 RFC 9111 属于"启发式可缓存"，
// 浏览器会自行决定缓存时长 —— 导致修好 hls.js 后旧直链在朋友机器上仍打开旧页面。
const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0',
};

const infoCache = new Map();   // 视频信息 5 分钟
const urlCache = new Map();    // 直链/m3u8 25 分钟
const pending = new Map();     // 并发去重

function runYt(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP, args, { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

// 默认 client 偶发被 YT 限制（"The page needs to be reloaded"）或部分格式缺失时，
// 自动用 web_embedded client 重试一次（防单个视频偶发解析失败）
async function runYtWithFallback(args, fallbackArgs) {
  try {
    return await runYt(args);
  } catch (err) {
    const msg = String((err && (err.message || '')) + (err && err.stderr ? '\n' + err.stderr : ''));
    if (fallbackArgs && (msg.includes('The page needs to be reloaded') || msg.includes('Requested format is not available'))) {
      return await runYt(fallbackArgs);
    }
    throw err;
  }
}

async function getInfo(id) {
  if (infoCache.has(id)) return infoCache.get(id);
  if (pending.has('info:' + id)) return pending.get('info:' + id);
  const p = (async () => {
    const out = await runYtWithFallback(
      ['-J', '--no-download', ...cookieArgs(),
        '--no-warnings', `https://www.youtube.com/watch?v=${id}`],
      ['-J', '--no-download', ...cookieArgs(), '--no-warnings',
        '--extractor-args', 'youtube:player_client=web_embedded',
        `https://www.youtube.com/watch?v=${id}`]);
    const data = JSON.parse(out);
    const formats = (data.formats || []).map(f => ({
      itag: f.format_id,
      resolution: f.resolution || null,
      height: f.height || null,
      fps: f.fps || null,
      vcodec: f.vcodec || null,
      acodec: f.acodec || null,
      filesize: f.filesize || null,
      ext: f.ext || null,
    })).filter(f => f.vcodec !== 'none' && f.acodec !== 'none');
    // DASH 分离轨（缓存 DASH 合并用）：<=720 最高视频轨 + 配套音频轨（优先 m4a 140）
    let dash = null;
    try {
      const dv = (data.formats || [])
        .filter(f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none') && f.height && f.height <= 720)
        .sort((a, b) => b.height - a.height)[0];
      const da = (data.formats || [])
        .filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
        .sort((a, b) => (String(a.format_id) === '140' ? -1 : String(b.format_id) === '140' ? 1 : 0))[0];
      if (dv && da) dash = { vItag: dv.format_id, aItag: da.format_id, height: dv.height, q: String(dv.height) };
    } catch (e) { dash = null; }
    const result = {
      id,
      title: data.title,
      thumbnail: data.thumbnail,
      duration: data.duration,
      uploader: data.uploader,
      view_count: data.view_count,
      hls_available: [95, 96, 94, 93, 92].filter(i => (data.formats || []).some(f => f.format_id === String(i))),
      formats,
      dash,
    };
    infoCache.set(id, result);
    setTimeout(() => infoCache.delete(id), 5 * 60 * 1000);
    return result;
  })();
  pending.set('info:' + id, p);
  p.finally(() => pending.delete('info:' + id)).catch(() => {});
  return p;
}

async function getUrl(id, format, client) {
  const key = `${id}:${format}:${client || 'tv'}`;
  if (urlCache.has(key)) return urlCache.get(key);
  if (pending.has('url:' + key)) return pending.get('url:' + key);
  const p = (async () => {
    const args = ['-g', '-f', format, ...cookieArgs(), '--no-warnings'];
    if (client) args.push('--extractor-args', `youtube:player_client=${client}`);
    args.push(`https://www.youtube.com/watch?v=${id}`);
    // 默认 tv / 显式 tv 失败时换 web_embedded 重试；其他显式 client 失败不自动切换
    const out = (!client || client === 'tv')
      ? await runYtWithFallback(args,
          ['-g', '-f', format, ...cookieArgs(), '--no-warnings',
            '--extractor-args', 'youtube:player_client=web_embedded',
            `https://www.youtube.com/watch?v=${id}`])
      : await runYt(args);
    const url = out.trim().split('\n')[0];
    if (!/^https?:\/\//.test(url)) throw new Error('解析直链失败: ' + out.slice(0, 200));
    urlCache.set(key, url);
    setTimeout(() => urlCache.delete(key), 25 * 60 * 1000);
    return url;
  })();
  p.catch(() => {});
  pending.set('url:' + key, p);
  p.finally(() => pending.delete('url:' + key)).catch(() => {});
  return p;
}

// 通用二进制代理（支持 Range、重定向）
function proxyBinary(req, res, targetUrl) {
  const u = new URL(targetUrl);
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Referer': 'https://www.youtube.com/',
    'Accept': '*/*',
    'Accept-Encoding': 'identity',
  };
  if (req.headers.range) headers['Range'] = req.headers.range;

  const upstream = (u.protocol === 'https:' ? https : http).request({
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    method: 'GET',
    headers: Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)),
  }, (upRes) => {
    if ([301, 302, 307, 308].includes(upRes.statusCode)) {
      proxyBinary(req, res, upRes.headers.location);
      upRes.resume();
      return;
    }
    const outHeaders = {
      'Content-Type': upRes.headers['content-type'] || 'application/octet-stream',
      'Accept-Ranges': upRes.headers['accept-ranges'] || 'bytes',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    };
    if (upRes.headers['content-length']) outHeaders['Content-Length'] = upRes.headers['content-length'];
    if (upRes.headers['content-range']) outHeaders['Content-Range'] = upRes.headers['content-range'];
    res.writeHead(upRes.statusCode, outHeaders);
    upRes.pipe(res);
    req.on('close', () => upRes.destroy());
  });
  upstream.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '上游连接失败: ' + e.message }));
    } else res.destroy();
  });
  upstream.end();
}

// 抓取文本（不压缩）
function fetchText(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? https : http).request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity' },
    }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode)) {
        res.resume();
        return resolve(fetchText(res.headers.location));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.end();
  });
}

// 重写 m3u8：分片 URL → 我们的 /hls/{id}?u=<编码>
function rewriteM3u8(content, id, m3u8Url) {
  const base = new URL(m3u8Url);
  const lines = content.split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return line;
    let segUrl;
    if (/^https?:\/\//i.test(t)) segUrl = t;
    else segUrl = new URL(t, base).href;
    return `/hls/${id}?u=${encodeURIComponent(segUrl)}`;
  });
  return lines.join('\n');
}

// 缓存混流：已缓存分片 → 本地 /cache-seg/（秒出），未缓存分片 → 实时 /hls/ 回源
// 规则：1080p 不混流；请求流或缓存流为 fMP4 不混流；缓存与请求容器均为 ts 才混流
async function buildStreamBody(id, quality, m3u8Url) {
  const content = await fetchText(m3u8Url);
  if (quality === '1080') return rewriteM3u8(content, id, m3u8Url);
  const entry = cache.getEntry(id);
  if (!entry || entry.status === 'none' || !entry.segments || !entry.segments.length ||
      entry.container !== 'ts' || (entry.downloaded || 0) <= 0) {
    return rewriteM3u8(content, id, m3u8Url);
  }
  const parsed = cache.parseM3u8(content, m3u8Url);
  if (parsed.isFmp4) return rewriteM3u8(content, id, m3u8Url);
  // 已缓存秒数
  const dl = entry.downloaded;
  let cacheSec = 0;
  for (let i = 0; i < dl; i++) cacheSec += entry.segments[i].dur;
  // 拼接输出清单
  const out = ['#EXTM3U', '#EXT-X-VERSION:3'];
  let td = parsed.targetDuration || 6;
  for (let i = 0; i < Math.min(dl, 60); i++) td = Math.max(td, entry.segments[i].dur);
  out.push('#EXT-X-TARGETDURATION:' + Math.ceil(td));
  let t = 0, prevCache = null;
  for (const seg of parsed.segments) {
    const start = t; t += seg.dur;
    const useCache = (start + seg.dur) <= cacheSec + 1.5; // 1.5s 容差，防边缘分片未下完
    if (useCache) {
      const j = cache.findSegAt(entry.segments, start, dl);
      if (j >= 0) {
        if (prevCache === false) out.push('#EXT-X-DISCONTINUITY');
        out.push('#EXTINF:' + entry.segments[j].dur.toFixed(3) + ',');
        out.push(`/cache-seg/${id}/${j}.ts`);
        prevCache = true;
        continue;
      }
    }
    if (prevCache === true) out.push('#EXT-X-DISCONTINUITY');
    out.push('#EXTINF:' + seg.dur.toFixed(3) + ',');
    out.push(`/hls/${id}?u=${encodeURIComponent(seg.uri)}`);
    prevCache = false;
  }
  if (/ENDLIST/.test(content)) out.push('#EXT-X-ENDLIST');
  return out.join('\n') + '\n';
}

// 本地缓存文件直出（mp4 完整缓存；支持 Range seek）
function serveLocalFile(req, res, filePath) {
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (isNaN(start) || start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

// 被动缓存：播放页请求 /stream 或 /direct 时后台触发缓存（幂等去重，不阻塞响应）
// 优先级：HLS 分片 > DASH 合并 > 渐进式 mp4 兜底
function maybeStartPassiveCache(id) {
  getInfo(id).then(info => {
    const r = cache.recommend(info);
    if (!r) return;
    if (r.kind === 'hls') return cache.ensureCache(id, r.q, r.itag);
    return cache.ensureCache(id, r.q, r.itag, { kind: 'mp4', dash: r.dash || null });
  }).catch(() => {});
}

// ---- 前端：暖白纸感 + 赭石橙点缀（暖白纸感设计语言，全内联 SVG，不依赖 emoji） ----
function pageHead(title) {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#faf9f5" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#262421" media="(prefers-color-scheme: dark)">
<title>${title}</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%23c96442'/%3E%3Ctext x='32' y='45' font-size='40' text-anchor='middle' fill='%23fff8f2' font-family='serif'%3E\u9577%3C/text%3E%3C/svg%3E">
<style>${STYLE}</style>
</head>`;
}

const STYLE = `
:root{--bg:#faf9f5;--surface:#fff;--surface-2:#f5f3ee;--border:#e6e2d9;--border-strong:#d5cfc2;--text:#26241f;--text-2:#6b6862;--text-3:#97938b;--accent:#c96442;--accent-hover:#b5573a;--accent-soft:#f6ebe5;--green:#4f7a4a;--red:#b4483a;--shadow:0 1px 2px rgba(38,36,31,.04),0 4px 12px rgba(38,36,31,.05);--radius:14px;--radius-sm:9px;--font:ui-sans-serif,-apple-system,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif;--serif:"Noto Serif SC","Noto Serif CJK SC","Songti SC","SimSun",Georgia,serif}
[data-theme="dark"]{--bg:#262421;--surface:#2e2c28;--surface-2:#37342f;--border:#423e39;--border-strong:#524d46;--text:#f2efe8;--text-2:#b8b3a8;--text-3:#8b867c;--accent:#d97757;--accent-hover:#e08a6d;--accent-soft:#3d2c24;--green:#83ab7a;--red:#d97f6f;--shadow:0 1px 2px rgba(0,0,0,.22),0 4px 14px rgba(0,0,0,.2)}
*{box-sizing:border-box}[hidden]{display:none!important}
html,body{margin:0;padding:0;min-height:100%}
body{background:var(--bg);color:var(--text);font-family:var(--font);font-size:16px;line-height:1.6;-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent;transition:background .2s,color .2s}
.app{max-width:820px;margin:0 auto;padding:0 16px 40px;display:flex;flex-direction:column;min-height:100vh}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 2px 14px}
.brand{display:flex;align-items:center;gap:11px;min-width:0}
.brandmark{flex:0 0 auto;width:40px;height:40px;display:grid;place-items:center;border-radius:10px;background:linear-gradient(150deg,var(--accent),#a94f33);border:1px solid rgba(255,255,255,.16);box-shadow:inset 0 1px 0 rgba(255,255,255,.22),var(--shadow);color:#fff8f2;font-size:22px;font-weight:700;font-family:var(--serif);line-height:1;padding-bottom:2px}
.brandtext{display:flex;flex-direction:column;gap:2px;min-width:0}
.brandname{font-size:18px;font-weight:700;letter-spacing:.02em;line-height:1.2;white-space:nowrap;background:linear-gradient(96deg,#a9542f 6%,var(--accent) 48%,#d98b63 96%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:var(--accent)}
[data-theme="dark"] .brandname{background:linear-gradient(96deg,#f0d3c0 8%,var(--accent) 52%,#c9704e 96%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.brandsub{font-size:10px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;color:var(--text-3)}
.icon-btn{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;flex:none;padding:0;border:1px solid transparent;border-radius:var(--radius-sm);background:transparent;color:var(--text-2);cursor:pointer;transition:background .15s,color .15s,border-color .15s}
.icon-btn svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.icon-btn:hover{background:var(--surface-2);color:var(--text);border-color:var(--border)}
.ico-moon{display:none}[data-theme="dark"] .ico-sun{display:none}[data-theme="dark"] .ico-moon{display:block}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:20px}
.lede{color:var(--text-2);font-size:14.5px;margin:2px 2px 16px}
.field{position:relative;display:flex;align-items:center;gap:8px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:2px 6px 2px 12px;transition:border-color .15s,box-shadow .15s}
.field:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.field .fico{width:18px;height:18px;flex:none;fill:none;stroke:var(--text-3);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.field input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--text);font-size:15.5px;font-family:var(--font);padding:12px 0}
.field input::placeholder{color:var(--text-3)}
.result{margin-top:16px}
.chip{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--text-2);background:var(--accent-soft);border:1px solid var(--border);border-radius:99px;padding:3px 10px;font-variant-numeric:tabular-nums}
.chip b{color:var(--accent);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.02em}
.linkrow{display:flex;align-items:stretch;gap:8px;margin-top:10px;flex-wrap:wrap}
.linkbox{flex:1;min-width:220px;display:flex;align-items:center;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:11px 13px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13.5px;color:var(--text);word-break:break-all;line-height:1.4}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;border:1px solid transparent;border-radius:var(--radius-sm);padding:10px 15px;font-size:14px;font-weight:600;font-family:var(--font);cursor:pointer;white-space:nowrap;transition:background .15s,color .15s,border-color .15s}
.btn svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.btn-primary{background:var(--accent);color:#fff8f2}
.btn-primary:hover{background:var(--accent-hover)}
.btn-ghost{background:var(--surface);color:var(--text);border-color:var(--border-strong)}
.btn-ghost:hover{background:var(--surface-2);border-color:var(--accent)}
.btn.done{color:var(--green);border-color:var(--green)}
.btn.done .ico-copy{display:none}.btn .ico-check{display:none}.btn.done .ico-check{display:block}
.info{margin-top:18px;padding-top:18px;border-top:1px solid var(--border);display:flex;gap:14px;align-items:flex-start}
.info .thumb{flex:0 0 auto;width:160px;aspect-ratio:16/9;border-radius:10px;object-fit:cover;background:var(--surface-2);border:1px solid var(--border)}
.info .meta{flex:1;min-width:0}
.info .vt{font-size:15.5px;font-weight:600;line-height:1.4;margin:0 0 6px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.info .sub{font-size:13px;color:var(--text-2);display:flex;flex-wrap:wrap;gap:4px 12px}
.quals{margin-top:9px;display:flex;flex-wrap:wrap;gap:6px}
.qtag{font-size:11.5px;color:var(--text-2);background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:2px 8px;font-variant-numeric:tabular-nums}
.skel{color:var(--text-3);font-size:13.5px;display:inline-flex;align-items:center;gap:8px}
.spin{width:15px;height:15px;border:2px solid var(--border-strong);border-top-color:var(--accent);border-radius:50%;animation:spin .7s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.err{color:var(--red);font-size:13.5px;margin-top:10px}
.foot{margin-top:auto;padding-top:22px;color:var(--text-3);font-size:12.5px;text-align:center}
.foot a{color:var(--text-2)}
.toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%) translateY(12px);background:var(--text);color:var(--bg);font-size:13.5px;font-weight:600;padding:9px 16px;border-radius:99px;box-shadow:0 6px 22px rgba(0,0,0,.2);opacity:0;pointer-events:none;transition:opacity .2s,transform .2s;display:inline-flex;align-items:center;gap:7px}
.toast svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.1;stroke-linecap:round;stroke-linejoin:round}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
/* 播放页 */
.player{width:100%;aspect-ratio:16/9;background:#000;border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow)}
.player video{width:100%;height:100%;display:block;background:#000}
.qbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:14px}
.qbar .lbl{font-size:13px;color:var(--text-2);margin-right:2px}
.qbtn{font-size:13px;font-weight:600;color:var(--text-2);background:var(--surface);border:1px solid var(--border);border-radius:99px;padding:6px 13px;cursor:pointer;font-variant-numeric:tabular-nums;transition:all .15s}
.qbtn:hover{border-color:var(--accent);color:var(--text)}
.qbtn.active{background:var(--accent);color:#fff8f2;border-color:var(--accent)}
.wmeta{margin-top:16px}
.wtitle{font-size:19px;font-weight:700;line-height:1.35;margin:0 0 8px}
.wsub{font-size:13.5px;color:var(--text-2);display:flex;flex-wrap:wrap;gap:5px 16px}
.wsub span{display:inline-flex;align-items:center;gap:5px}
.wsub svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;opacity:.8}
.backlink{display:inline-flex;align-items:center;gap:6px;font-size:13.5px;color:var(--text-2);text-decoration:none;padding:4px 2px}
.backlink:hover{color:var(--accent)}
.backlink svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
@media (max-width:560px){.info{flex-direction:column}.info .thumb{width:100%}}
/* 追加到 const STYLE 模板字符串内部（建议放在最后那行
   @media (max-width:560px){...} 之前或之后均可，选择器不冲突）。
   只用现有 CSS 变量，未引入任何新颜色；#fff8f2 与现有 .btn-primary/.brandmark 同值。 */

/* 缓存状态行 */
.cacherow{display:flex;align-items:center;gap:8px;margin-top:11px;font-size:12.5px;color:var(--text-2);flex-wrap:wrap;font-variant-numeric:tabular-nums}
.cachedot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--text-3)}
.cacherow.is-downloading .cachedot{background:var(--accent);animation:cpulse 1.3s ease-in-out infinite}
.cacherow.is-ready .cachedot{background:var(--green)}
.cacherow.is-failed .cachedot{background:var(--red)}
.cacherow.is-ready .cachetext{color:var(--green)}
.cacherow.is-failed .cachetext{color:var(--red)}
@keyframes cpulse{0%,100%{opacity:1}50%{opacity:.3}}
.cachebar{flex:1 1 90px;min-width:80px;max-width:190px;height:4px;border-radius:99px;background:var(--surface-2);border:1px solid var(--border);overflow:hidden}
.cachebar i{display:block;height:100%;width:0;background:var(--accent);border-radius:99px;transition:width .4s ease}
/* 按钮 loading 态 */
.btn-spin{width:14px;height:14px;flex:none;border:2px solid rgba(255,248,242,.38);border-top-color:#fff8f2;border-radius:50%;animation:spin .7s linear infinite;display:none}
.btn.busy .btn-spin{display:block}
.btn.busy .ico-copy,.btn.busy .ico-check{display:none}
.btn.busy{opacity:.9;cursor:default}
.btn:disabled{cursor:default}
/* toast 错误态 */
.toast .toast-err{display:none}
.toast.is-err .toast-ok{display:none}
.toast.is-err .toast-err{display:block;stroke:var(--red)}
`;

function themeScript() {
  return `(function(){try{var t=localStorage.getItem('yt-theme');if(!t)t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';document.documentElement.setAttribute('data-theme',t);}catch(e){}})();`;
}

function renderHome() {
  return `${pageHead('YT直链生成器')}
<body>
<script>${themeScript()}</script>
<div class="app">
  <header class="topbar">
    <div class="brand">
      <span class="brandmark" aria-hidden="true">\u9577</span>
      <span class="brandtext">
        <strong class="brandname">YT直链生成器</strong>
        <span class="brandsub">YT Direct Link</span>
      </span>
    </div>
    <button class="icon-btn" id="themeBtn" type="button" aria-label="切换深浅色" title="切换深浅色">
      <svg class="ico-sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M4.2 12H2M22 12h-2.2M6.4 6.4 4.9 4.9M19.1 19.1l-1.5-1.5M17.6 6.4l1.5-1.5M4.9 19.1l1.5-1.5"/></svg>
      <svg class="ico-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.4A8.4 8.4 0 0 1 9.6 4a8.4 8.4 0 1 0 10.4 10.4Z"/></svg>
    </button>
  </header>
  <main class="card">
    <p class="lede">粘贴 YouTube 链接或视频 ID，自动拼装免代理直链，一键缓存并复制或直接播放。</p>
    <div class="field">
      <svg class="fico" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.5-1.5"/></svg>
      <input id="in" type="text" inputmode="url" autocomplete="off" spellcheck="false"
        placeholder="https://youtu.be/… 或 11 位视频 ID" aria-label="YouTube 链接或视频 ID">
      <button class="icon-btn" id="clearBtn" type="button" aria-label="清空" hidden>
        <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <div class="result" id="result" hidden>
      <span class="chip">视频 ID <b id="idText"></b></span>
      <div class="linkrow">
        <div class="linkbox" id="linkBox"></div>
        <button class="btn btn-primary" id="copyBtn" type="button">
          <svg class="ico-copy" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>
          <svg class="ico-check" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>
          <span class="btn-spin" aria-hidden="true"></span>
          <span class="copy-label">缓存并复制直链</span>
        </button>
        <a class="btn btn-ghost" id="openBtn" href="#">
          <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
          打开播放页
        </a>
      </div>
      <div class="cacherow" id="cacheStatus" hidden>
        <span class="cachedot" aria-hidden="true"></span>
        <span class="cachetext" id="cacheText"></span>
        <span class="cachebar" id="cacheBar" hidden><i id="cacheFill"></i></span>
      </div>
      <div class="info" id="info" hidden>
        <img class="thumb" id="thumb" alt="" referrerpolicy="no-referrer">
        <div class="meta">
          <p class="vt" id="vtitle"></p>
          <div class="sub" id="vsub"></div>
          <div class="quals" id="quals"></div>
        </div>
      </div>
      <div class="skel" id="loading" hidden><span class="spin"></span>正在解析视频信息…</div>
      <div class="err" id="err" hidden></div>
    </div>
  </main>
  <footer class="foot">
    ytproxy · 自托管免代理播放中转 · <a href="/api/info?id=dQw4w9WgXcQ">API 示例</a>
  </footer>
</div>
<div class="toast" id="toast">
  <svg class="toast-ok" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
  <svg class="toast-err" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.6v5M12 16.4h.01"/></svg>
  <span id="toastText">已复制到剪贴板</span>
</div>
<script>
var PUBLIC_BASE = ${JSON.stringify(PUBLIC_BASE)};
var $=function(s){return document.getElementById(s)};
var QMAP={'96':'1080p','95':'720p','94':'480p','93':'360p','92':'240p'};
var idRe=/^[A-Za-z0-9_-]{11}$/;
var tokenRe=/[A-Za-z0-9_-]{11}/;
var CACHE_NONE_TEXT='未缓存';
function extractId(raw){
  var s=(raw||'').trim();
  if(!s)return '';
  if(idRe.test(s))return s;
  var url=s; if(url.indexOf('http')!==0)url='https://'+url;
  try{
    var u=new URL(url);
    var host=u.hostname.replace('www.','');
    if(host==='youtu.be'){var seg=u.pathname.split('/').filter(Boolean)[0]||'';if(idRe.test(seg))return seg;}
    var v=u.searchParams.get('v'); if(v&&idRe.test(v))return v;
    var parts=u.pathname.split('/').filter(Boolean);
    for(var i=0;i<parts.length;i++){var k=parts[i];if((k==='shorts'||k==='embed'||k==='live'||k==='v')&&parts[i+1]&&idRe.test(parts[i+1]))return parts[i+1];}
  }catch(e){}
  var m=s.match(tokenRe); return m?m[0]:'';
}
function fmtDur(s){s=Math.round(s||0);var h=Math.floor(s/3600),m=Math.floor((s%3600)/60),x=s%60;var p=function(n){return(n<10?'0':'')+n};return h?h+':'+p(m)+':'+p(x):m+':'+p(x)}
function fmtViews(n){if(n==null)return null;if(n>=1e8)return(n/1e8).toFixed(1)+'亿次观看';if(n>=1e4)return(n/1e4).toFixed(1)+'万次观看';return n+'次观看'}
var curId='',fetchTimer=null,lastFetched='';
var cacheTimer=null,cacheReq=0,copyBusy=false,toastTimer=null;

/* ---- 缓存状态行 ---- */
function cacheLabel(d){
  var q=d&&d.q?String(d.q)+'p':'';
  switch(d&&d.status){
    case 'downloading': return '缓存中 '+Math.round(d.progress||0)+'%'+(q?' · '+q:'');
    case 'merging':     return '下载完成 · 合并中'+(q?' · '+q:'');
    case 'ready':       return '已缓存'+(q?' · '+q:'');
    case 'failed':      return '缓存失败 · 可重试';
    case 'unsupported': return '该视频暂不支持缓存';
    default:            return CACHE_NONE_TEXT;
  }
}
function setCacheRow(d){
  var row=$('cacheStatus'),st=(d&&d.status)||'none';
  row.className='cacherow is-'+st;
  $('cacheText').textContent=cacheLabel(d);
  var bar=(st==='downloading');
  $('cacheBar').hidden=!bar;
  if(bar){var p=Math.max(0,Math.min(100,Math.round((d&&d.progress)||0)));$('cacheFill').style.width=p+'%';}
  row.hidden=false;
}
function stopCachePoll(){if(cacheTimer){clearTimeout(cacheTimer);cacheTimer=null;}cacheReq++;}
function resetCacheRow(){stopCachePoll();var row=$('cacheStatus');row.hidden=true;row.className='cacherow';$('cacheBar').hidden=true;}
function pollCache(id){
  if(cacheTimer){clearTimeout(cacheTimer);cacheTimer=null;}
  var my=++cacheReq;
  fetch('/api/cache?id='+encodeURIComponent(id)).then(function(r){return r.json()}).then(function(d){
    if(my!==cacheReq||id!==curId)return;
    setCacheRow(d);
    if(d&&d.status==='downloading')cacheTimer=setTimeout(function(){pollCache(id)},3000);
  }).catch(function(){});
}

/* ---- 结果区 ---- */
function showResult(id){
  curId=id;
  var link=PUBLIC_BASE+'/watch?id='+id;
  $('idText').textContent=id;
  $('linkBox').textContent=link;
  $('openBtn').href=link;
  $('result').hidden=false;
  resetCopy();
  resetCacheRow();
  clearTimeout(fetchTimer);
  fetchTimer=setTimeout(function(){loadInfo(id);pollCache(id);},550);
}
function hideResult(){curId='';$('result').hidden=true;$('info').hidden=true;$('loading').hidden=true;$('err').hidden=true;resetCacheRow();}
function resetCopy(){var b=$('copyBtn');b.classList.remove('done');b.classList.remove('busy');b.disabled=false;b.querySelector('.copy-label').textContent='缓存并复制直链';}
function setCopyBusy(on){var b=$('copyBtn');copyBusy=!!on;b.classList.toggle('busy',!!on);b.disabled=!!on;b.querySelector('.copy-label').textContent=on?'正在准备缓存…':'缓存并复制直链';}
function loadInfo(id){
  if(lastFetched===id&&!$('info').hidden)return;
  $('info').hidden=true;$('err').hidden=true;$('loading').hidden=false;
  fetch('/api/info?id='+id).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d}})}).then(function(res){
    if(curId!==id)return;
    $('loading').hidden=true;
    if(!res.ok){$('err').textContent=res.d.error||'解析失败';$('err').hidden=false;return;}
    lastFetched=id; var d=res.d;
    $('thumb').src='/thumb?id='+id; $('thumb').alt=d.title||'';
    $('vtitle').textContent=d.title||'(无标题)';
    var parts=[]; if(d.uploader)parts.push(d.uploader); var vc=fmtViews(d.view_count); if(vc)parts.push(vc); if(d.duration)parts.push(fmtDur(d.duration));
    $('vsub').innerHTML=''; parts.forEach(function(t){var s=document.createElement('span');s.textContent=t;$('vsub').appendChild(s)});
    var qs=(d.hls_available||[]).map(function(i){return QMAP[String(i)]}).filter(Boolean);
    $('quals').innerHTML=''; qs.forEach(function(q){var e=document.createElement('span');e.className='qtag';e.textContent=q;$('quals').appendChild(e)});
    $('info').hidden=false;
  }).catch(function(e){if(curId!==id)return;$('loading').hidden=true;$('err').textContent='网络错误：'+e;$('err').hidden=false;});
}
function onInput(){
  var val=$('in').value;
  $('clearBtn').hidden=!val;
  var id=extractId(val);
  if(id){if(id!==curId)showResult(id);}else{hideResult();}
}
$('in').addEventListener('input',onInput);
$('in').addEventListener('paste',function(){setTimeout(onInput,0)});
$('clearBtn').addEventListener('click',function(){$('in').value='';$('in').focus();onInput()});

/* ---- toast ---- */
function toastMsg(msg,isErr){
  var t=$('toast');
  $('toastText').textContent=msg||'已复制到剪贴板';
  t.classList.toggle('is-err',!!isErr);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(function(){t.classList.remove('show')},2200);
}

/* ---- 复制（保留 clipboard + execCommand 兜底） ---- */
function copyLink(link,onDone){
  var b=$('copyBtn');
  var done=function(){b.classList.add('done');b.querySelector('.copy-label').textContent='已复制';if(onDone)onDone();setTimeout(resetCopy,2200)};
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(link).then(done).catch(fallback)}else{fallback()}
  function fallback(){var ta=document.createElement('textarea');ta.value=link;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();try{document.execCommand('copy');done()}catch(e){}document.body.removeChild(ta)}
}

/* ---- 缓存并复制 ---- */
$('copyBtn').addEventListener('click',function(){
  if(copyBusy)return;
  var id=curId; if(!id)return;
  var link=PUBLIC_BASE+'/watch?id='+id;
  setCopyBusy(true);
  fetch('/api/cache/start?id='+encodeURIComponent(id),{method:'POST'}).then(function(r){
    return r.json().then(function(d){return{ok:r.ok&&!(d&&d.ok===false),d:d||{}}},function(){return{ok:r.ok,d:{}}});
  }).then(function(res){
    if(id!==curId){setCopyBusy(false);return;}
    setCopyBusy(false);
    if(!res.ok){toastMsg(res.d.error||'缓存启动失败，请重试',true);return;}
    copyLink(link,function(){toastMsg('已开始缓存，链接已复制',false)});
    if(res.d.status)setCacheRow(res.d);
    pollCache(id);
  }).catch(function(){
    setCopyBusy(false);
    toastMsg('网络错误，请重试',true);
  });
});
$('themeBtn').addEventListener('click',function(){var t=document.documentElement.getAttribute('data-theme')==='dark'?'light':'dark';document.documentElement.setAttribute('data-theme',t);try{localStorage.setItem('yt-theme',t)}catch(e){}});
$('in').focus();
</script>
</body></html>`;
}


function renderWatch(id) {
  return `${pageHead('播放 · YT直链生成器')}
<body>
<script>${themeScript()}</script>
<script src="/hls.min.js" onerror="window.__hlsFail=true"></script>
<div class="app">
  <header class="topbar">
    <div class="brand">
      <span class="brandmark" aria-hidden="true">\u9577</span>
      <span class="brandtext">
        <strong class="brandname">YT直链生成器</strong>
        <span class="brandsub">Now Playing</span>
      </span>
    </div>
    <button class="icon-btn" id="themeBtn" type="button" aria-label="切换深浅色" title="切换深浅色">
      <svg class="ico-sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M4.2 12H2M22 12h-2.2M6.4 6.4 4.9 4.9M19.1 19.1l-1.5-1.5M17.6 6.4l1.5-1.5M4.9 19.1l1.5-1.5"/></svg>
      <svg class="ico-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.4A8.4 8.4 0 0 1 9.6 4a8.4 8.4 0 1 0 10.4 10.4Z"/></svg>
    </button>
  </header>
  <a class="backlink" href="/"><svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>返回生成器</a>
  <div class="player" style="margin-top:10px"><video id="v" controls playsinline autoplay></video></div>
  <div class="qbar" id="qbar" hidden><span class="lbl">清晰度</span><span id="qbtns"></span></div>
  <div class="wmeta">
    <h1 class="wtitle" id="wtitle">载入中…</h1>
    <div class="wsub" id="wsub"></div>
    <div class="cacherow" id="cacheStatus" hidden>
      <span class="cachedot" aria-hidden="true"></span>
      <span class="cachetext" id="cacheText"></span>
      <span class="cachebar" id="cacheBar" hidden><i id="cacheFill"></i></span>
    </div>
    <div class="err" id="werr" hidden></div>
  </div>
</div>
<script>
var id=${JSON.stringify(id)};
var $=function(s){return document.getElementById(s)};
var QMAP={'96':'1080p','95':'720p','94':'480p','93':'360p','92':'240p'};
var QORDER=['1080','720','480','360','240'];
var curQ='720',hls=null,mp4Map=null,__dash=null,dashReady=false;
var CACHE_NONE_TEXT='后台缓存准备中…';
var cacheTimer=null,cacheReq=0,noneTries=0,NONE_MAX=5,mp4Reloaded=false;
function fmtDur(s){s=Math.round(s||0);var h=Math.floor(s/3600),m=Math.floor((s%3600)/60),x=s%60;var p=function(n){return(n<10?'0':'')+n};return h?h+':'+p(m)+':'+p(x):m+':'+p(x)}
function fmtViews(n){if(n==null)return null;if(n>=1e8)return(n/1e8).toFixed(1)+'亿次观看';if(n>=1e4)return(n/1e4).toFixed(1)+'万次观看';return n+'次观看'}

/* ---- 缓存状态行（不参与播放逻辑） ---- */
function cacheLabel(d){
  var q=d&&d.q?String(d.q)+'p':'';
  switch(d&&d.status){
    case 'downloading': return '缓存中 '+Math.round(d.progress||0)+'%'+(q?' · '+q:'');
    case 'merging':     return '下载完成 · 合并中'+(q?' · '+q:'');
    case 'ready':       return '已缓存'+(q?' · '+q:'');
    case 'failed':      return '缓存失败 · 可重试';
    case 'unsupported': return '该视频暂不支持缓存';
    default:            return CACHE_NONE_TEXT;
  }
}
function setCacheRow(d){
  var row=$('cacheStatus'),st=(d&&d.status)||'none';
  row.className='cacherow is-'+st;
  $('cacheText').textContent=cacheLabel(d);
  var bar=(st==='downloading');
  $('cacheBar').hidden=!bar;
  if(bar){var p=Math.max(0,Math.min(100,Math.round((d&&d.progress)||0)));$('cacheFill').style.width=p+'%';}
  row.hidden=false;
}
function pollCache(){
  if(cacheTimer){clearTimeout(cacheTimer);cacheTimer=null;}
  var my=++cacheReq;
  fetch('/api/cache?id='+encodeURIComponent(id)).then(function(r){return r.json()}).then(function(d){
    if(my!==cacheReq)return;
    setCacheRow(d);
    var st=d&&d.status;
    if(st==='downloading'){noneTries=0;cacheTimer=setTimeout(pollCache,3000);}
    else if(st==='none'&&noneTries<NONE_MAX){noneTries++;cacheTimer=setTimeout(pollCache,3000);}
    if(st==='ready'&&d.kind==='mp4'){
      if(!mp4Reloaded&&mp4Map){mp4Reloaded=true;reloadFromCache();}
      // DASH 合并缓存完成：解锁高清按钮（有声后才能播）
      if(__dash&&!dashReady&&String(d.q)===__dash.q){dashReady=true;addDashBtn();}
    }
  }).catch(function(){});
}
// mp4 缓存完成：重新加载播放源走本地缓存（保持播放位置）
function reloadFromCache(){
  var v=$('v'),t=v.currentTime||0,playing=!v.paused;
  var keys=Object.keys(mp4Map);
  var itag=mp4Map[curQ]||mp4Map[keys[0]];
  v.src='/direct?id='+id+'&itag='+itag;
  v.load();v.currentTime=t;
  if(playing)v.play().catch(function(){});
}

function play(q){
  curQ=q;
  $('werr').hidden=true;
  Array.prototype.forEach.call(document.querySelectorAll('.qbtn'),function(b){b.classList.toggle('active',b.dataset.q===q)});
  var v=$('v');
  if(hls){hls.destroy();hls=null;}
  if(mp4Map){ // 无 HLS 流，走 mp4 直链兑底
    var itag=mp4Map[q];
    v.src='/direct?id='+id+'&itag='+itag;
    v.play().catch(function(){});
    return;
  }
  var url='/stream?id='+id+'&q='+q;
  if(window.Hls&&Hls.isSupported()){hls=new Hls({maxBufferLength:30});hls.loadSource(url);hls.attachMedia(v);hls.on(Hls.Events.ERROR,function(e,data){if(data.fatal){$('werr').textContent='播放出错，请试切换清晰度或刷新';$('werr').hidden=false;}});}
  else if(window.__hlsFail){$('werr').textContent='播放器组件加载失败，请刷新重试';$('werr').hidden=false;}
  else if(v.canPlayType('application/vnd.apple.mpegurl')){v.src=url;}
  else{$('wtitle').textContent='当前浏览器不支持 HLS 播放';}
  v.play().catch(function(){});
}
function buildQbtns(avail,formats){
  var qs=QORDER.filter(function(q){return avail.indexOf(q)>=0});
  if(!qs.length){
    // 无 HLS：找渐进式 mp4（vcodec+acodec 都有），按分辨率排序
    var mp4s=(formats||[]).filter(function(f){return f.ext==='mp4'&&f.vcodec&&f.vcodec!=='none'&&f.acodec&&f.acodec!=='none'}).map(function(f){var m=/(\\d+)x(\\d+)/.exec(f.resolution||'');return{itag:String(f.itag),h:m?parseInt(m[2]):0}}).filter(function(f){return f.h>0}).sort(function(a,b){return b.h-a.h});
    if(mp4s.length){mp4Map={};var mp4qs=[];mp4s.forEach(function(f){var q=String(f.h)+'p';mp4Map[q]=f.itag;mp4qs.push(q)});qs=mp4qs;}
    // DASH 合并缓存已 ready：补最高清晰度按钮（有声，走本地缓存直出）
    if(dashReady&&__dash&&!mp4Map[__dash.q+'p']){mp4Map[__dash.q+'p']=__dash.vItag;qs.push(__dash.q+'p');qs.sort(function(a,b){return parseInt(b)-parseInt(a)});}
  }
  if(!qs.length)qs=QORDER.slice();
  $('qbtns').innerHTML='';
  qs.forEach(function(q){var b=document.createElement('button');b.className='qbtn';b.dataset.q=q;b.textContent=QMAP[({'1080':'96','720':'95','480':'94','360':'93','240':'92'})[q]]||(/^\\d+$/.test(q)?q+'p':q);b.onclick=function(){if(q!==curQ)play(q)};$('qbtns').appendChild(b)});
  var def=qs.indexOf('720')>=0?'720':qs[0];
  $('qbar').hidden=false;
  play(def);
}
// DASH 合并缓存完成后的增量按钮（不重播当前内容）
function addDashBtn(){
  var box=$('qbtns');if(!box||!__dash)return;
  var q=__dash.q+'p';
  if(document.querySelector('.qbtn[data-q="'+q+'"]'))return;
  var b=document.createElement('button');b.className='qbtn';b.dataset.q=q;b.textContent=q;
  b.onclick=function(){if(q!==curQ)play(q)};
  box.insertBefore(b,box.firstChild);
}
fetch('/api/info?id='+id).then(function(r){return r.json()}).then(function(d){
  if(d&&d.title){document.title=d.title+' · YT直链';$('wtitle').textContent=d.title;
    var parts=[]; if(d.uploader)parts.push(['user',d.uploader]); var vc=fmtViews(d.view_count); if(vc)parts.push(['eye',vc]); if(d.duration)parts.push(['clock',fmtDur(d.duration)]);
    var SVG={user:'<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'};
    $('wsub').innerHTML=parts.map(function(p){return '<span><svg viewBox="0 0 24 24">'+SVG[p[0]]+'</svg>'+String(p[1]).replace(/[&<>]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;'}[c]})+'</span>'}).join('');
    var avail=(d.hls_available||[]).map(function(i){return({'96':'1080','95':'720','94':'480','93':'360','92':'240'})[String(i)]}).filter(Boolean);
    __dash=d.dash?{q:d.dash.q,vItag:d.dash.vItag}:null;
    // 刷新页面时若 DASH 合并缓存已 ready，直接解锁高清按钮并默认播放
    return fetch('/api/cache?id='+encodeURIComponent(id)).then(function(r){return r.json()}).then(function(c){
      if(c&&c.status==='ready'&&c.kind==='mp4'&&__dash&&String(c.q)===__dash.q)dashReady=true;
      buildQbtns(avail,d.formats);
    }).catch(function(){buildQbtns(avail,d.formats)});
  }else{$('wtitle').textContent='加载失败';buildQbtns([]);}
}).catch(function(e){$('wtitle').textContent='加载失败：'+e;buildQbtns([]);});
pollCache();
$('themeBtn').addEventListener('click',function(){var t=document.documentElement.getAttribute('data-theme')==='dark'?'light':'dark';document.documentElement.setAttribute('data-theme',t);try{localStorage.setItem('yt-theme',t)}catch(e){}});
</script>
</body></html>`;
}


const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(obj));
  };

  try {
    // HLS 分片代理（searchParams.get 已解码一次，直接用）
    if (u.pathname.startsWith('/hls/')) {
      const segUrl = u.searchParams.get('u');
      if (!segUrl) return sendJson(400, { error: '缺少分片 URL' });
      cache.touchPlay();
      return proxyBinary(req, res, segUrl);
    }

    // 缓存分片直出（本地磁盘，命中后不再回源 YT）
    if (u.pathname.startsWith('/cache-seg/')) {
      const parts = u.pathname.split('/').filter(Boolean); // ['cache-seg', id, '123.ts']
      if (parts.length !== 3) return sendJson(400, { error: '路径格式错误' });
      const id = parts[1], fname = parts[2];
      if (!/^[\w-]{11}$/.test(id)) return sendJson(400, { error: '无效的视频 ID' });
      const p = cache.resolveSeg(id, fname);
      if (!p) return sendJson(404, { error: '缓存分片不存在' });
      cache.touchPlay();
      res.writeHead(200, {
        'Content-Type': 'video/mp2t',
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*',
      });
      fs.createReadStream(p).pipe(res);
      return;
    }

    if (u.pathname === '/api/info') {
      const id = u.searchParams.get('id');
      if (!id || !/^[\w-]{11}$/.test(id)) return sendJson(400, { error: '无效的视频 ID' });
      const info = await getInfo(id);
      return sendJson(200, info);
    }

    // 缓存状态查询
    if (u.pathname === '/api/cache') {
      const id = u.searchParams.get('id');
      if (!id || !/^[\w-]{11}$/.test(id)) return sendJson(400, { error: '无效的视频 ID' });
      return sendJson(200, cache.getCacheStatus(id));
    }

    // 主动缓存启动（首页「缓存并复制直链」按钮；校验失败报错，不发死链）
    if (u.pathname === '/api/cache/start') {
      const id = u.searchParams.get('id');
      if (!id || !/^[\w-]{11}$/.test(id)) return sendJson(400, { ok: false, error: '无效的视频 ID' });
      try {
        const info = await getInfo(id);
        const r = cache.recommend(info);
        if (r) {
          const entry = cache.ensureCache(id, r.q, r.itag, { force: true, kind: r.kind, dash: r.dash || null });
          const kind = r.kind === 'hls' ? 'hls' : (entry.dash ? 'dash' : 'mp4');
          return sendJson(200, { ok: true, status: entry.status, q: entry.q, kind });
        }
        return sendJson(200, { ok: false, error: '该视频暂不支持缓存（无 HLS 流且无可用 mp4 直链）' });
      } catch (e) {
        const msg = String(e.stderr || e.message || '');
        const code = /does not exist|unavailable|private|removed|video unavailable/i.test(msg) ? 404 : 502;
        return sendJson(code, { ok: false, error: msg.slice(0, 200) || '视频解析失败' });
      }
    }

    if (u.pathname === '/stream') {
      const id = u.searchParams.get('id');
      const quality = u.searchParams.get('q') || DEFAULT_HLS;
      if (!id || !/^[\w-]{11}$/.test(id)) return sendJson(400, { error: '无效的视频 ID' });
      const itag = HLS_ITAGS[quality];
      if (!itag) return sendJson(400, { error: `不支持的清晰度: ${quality}（可选 ${Object.keys(HLS_ITAGS).join('/')}）` });
      maybeStartPassiveCache(id); // 后台被动缓存（幂等，不阻塞；即使本清晰度取流失败也触发）
      try {
        const m3u8Url = await getUrl(id, itag);
        const body = await buildStreamBody(id, quality, m3u8Url);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(body);
      } catch (e) {
        if (res.headersSent) { res.destroy(); return; }
        const msg = String(e.stderr || e.message || '');
        if (/does not exist|requested format|no matching formats|unavailable/i.test(msg)) {
          return sendJson(404, { error: `该视频没有 ${quality}p 的 HLS 流` });
        }
        return sendJson(502, { error: msg.slice(0, 300) });
      }
    }

    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, HTML_HEADERS);
      return res.end(renderHome());
    }

    // 缩略图代理（国内直连 YouTube 图床常被堵，用本服务中转）
    if (u.pathname === '/thumb') {
      const id = u.searchParams.get('id');
      if (!id || !/^[\w-]{11}$/.test(id)) return sendJson(400, { error: '无效的视频 ID' });
      try {
        const info = await getInfo(id);
        if (!info.thumbnail) return sendJson(404, { error: '无缩略图' });
        return proxyBinary(req, res, info.thumbnail);
      } catch (e) {
        return sendJson(502, { error: String(e.stderr || e.message).slice(0, 200) });
      }
    }

    if (u.pathname === '/hls.min.js') {
      try {
        const buf = fs.readFileSync(path.join(__dirname, 'hls.min.js'));
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'public, max-age=86400' });
        return res.end(buf);
      } catch (e) {
        return sendJson(500, { error: 'hls.min.js 读取失败: ' + e.message });
      }
    }

    // mp4 直链代理（无 HLS 流的视频兑底：渐进式 mp4 直接播；缓存命中则本地直出）
    if (u.pathname === '/direct') {
      const id = u.searchParams.get('id');
      const itag = u.searchParams.get('itag');
      if (!id || !/^[\w-]{11}$/.test(id)) return sendJson(400, { error: '无效的视频 ID' });
      if (!itag || !/^\d+$/.test(itag)) return sendJson(400, { error: '无效的 itag' });
      try {
        const localPath = cache.resolveMp4(id, itag);
        if (localPath) return serveLocalFile(req, res, localPath); // 缓存命中：本地直出（Range 支持）
        maybeStartPassiveCache(id); // 后台被动缓存（无 HLS 视频的 mp4 缓存）
        const url = await getUrl(id, itag, cookieArgs().length ? undefined : 'web_embedded');
        return proxyBinary(req, res, url);
      } catch (e) {
        if (res.headersSent) { res.destroy(); return; }
        const msg = String(e.stderr || e.message || '');
        if (/does not exist|requested format|no matching formats|unavailable/i.test(msg)) {
          return sendJson(404, { error: `该视频没有 itag=${itag} 的直链` });
        }
        return sendJson(502, { error: msg.slice(0, 300) });
      }
    }

    if (u.pathname === '/watch') {
      const id = u.searchParams.get('id');
      if (!id || !/^[\w-]{11}$/.test(id)) return sendJson(400, { error: '无效的视频 ID' });
      res.writeHead(200, HTML_HEADERS);
      return res.end(renderWatch(id));
    }

    sendJson(404, { error: 'Not Found' });
  } catch (e) {
    console.error(new Date().toISOString(), req.url, String(e.stderr || e.message).slice(0, 200));
    if (res.headersSent) { res.destroy(); return; }
    sendJson(500, { error: String(e.stderr || e.message).slice(0, 300) });
  }
});

cache.init({ getUrl, fetchText, getInfo, hasCookies: () => cookieArgs().length > 0 });

server.listen(PORT, '127.0.0.1', () => {
  console.log(`ytproxy 已启动: http://127.0.0.1:${PORT}`);
});
