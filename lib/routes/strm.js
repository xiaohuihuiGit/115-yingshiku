'use strict';
// STRM 虚拟目录：给网易爆米花 / Infuse 这类播放器“扫一个小文本文件，播放时才拉流”。
//  - /strm 本身是一个只读 WebDAV 目录，仍然使用 dav.json 的 Basic 密码
//  - 目录里的 .strm 不是视频，是一行带签名的播放地址；播放器读它不会反复扫 115 目录
//  - .strm 里不放 WebDAV 密码、115 Cookie；token 只绑定“这一部 + 这一集”
//  - .strm 的地址按客户端访问时的 Host 生成：局域网访问就写局域网 IP，Tailscale/域名访问就写对应地址
//  - 静态文件不适合短期过期 token，所以 token 长期有效、可一键轮换；轮换后旧 .strm 全部失效

const DAV = require('./dav');
const TOKEN = require('../strm-token');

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

function playURL(req, it, fileName) {
  const dir = DAV.normDir(it);
  const title = DAV.titleOf(it);
  const token = TOKEN.tokenFor(dir, title, fileName);
  return origin(req) + '/play/' + enc(token) + '/' + enc(dir) + '/' + enc(title) + '/' + encPath(fileName);
}

async function entries(it) {
  const actual = await DAV.actualFiles(it).catch(() => []);
  const used = new Set();
  const out = [];
  for (const f of actual) {
    const name = String(f.name || '');
    if (!name) continue;
    if (DAV.isVideo(name)) {
      const stem = name.replace(/\.[^.]+$/, '') || name;
      let n = strmName(name);
      let i = 2;
      while (used.has(n)) n = stem + ' (' + (i++) + ').strm';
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
      children = list.map((it) => ({ href: '/strm/' + enc(dir) + '/' + enc(DAV.titleOf(it)) + '/', dir: true, name: DAV.titleOf(it) }));
    } else if (parts.length === 2) {
      const it = DAV.findItem(parts[0], parts[1]);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const base = '/strm/' + enc(parts[0]) + '/' + enc(parts[1]);
      self = { href: base + '/', dir: true, name: DAV.titleOf(it) };
      const list = await entries(it);
      children = list.map((e) => ({ href: base + '/' + encPath(e.name), size: e.size, name: e.name }));
    } else {
      const it = DAV.findItem(parts[0], parts[1]);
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
    let info;
    try { info = parsed(req, '/strm'); } catch (e) { res.writeHead(400); res.end('bad path'); return true; }
    const parts = info.parts;
    if (parts.length < 3) { res.writeHead(404); res.end(); return true; }
    const it = DAV.findItem(parts[0], parts[1]);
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
    try {
      parts = new URL(req.url, 'http://x').pathname.replace(/^\/play\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    } catch (e) { res.writeHead(400); res.end('bad path'); return true; }
    if (parts.length < 4) { res.writeHead(404); res.end('Not Found'); return true; }
    const token = parts[0];
    const dir = parts[1];
    const title = parts[2];
    const fileName = parts.slice(3).join('/');
    if (!TOKEN.verify(dir, title, fileName, token)) { res.writeHead(403); res.end('链接已失效'); return true; }
    const it = DAV.findItem(dir, title);
    if (!it) { res.writeHead(404); res.end('Not Found'); return true; }
    const list = await DAV.actualFiles(it).catch(() => []);
    if (!list.some((x) => x.name === fileName)) { res.writeHead(404); res.end('Not Found'); return true; }
    await DAV.serveFile(req, res, it, fileName, { head: req.method === 'HEAD' });
    return true;
  };

  routes['HEAD /play'] = routes['GET /play'];

  return routes;
};

module.exports.origin = origin;
module.exports.playURL = playURL;
module.exports.entries = entries;
module.exports.strmName = strmName;
