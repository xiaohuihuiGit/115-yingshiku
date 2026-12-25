'use strict';
// 订阅更新通知：检查到新集时写一条，前端铃铛/系统通知读取
const fs = require('fs');
const path = require('path');
const JF = require('./json-safe');

const DATA = require('./paths').DIRS.db;
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'notifications.json');

function valid(o) { return Array.isArray(o); }
function read() {
  const j = JF.read(FILE, valid);
  return Array.isArray(j) ? j : [];
}
function write(a) {
  try { JF.write(FILE, a, valid); } catch (e) { console.log('[notif] 保存失败', e.message); }
}

// 老通知没有 uid，按服务器管理员归属；这样其他账号不会看到管理员的旧通知，
// 管理员自己的旧通知也不会凭空消失。
function ownerUid() {
  try {
    const p = require('./paths').p('config', 'owner.json');
    const o = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    return String(o.uid || '');
  } catch (e) { return ''; }
}
function belongs(x, uid) {
  const u = String(uid || '');
  if (!u) return false;
  const own = String(x.uid || ownerUid() || '');
  // 没有 owner 配置的纯本机模式：uid 是 local，老通知（无 uid）归本机；
  // 正常有账号时，老通知只归 owner，不会因为 own 为空就放给所有账号。
  if (u === 'local') return !own || own === 'local';
  return own === u;
}

// 同一订阅 24h 内只保留最新一条未读，避免自动检查时刷屏
function add(subId, title, latest, extra) {
  const list = read();
  const now = Date.now();
  const uid = String((extra && extra.uid) || '');
  const idx = list.findIndex((x) => x.subId === subId && !x.read && now - x.at < 24 * 3600 * 1000
    && String(x.uid || '') === uid);
  const item = {
    id: 'n_' + now.toString(36) + Math.random().toString(36).slice(2, 6),
    subId, title, latest, at: now, read: false,
    type: 'found',
    ...(extra || {}),
  };
  if (idx >= 0) list[idx] = item; else list.unshift(item);
  write(list.slice(0, 200));
  return item;
}
function all(uid) { return read().filter((x) => belongs(x, uid)); }
function unreadCount(uid) { return all(uid).filter((x) => !x.read).length; }
function markRead(id, uid) {
  const list = read();
  const i = list.findIndex((x) => x.id === id && belongs(x, uid));
  if (i >= 0) { list[i].read = true; write(list); }
  return true;
}
function markAllRead(uid) {
  write(read().map((x) => (belongs(x, uid) ? { ...x, read: true } : x)));
}

module.exports = { add, all, unreadCount, markRead, markAllRead };
