'use strict';
// 只读 WebDAV 网关：给「网易爆米花」「Infuse」这类支持 WebDAV 的播放器挂我们影视库用。
// 只读、独立密码、只暴露影视库目录、GET 支持 Range（能拖进度条）。
// 文件流走 115 原文件直链（不经过 115 转码），音画由客户端自己解码。
//
// 1.0.20 补的基础：
//  - OPTIONS：客户端先问支持哪些方法，没有它会连目录都列不出来
//  - PROPFIND Depth：0 只回自己，1 回自己和下一层；不再无视客户端的递归请求
//  - 只列可播放条目：下载失败、已删除、回收站里的不暴露
//  - 分类用库里的真实 dir，4K 原盘不会再因为「4K 原盘 / 4K原盘电影」名字对不上而消失
//  - 文件夹条目直接列 115 实际文件：每集 pc 一次拿准，不再用库里可能被改过的文件名去猜
//  - 每集 pickcode 缓存：播放时不再每次 searchFiles，减少 115 查询
//  - 超限大文件回退 115 origin_file_url，由本机代拉并转发 Range，保证能拖进度

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const N = require('../n115');
const JF = require('../json-safe');
const DAVCACHE = require('../dav-cache');

function rel(p) { return path.join(__dirname, '..', '..', p); }
const CFG = process.env.HUB115_DAV_CFG || rel('data/config/dav.json');
const LIB = process.env.HUB115_DAV_LIBRARY || rel('data/db/library.json');
const VIDEO_RE = /\.(mkv|mp4|m4v|ts|m2ts|avi|mov|wmv|flv|webm|rmvb|iso)$/i;
const SUB_RE = /\.(srt|ass|ssa|sup|vtt)$/i;
// 115 分享包里常见的“更多剧集下载”广告小视频，别让它们混进播放器目录
const JUNK_RE = /BTHDTV|更多(电视剧集|高清剧集|剧集打包|电影).*下载|更多剧集打包/i;

function valid(o) { return !!o && typeof o === 'object' && typeof o.password === 'string'; }
function cfg() {
  try { return JF.read(CFG, valid); } catch (e) {
    console.log('[webdav] 配置损坏：' + e.message);
    return null;
  }
}
function newPassword() { return 'dav' + crypto.randomBytes(9).toString('base64url'); }
function ensureCfg() {
  const c = cfg();
  if (c && c.password) return c;
  const o = { password: newPassword(), createdAt: new Date().toISOString() };
  try {
    // 文件存在但没读出可用密码：先留档，再生成新密码，避免把坏文件直接覆盖掉
    if (fs.existsSync(CFG)) {
      const d = new Date();
      const z = (n) => String(n).padStart(2, '0');
      const stamp = d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
      const bad = CFG + '.corrupt-' + stamp;
      fs.renameSync(CFG, bad);
      console.log('[webdav] 旧配置不可用，已留档为 ' + bad + '，重新生成访问密码');
    }
    JF.write(CFG, o, valid);
  } catch (e) { console.log('[webdav] 配置保存失败：' + e.message); }
  return o;
}
function resetCfg() {
  const c = ensureCfg();
  c.password = newPassword();
  c.createdAt = new Date().toISOString();
  JF.write(CFG, c, valid);
  return c;
}
function auth(req) {
  const c = ensureCfg();
  const h = req.headers.authorization || '';
  const m = /^Basic\s+([a-z0-9+/=]+)$/i.exec(h);
  if (!m) return false;
  let s = '';
  try { s = Buffer.from(m[1], 'base64').toString('utf8'); } catch (e) { return false; }
  const i = s.indexOf(':');
  return i > 0 && s.slice(i + 1) === c.password;
}
function library() {
  try {
    const o = JSON.parse(fs.readFileSync(LIB, 'utf8'));
    return Array.isArray(o.items) ? o.items : [];
  } catch (e) { return []; }
}
function normDir(it) {
  const d = String((it && it.dir) || '').trim();
  return d || '其他';
}
function titleOf(it) {
  return String((it && (it.title || it.finalName)) || '').trim();
}
function playable(it) {
  if (!it || typeof it !== 'object' || it.deletedAt) return false;
  if (/回收站/.test(normDir(it))) return false;
  const st = String(it.state || '').toLowerCase();
  if (st && st !== 'done' && st !== 'settled' && st !== 'completed') return false;
  if (typeof it.percent === 'number' && it.percent > 0 && it.percent < 100 && st !== 'done') return false;
  return filesOf(it).some((f) => isVideo(f.name));
}
function items() { return library().filter(playable); }
function labelDir(d) { return d === '4K原盘电影' ? '4K 原盘' : d; }
function dirOrder(d) {
  const order = ['电影', '剧集', '动画', '4K原盘电影', '4K 原盘', '其他'];
  const i = order.indexOf(d);
  return i < 0 ? 90 : i;
}
function categories() {
  const set = new Set(items().map(normDir));
  return [...set].sort((a, b) => dirOrder(a) - dirOrder(b) || a.localeCompare(b, 'zh'));
}
function isVideo(name) { return VIDEO_RE.test(String(name || '')); }
function isMedia(name) { return isVideo(name) || SUB_RE.test(String(name || '')); }
function filesOf(it) {
  const raw = (Array.isArray(it.files) && it.files.length)
    ? it.files
    : [{ name: it.finalName || it.title, size: it.size || 0 }];
  return raw
    .filter((f) => f && f.name && isMedia(f.name))
    .map((f) => ({ name: String(f.name), size: Number(f.size) || 0 }));
}
const DIR_CACHE = new Map();
const DIR_TTL = 5 * 60 * 1000;
function isFolder(it) {
  if (!it || !it.fid) return false;
  if (Array.isArray(it.files) && it.files.length > 1) return true;
  const n = String(it.finalName || it.title || '');
  return !isMedia(n);
}
async function actualFiles(it) {
  if (!isFolder(it)) return filesOf(it);
  const key = String(it.fid || it.id || '');
  const hit = DIR_CACHE.get(key);
  if (hit && Date.now() - hit.at < DIR_TTL) return hit.files;
  let rows = [];
  if (N.listAll) rows = await N.listAll(it.fid, { urgent: true, gap: 120 }).catch(() => []);
  const files = rows
    .filter((x) => x && x.fid && isMedia(x.n) && !JUNK_RE.test(String(x.n || '')))
    .map((x) => ({ name: String(x.n), size: Number(x.s) || 0, pc: String(x.pc || '') }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
  DIR_CACHE.set(key, { at: Date.now(), files });
  if (DIR_CACHE.size > 200) {
    const oldest = [...DIR_CACHE.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) DIR_CACHE.delete(oldest[0]);
  }
  return files;
}
function findItem(dir, title) {
  return items().find((x) => normDir(x) === dir && titleOf(x) === title);
}
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function encPath(p) { return String(p).split('/').map((s) => encodeURIComponent(s)).join('/'); }
function xmlList(base, entries) {
  const body = entries.map((e) => `<D:response><D:href>${esc(base + e.href)}</D:href><D:propstat><D:prop>` +
    `${e.dir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>'}` +
    `${e.name ? `<D:displayname>${esc(e.name)}</D:displayname>` : ''}` +
    `<D:getcontentlength>${e.size || 0}</D:getcontentlength>` +
    `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>` +
    `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`;
}

async function pickcodeFor(it, fileName, force) {
  if (!force) {
    const cached = DAVCACHE.get(it, fileName);
    if (cached) return cached;
  }
  // 文件夹条目直接列 115 实际文件，拿每集 pc；不要拿整部一个 pc 顶所有集
  if (isFolder(it)) {
    if (force) DIR_CACHE.delete(String(it.fid || it.id || ''));
    const files = await actualFiles(it).catch(() => []);
    const hit = files.find((f) => f.name === fileName);
    if (hit && hit.pc) return DAVCACHE.set(it, fileName, hit.pc);
  }
  // 单文件条目可能直接带 pickcode；多文件必须按集查，不能拿整部的一个 pc 顶所有集
  if (it.pickcode && filesOf(it).length === 1) {
    return DAVCACHE.set(it, fileName, it.pickcode);
  }
  if (!N.searchFiles) return '';
  const arr = await N.searchFiles(fileName).catch(() => []);
  const list = Array.isArray(arr) ? arr : (arr && (arr.items || arr.files || arr.list)) || [];
  const base = fileName.split('/').pop();
  const hit = list.find((f) => f && f.pc && (String(f.name) === fileName || String(f.name) === base)) || null;
  if (!hit) return '';
  return DAVCACHE.set(it, fileName, hit.pc);
}

// 把 115 的直链当上游，原样转发 Range / Content-Type / Content-Length
async function pipeFile(req, res, url, ck, ua, headOnly) {
  const r = await fetch(url, {
    method: headOnly ? 'HEAD' : 'GET',
    headers: {
      Range: req.headers.range || '',
      'User-Agent': ua || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      Referer: 'https://115.com/',
      ...(ck ? { Cookie: ck } : {}),
    },
    redirect: 'follow',
  });
  if (!r.ok && r.status !== 206) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('上游返回 ' + r.status); return; }
  const h = { 'Content-Type': r.headers.get('content-type') || 'application/octet-stream' };
  for (const k of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = r.headers.get(k);
    if (v) h[k] = v;
  }
  res.writeHead(r.status, h);
  if (headOnly) {
    if (r.body) r.body.cancel().catch(() => {});
    res.end();
    return;
  }
  if (!r.body) { res.end(); return; }
  const reader = r.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise((ok) => res.once('drain', ok));
    }
  } finally { res.end(); }
}

// 把「某一个库条目里的某一个文件」交给客户端：
//  - 普通 DAV GET 和 STRM token 播放共用这一套取 pc / 换直链 / 大文件代拉逻辑
//  - 默认 302 到 115 直链，客户端自己拉，服务端不占带宽
//  - 超过 115 /files/download 限额时，回退 origin_file_url 由本机代拉，Range 仍可用
async function serveFile(req, res, it, fileName, opts) {
  const headOnly = !!(opts && opts.head);
  let pc = await pickcodeFor(it, fileName).catch(() => '');
  let d = pc ? await N.fileDownloadUrl(pc).catch((e) => ({ ok: false, msg: e.message })) : { ok: false, msg: '拿不到 pickcode' };
  const sizeLimit = /大小超出限制|超出限制|请使用115电脑端/.test(String(d.msg || ''));
  if (!d.ok && pc && !sizeLimit) {
    DAVCACHE.del(it, fileName);
    pc = await pickcodeFor(it, fileName, true).catch(() => '');
    if (pc) d = await N.fileDownloadUrl(pc).catch((e) => ({ ok: false, msg: e.message }));
  }
  if (!d.ok && pc && N.originalFile) {
    const o = await N.originalFile(pc).catch((e) => ({ ok: false, msg: e.message }));
    if (o && o.ok && o.url) {
      await pipeFile(req, res, o.url, o.cookie, o.ua, headOnly);
      return true;
    }
    d = { ok: false, msg: (d.msg || '取直链失败') + '；原片直链：' + ((o && o.msg) || '没有返回') };
  }
  if (!d.ok) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('115 没给直链：' + (d.msg || fileName));
    return true;
  }
  if (opts && opts.proxy) {
    let ck = '';
    try {
      const c = await N.loadCookie();
      if (c && c.uid) ck = 'UID=' + c.uid + '; CID=' + c.cid + '; SEID=' + (c.seid || c.se) + '; KID=' + c.kid;
    } catch (e) { /* 忽略 */ }
    await pipeFile(req, res, d.url, ck, '', headOnly);
  } else {
    res.writeHead(302, { Location: d.url, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' });
    res.end();
  }
  return true;
}

module.exports = function davRoutes({ cfg: appCfg } = {}) {
  const routes = {};

  // 客户端挂载前会先问支持哪些方法；不需要密码，也不暴露库内容
  routes['OPTIONS /dav'] = async (req, _u, _body, res) => {
    res.writeHead(200, {
      'DAV': '1,2',
      'Allow': 'OPTIONS, PROPFIND, GET, HEAD',
      'MS-Author-Via': 'DAV',
      'Content-Length': '0',
    });
    res.end();
    return true;
  };

  routes['PROPFIND /dav'] = async (req, _u, _body, res) => {
    if (!auth(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MovieHub115"', 'Content-Type': 'text/plain; charset=utf-8' }); res.end('需要密码'); return true; }
    const u = new URL(req.url, 'http://x');
    const p = decodeURIComponent(u.pathname.replace(/^\/dav/, '')) || '/';
    const parts = p.split('/').filter(Boolean);
    const depth = String(req.headers.depth || '1').trim().toLowerCase();
    const wantChildren = depth !== '0';
    let self;
    let children = [];

    if (!parts.length) {
      self = { href: '/', dir: true, name: '影视库' };
      children = categories().map((d) => ({ href: '/' + encodeURIComponent(d) + '/', dir: true, name: labelDir(d) }));
    } else if (parts.length === 1) {
      const dir = parts[0];
      const list = items().filter((x) => normDir(x) === dir);
      if (!list.length) { res.writeHead(404); res.end(); return true; }
      self = { href: '/' + encodeURIComponent(dir) + '/', dir: true, name: labelDir(dir) };
      children = list.map((it) => ({ href: '/' + encodeURIComponent(dir) + '/' + encodeURIComponent(titleOf(it)) + '/', dir: true, name: titleOf(it) }));
    } else if (parts.length === 2) {
      const dir = parts[0];
      const title = parts[1];
      const it = findItem(dir, title);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const base = '/' + encodeURIComponent(dir) + '/' + encodeURIComponent(title);
      self = { href: base + '/', dir: true, name: title };
      const list = await actualFiles(it).catch(() => []);
      children = list.map((f) => ({ href: base + '/' + encPath(f.name), size: f.size, name: f.name }));
    } else {
      const dir = parts[0];
      const title = parts[1];
      const fileName = parts.slice(2).join('/');
      const it = findItem(dir, title);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const list = await actualFiles(it).catch(() => []);
      const f = list.find((x) => x.name === fileName);
      if (!f) { res.writeHead(404); res.end(); return true; }
      self = { href: '/' + encodeURIComponent(dir) + '/' + encodeURIComponent(title) + '/' + encPath(fileName), size: f.size, name: f.name };
      children = [];
    }

    const list = wantChildren ? [self].concat(children) : [self];
    const body = xmlList('/dav', list);
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'DAV': '1,2', 'Cache-Control': 'no-store' });
    res.end(body);
    return true;
  };

  routes['GET /dav'] = async (req, _u, _body, res) => {
    if (!auth(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MovieHub115"', 'Content-Type': 'text/plain; charset=utf-8' }); res.end('需要密码'); return true; }
    const u = new URL(req.url, 'http://x');
    const parts = decodeURIComponent(u.pathname.replace(/^\/dav/, '')).split('/').filter(Boolean);
    if (parts.length < 3) { res.writeHead(404); res.end(); return true; }
    const it = findItem(parts[0], parts[1]);
    if (!it) { res.writeHead(404); res.end(); return true; }
    const fileName = parts.slice(2).join('/');
    const list = await actualFiles(it).catch(() => []);
    if (!list.some((x) => x.name === fileName)) { res.writeHead(404); res.end(); return true; }
    // 不代理：默认把客户端 302 到 115 的直链，让客户端自己拉；proxy=1 才本机转发。
    await serveFile(req, res, it, fileName, { proxy: u.searchParams.get('proxy') === '1', head: req.method === 'HEAD' });
    return true;
  };

  routes['HEAD /dav'] = routes['GET /dav'];

  return routes;
};

module.exports.ensureCfg = ensureCfg;
module.exports.resetCfg = resetCfg;
module.exports.CFG = CFG;
// STRM 路由复用同一套库、目录、鉴权和播放逻辑，避免两套代码各写一遍
module.exports.auth = auth;
module.exports.items = items;
module.exports.categories = categories;
module.exports.findItem = findItem;
module.exports.actualFiles = actualFiles;
module.exports.normDir = normDir;
module.exports.titleOf = titleOf;
module.exports.labelDir = labelDir;
module.exports.isVideo = isVideo;
module.exports.isMedia = isMedia;
module.exports.serveFile = serveFile;
module.exports.encPath = encPath;