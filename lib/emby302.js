'use strict';
// 极简 Emby302：给原生播放器/Emby 一个固定地址，取 115 原文件直链后 302 跳过去。
// 它不实现 Emby 的媒体库 API，只解决“播放地址 302 到 115”这一件事。
const fs = require('fs');
const crypto = require('crypto');
const PATHS = require('./paths');
const N = require('./n115');

const FILE = PATHS.p('config', 'emby302.json');
const DEF = { enabled: false, token: '', lastAt: 0, lastMsg: '' };

function normalize(o) {
  const c = Object.assign({}, DEF, o || {});
  c.enabled = c.enabled === true;
  c.token = String(c.token || '').trim();
  c.lastAt = Number(c.lastAt) || 0;
  c.lastMsg = String(c.lastMsg || '').slice(0, 300);
  return c;
}
function load() {
  try { return normalize(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { return normalize({}); }
}
function ensureToken() {
  const c = load();
  if (c.token) return c;
  c.token = crypto.randomBytes(18).toString('hex');
  save(c);
  return c;
}
function save(patch) {
  const c = normalize(Object.assign({}, load(), patch || {}));
  fs.mkdirSync(PATHS.DIRS.config, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(c, null, 2), 'utf8');
  return c;
}
function status() {
  const c = load();
  return { ok: true, enabled: c.enabled, hasToken: !!c.token, lastAt: c.lastAt, lastMsg: c.lastMsg };
}
function verify(token) {
  const c = load();
  if (!c.enabled || !c.token) return false;
  const a = String(token || '');
  if (a.length !== c.token.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(c.token)); } catch (e) { return false; }
}
async function resolve(pickcode) {
  const pc = String(pickcode || '').trim();
  if (!pc) return { ok: false, msg: '缺少 pickcode' };
  try {
    const r = await N.fileDownloadUrl(pc);
    if (!r.ok || !r.url) return { ok: false, msg: r.msg || '115 没给直链' };
    save({ lastAt: Date.now(), lastMsg: '已取直链' });
    return { ok: true, url: r.url };
  } catch (e) {
    save({ lastAt: Date.now(), lastMsg: e.message });
    return { ok: false, msg: e.message };
  }
}

module.exports = { load, save, status, ensureToken, verify, resolve };
