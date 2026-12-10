'use strict';
// 只读 WebDAV 网关：给「网易爆米花」这类支持 WebDAV 的播放器挂我们影视库用。
// 只读、独立密码、只暴露影视库目录、GET 支持 Range（能拖进度条）。
// 文件流走 115 原文件直链（不经过 115 转码），音画由客户端自己解码。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const N = require('../n115');
const JF = require('../json-safe');

function rel(p) { return path.join(__dirname, '..', '..', p); }
const CFG = rel('data/config/dav.json');

function valid(o) { return !!o && typeof o === 'object' && typeof o.password === 'string'; }
function cfg() {
  try { return JF.read(CFG, valid); } catch (e) {
    console.log('[webdav] 配置损坏：' + e.message);
    return null;
  }
}
function ensureCfg() {
  const c = cfg();
  if (c && c.password) return c;
  // 访问密码是长期凭证，必须用 CSPRNG；Math.random 可预测，不能拿来发密码。
  const pw = 'dav' + crypto.randomBytes(9).toString('base64url');
  const o = { password: pw, createdAt: new Date().toISOString() };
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
  try { return JSON.parse(fs.readFileSync(rel('data/db/library.json'), 'utf8')).items || []; } catch (e) { return []; }
}
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function xmlList(base, entries) {
  const body = entries.map((e) => `<D:response><D:href>${esc(base + e.href)}</D:href><D:propstat><D:prop>` +
    `${e.dir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>'}` +
    `<D:getcontentlength>${e.size || 0}</D:getcontentlength>` +
    `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>` +
    `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`;
}

// 把 115 的直链当上游，原样转发 Range / Content-Type / Content-Length
async function pipeFile(req, res, url, ck) {
  const r = await fetch(url, {
    headers: {
      Range: req.headers.range || '',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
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

module.exports = function davRoutes({ cfg: appCfg } = {}) {
  const routes = {};
  const items = () => library();

  routes['PROPFIND /dav'] = async (req, _u, _body, res) => {
    if (!auth(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MovieHub115"', 'Content-Type': 'text/plain; charset=utf-8' }); res.end('需要密码'); return true; }
    const u = new URL(req.url, 'http://x');
    const p = decodeURIComponent(u.pathname.replace(/^\/dav/, '')) || '/';
    const parts = p.split('/').filter(Boolean);
    let list;
    if (!parts.length) {
      list = ['电影', '剧集', '动画', '4K 原盘', '其他'].map((d) => ({ href: '/' + d + '/', dir: true }));
    } else if (parts.length === 1) {
      const dir = parts[0];
      list = items().filter((x) => (x.dir || '其他') === dir).map((x) => ({ href: '/' + dir + '/' + encodeURIComponent(x.title) + '/', dir: true }));
    } else {
      const dir = parts[0];
      const title = parts[1];
      const it = items().find((x) => (x.dir || '其他') === dir && x.title === title);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const files = (it.files && it.files.length ? it.files : [{ name: (it.finalName || it.title) }]);
      list = files.map((f) => ({ href: '/' + dir + '/' + encodeURIComponent(title) + '/' + encodeURIComponent(f.name), size: f.size || 0 }));
    }
    const body = xmlList('/dav', list);
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'DAV': '1,2' });
    res.end(body);
    return true;
  };

  routes['GET /dav'] = async (req, _u, _body, res) => {
    if (!auth(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MovieHub115"', 'Content-Type': 'text/plain; charset=utf-8' }); res.end('需要密码'); return true; }
    const u = new URL(req.url, 'http://x');
    const parts = decodeURIComponent(u.pathname.replace(/^\/dav/, '')).split('/').filter(Boolean);
    if (parts.length < 3) { res.writeHead(404); res.end(); return true; }
    const it = items().find((x) => (x.dir || '其他') === parts[0] && x.title === parts[1]);
    if (!it) { res.writeHead(404); res.end(); return true; }
    const fileName = parts.slice(2).join('/');
    // 库里没存 pickcode，用 115 文件搜索按文件名拿 pc，再换直链
    let pc = it.pickcode || '';
    if (!pc && N.searchFiles) {
      const sr = await N.searchFiles(fileName).catch(() => []);
      const arr = Array.isArray(sr) ? sr : (sr && (sr.items || sr.files || sr.list)) || [];
      const hit = arr.find((f) => f.pc || f.pickcode) || arr[0];
      pc = hit ? (hit.pc || hit.pickcode || '') : '';
    }
    if (!pc) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('拿不到 115 pickcode：' + fileName); return true; }
    const d = await N.fileDownloadUrl(pc);
    if (!d.ok) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('115 没给直链：' + (d.msg || '')); return true; }
    // 不代理：直接把客户端 302 到 115 的直链，让客户端自己去拉（IP 绑定和 UA 都在客户端这边，避免服务端转发被 403）
    if (u.searchParams.get('proxy') === '1') {
      let ck = '';
      try {
        const c = await N.loadCookie();
        if (c && c.uid) ck = 'UID=' + c.uid + '; CID=' + c.cid + '; SEID=' + (c.seid || c.se) + '; KID=' + c.kid;
      } catch (e) {}
      await pipeFile(req, res, d.url, ck);
    } else {
      res.writeHead(302, { Location: d.url, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' });
      res.end();
    }
    return true;
  };

  routes['HEAD /dav'] = routes['GET /dav'];

  return routes;
};
