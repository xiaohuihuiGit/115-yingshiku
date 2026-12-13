'use strict';
// Emby / Jellyfin 入库后主动刷新。
// 只做一件事：调用媒体服务器的 /Library/Refresh，不依赖它的数据库，也不读用户密码。
const fs = require('fs');
const PATHS = require('./paths');

const FILE = PATHS.p('config', 'media-server.json');
const DEF = { enabled: false, type: 'emby', url: '', apiKey: '', lastAt: 0, lastOk: false, lastMsg: '' };

function cleanUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

function normalize(input) {
  const o = Object.assign({}, DEF, input || {});
  o.enabled = o.enabled === true;
  o.type = String(o.type || 'emby').toLowerCase() === 'jellyfin' ? 'jellyfin' : 'emby';
  o.url = cleanUrl(o.url);
  o.apiKey = String(o.apiKey || '').trim();
  o.lastAt = Number(o.lastAt) || 0;
  o.lastOk = o.lastOk === true;
  o.lastMsg = String(o.lastMsg || '').slice(0, 300);
  return o;
}

function load() {
  try { return normalize(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { return normalize({}); }
}

function save(o) {
  const cfg = normalize(o);
  fs.mkdirSync(PATHS.DIRS.config, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

function configure(patch) {
  const cur = load();
  const next = Object.assign({}, cur, patch || {});
  // 空 apiKey 表示“不修改”，避免前端把掩码写回去。
  if (patch && patch.apiKey === '') next.apiKey = cur.apiKey;
  return save(next);
}

function status() {
  const c = load();
  return {
    ok: true,
    enabled: c.enabled,
    type: c.type,
    url: c.url,
    hasKey: !!c.apiKey,
    lastAt: c.lastAt,
    lastOk: c.lastOk,
    lastMsg: c.lastMsg,
  };
}

async function refresh() {
  const c = load();
  if (!c.enabled) return { ok: false, msg: '没有开启媒体服务器刷新' };
  if (!/^https?:\/\/[^/\s]+/i.test(c.url)) return { ok: false, msg: '媒体服务器地址不对，要 http(s)://IP:端口' };
  if (!c.apiKey) return { ok: false, msg: '还没填 Emby/Jellyfin API Key' };
  const url = c.url + '/Library/Refresh';
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Emby-Token': c.apiKey,
        'Authorization': 'MediaBrowser Token="' + c.apiKey + '"',
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    });
    const ok = r.ok || r.status === 204;
    const msg = ok ? '已通知媒体服务器刷新' : ('媒体服务器返回 ' + r.status);
    save(Object.assign({}, c, { lastAt: Date.now(), lastOk: ok, lastMsg: msg }));
    return { ok, code: r.status, msg };
  } catch (e) {
    const msg = '刷新失败：' + (e && e.message ? e.message : String(e)).slice(0, 200);
    save(Object.assign({}, c, { lastAt: Date.now(), lastOk: false, lastMsg: msg }));
    return { ok: false, msg };
  }
}

// 入库后调用：失败只记一条日志，不能影响归档结果。
function notifySettle() {
  if (!load().enabled) return;
  refresh().then((r) => { if (!r.ok) console.log('[媒体服务器] ' + r.msg); }).catch(() => {});
}

module.exports = { load, save, configure, status, refresh, notifySettle };
