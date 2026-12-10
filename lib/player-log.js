'use strict';
// 播放器日志：谁（爆米花 / Infuse / 浏览器）在什么时候、用什么方法、调了哪个文件、结果成功还是失败。
// 只记 WebDAV / STRM / 播放直链这三类入口，不动账号审计和系统日志。
// 单文件上限 10MB，超了从最旧的行开始删，只保留最近一段，避免 PROPFIND 刷爆硬盘。
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');

const FILE = () => PATHS.p('logs', 'player.log');
const CAP = 10 * 1024 * 1024;    // 10MB 上限
const KEEP = 8 * 1024 * 1024;    // 超了先删到 8MB，留一点余量，不用每次请求都重写

function clientOf(ua) {
  const s = String(ua || '');
  if (/爆米花|bomber|baomihua|popcorn|bamisoft|filmly/i.test(s)) return '网易爆米花';
  if (/infuse/i.test(s)) return 'Infuse';
  if (/vlc/i.test(s)) return 'VLC';
  if (/kodi/i.test(s)) return 'Kodi';
  if (/senplayer/i.test(s)) return 'SenPlayer';
  if (/fileball/i.test(s)) return 'FileBall';
  if (/emby|jellyfin/i.test(s)) return 'Emby/Jellyfin';
  if (/webdavclient|^webdav$/i.test(s)) return 'WebDAV 客户端';
  if (/okhttp/i.test(s)) return '安卓播放器';
  if (/mozilla|applewebkit|chrome|safari|edg\//i.test(s)) return '浏览器';
  return s ? '其他播放器' : '未标 UA';
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ').trim().slice(0, max || 200);
}

function trimIfNeeded() {
  let st;
  try { st = fs.statSync(FILE()); } catch (e) { return; }
  if (!st.size || st.size <= CAP) return;
  let buf;
  try { buf = fs.readFileSync(FILE()); } catch (e) { return; }
  let start = Math.max(0, buf.length - KEEP);
  const nl = buf.indexOf(10, start);          // 对齐到下一行开头，别把一行截成半截
  start = nl >= 0 ? nl + 1 : buf.length;
  try { fs.writeFileSync(FILE(), buf.slice(start)); } catch (e) { /* 下次再试 */ }
}

// 在响应结束时调用：req / res / 已经算好的耗时
function write(o) {
  try {
    const req = (o && o.req) || {};
    const res = (o && o.res) || {};
    const method = String(req.method || '').toUpperCase();
    if (!/^(GET|HEAD|PROPFIND)$/.test(method)) return;
    const status = Number(res.statusCode) || 0;
    const len = Number(res.getHeader && res.getHeader('content-length')) || 0;
    const range = clean(req.headers && req.headers.range, 80);
    const ua = clean(req.headers && req.headers['user-agent'], 220);
    const line = [
      new Date().toISOString(),
      clean(o.ip || '', 64),
      method,
      clean(o.route || '', 16),
      status,
      Math.max(0, Math.round(Number(o.ms) || 0)),
      len,
      range,
      clientOf(ua),
      ua,
      clean(o.path || '', 400),
    ].join('\t') + '\n';
    trimIfNeeded();
    fs.appendFileSync(FILE(), line);
  } catch (e) { /* 日志不能影响播放 */ }
}

function read(lines) {
  const n = Math.max(20, Math.min(500, Number(lines) || 160));
  const out = { items: [], bytes: 0, capMB: Math.round(CAP / 1024 / 1024) };
  try {
    const f = FILE();
    const st = fs.statSync(f);
    out.bytes = st.size;
    const start = Math.max(0, st.size - 1024 * 1024);   // 只读最后 1MB，日志再大也不拖页面
    const len = st.size - start;
    const fd = fs.openSync(f, 'r');
    let buf;
    try {
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
    } finally {
      try { fs.closeSync(fd); } catch (e2) { /* 忽略 */ }
    }
    const text = buf.toString('utf8');
    const rows = text.split(/\r?\n/).filter((x) => x.trim() !== '');
    out.items = rows.slice(-n).reverse().map((line) => {
      const c = line.split('\t');
      return {
        at: c[0] || '',
        ip: c[1] || '',
        method: c[2] || '',
        route: c[3] || '',
        status: Number(c[4]) || 0,
        ms: Number(c[5]) || 0,
        bytes: Number(c[6]) || 0,
        range: c[7] || '',
        client: clientOf(c[9]) || c[8] || '',   // 按 UA 现算，旧记录也能跟着改名（Filmly = 爆米花）
        ua: c[9] || '',
        path: c[10] || '',
      };
    });
  } catch (e) { /* 还没有日志 */ }
  return out;
}

module.exports = { write, read, clientOf, CAP, FILE };
