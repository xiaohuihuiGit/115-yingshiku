'use strict';
// 离线提交的持久化幂等记录。
// 进程内锁只能防“同时提交”；这里把待提交/结果未知/已提交落到本地 JSON，
// 重启后先对账 115 任务列表，短时间内不再把同一条链接重复发出去。
//
// v2.0.1 整改：写入改成“读旧 → 合并 → 原子写”。
// 原来整份覆盖，两个进程（或两个 worker）同时记两条不同链接时，后写的会把先写的整条吞掉；
// 现在按 key 合并，谁也不会丢；有 hash 时对账也能按 hash 认回来。
const fs = require('fs');
const path = require('path');
const P = require('./paths');
const JF = require('./json-safe');

const DATA = process.env.HUB115_DB_DIR || P.DIRS.db;
const FILE = path.join(DATA, 'submit-outbox.json');
const TTL = {
  submitted: 60 * 1000,
  unknown: 30 * 1000,
  pending: 10 * 60 * 1000,
  failed: 5 * 1000,
};
const PRUNE_AFTER = 30 * 60 * 1000;

function valid(o) {
  return !!o && Array.isArray(o.items);
}

function load() {
  const o = JF.read(FILE, valid);
  return o || { items: [] };
}

function find(db, key) {
  return db.items.find((x) => x && x.key === key);
}

function prune(db) {
  const now = Date.now();
  db.items = db.items.filter((x) => now - Number(x.updatedAt || x.createdAt || 0) < PRUNE_AFTER);
}

// 合并而不是覆盖：同一 key 取 updatedAt 更新的那条，其他 key 原样保留。
// 光“合并”还不够：三个进程同时读、再同时写，仍然会互相覆盖，所以外面再套一把文件锁。
const LOCK = FILE + '.lock';

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* 退化成自旋 */ }
  }
}

function withLock(fn) {
  const deadline = Date.now() + 300; // 最坏等 300ms，超时也要让业务走下去
  let fd = null;
  while (fd == null) {
    try {
      fd = fs.openSync(LOCK, 'wx');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') break; // 锁文件建不了（权限/只读盘）就退化成无锁写
      try {
        const st = fs.statSync(LOCK);
        if (Date.now() - st.mtimeMs > 5000) fs.rmSync(LOCK, { force: true }); // 上一个进程崩了留下的
      } catch (err) { /* 别人刚好删掉，继续抢 */ }
      if (Date.now() > deadline) break;
      sleepSync(2);
    }
  }
  try {
    return fn();
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch (e) { /* 忽略 */ }
      try { fs.rmSync(LOCK, { force: true }); } catch (e) { /* 忽略 */ }
    }
  }
}

function mergeSave(next) {
  return withLock(() => {
    prune(next);
    const cur = load();
    const byKey = new Map();
    for (const it of cur.items) if (it && it.key) byKey.set(it.key, it);
    for (const it of next.items) {
      if (!it || !it.key) continue;
      const old = byKey.get(it.key);
      if (!old || Number(it.updatedAt || 0) >= Number(old.updatedAt || 0)) byKey.set(it.key, it);
    }
    const db = { items: Array.from(byKey.values()) };
    prune(db);
    JF.write(FILE, db, valid);
    return db;
  });
}

function record(key, url, kind) {
  const db = load();
  let it = find(db, key);
  const now = Date.now();
  if (!it) {
    it = { key: String(key || ''), kind: String(kind || 'offline'), url: String(url || ''), status: 'pending', attempts: 1, createdAt: now, updatedAt: now };
    db.items.push(it);
  } else {
    it.status = 'pending';
    it.url = String(url || it.url || '');
    it.attempts = Number(it.attempts || 0) + 1;
    it.updatedAt = now;
  }
  mergeSave(db);
  return it;
}

function mark(key, status, extra) {
  const db = load();
  const it = find(db, key);
  if (!it) return null;
  it.status = String(status || 'unknown');
  it.updatedAt = Date.now();
  Object.assign(it, extra || {});
  mergeSave(db);
  return it;
}

function recentBlock(key, nowSec) {
  const db = load();
  const it = find(db, key);
  if (!it) return { blocked: false, remainMs: 0, status: '' };
  const now = Number(nowSec) || Date.now();
  const ttl = TTL[it.status] || TTL.pending;
  const remainMs = ttl - (now - Number(it.updatedAt || it.createdAt || 0));
  if (remainMs <= 0) return { blocked: false, remainMs: 0, status: it.status };
  return { blocked: true, remainMs, status: it.status };
}

function pending() {
  const db = load();
  return db.items.filter((x) => x.status === 'pending' || x.status === 'unknown');
}

// 115 任务列表里的字段各版本不完全一致，url / hash 命中任意一个就算已经提交过。
function reconcile(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byUrl = new Map();
  const byHash = new Map();
  for (const t of list) {
    if (!t) continue;
    if (t.url) byUrl.set(String(t.url), t);
    if (t.hash) byHash.set(String(t.hash), t);
  }
  const db = load();
  let changed = false;
  for (const it of db.items) {
    if (it.status === 'submitted') continue;
    const hit = (it.url && byUrl.get(String(it.url))) || (it.hash && byHash.get(String(it.hash)));
    if (hit) {
      it.status = 'submitted';
      it.hash = hit.hash || it.hash || '';
      it.updatedAt = Date.now();
      changed = true;
    }
  }
  prune(db);
  if (changed) mergeSave(db);
  return pending();
}

function stats() {
  const db = load();
  const out = { total: db.items.length, pending: 0, unknown: 0, submitted: 0, failed: 0 };
  for (const it of db.items) if (out[it.status] != null) out[it.status]++;
  return out;
}

function clear() {
  try { fs.rmSync(FILE, { force: true }); } catch (e) { /* 测试清理 */ }
}

module.exports = { record, mark, recentBlock, pending, reconcile, stats, clear, FILE };
