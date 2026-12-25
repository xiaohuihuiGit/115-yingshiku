'use strict';
// 星标（收藏夹）：本地持久化，按账号分桶，按 115 文件 id 记录
// 任一账号收藏过的条目都不会被容量守则自动清理；界面上只显示/修改当前账号自己的收藏。
const fs = require('fs');
const path = require('path');
const JF = require('./json-safe');
const PATHS = require('./paths');

const DATA = PATHS.DIRS.db;
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'favorites.json');

function valid(o) {
  if (Array.isArray(o)) return true;
  if (!o || typeof o !== 'object') return false;
  if (Array.isArray(o.items)) return true;
  return !!(o.users && typeof o.users === 'object' && !Array.isArray(o.users)
    && Object.values(o.users).every(Array.isArray));
}

function ownerUid() {
  try {
    const o = JSON.parse(fs.readFileSync(PATHS.p('config', 'owner.json'), 'utf8') || '{}') || {};
    return String(o.uid || '').trim();
  } catch (e) { return ''; }
}

// 旧版 favorites.json 是全家共用一份：升级后归到超级管理员账号，成员从空的开始。
function legacyOwner() {
  return ownerUid() || 'local';
}

function uidKey(uid) {
  return String(uid == null || uid === '' ? 'local' : uid);
}

function cleanList(arr) {
  const out = [];
  const seen = new Set();
  (Array.isArray(arr) ? arr : []).forEach((x) => {
    if (!x || !x.id) return;
    const id = String(x.id);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: String(x.name || ''),
      dir: String(x.dir || ''),
      at: Number(x.at) || 0,
    });
  });
  return out;
}

function read() {
  const j = JF.read(FILE, valid);
  if (!j) return { version: 2, users: {} };
  // 兼容旧格式：数组 / { items: [] }
  if (Array.isArray(j) || (j && Array.isArray(j.items))) {
    const items = cleanList(Array.isArray(j) ? j : j.items);
    const users = {};
    if (items.length) users[legacyOwner()] = items;
    return { version: 2, users };
  }
  const users = {};
  Object.keys(j.users || {}).forEach((uid) => {
    const list = cleanList(j.users[uid]);
    if (list.length) users[String(uid || 'local')] = list;
  });
  return { version: 2, users };
}

function write(db) {
  const users = {};
  Object.keys((db && db.users) || {}).forEach((uid) => {
    const list = cleanList(db.users[uid]);
    if (list.length) users[String(uid || 'local')] = list;
  });
  JF.write(FILE, { version: 2, users }, valid);
}

// 传 uid：只返回该账号自己的收藏；不传 uid：返回所有账号收藏的并集（内部保护逻辑用）
function all(uid) {
  const db = read();
  if (uid === undefined || uid === null) {
    const by = new Map();
    Object.values(db.users).forEach((list) => {
      list.forEach((x) => {
        const k = String(x.id);
        const prev = by.get(k);
        if (!prev || (Number(x.at) || 0) > (Number(prev.at) || 0)) by.set(k, x);
      });
    });
    return Array.from(by.values()).sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  }
  return (db.users[uidKey(uid)] || []).slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
}

// 任一账号收藏过就算（用于自动清理保护）
function has(id) {
  const k = String(id);
  return Object.values(read().users).some((list) => list.some((x) => String(x.id) === k));
}

// 指定账号是否收藏了这条
function hasFor(uid, id) {
  const k = String(id);
  return (read().users[uidKey(uid)] || []).some((x) => String(x.id) === k);
}

function set(uid, id, on, meta) {
  const db = read();
  const k = uidKey(uid);
  const kid = String(id);
  const list = (db.users[k] || []).filter((x) => String(x.id) !== kid);
  if (on) {
    list.unshift({
      id: kid,
      name: (meta && meta.name) || '',
      dir: (meta && meta.dir) || '',
      at: Date.now(),
    });
  }
  if (list.length) db.users[k] = list; else delete db.users[k];
  write(db);
  return !!on;
}

// 不传 uid：所有账号收藏并集；传 uid：该账号自己的收藏
function map(uid) {
  const m = {};
  all(uid).forEach((x) => { m[String(x.id)] = x; });
  return m;
}

// 彻底删片后同步摘掉所有账号的星标（移进回收站时保留，找回还在）
function remove(id) {
  const k = String(id);
  const db = read();
  let changed = false;
  Object.keys(db.users).forEach((uid) => {
    const list = db.users[uid] || [];
    const next = list.filter((x) => String(x.id) !== k);
    if (next.length !== list.length) changed = true;
    if (next.length) db.users[uid] = next; else delete db.users[uid];
  });
  if (changed) write(db);
  return changed;
}

// 全量扫描后对账：按账号分别保留/迁移/清理，不能把成员的收藏合并或误删。
function norm(s) { return String(s || '').trim().toLowerCase(); }
function reconcile(cache) {
  if (!cache || !Array.isArray(cache.items)) return { removed: 0, remapped: 0 };
  const allRows = [...(cache.items || []), ...(Array.isArray(cache.trash) ? cache.trash : [])];
  const exist = new Set(allRows.map((x) => String(x.id)));
  const byKey = new Map();
  allRows.forEach((x) => {
    if (!x || !x.id) return;
    const k = norm(x.name) + '|' + norm(x.dir);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(x);
  });
  const db = read();
  let removed = 0;
  let remapped = 0;
  let changed = false;
  Object.keys(db.users).forEach((uid) => {
    const list = db.users[uid] || [];
    const out = [];
    const used = new Set();
    list.forEach((f) => {
      if (!f || !f.id) { removed++; changed = true; return; }
      const id = String(f.id);
      if (exist.has(id)) {
        if (!used.has(id)) { used.add(id); out.push(f); }
        else { removed++; changed = true; }
        return;
      }
      const key = norm(f.name) + '|' + norm(f.dir);
      const cand = (byKey.get(key) || []).filter((x) => exist.has(String(x.id)) && !used.has(String(x.id)));
      if (cand.length === 1) {
        const nf = { ...f, id: String(cand[0].id), name: cand[0].name || f.name, dir: cand[0].dir || f.dir };
        used.add(nf.id);
        out.push(nf);
        remapped++;
        changed = true;
        return;
      }
      removed++;
      changed = true;
    });
    if (out.length !== list.length || out.some((x, i) => String(x.id) !== String(list[i].id))) changed = true;
    if (out.length) db.users[uid] = out; else delete db.users[uid];
  });
  if (changed) write(db);
  return { removed, remapped };
}

// 给响应条目附上「当前账号」的星标，不改共享的 LIVE.cache
function withStars(uid, items) {
  if (!Array.isArray(items)) return items;
  const mine = map(uid);
  return items.map((x) => {
    if (!x) return x;
    const star = !!mine[String(x.id)];
    return x.star === star ? x : { ...x, star };
  });
}

// 启动时把旧版全局收藏落盘为新结构；失败不拦启动，读取时仍会兼容旧格式
function migrate() {
  const j = JF.read(FILE, valid);
  if (j && (Array.isArray(j) || Array.isArray(j.items))) {
    write(read());
    return true;
  }
  return false;
}

module.exports = { all, has, hasFor, set, remove, reconcile, map, withStars, migrate };