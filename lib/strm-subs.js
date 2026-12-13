'use strict';
/*
 * 字幕影子库：把「浏览器/115 那边能看到、但 115 目录里没有对应文件」的字幕，
 * 在本地存一份，让 /strm 能按播放器规则（和 .strm 同名 + .chs/.cht/.en 后缀）挂出去。
 *
 * 为什么需要它：
 *   - 网页播放器读的是 115 的挂载字幕/内置字幕（接口返回 url），从来没有文件落到目录里；
 *   - 爆米花/Infuse 这类走 STRM 的播放器只认「同目录、同名的字幕文件」，
 *     接口里的字幕它们根本看不到，所以会出现「网页有字幕、爆米花没有」。
 *
 * 这里只做两件事：按 pickcode 把 115 的字幕抓下来存本地、给 /strm 提供文件名。
 * 不删 115 上的任何东西，也不改 115 目录结构，网页播放那条链路完全不受影响。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const N = require('./n115');

const ROOT = path.join(__dirname, '..', 'data', 'cache', 'strm-subs');
const OK_TTL = 7 * 24 * 60 * 60 * 1000;    // 抓到了：7 天内不再问 115
const EMPTY_TTL = 12 * 60 * 60 * 1000;     // 115 说没有：12 小时内不再问
const FAIL_TTL = 20 * 60 * 1000;           // 接口失败：20 分钟后再试
const MAX_BYTES = 6 * 1024 * 1024;         // 单条字幕上限，超过就当异常
const MAX_PER_ITEM = 6;                    // 一部片最多留 6 条，够简繁英了
const MIN_GAP = 1200;                      // 两次问 115 之间至少隔 1.2 秒，避免撞限流
const DAILY_CAP = 400;                     // 一天最多问 400 次，防止整库扫描把额度打光

const running = new Map();
let lastAskAt = 0;
let dayKey = '';
let dayCount = 0;

function pcKey(pc) {
  return String(pc || '').replace(/[^a-z0-9]/gi, '').slice(0, 40);
}
function dirOf(pc) { return path.join(ROOT, pcKey(pc)); }
function metaFile(pc) { return path.join(dirOf(pc), 'meta.json'); }

function readMeta(pc) {
  try {
    const d = JSON.parse(fs.readFileSync(metaFile(pc), 'utf8'));
    if (!d || typeof d !== 'object') return null;
    return d;
  } catch (e) { return null; }
}

function writeMeta(pc, data) {
  try {
    const dir = dirOf(pc);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(metaFile(pc), JSON.stringify(data));
  } catch (e) { /* 缓存写不进去不影响播放 */ }
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function budgetOk() {
  const k = todayKey();
  if (k !== dayKey) { dayKey = k; dayCount = 0; }
  return dayCount < DAILY_CAP;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 115 返回的字幕标题有「[内置字幕]简体中文」「繁體中文」「English」这些写法，统一成后缀
function tagOf(title) {
  const s = String(title || '');
  if (/简|簡|chs|sc\b|hans|chi-cn/i.test(s) && !/繁|cht|tc\b|hant/i.test(s)) return 'chs';
  if (/繁|cht|tc\b|hant/i.test(s)) return 'cht';
  if (/英|eng|\ben\b|english/i.test(s)) return 'en';
  if (/日|jpn|\bjp\b/i.test(s)) return 'ja';
  if (/韩|韓|kor|\bkr\b/i.test(s)) return 'ko';
  if (/中|chi|zh/i.test(s)) return 'zh';
  return '';
}

function extOf(buf, name) {
  const head = buf.slice(0, 500).toString('utf8').replace(/^\uFEFF/, '');
  if (/\[Script Info\]/i.test(head) || /^Dialogue\s*:/im.test(head)) return '.ass';
  if (/^WEBVTT/.test(head.trim())) return '.vtt';
  const e = path.extname(String(name || '')).toLowerCase();
  if (e === '.ass' || e === '.ssa') return '.ass';
  if (e === '.vtt') return '.vtt';
  return '.srt';
}

function safeFile(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 60) || 'sub';
}

// 给 /strm 用：已缓存的字幕清单（同步读，不碰网络）
function listPc(pc) {
  const m = readMeta(pc);
  if (!m || !Array.isArray(m.files) || !m.files.length) return [];
  return m.files.filter((f) => f && f.file && fs.existsSync(path.join(dirOf(pc), f.file)));
}

function filePath(pc, file) {
  const dir = dirOf(pc);
  const full = path.join(dir, path.basename(String(file || '')));
  if (!full.startsWith(dir)) return '';
  try { return fs.statSync(full).size > 0 ? full : ''; } catch (e) { return ''; }
}

function fresh(m) {
  if (!m || !m.at) return false;
  const age = Date.now() - Number(m.at);
  if (m.state === 'ok') return age < OK_TTL && Array.isArray(m.files) && m.files.length > 0;
  if (m.state === 'empty') return age < EMPTY_TTL;
  return age < FAIL_TTL;
}

// 抓一部片的 115 在线字幕：内置文本字幕 + 115 上挂的字幕，都落到本地
async function ensurePc(pc, opts) {
  const key = pcKey(pc);
  if (!key) return [];
  const old = readMeta(pc);
  if (fresh(old)) return Array.isArray(old.files) ? old.files : [];
  if (running.has(key)) return running.get(key);
  if (!budgetOk()) return [];

  const task = (async () => {
    if (Date.now() - lastAskAt < MIN_GAP) await sleep(MIN_GAP - (Date.now() - lastAskAt));
    lastAskAt = Date.now();
    dayCount++;
    let j = null;
    try {
      j = await N.getUrgent('https://webapi.115.com/files/video/subtitle?pickcode=' + encodeURIComponent(pc));
    } catch (e) {
      writeMeta(pc, { at: Date.now(), state: 'fail', files: (old && old.files) || [] });
      return (old && old.files) || [];
    }
    const d = (j && j.data) || {};
    const raw = [].concat(d.list || [], d.autoload || []);
    if (!j || j.state !== true) {
      writeMeta(pc, { at: Date.now(), state: 'fail', files: (old && old.files) || [] });
      return (old && old.files) || [];
    }
    if (!raw.length) {
      writeMeta(pc, { at: Date.now(), state: 'empty', files: [] });
      return [];
    }
    const dir = dirOf(pc);
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    const seen = new Set();
    for (const s of raw) {
      if (files.length >= MAX_PER_ITEM) break;
      let u = String(s.url || s.sub_url || s.download_url || s.subtitle_url || '');
      if (!u) continue;
      if (u.startsWith('//')) u = 'https:' + u;
      if (seen.has(u)) continue;
      seen.add(u);
      try {
        const r = await N.hlsStream(u);
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length || buf.length > MAX_BYTES) continue;
        const title = String(s.title || s.name || s.language || '');
        const tag = tagOf(title);
        const ext = extOf(buf, title);
        const file = safeFile(`${tag || 'zh'}-${files.length + 1}${ext}`);
        fs.writeFileSync(path.join(dir, file), buf);
        files.push({ file, tag, size: buf.length, from: title });
      } catch (e) { /* 单条失败不影响其他 */ }
    }
    const state = files.length ? 'ok' : 'empty';
    // 新抓到的不覆盖旧的：先把老的还能用的合并进来，避免一次接口抖动把字幕清空
    const keep = ((old && old.files) || []).filter((f) => f && f.file && !files.some((x) => x.file === f.file) &&
      fs.existsSync(path.join(dir, f.file)));
    const all = files.concat(keep).slice(0, MAX_PER_ITEM);
    writeMeta(pc, { at: Date.now(), state, files: all });
    return all;
  })().finally(() => { running.delete(key); });

  running.set(key, task);
  return task;
}

// ---------- 115 目录里真实存在的字幕文件：也镜像一份到本地 ----------
// 115 的下载直链必须带 Cookie，播放器自己跟 302 会拿到 403「no cookie」，
// 所以外部字幕也要先落到本地，再由 /strm 直接吐字节。
const SRC_RUNNING = new Map();

function srcMeta(pc) { return path.join(dirOf(pc), 'srcs.json'); }
function readSrcs(pc) {
  try { return JSON.parse(fs.readFileSync(srcMeta(pc), 'utf8')) || {}; } catch (e) { return {}; }
}
function writeSrcs(pc, o) {
  try { fs.mkdirSync(dirOf(pc), { recursive: true }); fs.writeFileSync(srcMeta(pc), JSON.stringify(o)); } catch (e) { /* 忽略 */ }
}
function srcName(orig, ext) {
  return 'src-' + crypto.createHash('sha1').update(String(orig)).digest('hex').slice(0, 10) + ext;
}
function srcPath(pc, orig) {
  const m = readSrcs(pc);
  const hit = m[String(orig)];
  if (!hit || !hit.file) return '';
  const full = path.join(dirOf(pc), hit.file);
  try { return fs.statSync(full).size > 0 ? full : ''; } catch (e) { return ''; }
}

async function ensureSrc(pc, origName, opts) {
  const key = pcKey(pc);
  if (!key || !origName) return '';
  const has = srcPath(pc, origName);
  if (has) return has;
  const rk = key + '|' + origName;
  if (SRC_RUNNING.has(rk)) return SRC_RUNNING.get(rk);
  const task = (async () => {
    const ext = path.extname(String(origName)).toLowerCase() || '.srt';
    const want = Number(opts && opts.size) || 0;
    const vpc = (opts && opts.videoPc) || '';
    let buf = null;
    // 首选：走「视频字幕接口」。115 的文件下载直链（cdnfhnfile）现在一律 403，
    // 而字幕接口给出的地址能正常取到字节，所以实体字幕也借这条道。
    if (vpc) {
      let list = listPc(vpc);
      if (!list.length) list = await ensurePc(vpc).catch(() => []);
      const hit = want ? list.find((f) => Number(f.size) === want) : (list.length === 1 ? list[0] : null);
      if (hit) {
        const p = filePath(vpc, hit.file);
        try { if (p) buf = fs.readFileSync(p); } catch (e) { buf = null; }
      }
    }
    // 兜底：文件下载直链（个别文件/账号还能过）
    if (!buf) {
      const d = await N.fileDownloadUrl(pc).catch(() => null);
      if (d && d.ok && d.url) {
        try {
          const r = await N.hlsStream(d.url);
          if (r.ok) buf = Buffer.from(await r.arrayBuffer());
        } catch (e) { buf = null; }
      }
    }
    if (!buf || !buf.length || buf.length > MAX_BYTES) return '';
    const file = srcName(origName, ext);
    try {
      fs.mkdirSync(dirOf(pc), { recursive: true });
      fs.writeFileSync(path.join(dirOf(pc), file), buf);
    } catch (e) { return ''; }
    const m = readSrcs(pc);
    m[String(origName)] = { file, size: buf.length, at: Date.now() };
    writeSrcs(pc, m);
    return path.join(dirOf(pc), file);
  })().finally(() => { SRC_RUNNING.delete(rk); });
  SRC_RUNNING.set(rk, task);
  return task;
}

// 老缓存清理：90 天没动过、又没有对应条目的目录直接删掉
function prune() {
  let names = [];
  try { names = fs.readdirSync(ROOT); } catch (e) { return 0; }
  let n = 0;
  const cut = Date.now() - 90 * 24 * 60 * 60 * 1000;
  for (const name of names) {
    const dir = path.join(ROOT, name);
    try {
      const st = fs.statSync(dir);
      if (st.isDirectory() && st.mtimeMs < cut) { fs.rmSync(dir, { recursive: true, force: true }); n++; }
    } catch (e) { /* 忽略 */ }
  }
  return n;
}

module.exports = { ensurePc, ensureSrc, srcPath, listPc, filePath, tagOf, extOf, prune, ROOT };

// 启动后清一次 90 天没动过的影子字幕，别让缓存目录越积越大
setTimeout(() => { try { prune(); } catch (e) { /* 忽略 */ } }, 5 * 60 * 1000).unref();
