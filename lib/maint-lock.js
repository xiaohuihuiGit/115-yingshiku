'use strict';
// 容量清理 / 回收站清理 / 自动归档共用的一把跨进程锁，落在 data/db/maint.lock.json。
//
// 抢锁为什么这么写（v2.0.1 整改）：
// 1. 先写临时文件，写到完整内容并 fsync，再用 linkSync 连到正式路径。
//    link 在目标已存在时原子返回 EEXIST，做不到“两个进程都成功”，这是真正的原子判定。
//    文件系统不支持硬链接（FAT/exFAT/部分网络盘）时退回 O_CREAT|O_EXCL（'wx'），同样是原子独占创建。
// 2. 回收死锁不直接覆盖，而是 rename 到唯一名字再删。同一时刻只有一个进程能把源文件搬走，
//    另一个会拿到 ENOENT，于是回到“重试创建”，不会出现两边都认为自己拿到锁。
// 3. pidAlive 只把 ESRCH 当“进程没了”。EPERM 等错误说明进程还在、只是没权限，不能当成死锁回收，
//    否则会把别人正在跑的归档任务放行。
// 4. 释放前核对文件里的 id，只删自己那一把，避免误删后来者的锁。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const P = require('./paths');

const FILE = process.env.HUB115_MAINT_LOCK_FILE || P.p('db', 'maint.lock.json');
// 太新的锁文件不回收：可能是另一个进程刚创建、内容还没写完的瞬间。
const MIN_STEAL_AGE_MS = Number(process.env.HUB115_MAINT_LOCK_MIN_AGE_MS || 2000);
// 锁文件在别的机器上（共享目录）时，本机 pid 判断没有意义，只能按时间兜底。
const REMOTE_STALE_MS = Number(process.env.HUB115_MAINT_LOCK_REMOTE_MS || 60 * 60 * 1000);
// PID 被别的程序复用的兜底：超过这个时间就认为锁已经失效，避免维护任务被永久卡死。
const MAX_AGE_MS = Number(process.env.HUB115_MAINT_LOCK_MAX_AGE_MS || 12 * 60 * 60 * 1000);
const STEAL_TRIES = 5;

let held = null;

function statLock() {
  try {
    const st = fs.statSync(FILE);
    let raw = '';
    try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) { raw = ''; }
    let rec = null;
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    return { exists: true, raw, rec, mtimeMs: Number(st.mtimeMs) };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false };
    return { exists: true, raw: '', rec: null, mtimeMs: Date.now(), unreadable: true };
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    const code = e && e.code;
    // ESRCH：确实没有这个进程。EINVAL：pid 非法。
    if (code === 'ESRCH' || code === 'EINVAL') return false;
    // EPERM 及其他未知错误：进程很可能还活着，只是没权限查。宁可等，也不抢。
    return true;
  }
}

function ageOf(entry) {
  return Date.now() - Number((entry && entry.mtimeMs) || 0);
}

function isStale(entry) {
  if (!entry || !entry.exists) return true;
  const age = ageOf(entry);
  const rec = entry.rec;
  if (!rec || !rec.pid) return age >= MIN_STEAL_AGE_MS;
  if (rec.host && rec.host !== os.hostname()) return age >= REMOTE_STALE_MS;
  if (Number(rec.pid) === process.pid) return false;
  if (age >= MAX_AGE_MS) return true;
  return !pidAlive(rec.pid);
}

function createExcl(body) {
  let fd;
  try {
    fd = fs.openSync(FILE, 'wx');
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeFileSync(fd, body, 'utf8');
    try { fs.fsyncSync(fd); } catch (e) { /* 部分文件系统不支持 fsync */ }
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function tryCreate(rec) {
  const dir = path.dirname(FILE);
  fs.mkdirSync(dir, { recursive: true });
  const body = JSON.stringify(rec, null, 1);
  const tmp = path.join(dir, '.' + path.basename(FILE) + '.new-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  try {
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } catch (e) { /* 同上 */ }
    fs.closeSync(fd);
  } catch (e) { /* 只是保险，失败不影响后续 link */ }
  try {
    fs.linkSync(tmp, FILE);
    return true;
  } catch (e) {
    const code = e && e.code;
    if (code === 'EEXIST') return false;
    // FAT/exFAT/网络盘或权限策略不支持硬链接，退回原子独占创建。
    if (code === 'EPERM' || code === 'ENOSYS' || code === 'EXDEV' || code === 'EACCES' || code === 'EINVAL' || code === 'UNKNOWN' || code === 'ENOTSUP') {
      return createExcl(body);
    }
    throw e;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (e) { /* 临时文件清不掉不影响结果 */ }
  }
}

function steal(entry) {
  if (entry && entry.exists && ageOf(entry) < MIN_STEAL_AGE_MS) return false;
  const aside = FILE + '.stale-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.renameSync(FILE, aside);
  } catch (e) {
    const code = e && e.code;
    if (code === 'ENOENT') return true; // 别人已经搬走了，重试创建即可
    return false; // EPERM/EBUSY：交给下一轮，绝不强行覆盖
  }
  try { fs.rmSync(aside, { force: true }); } catch (e) { /* 清不掉只是留个垃圾文件 */ }
  return true;
}

function enter(label) {
  if (held) return null;

  const token = {
    id: crypto.randomBytes(8).toString('hex'),
    pid: process.pid,
    host: os.hostname(),
    label: String(label || '清理任务'),
    at: Date.now(),
  };

  for (let i = 0; i <= STEAL_TRIES; i++) {
    let ok = false;
    try {
      ok = tryCreate(token);
    } catch (e) {
      return null;
    }
    if (ok) {
      held = token;
      let released = false;
      return {
        label: token.label,
        id: token.id,
        release() {
          if (released) return;
          released = true;
          if (held !== token) return;
          held = null;
          const cur = statLock();
          if (cur.exists && cur.rec && cur.rec.id === token.id) {
            try { fs.rmSync(FILE, { force: true }); } catch (e) { /* 删不掉下轮按死锁回收 */ }
          }
        },
      };
    }

    const cur = statLock();
    if (!cur.exists) continue; // 空档期，直接再抢一次
    if (cur.rec && Number(cur.rec.pid) === process.pid) return null;
    if (!isStale(cur)) return null;
    if (!steal(cur)) return null;
  }
  return null;
}

function state() {
  if (!held) return null;
  return { label: held.label, heldMs: Date.now() - held.at, pid: process.pid, id: held.id };
}

// 只给测试和诊断用：看看锁文件当前是谁的。
function inspect() {
  const cur = statLock();
  if (!cur.exists) return null;
  return { pid: cur.rec && cur.rec.pid, label: cur.rec && cur.rec.label, host: cur.rec && cur.rec.host, ageMs: ageOf(cur), readable: !!cur.rec };
}

module.exports = { enter, state, inspect, pidAlive, FILE };
