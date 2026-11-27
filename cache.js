// ytproxy 缓存模块：分片级渐进缓存 + 6GB LRU 淘汰
// 缓存清晰度 = min(720, 最高可用清晰度)；只缓存 ts 容器（fMP4 不缓存，混流会花屏）
// 缓存优先级：HLS 分片 > DASH 分离流合并（视频轨+音频轨 ffmpeg 合成）> 渐进式 mp4 整文件兜底
// 依赖注入：cache.init({ getUrl, fetchText, getInfo })（由 server.js 在启动时调用）
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

const CACHE_DIR = process.env.YTPROXY_CACHE_DIR || './ytproxy-cache';
// 配额支持 env 覆盖（单位 MB，默认 6144 = 6GB），方便调整与测试
const CACHE_LIMIT = (parseInt(process.env.YTPROXY_CACHE_LIMIT_MB, 10) || 6144) * 1024 * 1024;
const QUOTA_FLOOR = Math.floor(CACHE_LIMIT * 0.9); // 淘汰到 90% 以下，留余量防抖动
const MAX_RUNNING = 2;                              // 同时下载任务数（防 YT 单 IP 风控）
const SEG_RETRY = 2;                                // 单分片重试次数
const INDEX_FILE = path.join(CACHE_DIR, 'cache-index.json');

// itag → 清晰度（与 server.js HLS_ITAGS 对应；缓存不碰 1080）
const Q_ITAGS = { '720': '95', '480': '94', '360': '93', '240': '92' };
const Q_ORDER = ['720', '480', '360', '240'];

let deps = null;          // { getUrl, fetchText, getInfo }
const index = new Map();  // id -> { q, itag, container, segments:[{dur}], downloaded, size, status, createdAt, lastAccess, error }
let indexDirty = false;
let saveTimer = null;

// 任务调度
const taskQueue = [];
let running = 0;

// 活跃播放检测：最近 30s 内有分片请求视为正在播放 → 缓存分片间隔拉长，避免抢播放带宽
const activePlay = { last: 0 };
function touchPlay() { activePlay.last = Date.now(); }

// ---- 索引持久化 ----
function loadIndex() {
  try {
    const raw = fs.readFileSync(INDEX_FILE, 'utf8');
    for (const [id, v] of Object.entries(JSON.parse(raw))) { v.kind = v.kind || 'hls'; index.set(id, v); }
  } catch (e) { /* 首次启动无索引 */ }
}
function markDirty() {
  indexDirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!indexDirty) return;
    indexDirty = false;
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(INDEX_FILE, JSON.stringify(Object.fromEntries(index)));
    } catch (e) { console.error('[cache] 索引落盘失败:', e.message); }
  }, 2000);
}

function totalSize() { let s = 0; for (const v of index.values()) s += (v.size || 0); return s; }

// LRU 淘汰：超 6GB 后按最后访问时间升序删，直到低于 5.5GB
function enforceQuota() {
  if (totalSize() <= CACHE_LIMIT) return;
  const entries = [...index.entries()].sort((a, b) => (a[1].lastAccess || 0) - (b[1].lastAccess || 0));
  for (const [id, v] of entries) {
    if (totalSize() <= QUOTA_FLOOR) break;
    try { fs.rmSync(path.join(CACHE_DIR, id), { recursive: true, force: true }); } catch (e) {}
    index.delete(id);
    markDirty();
    console.log(new Date().toISOString(), `[cache] LRU 淘汰 ${id} (${v.q || '?'}p, ${Math.round((v.size || 0) / 1048576)}MB)`);
  }
}

// ---- m3u8 解析（供混流复用）----
function parseM3u8(content, baseUrl) {
  const segments = [];  // { uri, dur }
  let isFmp4 = false;
  let targetDuration = 0;
  let dur = 0;
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = parseFloat(line.split(':')[1]) || 0;
    else if (line.startsWith('#EXT-X-MAP:')) isFmp4 = true;
    else if (line.startsWith('#EXTINF:')) dur = parseFloat(line.split(':')[1]) || 0;
    else if (!line.startsWith('#')) {
      const uri = /^https?:\/\//i.test(line) ? line : new URL(line, baseUrl).href;
      segments.push({ uri, dur });
      dur = 0;
    }
  }
  return { segments, isFmp4, targetDuration };
}
// 找覆盖时间点 t 的分片索引（仅限前 limit 个）
function findSegAt(segs, t, limit) {
  let acc = 0;
  for (let i = 0; i < limit; i++) {
    if (acc + segs[i].dur > t) return i;
    acc += segs[i].dur;
  }
  return -1;
}

// ---- 下载工具 ----
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function downloadFile(url, destPath, retryLeft = SEG_RETRY) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Referer': 'https://www.youtube.com/',
        'Accept': '*/*',
        'Accept-Encoding': 'identity',
      },
    }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode)) {
        res.resume();
        return resolve(downloadFile(res.headers.location, destPath, retryLeft));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const tmp = destPath + '.part';
      const ws = fs.createWriteStream(tmp);
      res.pipe(ws);
      ws.on('finish', () => {
        ws.close(() => {
          try { fs.renameSync(tmp, destPath); resolve(fs.statSync(destPath).size); }
          catch (e) { reject(e); }
        });
      });
      ws.on('error', (e) => { ws.destroy(); reject(e); });
      res.on('error', (e) => { ws.destroy(); reject(e); });
    });
    req.on('error', reject);
  }).catch(async (e) => {
    if (retryLeft > 0) { await sleep(800); return downloadFile(url, destPath, retryLeft - 1); }
    throw e;
  });
}

// ---- 缓存任务主体 ----
async function runTask(id) {
  const v = index.get(id);
  if (!v) return;
  if (v.kind === 'mp4') return runMp4Task(id);
  return runHlsTask(id);
}

async function runHlsTask(id) {
  const v = index.get(id);
  if (!v) return;
  const dir = path.join(CACHE_DIR, id, String(v.q));
  try {
    // 1. 解析缓存清晰度的 m3u8（复用 server.js 的 getUrl/fetchText，含 25 分钟 URL 缓存）
    const m3u8Url = await deps.getUrl(id, v.itag);
    const content = await deps.fetchText(m3u8Url);
    const parsed = parseM3u8(content, m3u8Url);
    if (parsed.isFmp4 || !parsed.segments.length) {
      v.status = 'unsupported';
      v.error = parsed.isFmp4 ? 'fMP4 容器暂不支持缓存' : '无可用分片';
      markDirty();
      return;
    }
    v.container = 'ts';
    if (!v.segments || !v.segments.length) {
      v.segments = parsed.segments.map(s => ({ dur: s.dur }));
      v.targetDuration = parsed.targetDuration;
      v.downloaded = 0;
      v.size = 0;
      v.status = 'downloading';
      v.error = null;
      markDirty();
    }
    fs.mkdirSync(dir, { recursive: true });
    // 2. 顺序下载分片（断点续传：已存在且非空则跳过）
    for (let j = 0; j < v.segments.length; j++) {
      // 任务目录被 LRU 淘汰 → 停止
      if (!fs.existsSync(dir)) { v.status = 'evicted'; markDirty(); return; }
      const f = path.join(dir, j + '.ts');
      if (fs.existsSync(f) && fs.statSync(f).size > 0) {
        if (j >= v.downloaded) v.downloaded = j + 1;
        continue;
      }
      try {
        const bytes = await downloadFile(parsed.segments[j].uri, f);
        v.downloaded = j + 1;
        v.size = (v.size || 0) + bytes;
        v.lastAccess = Date.now();
        if (j % 5 === 0) markDirty();
      } catch (e) {
        try { fs.rmSync(f + '.part', { force: true }); } catch (e2) {}
        try { if (fs.existsSync(f) && fs.statSync(f).size === 0) fs.rmSync(f); } catch (e2) {}
        v.status = 'failed';
        v.error = '分片 ' + j + ' 下载失败: ' + String(e.message).slice(0, 150);
        markDirty();
        console.log(new Date().toISOString(), `[cache] ${id} 失败 @seg${j}:`, e.message);
        enforceQuota();
        return;
      }
      // 限速：有活跃播放时分片间隔拉长，避免抢实时播放带宽
      if (Date.now() - activePlay.last < 30000) await sleep(250);
    }
    v.status = 'ready';
    v.error = null;
    v.lastAccess = Date.now();
    markDirty();
    console.log(new Date().toISOString(), `[cache] ${id} 缓存完成 (${v.q}p, ${v.segments.length} 分片, ${Math.round((v.size || 0) / 1048576)}MB)`);
    enforceQuota();
  } catch (e) {
    // 解析阶段失败（视频失效/风控等），已下载分片保留供续传
    const cur = index.get(id);
    if (cur) {
      cur.status = 'failed';
      cur.error = String(e.stderr || e.message || '').slice(0, 200);
      markDirty();
    }
    console.log(new Date().toISOString(), `[cache] ${id} 解析失败:`, String(e.stderr || e.message || '').slice(0, 200));
    enforceQuota();
  }
}

// ---- mp4 整文件缓存（无 HLS 视频兜底）：流式下载 + Range 断点续传 ----
function streamAppend(url, file, done, onProgress, onTotal) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      'Referer': 'https://www.youtube.com/',
      'Accept': '*/*',
      'Accept-Encoding': 'identity',
    };
    if (done > 0) headers['Range'] = 'bytes=' + done + '-';
    let resRef = null, wsRef = null, idleTimer = null;
    // 空闲超时：连接挂起（不发数据也不结束）时自动断开，防任务永久卡在 downloading（2026-08-31 修复）
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try { resRef && resRef.destroy(); } catch (e) {}
        try { wsRef && wsRef.destroy(); } catch (e) {}
        reject(new Error('下载空闲超时(30s 无数据)'));
      }, 30000);
    };
    const clearIdle = () => clearTimeout(idleTimer);
    const req = (u.protocol === 'https:' ? https : http).get({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers,
    }, (res) => {
      resRef = res;
      if ([301, 302, 307, 308].includes(res.statusCode)) {
        res.resume();
        return resolve({ redirect: res.headers.location });
      }
      if (res.statusCode === 416) { res.resume(); return resolve({ complete: true }); } // 已下完
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      if (res.statusCode === 200 && done > 0) done = 0; // 服务器忽略 Range，重头写
      let total = null;
      const cr = res.headers['content-range']; // bytes done-total/ALL
      if (cr) { const m = /\/\s*(\d+)/.exec(cr); if (m) total = parseInt(m[1]); }
      else if (res.headers['content-length']) total = parseInt(res.headers['content-length']) + done;
      if (onTotal && total) onTotal(total); // 提前上报总大小，下载中进度条百分比实时动
      const ws = fs.createWriteStream(file, { flags: done > 0 ? 'a' : 'w' });
      wsRef = ws;
      let written = 0, lastThrottle = 0, lastProg = 0;
      res.pipe(ws); // 数据写盘（此前漏掉这行导致 mp4 缓存永远 0 字节）
      res.on('data', (c) => {
        written += c.length;
        armIdle(); // 有数据就重置空闲计时
        // 实时进度：每 500ms 上报一次（下载中进度条不冻结）
        if (onProgress) {
          const now = Date.now();
          if (now - lastProg > 500) { lastProg = now; onProgress(done + written); }
        }
        // 节流：活跃播放时每 4MB 让 200ms，避免抢实时播放带宽
        if (Date.now() - activePlay.last < 30000 && written - lastThrottle > 4 * 1048576) {
          lastThrottle = written;
          res.pause();
          setTimeout(() => res.resume(), 200);
        }
      });
      ws.on('finish', () => { clearIdle(); ws.close(() => resolve({ total, written })); });
      ws.on('error', (e) => { clearIdle(); ws.destroy(); reject(e); });
      res.on('error', (e) => { clearIdle(); ws.destroy(); reject(e); });
      armIdle(); // 连接建立后开始计时
    });
    req.setTimeout(15000, () => req.destroy(new Error('连接超时(15s)')));
    req.on('error', reject);
  });
}

// 单轨流式下载（断点续传 + 重定向 + 实时进度），返回总字节数；目录被 LRU 淘汰时置 evicted
async function downloadTrack(url, file, done, onProgress, dir, onTotal) {
  let total = null, curUrl = url;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (dir && !fs.existsSync(dir)) throw new Error('EVICTED');
    try {
      const r = await streamAppend(curUrl, file, done, onProgress, onTotal);
      if (r.redirect) { curUrl = r.redirect; continue; }
      if (r.complete) break;
      if (r.total) total = r.total;
      done += r.written;
      if (onProgress) onProgress(done);
      if (total && done >= total) break;
      if (r.written === 0 && done > 0) break; // 流结束但未到 total（连接中断）
      await sleep(600);
    } catch (e) {
      // 超时/网络抖动：短暂等待后重试（最多 6 次），全部失败才抛错置 failed（2026-08-31 修复）
      if (attempt < 5 && String(e.message).includes('超时')) { await sleep(1500); continue; }
      throw e;
    }
  }
  if (total && done < total) throw new Error('下载中断 ' + done + '/' + total);
  return total || done;
}

async function runMp4Task(id) {
  const v = index.get(id);
  if (!v) return;
  const dir = path.join(CACHE_DIR, id, 'mp4');
  if (v.dash) return runDashTask(id, v, dir); // DASH 分离流：两轨下载 + ffmpeg 合并
  const file = path.join(dir, v.itag + '.mp4');
  try {
    const client = deps.hasCookies && deps.hasCookies() ? undefined : 'web_embedded';
    const url = await deps.getUrl(id, v.itag, client); // 与 /direct 同一 client（有 cookie 走默认 client，无 cookie 走 web_embedded 防 403）
    fs.mkdirSync(dir, { recursive: true });
    const done = existsSize(file);
    v.size = done;
    const onTotal = (t) => { if (!v.total) { v.total = t; markDirty(); } };
    const total = await downloadTrack(url, file, done, (n) => {
      v.size = n; v.lastAccess = Date.now(); markDirty();
    }, dir, onTotal).catch((e) => {
      if (String(e.message) === 'EVICTED') { v.status = 'evicted'; markDirty(); return null; }
      throw e;
    });
    if (total === null) return;
    v.total = total;
    v.status = 'ready';
    v.error = null;
    v.lastAccess = Date.now();
    markDirty();
    console.log(new Date().toISOString(), `[cache] ${id} mp4 缓存完成 (${v.q}, ${Math.round((v.size || 0) / 1048576)}MB)`);
    enforceQuota();
  } catch (e) {
    const cur = index.get(id);
    if (cur) {
      cur.status = 'failed';
      cur.error = String(e.stderr || e.message || '').slice(0, 200);
      markDirty();
    }
    console.log(new Date().toISOString(), `[cache] ${id} mp4 解析失败:`, String(e.stderr || e.message || '').slice(0, 200));
    enforceQuota();
  }
}

// ---- DASH 分离流合并缓存（无 HLS 视频的高清方案）：视频轨+音频轨分别流式下载，ffmpeg -c copy 合并 ----
function existsSize(p) { try { return fs.existsSync(p) ? fs.statSync(p).size : 0; } catch (e) { return 0; } }

function mergeMp4(vFile, aFile, outFile) {
  return new Promise((resolve, reject) => {
    // 临时文件必须以 .mp4 结尾，否则 ffmpeg 无法按扩展名推断输出格式
    const tmp = outFile + '.tmp.mp4';
    execFile('ffmpeg', ['-y', '-i', vFile, '-i', aFile, '-c', 'copy', '-movflags', '+faststart', tmp],
      { timeout: 300000, maxBuffer: 16 * 1024 * 1024 }, (err) => {
        if (err) { try { fs.rmSync(tmp, { force: true }); } catch (e) {} return reject(err); }
        try { fs.renameSync(tmp, outFile); resolve(); } catch (e) { reject(e); }
      });
  });
}

async function runDashTask(id, v, dir) {
  const file = path.join(dir, v.itag + '.mp4');               // 合并产物（/direct 本地直出）
  const vFile = path.join(dir, 'v.' + v.dash.vItag + '.mp4'); // 视频轨临时文件
  const aFile = path.join(dir, 'a.' + v.dash.aItag + '.m4a'); // 音频轨临时文件
  try {
    // 重启恢复：上次已合并完成且临时轨已清理 → 直接 ready
    if (existsSize(file) > 0 && !existsSize(vFile) && !existsSize(aFile)) {
      v.total = existsSize(file); v.size = v.total; v.status = 'ready'; v.error = null;
      v.lastAccess = Date.now(); markDirty();
      console.log(new Date().toISOString(), `[cache] ${id} dash 合并缓存已存在 (${v.q}p, ${Math.round((v.size || 0) / 1048576)}MB)`);
      return;
    }
    let curV = await deps.getUrl(id, v.dash.vItag);
    let curA = await deps.getUrl(id, v.dash.aItag);
    fs.mkdirSync(dir, { recursive: true });
    // 并发下载视频轨 + 音频轨（视频轨是瓶颈，音频轨并行不增加总时长；进度以视频轨字节为准）
    const prog = (n) => { v.size = n; v.lastAccess = Date.now(); markDirty(); };
    const alive = (n) => { v.lastAccess = Date.now(); markDirty(); };
    const vOnTotal = (t) => { v.total = t; markDirty(); }; // 进度以视频轨为准（无条件覆盖残留值）
    const [vTotal, aTotal] = await Promise.all([
      downloadTrack(curV, vFile, existsSize(vFile), prog, dir, vOnTotal).catch((e) => {
        if (String(e.message) === 'EVICTED') { v.status = 'evicted'; markDirty(); return null; }
        throw e;
      }),
      downloadTrack(curA, aFile, existsSize(aFile), alive, dir, null).catch((e) => { // 音频轨不占进度
        if (String(e.message) === 'EVICTED') { v.status = 'evicted'; markDirty(); return null; }
        throw e;
      }),
    ]);
    if (vTotal === null || aTotal === null) return; // evicted
    v.total = vTotal;
    // ffmpeg 合并（-c copy 无重编码，秒级 remux）
    v.status = 'merging'; markDirty();
    await mergeMp4(vFile, aFile, file);
    try { fs.rmSync(vFile, { force: true }); fs.rmSync(aFile, { force: true }); } catch (e) {}
    v.total = existsSize(file); v.size = v.total;
    v.status = 'ready'; v.error = null; v.lastAccess = Date.now();
    markDirty();
    console.log(new Date().toISOString(), `[cache] ${id} dash 合并缓存完成 (${v.q}p, ${Math.round((v.size || 0) / 1048576)}MB)`);
    enforceQuota();
  } catch (e) {
    const cur = index.get(id);
    if (cur) { cur.status = 'failed'; cur.error = String(e.stderr || e.message || '').slice(0, 200); markDirty(); }
    console.log(new Date().toISOString(), `[cache] ${id} dash 合并失败:`, String(e.stderr || e.message || '').slice(0, 200));
    enforceQuota();
  }
}

function pump() {
  while (running < MAX_RUNNING && taskQueue.length) {
    const id = taskQueue.shift();
    running++;
    runTask(id).finally(() => { running--; pump(); });
  }
}

// ---- 对外 API ----
function init(d) {
  deps = d;
  loadIndex();
  // 恢复上次中断的下载任务（断点续传；mp4 按已下载字节 Range 续传，hls 按分片文件存在性跳过）
  for (const [id, v] of index) {
    if (v.status === 'downloading') taskQueue.push(id);
  }
  pump();
  // 定时巡检配额：避免长期无新任务时无人触发清理
  setInterval(() => { try { enforceQuota(); } catch (e) {} }, 3600 * 1000);
}

// 确保缓存任务存在（幂等）。force=true 时 failed 状态会重新尝试。
// dash: { vItag, aItag } 表示 DASH 分离流合并模式（kind 仍为 'mp4'）
function ensureCache(id, q, itag, { force = false, kind = 'hls', dash = null } = {}) {
  const cur = index.get(id);
  if (cur) {
    const same = cur.kind === kind && String(cur.itag) === String(itag) && JSON.stringify(cur.dash || null) === JSON.stringify(dash || null);
    if (same && (cur.status === 'downloading' || cur.status === 'merging' || cur.status === 'ready' || cur.status === 'unsupported')) return cur;
    if (same && cur.status === 'failed' && !force) return cur;
    if (!same) {
      // kind/itag/dash 不同：清掉旧目录再重建（一个视频只保留一种缓存）
      try { fs.rmSync(path.join(CACHE_DIR, id), { recursive: true, force: true }); } catch (e) {}
    }
    // same + failed + force：保留已下载文件/分片，断点续传重试（不重复下载）
  }
  const v = {
    kind,
    q: String(q),
    itag: String(itag),
    dash: dash || null,
    container: null,
    segments: [],
    downloaded: 0,
    size: cur && cur.kind === kind && cur.status === 'failed' ? (cur.size || 0) : 0,
    total: null,
    status: 'downloading',
    createdAt: cur ? cur.createdAt : Date.now(),
    lastAccess: Date.now(),
    error: null,
  };
  index.set(id, v);
  markDirty();
  taskQueue.push(id);
  pump();
  return v;
}

function getCacheStatus(id) {
  const v = index.get(id);
  if (!v) return { status: 'none', kind: null, q: null, progress: 0, size: null, error: null };
  let progress = 0;
  if (v.kind === 'mp4') {
    progress = v.total ? Math.min(100, Math.round((v.size || 0) / v.total * 100)) : 0;
  } else if (v.segments && v.segments.length) {
    progress = Math.min(100, Math.round((v.downloaded || 0) / v.segments.length * 100));
  }
  return { status: v.status, kind: v.kind || 'hls', q: v.q || null, progress, size: v.size || null, error: v.error || null };
}

function getEntry(id) { return index.get(id) || null; }

// 解析 /cache-seg/<id>/<n>.ts 到本地文件路径（安全校验）
function resolveSeg(id, fname) {
  const v = index.get(id);
  if (!v || !v.q || !/^\d+\.ts$/.test(fname)) return null;
  const p = path.join(CACHE_DIR, id, String(v.q), fname);
  return fs.existsSync(p) && fs.statSync(p).size > 0 ? p : null;
}

// 解析 /direct 的本地 mp4 缓存文件（仅 ready 且 itag 匹配）
function resolveMp4(id, itag) {
  const v = index.get(id);
  if (!v || v.kind !== 'mp4' || v.status !== 'ready' || String(v.itag) !== String(itag)) return null;
  const p = path.join(CACHE_DIR, id, 'mp4', String(itag) + '.mp4');
  return fs.existsSync(p) && fs.statSync(p).size > 0 ? p : null;
}

// 从 /api/info 结果计算缓存清晰度：<=720 的最高可用；只有 1080 或没有 HLS → null（不缓存）
function recommendQ(info) {
  const avail = new Set((info.hls_available || []).map(String));
  for (const q of Q_ORDER) if (avail.has(Q_ITAGS[q])) return q;
  return null;
}

// 从 /api/info 结果选择可缓存的渐进式 mp4（无 HLS 视频兑底）：含音视频、分辨率 <=720 的最高
function recommendMp4(info) {
  const cands = (info.formats || [])
    .filter(f => f.ext === 'mp4' && f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none')
    .map(f => { const m = /(\d+)x(\d+)/.exec(f.resolution || ''); return { itag: String(f.itag), h: m ? parseInt(m[2]) : 0 }; })
    .filter(f => f.h > 0 && f.h <= 720)
    .sort((a, b) => b.h - a.h);
  return cands.length ? { itag: cands[0].itag, q: String(cands[0].h) } : null;
}

// 从 /api/info 结果选择 DASH 分离流组合（无 HLS 视频的高清缓存）：<=720 最高视频轨 + 配套音频轨
function recommendDash(info) {
  const d = info && info.dash;
  if (!d || !d.vItag || !d.aItag) return null;
  return { itag: d.vItag, q: d.q, h: d.height, vItag: d.vItag, aItag: d.aItag };
}

// 统一缓存推荐：HLS 分片 > DASH 合并 > 渐进式 mp4 兜底（清晰度上限 720p）
// 返回 { kind:'hls', q, itag } | { kind:'mp4', q, itag, dash? } | null
function recommend(info) {
  const q = recommendQ(info);
  if (q) return { kind: 'hls', q, itag: Q_ITAGS[q] };
  const mp4 = recommendMp4(info);
  const dash = recommendDash(info);
  // DASH 合并仅当比渐进式 mp4 更高清才启用，否则直接下合体文件更省事
  if (dash && (!mp4 || dash.h > parseInt(mp4.q, 10))) {
    return { kind: 'mp4', q: dash.q, itag: dash.itag, dash: { vItag: dash.vItag, aItag: dash.aItag } };
  }
  if (mp4) return { kind: 'mp4', q: mp4.q, itag: mp4.itag };
  return null;
}

module.exports = {
  init, ensureCache, getCacheStatus, getEntry, resolveSeg, resolveMp4, touchPlay, recommendQ, recommendMp4, recommendDash, recommend,
  parseM3u8, findSegAt, enforceQuota, CACHE_DIR, Q_ITAGS,
};
