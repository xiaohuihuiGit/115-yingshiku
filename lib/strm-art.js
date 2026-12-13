'use strict';
// STRM 虚拟目录的“旁挂文件”：NFO 和海报。
// 不往 115 写文件，也不改用户的目录；Emby/Jellyfin 扫 /strm 时按需生成。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PATHS = require('./paths');
const SCRAPE = require('./scrape');
const NFO = require('./nfo');

const DIR = PATHS.p('cache', 'strm-art');
const MEM = new Map();

function keyOf(raw) {
  return crypto.createHash('sha1').update(String(raw || '')).digest('hex').slice(0, 20);
}

function dataFor(raw) {
  const k = String(raw || '');
  if (MEM.has(k)) return MEM.get(k);
  const d = NFO.get(k);
  MEM.set(k, d);
  return d;
}

function nfoFor(raw, series) {
  const d = dataFor(raw);
  if (!d) return '';
  return NFO.build(raw, !!series);
}

function posterPath(raw) {
  const d = dataFor(raw);
  if (!d || !d.img) return Promise.resolve('');
  const file = path.join(DIR, keyOf(raw) + '.jpg');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 512) return Promise.resolve(file);
  } catch (e) { /* 继续下载 */ }
  return fetch(String(d.img), {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  }).then(async (r) => {
    if (!r || !r.ok) return '';
    const type = String(r.headers.get('content-type') || '').toLowerCase();
    if (type && !/^image\//.test(type)) return '';
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 512) return '';
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, buf);
    return file;
  }).catch(() => '');
}

function clearMemo() { MEM.clear(); }

module.exports = { dataFor, nfoFor, posterPath, keyOf, clearMemo };
