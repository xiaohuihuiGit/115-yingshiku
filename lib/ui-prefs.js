'use strict';
// 每个账号自己的界面偏好：目前只存主动下载悬浮泡泡的位置。
// 位置用 0~1 的相对坐标（不是像素），换屏幕尺寸或横竖屏后仍能落回顺手的位置。
const fs = require('fs');
const path = require('path');
const JF = require('./json-safe');
const PATHS = require('./paths');

const DATA = process.env.HUB115_DB_DIR || PATHS.DIRS.db;
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'ui-prefs.json');

function valid(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o)
    && !!o.users && typeof o.users === 'object' && !Array.isArray(o.users);
}

function uidKey(uid) {
  return String(uid == null || uid === '' ? 'local' : uid);
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, n));
}

function normPos(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const rx = clamp01(p.rx), ry = clamp01(p.ry);
  if (rx === null || ry === null) return null;
  return { rx: Math.round(rx * 10000) / 10000, ry: Math.round(ry * 10000) / 10000 };
}

function read() {
  const j = JF.read(FILE, valid);
  if (!j) return { version: 1, users: {} };
  return { version: 1, users: j.users || {} };
}

function write(db) {
  const users = {};
  Object.keys((db && db.users) || {}).forEach((uid) => {
    const u = db.users[uid];
    const pos = normPos(u && u.dlBubble);
    if (pos) users[uidKey(uid)] = { dlBubble: pos };
  });
  JF.write(FILE, { version: 1, users }, valid);
}

function get(uid) {
  const u = read().users[uidKey(uid)];
  return { dlBubble: normPos(u && u.dlBubble) };
}

function setDlBubble(uid, p) {
  const pos = normPos(p);
  if (!pos) return null;
  const db = read();
  const k = uidKey(uid);
  db.users[k] = { ...(db.users[k] || {}), dlBubble: pos };
  write(db);
  return pos;
}

module.exports = { get, setDlBubble, normPos, FILE };