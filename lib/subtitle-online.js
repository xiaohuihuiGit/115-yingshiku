'use strict';
/*
 * 外站中文字幕：暮雨字幕网（subrain.tv）
 *
 * 只做三件事：
 *  1) 按片名/年份找到作品页；
 *  2) 在作品页里挑与视频版本对得上的中文字幕；
 *  3) 下载 zip，取出 ASS/SRT，改成视频同名，上传回 115 同目录。
 *
 * 站点不需要登录，也没有 Turnstile；但页面/下载偶尔很慢，所以所有请求都带超时和一次重试。
 * 上传复用 backup115 的 115driver CLI，不另造一套 115 上传协议。
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const PATHS = require('./paths');
const N = require('./n115');
const BACKUP115 = require('./backup115');
const PROVIDERS = require('./subtitle-providers');
const STORAGE = require('./cache');

const pexec = promisify(execFile);
const BASE = 'https://subrain.tv';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
const MAX_ZIP = 30 * 1024 * 1024;
const WORK_ROOT = PATHS.p('cache', 'subtitle-auto');
const SRT_CACHE = PATHS.p('cache', 'srt');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function cleanErr(e) {
  return String((e && e.message) || e || '未知错误')
    .replace(/--cookie\s+\S+/gi, '--cookie [已隐藏]')
    .replace(/(UID|CID|SEID|KID)=[^;\s]+/gi, '$1=[已隐藏]')
    .slice(0, 240);
}
function basenameStem(s) {
  return path.basename(String(s || '')).replace(/\.[a-z0-9]{2,5}$/i, '').trim();
}
function stripTags(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}
function longestCn(s) {
  const a = String(s || '').match(/[\u4e00-\u9fa5]{2,}/g) || [];
  return a.sort((x, y) => y.length - x.length)[0] || '';
}
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}
const STOP = new Set(('the a an of and for with usa us uk v2 v3 imax uhd hdr hdr10 dv bluray blu-ray ' +
  'remux web webrip web-dl hdrip bdrip x265 x264 h265 h264 hevc avc aac ac3 ddp dd dts hdma truehd ' +
  'atmos 10bit 8bit 60fps 30fps 4k 2160p 1080p 720p').split(/\s+/));
function tokens(s) {
  const raw = String(s || '').toLowerCase().replace(/[._\-]+/g, ' ');
  const arr = raw.match(/[a-z0-9]+|[\u4e00-\u9fa5]+/g) || [];
  return new Set(arr.filter((x) => x.length > 1 && !STOP.has(x) && !/^(19|20)\d{2}$/.test(x)));
}
function groupOf(s) {
  const m = String(s || '').match(/-([a-z0-9]{2,})(?:\.[a-z0-9]{2,5})?$/i);
  return m ? m[1].toLowerCase() : '';
}
function parseMeta(name, title, year) {
  const raw = basenameStem(name);
  // 文件名常带“更多无水印高清电影请访问…”“[某某压制]”这类垃圾串，片名一律优先用界面上的干净标题
  const cnTitle = longestCn(String(title || '').replace(/\.(mkv|mp4|avi|ts)$/i, ''));
  const cn = (cnTitle && cnTitle.length >= 2 ? cnTitle : '') || longestCn(raw) || '';
  const ym = String(year || '').match(/\b(19\d{2}|20\d{2})\b/) || raw.match(/\b(19\d{2}|20\d{2})\b/);
  const y = ym ? ym[0] : '';
  let en = raw
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)/g, ' ')
    .replace(/[\u4e00-\u9fa5]+/g, ' ')
    .split(/\bS\d{1,2}E\d{1,3}\b/i)[0]
    .replace(/[._]+/g, ' ')
    .replace(/\b(usa|us|uk|v2|v3|imax|uhd|hdr|hdr10|dv|bluray|blu-ray|remux|web|webrip|web-dl|hdrip|bdrip|x265|x264|h265|h264|hevc|avc|aac|ac3|ddp|dd|dts|hdma|truehd|atmos|10bit|8bit|60fps|30fps|4k|2160p|1080p|720p)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = en.search(/\b(19|20)\d{2}\b/);
  if (cut > 0) en = en.slice(0, cut).trim();
  if (!en || en.length < 2) {
    const t = String(title || '').replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    en = /^[\x00-\x7f]+$/.test(t) ? t : '';
  }
  const ep = (raw.match(/S(\d{1,2})E(\d{1,3})/i) || []).slice(1).map(Number);
  return { cn, en, year: y, raw, ep };
}

function fetchSignal(ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, ms);
  return { signal: ctl.signal, done: () => clearTimeout(t) };
}
async function getText(url, opts, ms) {
  const o = opts || {};
  const c = fetchSignal(ms || 30000);
  try {
    const r = await fetch(url, {
      method: o.method || 'GET',
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7',
        'Accept': o.accept || 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        ...(o.headers || {}),
      },
      body: o.body,
      redirect: 'follow',
      signal: c.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return text;
  } finally { c.done(); }
}
async function getBuf(url, opts, ms) {
  const o = opts || {};
  const c = fetchSignal(ms || 60000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': '*/*', ...(o.headers || {}) },
      redirect: 'follow',
      signal: c.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const ab = await r.arrayBuffer();
    return Buffer.from(ab);
  } finally { c.done(); }
}
async function retry(fn, n) {
  let err = null;
  for (let i = 0; i <= (n == null ? 1 : n); i++) {
    try { return await fn(); } catch (e) {
      err = e;
      if (i < (n == null ? 1 : n)) await sleep(1200 + i * 800);
    }
  }
  throw err;
}

async function searchMedia(meta) {
  const queries = [];
  if (meta.cn && meta.cn.length >= 2) queries.push(meta.cn);
  if (meta.en && meta.en.length >= 2 && norm(meta.en) !== norm(meta.cn)) queries.push(meta.en);
  if (!queries.length && meta.raw) queries.push(meta.raw);
  const seen = new Map();
  let errors = 0;
  for (const q of queries.slice(0, 2)) {
    let rows = [];
    try {
      const text = await retry(() => getText(BASE + '/search?keyword=' + encodeURIComponent(q), { accept: 'application/json' }, 40000), 2);
      rows = JSON.parse(text);
    } catch (e) { errors++; rows = []; }
    if (!Array.isArray(rows)) rows = [];
    for (const r of rows) {
      if (!r || !r.id) continue;
      let score = 0;
      const ry = String(r.year || '');
      if (meta.year && ry === String(meta.year)) score += 10;
      else if (meta.year && ry && Math.abs(Number(ry) - Number(meta.year)) <= 1) score += 3;
      if (norm(r.title) === norm(q)) score += 5;
      else if (norm(r.title).includes(norm(q)) || norm(q).includes(norm(r.title))) score += 2;
      if (r.type === 'movie') score += 1;
      const rating = Number(r.doubanRating) || 0;
      if (rating > 0) score += Math.min(3, rating / 3);
      const sm = String(r.subtitleLabel || '').match(/(\d+)\s*条/);
      if (sm) score += Math.min(3, Number(sm[1]) * 0.3);
      if (/暂无字幕/.test(String(r.subtitleLabel || ''))) score -= 10;
      const old = seen.get(String(r.id));
      if (!old || score > old.score) seen.set(String(r.id), { ...r, score });
    }
  }
  const out = [...seen.values()].sort((a, b) => b.score - a.score || String(b.year).localeCompare(String(a.year)));
  // 一条都没搜到、且请求本身全挂了：说“连不上”，别让用户以为库里没这部片
  if (!out.length && errors && errors === Math.min(2, queries.length)) {
    throw new Error('字幕站这会儿连不上，过一分钟再点一次');
  }
  return out;
}

function mediaCandidates(html) {
  const out = [];
  const re = /<a title="([^"]*)"[^>]*href="\/subtitle\/(\d+)"[^>]*>/g;
  let m;
  while ((m = re.exec(html))) {
    const start = m.index;
    let end = html.indexOf('<div class="rounded-2xl', start + 1);
    if (end < 0 || end > start + 3500) end = Math.min(html.length, start + 3500);
    const chunk = html.slice(start, end);
    const text = stripTags(chunk);
    const lang = /简体中文|繁體中文|简中|繁中|中英|双语|中文/.test(text);
    if (!lang) continue;
    let format = '';
    if (/\bASS\b/i.test(text)) format = 'ass';
    else if (/\bSRT\b/i.test(text)) format = 'srt';
    else if (/\bSUP\b/i.test(text)) format = 'sup';
    const size = Number((text.match(/(\d+(?:\.\d+)?)\s*(MB|KB)/i) || [])[1]) || 0;
    out.push({
      id: m[2],
      release: m[1].replace(/\u200b/g, '').trim(),
      text,
      format,
      size,
    });
  }
  return out;
}

function releaseEp(s) {
  const t = String(s || '');
  let m = t.match(/S(\d{1,2})E(\d{1,3})/i);
  if (m) return { s: Number(m[1]) || 0, e: Number(m[2]) || 0 };
  m = t.match(/(?:^|[^A-Za-z0-9])S(\d{1,2})(?![0-9E])/i);
  if (m) return { s: Number(m[1]) || 0, e: 0 };
  return { s: 0, e: 0 };
}

function pickCandidate(candidates, videoName, meta, media) {
  const vn = basenameStem(videoName);
  const vt = tokens(vn);
  const vg = groupOf(vn);
  const vres = (vn.match(/\b(2160p|1080p|720p)\b/i) || [])[1] || '';
  const vEp = (vn.match(/S(\d{1,2})E(\d{1,3})/i) || []).slice(1).map(Number);
  const hasEpCands = candidates.some((c) => /S\d{1,2}E\d{1,3}/i.test(c.release));
  const mt = norm(meta && meta.cn ? meta.cn : '');
  const mediaTitleOk = !!(media && mt && (() => {
    const nt = norm(media.title);
    return !!nt && (nt.includes(mt) || mt.includes(nt));
  })());
  const scored = candidates.map((c) => {
    let score = 0;
    if (norm(c.release) === norm(vn)) score += 12;
    const rt = tokens(c.release);
    let shared = 0;
    for (const t of rt) if (vt.has(t)) shared++;
    score += Math.min(8, shared * 1.2);
    if (vg && c.release.toLowerCase().includes(vg)) score += 4;
    // 中文片名 + 英文发布名时 token 完全不重合；作品页是按片名搜出来的，片名对得上先给基础分，
    // 再用季/集/分辨率判断是不是同一个版本，避免“有字幕却说对不上”。
    if (mediaTitleOk) score += 4;
    const cres = (c.release.match(/\b(2160p|1080p|720p)\b/i) || [])[1] || '';
    if (vres && cres) score += cres.toLowerCase() === vres.toLowerCase() ? 3 : -6;
    if (/remux/i.test(vn) && /remux/i.test(c.release)) score += 2;
    if (/blu-?ray/i.test(vn) && /blu-?ray/i.test(c.release)) score += 1;
    if (/双语|简体中文\s*\+\s*英语|简\s*\+\s*英/.test(c.text || '')) score += 4;
    if (c.format === 'ass') score += 2;
    if (c.format === 'sup') score -= 20;
    if (/\bCAM\b|HDTS|枪版/i.test(c.release)) score -= 20;
    if (vEp.length === 2) {
      const ce = releaseEp(c.release);
      if (ce.e) {
        if (ce.s === vEp[0] && ce.e === vEp[1]) score += 8;
        else score -= 15;
      } else if (ce.s) {
        // 整季包/合集（S01 不带 E）：同季可用，跨季直接排除
        if (ce.s === vEp[0]) score += 6;
        else score -= 15;
      } else if (hasEpCands) {
        score -= 10;
      }
    }
    return { ...c, score };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best) return null;
  if (best.score < 7) return null;
  return best;
}

// 从整季字幕包里挑出和视频同一集的字幕：S01E02 / 第2集 / E02 都能认。
// 多集字幕包但如果找不到本集，必须返回 null，绝不能随便拿第一集顶上去。
function pickEpisodeFile(files, videoName) {
  const list = (files || []).filter((f) => f && f.path);
  if (!list.length) return null;
  const vEp0 = releaseEp(videoName);
  const vEp = (vEp0 && vEp0.e) ? vEp0 : (() => {
    const m = String(videoName || '').match(/第\s*(\d{1,3})\s*[集话期]/);
    return m ? { s: 0, e: Number(m[1]) || 0 } : null;
  })();
  if (!vEp || !vEp.e) return list[0];
  const marked = list.map((f) => ({ ...f, _ep: releaseEp(f.name || f.path) || {} })).filter((f) => f._ep && f._ep.e);
  if (!marked.length) return list.length === 1 ? list[0] : null;
  const hit = marked.filter((f) => f._ep.e === vEp.e && (!vEp.s || !f._ep.s || f._ep.s === vEp.s));
  if (!hit.length) return null;
  const rank = (f) => {
    let n = 0;
    if (/双语|简.*英|chs.*eng|chs&eng|chinese/i.test(f.name)) n += 2;
    if (/\.ass$/i.test(f.name)) n += 2;
    if (/简|chs|zh/i.test(f.name)) n += 1;
    return n;
  };
  hit.sort((a, b) => rank(b) - rank(a) || (b.size || 0) - (a.size || 0));
  return hit[0];
}

function walkFiles(dir, out) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    let st;
    try { st = fs.statSync(p); } catch (e) { continue; }
    if (st.isDirectory()) walkFiles(p, out);
    else out.push({ path: p, name: n, size: st.size });
  }
}

async function downloadSubtitle(subtitleId, workDir) {
  const body = new URLSearchParams({ subtitleId: String(subtitleId) }).toString();
  const text = await retry(() => getText(BASE + '/subtitle/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    accept: 'application/json',
  }, 30000), 2);
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('下载接口没有返回 JSON'); }
  if (!j || j.success !== true || !j.downloadUrl) throw new Error((j && j.msg) || '字幕站没有给下载地址');
  const url = new URL(j.downloadUrl, BASE);
  if (url.protocol !== 'https:' || !/(^|\.)subrain\.tv$/i.test(url.hostname)) throw new Error('下载地址不在字幕站域名内');
  const buf = await retry(() => getBuf(url.href, {}, 90000), 2);
  if (!buf.length) throw new Error('下载到空文件');
  if (buf.length > MAX_ZIP) throw new Error('字幕包超过 30MB，先不自动处理');

  fs.mkdirSync(workDir, { recursive: true });
  const zip = path.join(workDir, 'sub.zip');
  fs.writeFileSync(zip, buf);
  let names = '';
  try {
    const r = await pexec('tar', ['-tf', zip], { timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    names = String(r.stdout || '');
  } catch (e) { throw new Error('字幕包解不开'); }
  const lines = names.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length) throw new Error('字幕包是空的');
  for (const line of lines) {
    if (/^[A-Za-z]:|^\//.test(line) || /(^|[\\/])\.\.([\\/]|$)/.test(line)) throw new Error('字幕包里有不安全路径，已放弃');
  }
  const outDir = path.join(workDir, 'x');
  fs.mkdirSync(outDir, { recursive: true });
  await pexec('tar', ['-xf', zip, '-C', outDir], { timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  const files = [];
  walkFiles(outDir, files);
  const subs = files.filter((f) => SUB_RE.test(f.name));
  if (!subs.length) throw new Error('字幕包里没有 ASS/SRT');
  subs.sort((a, b) => {
    const ax = /\.ass$/i.test(a.name) ? 1 : 0;
    const bx = /\.ass$/i.test(b.name) ? 1 : 0;
    if (ax !== bx) return bx - ax;
    return b.size - a.size;
  });
  const chosen = subs.find((x) => /(简|繁|中|chs|cht|zh)/i.test(x.name)) || subs[0];
  return {
    file: chosen.path, ext: path.extname(chosen.name).toLowerCase(), name: chosen.name, size: chosen.size,
    files: subs.map((x) => ({ path: x.path, name: x.name, size: x.size })),
  };
}

async function resolveRemoteDir(cid, opts) {
  const bg = !!(opts && opts.background);
  const lopts = bg ? { gap: 200 } : { urgent: true, gap: 120 };
  const ph = await N.resolvePlayHouse();
  const target = String(cid || '');
  if (!target) throw new Error('缺少目录 ID');
  for (const [name, id] of Object.entries(ph.dirs || {})) {
    if (String(id) === target) return ph.libName + '/' + name;
    let rows = [];
    try { rows = await N.listAll(String(id), lopts); } catch (e) { rows = []; }
    const hit = rows.find((x) => !x.fid && String(x.cid) === target);
    if (hit) return ph.libName + '/' + name + '/' + hit.n;
    for (const row of rows.filter((x) => !x.fid && x.cid)) {
      let sub = [];
      try { sub = await N.listAll(String(row.cid), lopts); } catch (e) { sub = []; }
      const h2 = sub.find((x) => !x.fid && String(x.cid) === target);
      if (h2) return ph.libName + '/' + name + '/' + row.n + '/' + h2.n;
    }
  }
  throw new Error('找不到这个 115 目录的路径');
}

async function attach(opts) {
  const o = opts || {};
  const folderCid = String(o.folderCid || '');
  const videoName = String(o.videoName || '');
  const subtitleId = String(o.subtitleId || '');
  if (!folderCid || !videoName || !subtitleId) throw new Error('缺少目录、视频名或字幕 ID');
  const remoteDir = o.remoteDir || await resolveRemoteDir(folderCid);
  const base = basenameStem(videoName);
  if (!base) throw new Error('视频名为空');
  const workDir = path.join(WORK_ROOT, 'one-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6));
  try {
    const got = /^(assrt|os|csf):/.test(subtitleId)
      ? await PROVIDERS.download(subtitleId, workDir)
      : await downloadSubtitle(subtitleId, workDir);
    const pack = Array.isArray(got.files) && got.files.length
      ? got.files
      : [{ path: got.file, name: got.name || path.basename(String(got.file || '')), size: got.size || 0 }];
    const picked = pickEpisodeFile(pack, videoName);
    if (!picked || !picked.path) {
      throw new Error(pack.length > 1 ? ('字幕包里有 ' + pack.length + ' 集，但没找到这一集') : '字幕包里没有可用字幕');
    }
    const pickedName = String(picked.name || picked.path || '');
    const ext = path.extname(pickedName).toLowerCase() || got.ext || '.srt';
    const finalName = base + ext;
    const finalPath = path.join(workDir, finalName);
    fs.copyFileSync(picked.path, finalPath);
    // 原始字幕留一份在 data/cache/srt：115 上传失败/离线时，播放器仍能直接从本机挂上；
    // 也方便同一条目重复播放不再去字幕站下一遍。
    let cached = '';
    try {
      fs.mkdirSync(SRT_CACHE, { recursive: true });
      const cp = path.join(SRT_CACHE, finalName);
      fs.copyFileSync(finalPath, cp);
      cached = cp;
    } catch (e) { /* 缓存失败不影响挂到 115 */ }
    await BACKUP115.cli(['upload', finalPath, remoteDir], { timeout: 120000 });
    try { STORAGE.enforce(); } catch (e) { /* 上限清理失败不影响这次挂载 */ }
    const rows = await N.listAll(folderCid, { urgent: true, gap: 150 }).catch(() => []);
    if (!rows.some((x) => x && x.n === finalName)) throw new Error('上传后 115 目录里没看到字幕文件');
    return { ok: true, name: finalName, remoteDir, size: picked.size || got.size || 0, cached: !!cached };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {}
  }
}

async function searchForVideo(videoName, meta) {
  const m = meta || parseMeta(videoName, '', '');
  const medias = await searchMedia(m);
  if (!medias.length) throw new Error('字幕站没搜到这部片');
  let lastErr = null;
  for (const media of medias.slice(0, 3)) {
    let html = '';
    try {
      html = await retry(() => getText(BASE + '/media/' + encodeURIComponent(media.id), {}, 90000), 2);
    } catch (e) { lastErr = e; continue; }
    const cands = mediaCandidates(html);
    if (!cands.length) { lastErr = new Error('作品页里没有中文字幕'); continue; }
    const best = pickCandidate(cands, videoName, m, media);
    if (!best) { lastErr = new Error('有中文字幕，但没有和这个版本对得上的'); continue; }
    return { media, candidates: cands, best };
  }
  // subrain 没结果时再问 Assrt / OpenSubtitles / 本地 ChineseSubFinder。
  try {
    const alt = await PROVIDERS.search(m, videoName);
    if (alt) return { media: { id: alt.id, title: alt.provider }, candidates: [alt], best: alt, provider: alt.provider };
  } catch (e) { /* 兜底源失败不覆盖原错误 */ }
  throw lastErr || new Error('没有可用的中文字幕');
}

module.exports = {
  searchMedia, mediaCandidates, pickCandidate, pickEpisodeFile, downloadSubtitle,
  searchForVideo, attach, resolveRemoteDir, parseMeta, cleanErr,
  VIDEO_RE, SUB_RE,
};
