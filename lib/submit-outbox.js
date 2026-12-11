'use strict';
// 离线提交的持久化幂等记录。
// 进程内锁只能防“同时提交”；这里把待提交/结果未知/已提交落到本地 JSON，
// 重启后先对账 115 任务列表，短时间内不再把同一条链接重复发出去。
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

function save(db) {
  JF.write(FILE, db, valid);
}

function find(db, key) {
  return db.items.find((x) => x && x.key === key);
}

function prune(db) {
  const now = Date.now();
  db.items = db.items.filter((x) => now - Number(x.updatedAt || x.createdAt || 0) < PRUNE_AFTER);
}

function record(key, url, kind) {
  const db = load();
  let it = find(db, key);
  const now = Date.now();
  if (!it) {
    it = { key: String(key || ''), kind: String(kind || 'offline'), url: String(url || ''), status: 'pending', createdAt: now, updatedAt: now };
    db.items.push(it);
  } else {
    it.status = 'pending';
    it.url = String(url || it.url || '');
    it.updatedAt = now;
  }
  prune(db);
  save(db);
  return it;
}

function mark(key, status, extra) {
  const db = load();
  const it = find(db, key);
  if (!it) return null;
  it.status = String(status || 'unknown');
  it.updatedAt = Date.now();
  Object.assign(it, extra || {});
  prune(db);
  save(db);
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

function reconcile(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const db = load();
  let changed = false;
  for (const it of db.items) {
    if (it.status === 'submitted') continue;
    const hit = list.find((t) => String(t && t.url) === String(it.url || ''));
    if (hit) {
      it.status = 'submitted';
      it.hash = hit.hash || '';
      it.updatedAt = Date.now();
      changed = true;
    }
  }
  prune(db);
  if (changed) save(db);
  return pending();
}

function clear() {
  try { fs.rmSync(FILE, { force: true }); } catch (e) { /* 测试清理 */ }
}

module.exports = { record, mark, recentBlock, pending, reconcile, clear, FILE };
