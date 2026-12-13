'use strict';
// Prowlarr / Jackett 通用索引器：填地址和 API Key 后，搜索结果会并进现有搜索。
// 只认磁力，不碰下载器；115 离线仍然走原来的 N.offlineAdd。
const fs = require('fs');
const PATHS = require('./paths');
const FILE = PATHS.p('config', 'prowlarr.json');
const DEF = { enabled: false, url: '', apiKey: '', limit: 50, lastAt: 0, lastMsg: '' };

function load() {
  try {
    const o = Object.assign({}, DEF, JSON.parse(fs.readFileSync(FILE, 'utf8')));
    o.enabled = o.enabled === true;
    o.url = String(o.url || '').replace(/\/+$/, '');
    o.apiKey = String(o.apiKey || '');
    o.limit = Math.max(10, Math.min(100, Number(o.limit) || 50));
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
  return { ok: true, enabled: c.enabled, url: c.url, hasKey: !!c.apiKey, limit: c.limit, lastAt: c.lastAt, lastMsg: c.lastMsg };
}
function sizeText(n) {
  const b = Number(n) || 0;
  if (b >= 1024 ** 4) return (b / 1024 ** 4).toFixed(1) + 'TB';
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(1) + 'GB';
  if (b >= 1024 ** 2) return Math.round(b / 1024 ** 2) + 'MB';
  return b ? Math.round(b / 1024) + 'KB' : '';
}
function hashOf(s) {
  const m = String(s || '').match(/btih:([a-z0-9]+)/i);
  return m ? m[1].toLowerCase() : '';
}
async function search(q) {
  const c = load();
  if (!c.enabled || !c.url || !c.apiKey) return [];
  const u = c.url + '/api/v1/search?query=' + encodeURIComponent(q) + '&type=search&limit=' + c.limit;
  const r = await fetch(u, {
    headers: { 'X-Api-Key': c.apiKey, 'Accept': 'application/json', 'User-Agent': '115hub v1.1' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('Prowlarr HTTP ' + r.status);
  const arr = await r.json();
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    if (!x || x.protocol === 'torrent' && x.magnetUrl == null && x.downloadUrl == null) continue;
    let magnet = String(x.magnetUrl || '');
    if (!magnet && x.downloadUrl) magnet = String(x.downloadUrl);
    const hash = hashOf(magnet) || String(x.infoHash || '').toLowerCase();
    if (!hash || !/^[a-z0-9]{20,40}$/i.test(hash)) continue;
    if (!magnet.startsWith('magnet:')) magnet = 'magnet:?xt=urn:btih:' + hash;
    out.push({
      source: 'Prowlarr' + (x.indexer ? '/' + x.indexer : ''),
      title: String(x.title || ''),
      hash,
      magnet,
      size: Number(x.size) || 0,
      sizeText: sizeText(x.size),
      seeders: Number(x.seeders) || 0,
      leechers: Number(x.leechers) || 0,
      quality: '',
      kind: 'torrent',
    });
  }
  save(Object.assign(c, { lastAt: Date.now(), lastMsg: '返回 ' + out.length + ' 条' }));
  return out;
}
module.exports = { load, save, status, search, sizeText };
