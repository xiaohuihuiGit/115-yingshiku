'use strict';
/*
 * 内封文本字幕提取（MKV / MP4）
 *
 * 背景：不少片源（尤其 4K / 国语中字）把中文字幕压在原文件里，外站没有外挂字幕。
 * 网页端不能直接渲染 MKV 内封 ASS/SRT，但可以用 ffmpeg 从 115 原片里把文字轨抽成 .srt：
 *  - 先用 ffmpeg 只读文件头列出字幕轨，挑中文文字轨（跳过 PGS 图形字幕和 forced 注释轨）；
 *  - 再用本机临时 HTTP 代理转发 115 直链，让 ffmpeg 按 Range 顺序读原片，提取文字轨；
 *  - 清掉片源塞的广告句，写入 data/cache/srt（本机立即可播），同时传回 115 同目录（家人/手机都能用）。
 *
 * 这是「字幕站没有、AI 识别又慢/限流」时最准的一条路：字幕来自片源本身，不花钱、不错句。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const PATHS = require('./paths');
const N = require('./n115');
const BACKUP115 = require('./backup115');
const ONLINE = require('./subtitle-online');

const FF = path.join(PATHS.ROOT, 'tools', 'ffmpeg.exe');
const SRT_CACHE = PATHS.p('cache', 'srt');
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
const TEXT_CODEC_RE = /^(ass|ssa|subrip|srt|webvtt|mov_text|text)$/i;
const BITMAP_CODEC_RE = /pgs|dvd_subtitle|dvb_subtitle|xsub|hdmv/i;
const CN_RE = /(中文|中字|简|繁|国语|國語|粵語|粤语|chs|cht|chi|zho|zh|cn|chinese)/i;
const FORCED_RE = /(forced|强制|注释|評論|评论|signs?|songs?)/i;
const AD_RE = /7BT0|更多高清|更多高品质|请访问\s*www|www\.[a-z0-9-]+\.(com|net|tv|org)|https?:\/\//i;

let MAX_CONCURRENT = Math.max(1, Math.min(6, Number(process.env.SUBTITLE_EMBED_CONCURRENCY) || 2));
let runningCount = 0;
const waiters = [];
function setConcurrency(n) {
  MAX_CONCURRENT = Math.max(1, Math.min(6, Number(n) || 1));
  drain();
}
function drain() {
  while (runningCount < MAX_CONCURRENT && waiters.length) {
    const w = waiters.shift();
    runningCount++;
    Promise.resolve().then(w.fn).then(w.resolve, w.reject).finally(() => {
      runningCount--;
      drain();
    });
  }
}
function slot(fn) {
  return new Promise((resolve, reject) => {
    waiters.push({ fn, resolve, reject });
    drain();
  });
}

const PROBE_CACHE = new Map(); // pc -> { at, data }
const DIR_CACHE = new Map();

function basenameStem(s) {
  return path.basename(String(s || '')).replace(/\.[a-z0-9]{2,5}$/i, '').trim();
}
function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
}
function log(msg) { console.log('[内封字幕] ' + String(msg || '').slice(0, 300)); }

async function remoteDirOf(folderCid) {
  const k = String(folderCid || '');
  if (!k) throw new Error('缺少目录');
  if (DIR_CACHE.has(k)) return DIR_CACHE.get(k);
  const p = await ONLINE.resolveRemoteDir(k, { background: true });
  if (DIR_CACHE.size > 160) DIR_CACHE.clear();
  DIR_CACHE.set(k, p);
  return p;
}

/* 临时 HTTP 代理：只监听 127.0.0.1，把 ffmpeg 的 Range 请求原样转给 115 直链并带上登录 cookie。
 * 115 CDN 对裸 ffmpeg 直连会回 403，走这里就正常。 */
function startProxy(o) {
  const sockets = new Set();
  const controllers = new Set();
  const server = http.createServer(async (req, res) => {
    const ac = new AbortController();
    controllers.add(ac);
    res.on('close', () => { try { ac.abort(); } catch (e) {} controllers.delete(ac); });
    try {
      const h = {
        'User-Agent': o.ua || 'Mozilla/5.0',
        Cookie: o.cookie || '',
        Referer: 'https://115.com/',
        'Accept-Encoding': 'identity',
      };
      if (req.headers.range) h.Range = String(req.headers.range);
      const r = await fetch(o.url, { headers: h, method: req.method === 'HEAD' ? 'HEAD' : 'GET', redirect: 'follow', signal: ac.signal });
      res.statusCode = r.status;
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
        const v = r.headers.get(k);
        if (v) res.setHeader(k, v);
      }
      if (req.method === 'HEAD' || !r.body) { res.end(); return; }
      const stream = Readable.fromWeb(r.body);
      // ffmpeg 探测完会主动断开（Range 只读了一小段），上游流被 abort 会抛 AbortError；
      // 这里必须接住，否则一个试探请求就能把整个字幕进程带走。
      stream.on('error', () => { try { res.destroy(); } catch (e2) {} });
      res.on('error', () => { try { stream.destroy(); } catch (e2) {} });
      stream.pipe(res);
    } catch (e) {
      if (!res.headersSent) res.statusCode = 502;
      try { res.end(String((e && e.message) || e)); } catch (e2) {}
    }
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: 'http://127.0.0.1:' + port + '/v' + (o.ext || ''),
        close: () => {
          try { for (const ac of controllers) ac.abort(); } catch (e) {}
          try { for (const s of sockets) s.destroy(); } catch (e) {}
          try { server.close(); } catch (e) {}
          try { if (server.closeAllConnections) server.closeAllConnections(); } catch (e) {}
        },
      });
    });
  });
}

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn(FF, args, { windowsHide: true });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { p.kill(); } catch (e) {}
    }, Math.max(1000, Number(timeoutMs) || 20000));
    p.stdout.on('data', (d) => { if (out.length < 65536) out += String(d); });
    p.stderr.on('data', (d) => { if (err.length < 65536) err += String(d); });
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: err + '\n' + e.message, timedOut }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, timedOut }); });
  });
}

/* 解析 ffmpeg -i 的字幕轨列表：返回 [{ subIndex, absIndex, codec, lang, name }] */
function parseProbe(err) {
  const lines = String(err || '').split(/\r?\n/);
  const subs = [];
  let cur = null;
  for (const line of lines) {
    const m = line.match(/^\s*Stream #0:(\d+)(?:\[[^\]]*\])?(?:\(([^)]*)\))?:\s*Subtitle:\s*([a-zA-Z0-9_]+)/);
    if (m) {
      cur = {
        absIndex: Number(m[1]),
        subIndex: subs.length,
        lang: String(m[2] || '').trim(),
        codec: String(m[3] || '').trim().toLowerCase(),
        name: '',
      };
      subs.push(cur);
      continue;
    }
    if (cur) {
      const t = line.match(/^\s*title\s*:\s*(.+)$/i);
      if (t) { cur.name = t[1].trim(); cur = null; }
      else if (/^\s*Metadata:/i.test(line)) { /* 下一行可能是 title */ }
      else if (/^\s*Stream #/i.test(line)) cur = null;
    }
  }
  return subs;
}

function pickTrack(subs) {
  const texts = (subs || []).filter((s) => TEXT_CODEC_RE.test(String(s.codec || '')) && !BITMAP_CODEC_RE.test(String(s.codec || '')));
  if (!texts.length) return null;
  const scored = texts.map((s) => {
    const label = (s.name || '') + ' ' + (s.lang || '');
    let score = 0;
    if (CN_RE.test(label)) score += 10;
    if (/chi|zho|zh|chs|cht|cn/i.test(String(s.lang || ''))) score += 6;
    if (FORCED_RE.test(String(s.name || ''))) score -= 20;
    // 《蜜谍》这类片源把英文 SDH 标成 chi 轨；光看语言码会被骗，名称里写明的英文轨直接压低。
    if (/SDH|United Kingdom|English/i.test(String(s.name || ''))) score -= 50;
    if (/^(subrip|srt|ass|ssa)$/i.test(s.codec)) score += 2;
    if (s.name && !FORCED_RE.test(s.name)) score += 1;
    return { ...s, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0] && scored[0].score >= 0 ? scored[0] : null;
}

async function probe(pc, videoName, opts) {
  const key = String(pc || '');
  const o = opts || {};
  if (!key) throw new Error('缺少 pickcode');
  const hit = PROBE_CACHE.get(key);
  if (!o.noCache && hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
  const orig = await N.originalFile(key);
  if (!orig || !orig.ok || !orig.url) throw new Error((orig && orig.msg) || '拿不到原片直链');
  const ext = path.extname(String(videoName || '')).toLowerCase() || '.mkv';
  const proxy = await startProxy({ url: orig.url, cookie: orig.cookie, ua: orig.ua, ext });
  try {
    const r = await runFfmpeg(['-hide_banner', '-i', proxy.url], Number(o.probeTimeoutMs) || 20000);
    // 403/502/超时并不是“没有内封字幕”：以前这里照样返回空轨，导致守护把整批片误转语音识别。
    // 只有 ffmpeg 正常打开文件并打印出 Input #0，才允许按字幕轨列表判断有没有内封。
    if (r.timedOut || !/Input #0/i.test(String(r.err || ''))) {
      const detail = String(r.err || '').replace(/\s+/g, ' ').slice(0, 180);
      throw new Error('探测原片失败' + (r.timedOut ? '（超时）' : '：' + detail));
    }
    const subs = parseProbe(r.err);
    const best = pickTrack(subs);
    const data = { ok: true, subs, best, textCount: subs.filter((s) => TEXT_CODEC_RE.test(s.codec)).length };
    PROBE_CACHE.set(key, { at: Date.now(), data });
    return data;
  } finally {
    proxy.close();
  }
}

function cleanSrt(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) return '';
  const blocks = text.split(/\n{2,}/);
  const kept = [];
  for (const b of blocks) {
    const lines = b.split('\n').filter((x) => x !== '');
    if (lines.length < 3) continue;
    let ti = lines.findIndex((x) => /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(x));
    if (ti < 0) continue;
    const timeLine = lines[ti].replace(/\./g, ',');
    const body = lines.slice(ti + 1).join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]*\}/g, '')
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (!body) continue;
    if (AD_RE.test(body)) continue;
    kept.push(String(kept.length + 1) + '\n' + timeLine + '\n' + body);
  }
  return kept.length ? kept.join('\n\n') + '\n' : '';
}

// 有些片源把英文 SDH 轨标成 chi（实测《蜜谍》整季如此）；只认真正含中文的字幕，
// 英文/其它语种的字幕不拿来糊弄中文用户，直接转语音识别出中文字幕。
function likelyChinese(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (!cjk) return false;
  if (latin > 200 && cjk < latin * 0.35) return false;
  return cjk >= 6;
}

function cacheFileFor(videoName, ext) {
  const stem = safeName(basenameStem(videoName));
  if (!stem) throw new Error('视频名为空');
  return path.join(SRT_CACHE, stem + (ext || '.srt'));
}

function findCached(videoName) {
  try {
    const stem = safeName(basenameStem(videoName));
    fs.mkdirSync(SRT_CACHE, { recursive: true });
    for (const x of fs.readdirSync(SRT_CACHE)) {
      if (!SUB_RE.test(x)) continue;
      if (safeName(basenameStem(x)) === stem) {
        const p = path.join(SRT_CACHE, x);
        const st = fs.statSync(p);
        if (st.size > 200) return { name: x, path: p, size: st.size };
      }
    }
  } catch (e) {}
  return null;
}

// 115 目录接口被风控时，上传/校验先停 10 分钟；字幕已经写在本机缓存里，播放不受影响。
let UPLOAD_BLOCKED_UNTIL = 0;

async function uploadIfNeeded(folderCid, name, finalPath, opts) {
  if (!folderCid) return { skipped: true };
  if (Date.now() < UPLOAD_BLOCKED_UNTIL) return { skipped: true, reason: '115限流冷却中' };
  try {
    const remoteDir = (opts && opts.remoteDir) || await remoteDirOf(folderCid);
    // 上传前看一眼目录里是不是已经有了（别的进程/手工传过就不重复占流量）
    if (!(opts && opts.force)) {
      const rows = await N.listAll(String(folderCid), { gap: 180 });
      if ((rows || []).some((x) => x && x.fid && String(x.n || '') === name)) return { remoteDir, exists: true };
    }
    await BACKUP115.cli(['upload', finalPath, remoteDir], { timeout: 180000 });
    const rows = await N.listAll(String(folderCid), { gap: 180 });
    if (!(rows || []).some((x) => x && x.fid && String(x.n || '') === name)) throw new Error('上传后 115 目录里没看到字幕文件');
    return { remoteDir, exists: false };
  } catch (e) {
    if (/限流|冷却中|排队中|405/.test(String((e && e.message) || e))) {
      UPLOAD_BLOCKED_UNTIL = Date.now() + 10 * 60 * 1000;
    }
    throw e;
  }
}

/**
 * 提取一集/一部片的内封文本字幕。
 * 返回 { ok:true, name, cues, size, cached, already } 或 { ok:false, code:'no_embedded'|'no_time', msg }
 * 不抛业务错误（调用方按返回判断）；网络/文件错误转成 ok:false。
 */
async function extract(opts) {
  const o = opts || {};
  const pc = String(o.pc || '');
  const videoName = String(o.name || o.videoName || '');
  const folderCid = String(o.folderCid || '');
  if (!pc || !videoName) return { ok: false, code: 'bad_args', msg: '缺少 pickcode 或视频名' };
  if (!VIDEO_RE.test(videoName)) return { ok: false, code: 'bad_args', msg: '不是视频文件' };
  return slot(async () => {
    const t0 = Date.now();
    try {
      const cached = findCached(videoName);
      if (cached && !o.force) {
        // 本机已有：补传一次 115（若远端有了会自动跳过），之后直接返回
        if (folderCid) await uploadIfNeeded(folderCid, cached.name, cached.path, { remoteDir: o.remoteDir }).catch(() => {});
        return { ok: true, name: cached.name, size: cached.size, cached: true, already: true, ms: Date.now() - t0 };
      }
      const pr = await probe(pc, videoName, { noCache: o.noCache });
      if (!pr.best) return { ok: false, code: 'no_embedded', msg: pr.subs.length ? '只有图形字幕（PGS/SUP），提不了文字' : '原片没有内封文本字幕', subs: pr.subs.length };
      const orig = await N.originalFile(pc);
      if (!orig || !orig.ok || !orig.url) throw new Error((orig && orig.msg) || '拿不到原片直链');
      const ext = path.extname(videoName).toLowerCase() || '.mkv';
      const proxy = await startProxy({ url: orig.url, cookie: orig.cookie, ua: orig.ua, ext });
      const tmpDir = path.join(PATHS.p('cache'), 'embed-tmp');
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpOut = path.join(tmpDir, 'e-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '.srt');
      let res;
      try {
        log('提取 ' + videoName + '（轨 ' + pr.best.absIndex + ' ' + pr.best.codec + (pr.best.name ? ' ' + pr.best.name : '') + '）');
        res = await runFfmpeg(['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-i', proxy.url,
          '-map', '0:' + pr.best.absIndex, '-c:s', 'srt', '-f', 'srt', tmpOut], Number(o.timeoutMs) || 12 * 60 * 1000);
      } finally {
        proxy.close();
      }
      if (res.timedOut) return { ok: false, code: 'no_time', msg: '提取超时，下次再试' };
      if (res.code !== 0) return { ok: false, code: 'ffmpeg', msg: ('ffmpeg 提取失败：' + String(res.err || '').replace(/\s+/g, ' ').slice(0, 160)).trim() };
      let raw = '';
      try { raw = fs.readFileSync(tmpOut, 'utf8'); } catch (e) { return { ok: false, code: 'empty', msg: '提取结果为空' }; }
      const cleaned = cleanSrt(raw);
      const cues = (cleaned.match(/\n\n/g) || []).length + (cleaned ? 1 : 0);
      if (!cleaned || cues < 2) {
        try { fs.copyFileSync(tmpOut, path.join(tmpDir, 'fail-' + pc + '.srt')); } catch (e) {}
        try { fs.unlinkSync(tmpOut); } catch (e) {}
        return { ok: false, code: 'empty', msg: '提取出来的字幕是空的（原始 ' + raw.length + ' 字节）' };
      }
      try { fs.unlinkSync(tmpOut); } catch (e) {}
      if (!likelyChinese(cleaned)) return { ok: false, code: 'no_embedded', msg: '内封轨不是中文字幕（英文/其他语种），转语音识别' };
      fs.mkdirSync(SRT_CACHE, { recursive: true });
      const finalPath = cacheFileFor(videoName, '.srt');
      const finalName = path.basename(finalPath);
      fs.writeFileSync(finalPath, '\ufeff' + cleaned, 'utf8');
      if (folderCid) {
        try { await uploadIfNeeded(folderCid, finalName, finalPath, { remoteDir: o.remoteDir, force: true }); }
        catch (e) {
          // 本机缓存已经写好：播放器本机/局域网能直接挂；上传失败留给重试
          log('上传失败（本机已缓存）：' + finalName + ' — ' + ((e && e.message) || e));
          return { ok: true, name: finalName, cues, size: fs.statSync(finalPath).size, cached: true, uploaded: false, uploadErr: String((e && e.message) || e).slice(0, 120), ms: Date.now() - t0 };
        }
      }
      log('完成 ' + finalName + '（' + cues + ' 句，' + Math.round((Date.now() - t0) / 1000) + 's）');
      return { ok: true, name: finalName, cues, size: fs.statSync(finalPath).size, cached: true, uploaded: true, ms: Date.now() - t0 };
    } catch (e) {
      return { ok: false, code: 'error', msg: ONLINE.cleanErr(e) || String((e && e.message) || e) };
    }
  });
}

module.exports = {
  extract, probe, pickTrack, parseProbe, cleanSrt, findCached,
  setConcurrency, startProxy, VIDEO_RE, SUB_RE, SRT_CACHE,
};