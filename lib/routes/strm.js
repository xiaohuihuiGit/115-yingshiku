'use strict';
// STRM 虚拟目录：给网易爆米花 / Infuse 这类播放器“扫一个小文本文件，播放时才拉流”。
//  - /strm 本身是一个只读 WebDAV 目录，仍然使用 dav.json 的 Basic 密码
//  - 目录里的 .strm 不是视频，是一行带签名的播放地址；播放器读它不会反复扫 115 目录
//  - .strm 里不放 WebDAV 密码、115 Cookie；token 只绑定“这一部 + 这一集”
//  - .strm 的地址按客户端访问时的 Host 生成：局域网访问就写局域网 IP，Tailscale/域名访问就写对应地址
//  - 静态文件不适合短期过期 token，所以 token 长期有效、可一键轮换；轮换后旧 .strm 全部失效

const fs = require('fs');
const path = require('path');
const DAV = require('./dav');
const TOKEN = require('../strm-token');
const C = require('../classify');

function origin(req) {
  const base = String(process.env.HUB115_STRM_BASE || '').trim().replace(/\/+$/, '');
  if (base) return base;
  const h = (req && req.headers) || {};
  const proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim()
    || (req && req.socket && req.socket.encrypted ? 'https' : 'http');
  let host = String(h['x-forwarded-host'] || h.host || '127.0.0.1:7788').split(',')[0].trim();
  // Host 会直接进 .strm 文本，做一次白名单校验，避免 CRLF / 奇怪字符注入
  if (!/^[a-z0-9.\-:\[\]]+$/i.test(host)) host = '127.0.0.1:7788';
  return proto + '://' + host;
}

function enc(s) { return encodeURIComponent(String(s)); }
function encPath(p) { return String(p).split('/').map(enc).join('/'); }
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function strmName(fileName) {
  const name = String(fileName || '');
  const ext = require('path').extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return stem + '.strm';
}

const SERIES_DIRS = new Set(['剧集', '动画']);
const MOVIE_RE = /剧场版|劇場版|电影版|電影版|映画|movie/i;
const META_FILE = path.join(__dirname, '..', '..', 'data', 'cache', 'meta-cache.json');
let META = null;
let META_MTIME = 0;
const META_MEMO = new Map();

function pad(n, w = 2) { return String(n).padStart(w, '0'); }

// 片名归一化：只用于比较，不用于显示。
function normTitle(s) {
  return String(s || '').toLowerCase()
    .replace(/[\s._\-·:：,，。!！?？/\\()（）\[\]【】]/g, '')
    .replace(/(?:4k|8k|2160p|1080p|720p|480p|uhd|hdr10?|dolby|dovi|dv|remux|bluray|blu-ray|bdrip|web-?dl|webrip|hdtv(?:rip)?|hevc|h264|h265|avc|aac|ac3|dts(?:-hd)?|truehd|atmos|10bit|8bit)/g, '')
    .replace(/(?:国语|粤语|中字|简繁|双语|无水印|高码版|原盘|蓝光|高清|超清|完整版|未删减|珍藏版|收藏版|修复版|重制版|国配|台配|港配)/g, '');
}

// 编辑距离只用来纠正片名里的个别错字，例如「青蛇j起」对「青蛇劫起」。
function similarity(a, b) {
  const x = normTitle(a);
  const y = normTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const n = x.length;
  const m = y.length;
  if (!n || !m) return 0;
  let prev = new Array(m + 1);
  let cur = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    for (let j = 1; j <= m; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[m] / Math.max(n, m);
}

// 清掉片名里残留的画质、音轨、发布组尾巴；保留「白蛇2」「唐探1900」这类片名数字。
function cleanText(raw) {
  let s = C.cleanTitle(raw);
  s = s.replace(/\s*(?:4K|8K|2160P|1080P|720P|480P|UHD|HDR10?|DV|REMUX|BluRay|WEB-?DL|HDTV(?:rip)?|H\.?265|H\.?264|HEVC|AVC|AAC|AC3|DTS(?:-HD)?|TrueHD|Atmos|10bit|8bit|高码版|原盘|国语中字|中字|无水印)\b.*$/i, '');
  s = s.replace(/[\s._-]*S\d{1,2}(?:[\s._-]*E\d{1,3})?$/i, '');
  s = s.replace(/[\s._-]*(?:E|EP|Episode)[\s._-]*\d{1,4}$/i, '');
  s = s.replace(/\s*第[一二三四五六七八九十\d]{1,2}季.*$/i, '');
  s = s.replace(/[\s._-]+$/, '').trim();
  return s || String(C.cleanTitle(raw) || raw || '').trim();
}

function stripSeasonSuffix(title) {
  return String(title || '')
    .replace(/\s*(?:第[一二三四五六七八九十\d]{1,2}季|Season\s*\d+|S\d{1,2}).*$/i, '')
    .replace(/[\s._-]+$/, '')
    .trim();
}

function loadMeta() {
  try {
    const st = fs.statSync(META_FILE);
    if (META && META_MTIME === st.mtimeMs) return META;
    const raw = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    const list = [];
    for (const [key, v] of Object.entries(raw || {})) {
      const d = v && v.data;
      if (!d || !d.title) continue;
      list.push({
        key,
        title: String(d.title).trim(),
        year: Number(d.year) || null,
        isTv: !!d.isTv,
      });
    }
    META = list;
    META_MTIME = st.mtimeMs;
    META_MEMO.clear();
  } catch (e) {
    META = [];
  }
  return META;
}

function metaFor(raw) {
  const rawKey = String(raw || '');
  if (META_MEMO.has(rawKey)) return META_MEMO.get(rawKey);
  const list = loadMeta();
  const title = cleanText(raw);
  const parsed = C.parse(raw);
  let out = null;
  if (list.length && title) {
    const want = normTitle(title);
    const year = parsed.year;
    let best = null;
    for (const m of list) {
      if (year && m.year && Math.abs(m.year - year) > 1) continue;
      const kt = normTitle(String(m.key || '').split('|')[0]);
      const mt = normTitle(m.title);
      if (!mt) continue;
      let score = 0;
      if (kt === want) {
        // 缓存里存在「白蛇2青蛇j起 → Ｊの総て ２」这种被错挂的 key，
        // 不能因为是同名 key 就直接信；至少要有两个汉字真的对得上。
        const cjk = (s) => (String(s).match(/[\u4e00-\u9fff]/g) || []);
        const a = cjk(want);
        const b = new Set(cjk(mt));
        const shared = a.filter((ch) => b.has(ch)).length;
        score = shared >= 2 ? 1 : similarity(want, mt);
      } else if (mt === want) score = 1;
      else if (want.length >= 2 && mt.length >= 2) score = similarity(want, mt);
      if (score >= 0.72 && (!best || score > best.score)) best = { ...m, score };
    }
    if (best) out = best;
  }
  META_MEMO.set(rawKey, out);
  return out;
}

// 统一显示名：优先用刮削缓存里的正式片名，修复「青蛇j起」这类错字；没有缓存就清技术尾巴。
function displayTitle(raw, meta) {
  let t = cleanText(raw);
  if (meta && meta.title) {
    const mt = stripSeasonSuffix(meta.title);
    if (mt && (normTitle(t) === normTitle(mt) || similarity(t, mt) >= 0.62)) t = mt;
  }
  return String(t || raw || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function withYear(title, year) {
  const t = String(title || '').trim();
  const y = Number(year) || null;
  if (!t || !y) return t;
  if (new RegExp(`[(（]\\s*${y}\\s*[)）]`).test(t)) return t;
  return `${t} (${y})`;
}

// 4K 原盘里有些 ISO 只叫「4K原盘 (2005) 原盘.iso」，真正的片名在旁边的 .nfo。
// 只有在同目录、同年份、候选唯一时才采用，避免把 A 片的名字套到 B 片。
function siblingTitleFor(it) {
  const raw = DAV.titleOf(it);
  if (!/^4K原盘\s*\(\s*(?:19|20)\d{2}\s*\)\s*原盘\.iso$/i.test(raw)) return '';
  const year = C.parse(raw).year;
  if (!year) return '';
  const sibs = (DAV.allItems ? DAV.allItems() : DAV.items())
    .filter((x) => x !== it && DAV.normDir(x) === DAV.normDir(it));
  const nfos = [];
  for (const x of sibs) {
    if (!/\.nfo$/i.test(String(x.name || ''))) continue;
    if (C.parse(x.name).year !== year) continue;
    const t = cleanText(x.name);
    if (t && !/^4K原盘$/i.test(t) && !nfos.includes(t)) nfos.push(t);
  }
  if (nfos.length === 1) return nfos[0];
  const named = [];
  for (const x of sibs) {
    if (!DAV.isVideo(x.name)) continue;
    if (C.parse(x.name).year !== year) continue;
    if (/^4K原盘\s*\(/i.test(String(x.name || ''))) continue;
    const t = cleanText(x.name);
    if (t && !/^4K原盘$/i.test(t) && !named.includes(t)) named.push(t);
  }
  return named.length === 1 ? named[0] : '';
}

function itemDisplayTitle(it) {
  const raw = DAV.titleOf(it);
  const meta = metaFor(raw);
  if (!isFolderLike(it)) {
    if (/^4K原盘\s*\(\s*(?:19|20)\d{2}\s*\)\s*原盘\.iso$/i.test(raw)) {
      const year = C.parse(raw).year;
      const sib = siblingTitleFor(it);
      return sib ? withYear(sib, year) : `4K 原盘 (${year || '未知'})`;
    }
    const parsed = C.parse(raw);
    const disc = (String(raw).match(/(第[一二三四五六七八九十\d]{1,2}碟|\b(?:Disc|CD)\s*\d{1,2}\b)/i) || [])[1];
    const title = withYear(displayTitle(raw, meta), parsed.year || (meta && meta.year));
    return disc && !title.includes(disc) ? `${title} ${disc}` : title;
  }
  const parsed = C.parse(raw);
  return withYear(displayTitle(raw, meta), parsed.year);
}

// 判断动画/剧集目录里的这一项到底是连续剧还是单片。
// 不能只看「在动画目录」：白蛇、熊出没电影也在动画目录，套上 S01E01 会被爆米花当成另一部剧。
function isSeriesFolder(it, actual, meta) {
  if (!isFolderLike(it)) return false;
  if (!SERIES_DIRS.has(DAV.normDir(it))) return false;
  const raw = DAV.titleOf(it);
  if (MOVIE_RE.test(raw)) return false;
  const parsed = C.parse(raw);
  const videos = (actual || []).filter((f) => DAV.isVideo(f.name));
  const metaTitle = (meta && meta.title) || '';
  // 一个目录里只有一个视频，又没有 SxxExx / 第x集，基本就是单片电影；
  // 白蛇、熊出没这类片子即使放在「动画」目录，也不能挂成 S01E01。
  if (videos.length <= 1 && !parsed.isSeries && !(meta && meta.isTv === true) &&
      !/S\d{1,2}[\s._-]*E\d{1,4}|第\s*\d{1,4}\s*[集话話]/i.test(raw)) return false;
  // 「剧集」这个分类本身就是连续剧；铠甲勇士、迪迦奥特曼这类名字不一定带 SxxE。
  if (DAV.normDir(it) === '剧集') return true;
  if (meta && meta.isTv === true) return true;
  if (parsed.isSeries) return true;
  // 动画/剧集目录下，没有年份、又装着多个视频的，基本就是一季的多集；
  // 虹猫蓝兔七侠传的 meta.isTv 是 false，不能只靠它判断。
  if (!parsed.year && videos.length >= 2) return true;
  if (/S\d{1,2}|第\s*\d+\s*[季集话話]|年番|全集|EP?\d{1,4}/i.test(raw)) return true;
  if (/第[一二三四五六七八九十\d]{1,2}季/.test(metaTitle)) return true;
  if (videos.some((f) => /S\d|E\d|第\s*\d+\s*[集话話]|EP?\s*\d+/i.test(String(f.name || '')))) return true;
  if (videos.length > 3) return true;
  if (parsed.year || (meta && meta.isTv === false)) return false;
  return videos.length > 1;
}

// 从原始文件名里认季集；认不出来就按目录里的顺序补 SxxE01。
// 文件夹名带 S02 时，补集数也要用 S02，不能一律写 S01。
function episodeTag(fileName, index, season) {
  const s = String(fileName || '');
  const sn = pad(Math.max(1, Number(season) || 1));
  let m = s.match(/(?:^|[^A-Za-z0-9])S(\d{1,2})[\s._-]*E(\d{1,4})(?:[^0-9]|$)/i);
  if (m) return `S${pad(m[1])}E${pad(m[2])}`;
  m = s.match(/(?:^|[^A-Za-z0-9])(?:E|EP|Episode)[\s._-]*(\d{1,4})(?:[^0-9]|$)/i);
  if (m) return `S${sn}E${pad(m[1])}`;
  m = s.match(/第\s*(\d{1,4})\s*[集话話]/);
  if (m) return `S${sn}E${pad(m[1])}`;
  // 铠甲勇士这类资源常用 [01]、[52] 当集号，不能按搜索结果顺序瞎排。
  m = s.match(/\[\s*(\d{1,4})\s*\]/);
  if (m) return `S${sn}E${pad(m[1])}`;
  return `S${sn}E${pad(index + 1)}`;
}

function isFolderLike(it) {
  if (typeof DAV.isFolder === 'function') return DAV.isFolder(it);
  return !!(it && (it.isDir === true || (Array.isArray(it.files) && it.files.length > 1)));
}

function playURL(req, it, fileName) {
  const dir = DAV.normDir(it);
  const title = DAV.titleOf(it);
  const token = TOKEN.tokenFor(dir, title, fileName);
  // 地址保持稳定，不在 .strm 里写死 hls：播放时再按来源判断。
  // 局域网给原片；Tailscale / 公网自动走 115 转码 HLS，避免 .strm 被客户端缓存后换网络失效。
  return origin(req) + '/play/' + enc(token) + '/' + enc(dir) + '/' + enc(title) + '/' + encPath(fileName);
}

// 原生播放器（网易爆米花 Filmly、Infuse、VLC、Kodi 等）要的是原文件，
// 因为 115 的转码 HLS 只保留视频，DTS/AC3 音轨和内嵌 PGS 字幕会被转掉。
// 浏览器/网页播放器继续走 HLS，省本地上行；原生播放器不能被“外网”一刀切。
function prefersOriginalPlayback(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  return /Filmly|爆米花|Infuse|VLC|Kodi|nPlayer|IINA|PotPlayer|MX\s*Player|\bmpv\b/i.test(ua);
}

// 判断这次 WebDAV 请求是不是从家里局域网来的。局域网给原片，外网给转码直链。
function isLan(req) {
  const xff = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  const ip = String(xff || (req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  return false;
}

function findStrmItem(dir, title) {
  return DAV.items().find((x) => DAV.normDir(x) === dir &&
    (DAV.titleOf(x) === title || itemDisplayTitle(x) === title)) || DAV.findItem(dir, title);
}

async function entries(it) {
  const actual = await DAV.actualFiles(it).catch(() => []);
  const used = new Set();
  const out = [];
  const dir = DAV.normDir(it);
  const rawTitle = DAV.titleOf(it);
  const meta = metaFor(rawTitle);
  const folder = isFolderLike(it);
  const seriesFolder = isSeriesFolder(it, actual, meta);
  const parsed = C.parse(rawTitle);
  const seriesTitle = withYear(displayTitle(rawTitle, meta), parsed.year);
  const movieTitle = folder
    ? withYear(displayTitle(rawTitle, meta), parsed.year || (meta && meta.year))
    : itemDisplayTitle(it);
  let videoIndex = 0;
  // 115 的 files 接口被 WAF 挡住时，白蛇这类还没有文件级 pickcode 的电影文件夹会读到空。
  // 不能让它从爆米花里直接消失：电影文件夹先给一张按正式片名命名的 .strm，
  // 等 115 恢复后 /play 会自己挑第一个视频文件。剧集不这样做，避免把整季缩成一张卡。
  if (folder && !actual.length) {
    if (seriesFolder) {
      return [{
        name: `${seriesTitle} ${episodeTag('', 0, parsed.season)}.strm`,
        type: 'strm', file: '', size: 0, virtual: true,
      }];
    }
    return [{ name: `${movieTitle}.strm`, type: 'strm', file: '', size: 0, virtual: true }];
  }
  for (const f of actual) {
    const name = String(f.name || '');
    if (!name) continue;
    // 剧集目录里常常混着剧场版/OV/花絮；它们没有集号，套上 S01E01 会跟正片撞名。
    if (seriesFolder && /剧场版|OVA?|特别篇|花絮|预告|特典|\bPV\b/i.test(name)) continue;
    if (DAV.isVideo(name)) {
      let n;
      if (seriesFolder) {
        const idx = Number.isInteger(f.order) ? f.order : videoIndex;
        n = `${seriesTitle} ${episodeTag(name, idx, parsed.season)}.strm`;
      } else {
        n = `${movieTitle}.strm`;
      }
      videoIndex++;
      const stem = n.replace(/\.strm$/, '');
      let i = 2;
      while (used.has(n)) n = `${stem} (${i++}).strm`;
      used.add(n);
      out.push({ name: n, type: 'strm', file: name, size: 0 });
    } else if (/\.(srt|ass|ssa|sup|vtt)$/i.test(name)) {
      // 顺带把字幕挂在同一目录；播放器愿意按同名规则取就能用，不承诺所有客户端都自动匹配
      out.push({ name: name, type: 'sub', file: name, size: Number(f.size) || 0 });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
}

function xmlList(entriesIn) {
  const body = entriesIn.map((e) => `<D:response><D:href>${esc(e.href)}</D:href><D:propstat><D:prop>` +
    `${e.dir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>'}` +
    `${e.name ? `<D:displayname>${esc(e.name)}</D:displayname>` : ''}` +
    `<D:getcontentlength>${e.size || 0}</D:getcontentlength>` +
    `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>` +
    `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`;
}

function parsed(req, prefix) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.startsWith(prefix) ? u.pathname.slice(prefix.length) : '';
  return { u, parts: (decodeURIComponent(p) || '/').split('/').filter(Boolean) };
}

function depthOf(req) {
  return String(req.headers.depth || '1').trim().toLowerCase() !== '0';
}

module.exports = function strmRoutes() {
  const routes = {};

  routes['OPTIONS /strm'] = async (_req, _u, _body, res) => {
    res.writeHead(200, {
      'DAV': '1,2',
      'Allow': 'OPTIONS, PROPFIND, GET, HEAD',
      'MS-Author-Via': 'DAV',
      'Content-Length': '0',
    });
    res.end();
    return true;
  };

  routes['PROPFIND /strm'] = async (req, _u, _body, res) => {
    if (!DAV.auth(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MovieHub115"', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('需要密码');
      return true;
    }
    await DAV.warmFolderCache();
    let info;
    try { info = parsed(req, '/strm'); } catch (e) { res.writeHead(400); res.end('bad path'); return true; }
    const { parts } = info;
    const wantChildren = depthOf(req);
    let self;
    let children = [];

    if (!parts.length) {
      self = { href: '/strm/', dir: true, name: 'STRM' };
      children = DAV.categories().map((d) => ({ href: '/strm/' + enc(d) + '/', dir: true, name: DAV.labelDir(d) }));
    } else if (parts.length === 1) {
      const dir = parts[0];
      const list = DAV.items().filter((x) => DAV.normDir(x) === dir);
      if (!list.length) { res.writeHead(404); res.end(); return true; }
      self = { href: '/strm/' + enc(dir) + '/', dir: true, name: DAV.labelDir(dir) };
      // 同一部片如果既有一个「4K原盘 (2004)」通用文件，又有一个已经命名好的
      // 「生化危机2：启示录 (2004)」文件，爆米花会显示两张同名卡。命名完整的优先，
      // 只丢掉同名的通用「4K原盘」入口；像《指环王2》第1/2碟这种同名的正片文件，
      // 不能去重，否则会少一碟。
      const ranked = list.slice().sort((a, b) => {
        const ga = /^4K\s*原盘/i.test(DAV.titleOf(a)) ? 1 : 0;
        const gb = /^4K\s*原盘/i.test(DAV.titleOf(b)) ? 1 : 0;
        return ga - gb;
      });
      const picked = new Map();
      children = [];
      for (const it of ranked) {
        const name = itemDisplayTitle(it);
        const generic = /^4K\s*原盘/i.test(DAV.titleOf(it));
        const prev = picked.get(name);
        if (!prev) {
          picked.set(name, { at: children.length, generic });
          children.push({ href: '/strm/' + enc(dir) + '/' + enc(name) + '/', dir: true, name });
        } else if (generic && !prev.generic) {
          // 已有正式名，丢掉同名的通用 4K 入口
          continue;
        } else if (!generic && prev.generic) {
          // 通用入口在前、正式名在后：替换成正式名
          children[prev.at] = { href: '/strm/' + enc(dir) + '/' + enc(name) + '/', dir: true, name };
          picked.set(name, { at: prev.at, generic: false });
        } else {
          // 两个都是正式名（例如上下碟），都保留
          children.push({ href: '/strm/' + enc(dir) + '/' + enc(name) + '/', dir: true, name });
        }
      }
    } else if (parts.length === 2) {
      const it = findStrmItem(parts[0], parts[1]);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const base = '/strm/' + enc(parts[0]) + '/' + enc(parts[1]);
      self = { href: base + '/', dir: true, name: DAV.titleOf(it) };
      const list = await entries(it);
      children = list.map((e) => ({ href: base + '/' + encPath(e.name), size: e.size, name: e.name }));
    } else {
      const it = findStrmItem(parts[0], parts[1]);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const fileName = parts.slice(2).join('/');
      const list = await entries(it);
      const e = list.find((x) => x.name === fileName);
      if (!e) { res.writeHead(404); res.end(); return true; }
      self = { href: '/strm/' + enc(parts[0]) + '/' + enc(parts[1]) + '/' + encPath(e.name), size: e.size, name: e.name };
      children = [];
    }

    const list = wantChildren ? [self].concat(children) : [self];
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'DAV': '1,2', 'Cache-Control': 'no-store' });
    res.end(xmlList(list));
    return true;
  };

  routes['GET /strm'] = async (req, _u, _body, res) => {
    if (!DAV.auth(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MovieHub115"', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('需要密码');
      return true;
    }
    await DAV.warmFolderCache();
    let info;
    try { info = parsed(req, '/strm'); } catch (e) { res.writeHead(400); res.end('bad path'); return true; }
    const parts = info.parts;
    if (parts.length < 3) { res.writeHead(404); res.end(); return true; }
    const it = findStrmItem(parts[0], parts[1]);
    if (!it) { res.writeHead(404); res.end(); return true; }
    const fileName = parts.slice(2).join('/');
    const list = await entries(it);
    const e = list.find((x) => x.name === fileName);
    if (!e) { res.writeHead(404); res.end(); return true; }
    if (e.type === 'sub') {
      await DAV.serveFile(req, res, it, e.file, { head: req.method === 'HEAD' });
      return true;
    }
    const text = playURL(req, it, e.file) + '\n';
    const body = Buffer.from(text, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'none',
    });
    if (req.method !== 'HEAD') res.end(body); else res.end();
    return true;
  };

  routes['HEAD /strm'] = routes['GET /strm'];

  routes['OPTIONS /play'] = async (_req, _u, _body, res) => {
    res.writeHead(200, { 'Allow': 'GET, HEAD, OPTIONS', 'Content-Length': '0' });
    res.end();
    return true;
  };

  routes['GET /play'] = async (req, _u, _body, res) => {
    let parts;
    let hls = false;
    try {
      const u = new URL(req.url, 'http://x');
      // 旧缓存里的 ?hls=1 在局域网不再强制转码；hls=force 留给测试。
      // 正常播放按来源决定：外网 / Tailscale 自动转码，家里局域网保持原片。
      // 但原生播放器即便从 Tailscale 来，也必须走原片：115 的 HLS 转码会丢掉
      // DTS/AC3 音轨和内嵌 PGS 字幕，爆米花上就表现为“有画面没声音、未检测到字幕”。
      const forceHls = u.searchParams.get('hls') === 'force';
      hls = forceHls || (!isLan(req) && !prefersOriginalPlayback(req));
      parts = u.pathname.replace(/^\/play\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    } catch (e) { res.writeHead(400); res.end('bad path'); return true; }
    if (parts.length < 3) { res.writeHead(404); res.end('Not Found'); return true; }
    const token = parts[0];
    const dir = parts[1];
    const title = parts[2];
    const fileName = parts.slice(3).join('/');
    if (!TOKEN.verify(dir, title, fileName, token)) { res.writeHead(403); res.end('链接已失效'); return true; }
    await DAV.warmFolderCache();
    const it = DAV.findItem(dir, title);
    if (!it) { res.writeHead(404); res.end('Not Found'); return true; }
    let name = fileName;
    if (!name) {
      // 电影文件夹的虚拟 .strm 没有具体文件名，进目录挑第一个视频。
      const rows = await DAV.actualFiles(it).catch(() => []);
      const first = rows.find((x) => DAV.isVideo(x.name));
      if (!first) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('这部片的目录暂时读不到，115 接口可能被限流了，过几分钟再试');
        return true;
      }
      name = first.name;
    }
    const list = await DAV.actualFiles(it).catch(() => []);
    if (!list.some((x) => x.name === name)) { res.writeHead(404); res.end('Not Found'); return true; }
    await DAV.serveFile(req, res, it, name, {
      head: req.method === 'HEAD',
      hls,
      preferOriginal: prefersOriginalPlayback(req),
    });
    return true;
  };

  routes['HEAD /play'] = routes['GET /play'];

  return routes;
};

module.exports.origin = origin;
module.exports.playURL = playURL;
module.exports.entries = entries;
module.exports.strmName = strmName;
