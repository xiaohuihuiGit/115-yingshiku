'use strict';
// 外站字幕兜底：subrain 之外再接 Assrt / OpenSubtitles / 本地 ChineseSubFinder。
// 所有源都按“能搜到、能下载、下载后能解出 srt/ass”统一成同一种结果，主流程不用关心是谁给的。
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const PATHS = require('./paths');

const pexec = promisify(execFile);
const FILE = PATHS.p('config', 'subtitle-providers.json');
const DEF = {
  order: ['subrain', 'assrt', 'opensubtitles', 'chinesesubfinder'],
  assrtToken: '',
  openSubtitlesKey: '',
  chineseSubFinderUrl: '',
};
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
const MAX = 30 * 1024 * 1024;

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const o = Object.assign({}, DEF, raw || {});
    o.order = Array.isArray(o.order) && o.order.length ? o.order.filter((x) => typeof x === 'string') : DEF.order;
    o.assrtToken = String(o.assrtToken || '');
    o.openSubtitlesKey = String(o.openSubtitlesKey || '');
    o.chineseSubFinderUrl = String(o.chineseSubFinderUrl || '').replace(/\/+$/, '');
    return o;
  } catch (e) { return Object.assign({}, DEF); }
}
function save(patch) {
  const o = Object.assign(load(), patch || {});
  fs.mkdirSync(PATHS.DIRS.config, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(o, null, 2), 'utf8');
  return o;
}
function status() {
  const c = load();
  const configured = [];
  if (c.assrtToken) configured.push('assrt');
  if (c.openSubtitlesKey) configured.push('opensubtitles');
  if (c.chineseSubFinderUrl) configured.push('chinesesubfinder');
  return {
    ok: true, order: c.order,
    assrt: !!c.assrtToken, opensubtitles: !!c.openSubtitlesKey,
    chinesesubfinder: !!c.chineseSubFinderUrl,
    chineseSubFinderUrl: c.chineseSubFinderUrl,
    configured: configured,
  };
}
function clean(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
}
function stem(s) { return path.basename(String(s || '')).replace(/\.[a-z0-9]{2,5}$/i, '').trim(); }
function pickName(meta, videoName) {
  const m = meta || {};
  return clean(m.cn || m.en || stem(videoName) || '');
}
function timeout(ms) { return AbortSignal.timeout(ms); }
async function json(url, opt, ms) {
  const r = await fetch(url, Object.assign({ headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, opt || {}, { signal: timeout(ms || 20000) }));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function bin(url, opt, ms) {
  const r = await fetch(url, Object.assign({ headers: { 'User-Agent': UA, 'Accept': '*/*' } }, opt || {}, { signal: timeout(ms || 60000) }));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const b = Buffer.from(await r.arrayBuffer());
  if (!b.length || b.length > MAX) throw new Error('字幕包为空或超过 30MB');
  return b;
}
function walk(dir, out) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push({ path: p, name: n, size: st.size });
  }
}
async function unpack(buf, workDir) {
  fs.mkdirSync(workDir, { recursive: true });
  const zip = path.join(workDir, 'sub.zip');
  fs.writeFileSync(zip, buf);
  let names = '';
  try {
    const r = await pexec('tar', ['-tf', zip], { timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    names = String(r.stdout || '');
  } catch (e) { throw new Error('字幕包解不开'); }
  const lines = names.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (const line of lines) if (/^[A-Za-z]:|^\//.test(line) || /(^|[\\/])\.\.([\\/]|$)/.test(line)) throw new Error('字幕包路径不安全');
  const outDir = path.join(workDir, 'x');
  fs.mkdirSync(outDir, { recursive: true });
  await pexec('tar', ['-xf', zip, '-C', outDir], { timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  const files = [];
  walk(outDir, files);
  const subs = files.filter((f) => SUB_RE.test(f.name));
  if (!subs.length) throw new Error('字幕包里没有 srt/ass');
  subs.sort((a, b) => (/\.ass$/i.test(b.name) ? 1 : 0) - (/\.ass$/i.test(a.name) ? 1 : 0) || b.size - a.size);
  return subs[0];
}
function direct(buf, workDir, name) {
  fs.mkdirSync(workDir, { recursive: true });
  const ext = SUB_RE.test(name) ? path.extname(name).toLowerCase() : '.srt';
  const p = path.join(workDir, 'one' + ext);
  fs.writeFileSync(p, buf);
  return { path: p, name: 'one' + ext, size: buf.length };
}

// ---------- Assrt（射手网） ----------
async function assrtSearch(meta, videoName) {
  const c = load();
  if (!c.assrtToken) return null;
  const q = pickName(meta, videoName);
  if (!q) return null;
  const j = await json('https://api.assrt.net/v1/sub/search?q=' + encodeURIComponent(q) + '&cnt=20&token=' + encodeURIComponent(c.assrtToken));
  const rows = (j && j.sub && j.sub.subs) || [];
  const withId = rows.filter((x) => x && x.id && (x.lang && /zh|chi|中文|简|繁/i.test(JSON.stringify(x.lang))));
  const pick = withId[0] || rows.find((x) => x && x.id);
  if (!pick) return null;
  return {
    provider: 'assrt', id: 'assrt:' + pick.id,
    release: clean(pick.native_name || pick.videoname || pick.filename || q),
    format: /ass/i.test(String(pick.format || '')) ? 'ass' : 'srt', size: 0,
  };
}
async function assrtDownload(id, workDir) {
  const c = load();
  if (!c.assrtToken) throw new Error('没有配置 Assrt token');
  const j = await json('https://api.assrt.net/v1/sub/detail?id=' + encodeURIComponent(id) + '&token=' + encodeURIComponent(c.assrtToken));
  const subs = (j && j.sub && j.sub.subs) || [];
  const u = subs.map((x) => x && (x.url || x.downloadUrl || x.download_url)).find(Boolean);
  if (!u) throw new Error('Assrt 没有返回下载地址');
  const buf = await bin(u);
  if (SUB_RE.test(new URL(u).pathname)) return direct(buf, workDir, new URL(u).pathname);
  return unpack(buf, workDir);
}

// ---------- OpenSubtitles ----------
async function osSearch(meta, videoName) {
  const c = load();
  if (!c.openSubtitlesKey) return null;
  const q = pickName(meta, videoName);
  if (!q) return null;
  const u = 'https://api.opensubtitles.com/api/v1/subtitles?query=' + encodeURIComponent(q) + '&languages=zh-cn%2Czh-tw&order_by=download_count&order_direction=desc';
  const j = await json(u, { headers: { 'Api-Key': c.openSubtitlesKey, 'User-Agent': '115hub v1.1' } });
  const row = (j && j.data || []).find((x) => x && x.attributes && x.attributes.files && x.attributes.files[0]);
  if (!row) return null;
  const a = row.attributes;
  return {
    provider: 'opensubtitles', id: 'os:' + String(a.files[0].file_id),
    release: clean(a.release || a.feature_details && a.feature_details.title || q),
    format: /ass/i.test(String(a.format || '')) ? 'ass' : 'srt', size: 0,
  };
}
async function osDownload(id, workDir) {
  const c = load();
  if (!c.openSubtitlesKey) throw new Error('没有配置 OpenSubtitles API Key');
  const j = await json('https://api.opensubtitles.com/api/v1/download', {
    method: 'POST',
    headers: { 'Api-Key': c.openSubtitlesKey, 'Content-Type': 'application/json', 'User-Agent': '115hub v1.1' },
    body: JSON.stringify({ file_id: Number(id) }),
  });
  if (!j || !j.link) throw new Error('OpenSubtitles 没有返回下载地址');
  const buf = await bin(j.link);
  if (SUB_RE.test(new URL(j.link).pathname)) return direct(buf, workDir, new URL(j.link).pathname);
  return unpack(buf, workDir);
}

// ---------- 本地 ChineseSubFinder（可选） ----------
// 约定：POST {url}/api/v1/search {name} -> {subtitles:[{name,url}]}；下载 URL 返回 srt/ass/zip。
async function csfSearch(meta, videoName) {
  const c = load();
  if (!c.chineseSubFinderUrl) return null;
  const q = pickName(meta, videoName);
  const j = await json(c.chineseSubFinderUrl + '/api/v1/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: q, video_name: videoName }),
  }, 15000);
  const rows = (j && (j.subtitles || j.data || j.items)) || [];
  const row = rows.find((x) => x && (x.url || x.download_url));
  if (!row) return null;
  return {
    provider: 'chinesesubfinder', id: 'csf:' + encodeURIComponent(row.url || row.download_url),
    release: clean(row.name || q), format: /ass/i.test(String(row.name || '')) ? 'ass' : 'srt', size: 0,
  };
}
async function csfDownload(id, workDir) {
  const u = decodeURIComponent(id);
  const buf = await bin(u);
  if (SUB_RE.test(new URL(u).pathname)) return direct(buf, workDir, new URL(u).pathname);
  return unpack(buf, workDir);
}

async function search(meta, videoName) {
  const c = load();
  const order = c.order.filter((x) => x !== 'subrain');
  for (const p of order) {
    try {
      if (p === 'assrt') { const r = await assrtSearch(meta, videoName); if (r) return r; }
      if (p === 'opensubtitles') { const r = await osSearch(meta, videoName); if (r) return r; }
      if (p === 'chinesesubfinder') { const r = await csfSearch(meta, videoName); if (r) return r; }
    } catch (e) { /* 一个源挂了继续下一个 */ }
  }
  return null;
}

async function download(subtitleId, workDir) {
  const id = String(subtitleId || '');
  if (id.startsWith('assrt:')) return assrtDownload(id.slice(6), workDir);
  if (id.startsWith('os:')) return osDownload(id.slice(3), workDir);
  if (id.startsWith('csf:')) return csfDownload(id.slice(4), workDir);
  throw new Error('不认识的字幕源：' + id.slice(0, 20));
}

module.exports = { load, save, status, search, download, stem, clean };
