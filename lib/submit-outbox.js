'use strict';
// 离线提交的持久化幂等记录。
// 进程内锁只能防“同时提交”；这里把待提交/结果未知/已提交落到本地 JSON，
// 重启后先对账 115 任务列表，短时间内不再把同一条链接重复发出去。
//
// v2.0.1 第二轮整改（针对“拿不到锁也照样写”的问题）：
// 1. 写入主文件必须拿到 .lock；拿不到锁就完全不碰主文件，改写自己的分片
//    submit-outbox.<pid>.json，下一次有人拿到锁时一起合并进主文件。
//    这样“超时放行”不会造成并发覆盖，最多是晚一点合并。
// 2. 锁文件里写唯一 owner id，释放时核对 id，旧持有者不会误删后来者的锁。
// 3. 回收过期锁只 rename 到唯一名字再删那个副本，绝不会在 LOCK 路径上先 stat 再 rm。
// 4. 合并只看 updatedAt 更新的那条，多进程同时记录不会互相吞。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('./paths');
const JF = require('./json-safe');

const DATA = process.env.HUB115_DB_DIR || P.DIRS.db;
const FILE = path.join(DATA, 'submit-outbox.json');
const LOCK = FILE + '.lock';
const LOCK_TIMEOUT_MS = Number(process.env.HUB115_OUTBOX_LOCK_MS || 2000);
const SHARD_RE = /^submit-outbox\.\d+\.json$/;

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

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* 退化成自旋 */ }
  }
}

function listShards() {
  try {
    return fs.readdirSync(DATA)
      .filter((n) => SHARD_RE.test(n))
      .map((n) => path.join(DATA, n));
  } catch (e) {
    return [];
  }
}

function readFileItems(p) {
  try {
    const o = JSON.parse(fs.readFileSync(p, 'utf8'));
    return valid(o) ? o.items : [];
  } catch (e) {
    return [];
  }
}

function pruneItems(items) {
  const now = Date.now();
  return items.filter((x) => x && x.key && now - Number(x.updatedAt || x.createdAt || 0) < PRUNE_AFTER);
}

function mergeItems(lists) {
  const byKey = new Map();
  for (const list of lists) {
    for (const it of list) {
      if (!it || !it.key) continue;
      const old = byKey.get(it.key);
      if (!old || Number(it.updatedAt || 0) >= Number(old.updatedAt || 0)) byKey.set(it.key, it);
    }
  }
  return { items: pruneItems(Array.from(byKey.values())) };
}

// 主文件 + 所有分片合并后的视图（读的时候就能看到别人还没来得及合并的记录）。
function load() {
  const lists = [readFileItems(FILE)];
  for (const p of listShards()) lists.push(readFileItems(p));
  return mergeItems(lists);
}

function tryLock(timeoutMs) {
  const id = crypto.randomBytes(8).toString('hex');
  const body = JSON.stringify({ id: id, pid: process.pid, at: Date.now() });
  const deadline = Date.now() + Number(timeoutMs || LOCK_TIMEOUT_MS);
  for (;;) {
    try {
      fs.writeFileSync(LOCK, body, { encoding: 'utf8', flag: 'wx' });
      return { id: id };
    } catch (e) {
      if (e.code !== 'EEXIST') return null; // 权限/只读盘：也不无锁写主文件
      let st = null;
      try {
        st = fs.statSync(LOCK);
      } catch (err) {
        continue; // 刚好被删掉，重试
      }
      if (Date.now() - st.mtimeMs > 10000) {
        // 回收：先搬走再删副本，不在 LOCK 路径上先 stat 再 rm
        const aside = LOCK + '.stale-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
        try { fs.renameSync(LOCK, aside); } catch (err) { /* 别人先搬走了 */ }
        try { fs.rmSync(aside, { force: true }); } catch (err) { /* 忽略 */ }
        continue;
      }
      if (Date.now() > deadline) return null;
      sleepSync(3);
    }
  }
}

function unlock(lock) {
  try {
    const cur = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    if (cur && lock && cur.id === lock.id) fs.rmSync(LOCK, { force: true });
  } catch (e) { /* 锁已经不在或不是自己的，别乱删 */ }
}

function writeShard(db) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const out = path.join(DATA, 'submit-outbox.' + process.pid + '.json');
    const tmp = out + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ items: pruneItems(db.items || []) }, null, 1), 'utf8');
    fs.renameSync(tmp, out);
    return true;
  } catch (e) {
    return false;
  }
}

// 落盘：拿到锁才写主文件；拿不到就写自己的分片，绝不无锁覆盖主文件。
function persist(db) {
  pruneItems(db.items);
  const lock = tryLock();
  if (!lock) {
    writeShard(db);
    return { merged: false };
  }
  try {
    const startedAt = Date.now();
    const all = mergeItems([load().items, db.items || []]);
    JF.write(FILE, all, valid);
    // 只删“合并之前就已经存在”的分片，避免把别人刚写的分片连内容一起删掉
    for (const p of listShards()) {
      try {
        if (fs.statSync(p).mtimeMs <= startedAt) fs.rmSync(p, { force: true });
      } catch (e) { /* 已被别人合并删除 */ }
    }
    db.items = all.items;
    return { merged: true };
  } finally {
    unlock(lock);
  }
}

function find(db, key) {
  return db.items.find((x) => x && x.key === key);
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
  persist(db);
  return it;
}

function mark(key, status, extra) {
  const db = load();
  const it = find(db, key);
  if (!it) return null;
  it.status = String(status || 'unknown');
  it.updatedAt = Date.now();
  Object.assign(it, extra || {});
  persist(db);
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
  return load().items.filter((x) => x.status === 'pending' || x.status === 'unknown');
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
  if (changed) persist(db);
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
  try { fs.rmSync(LOCK, { force: true }); } catch (e) { /* 测试清理 */ }
  for (const p of listShards()) {
    try { fs.rmSync(p, { force: true }); } catch (e) { /* 测试清理 */ }
  }
}

module.exports = { record, mark, recentBlock, pending, reconcile, stats, clear, FILE, LOCK, __test: { tryLock, unlock, load } };
