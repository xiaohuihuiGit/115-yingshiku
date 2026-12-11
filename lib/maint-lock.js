'use strict';
// 容量清理 / 回收站清理 / 自动归档共用的一把跨进程锁，落在 data/db/maint.lock.json。
//
// 抢锁与回收的完整逻辑（v2.0.1 第二轮整改）：
// 1. 先写临时文件，写到完整内容并 fsync，再用 linkSync 连到正式路径。
//    link 在目标已存在时原子返回 EEXIST，做不到“两个进程都成功”。
//    文件系统不支持硬链接（FAT/exFAT/部分网络盘）时退回 O_CREAT|O_EXCL（'wx'）。
// 2. 回收死锁不直接覆盖，而是 rename 到唯一名字再删——同一时刻只有一个进程能搬走源文件。
// 3. rename 之后必须核对“搬走的还是刚才判死的那一把”：读回来比对 id，
//    若不是（说明旧锁刚好被释放、别人刚建了新锁），立刻 link 回原路径并放弃本轮，
//    避免把后来者的新锁搬走造成两个进程都以为自己持锁。
// 4. pidAlive 只把 ESRCH/EINVAL 当“进程没了”，EPERM 等按“还活着”处理。
// 5. 持有期间每 15 秒 touch 一次锁文件当心跳；进程活着但心跳停了 2 分钟，
//    才认为持锁者卡死（或 PID 被复用）。不再用“锁超过 12 小时就抢”这种纯时间回收。
// 6. 释放前核对 id，只删自己那一把。
//
// 诚实说明：纯 JS、零依赖、跨 Windows/Linux 的文件锁无法做到理论上绝对无竞争。
// 第 3 步把窗口压到“rename 前后 + id 比对”级别，但极端时序下仍有残余风险；
// 真要彻底解决需要 OS 级 flock（Node 无内置），本模块不假装已经做到。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const P = require('./paths');

const FILE = process.env.HUB115_MAINT_LOCK_FILE || P.p('db', 'maint.lock.json');
// 太新的锁文件不回收：可能是另一个进程刚创建、内容还没写完的瞬间。
const MIN_STEAL_AGE_MS = Number(process.env.HUB115_MAINT_LOCK_MIN_AGE_MS || 2000);
// 心跳间隔；持有期间 touch 一次，证明“我还活着”。
const HB_MS = Number(process.env.HUB115_MAINT_LOCK_HB_MS || 15000);
// 心跳停多久算持锁者卡死。要大于 HB_MS 若干倍，避免偶发卡顿被误判。
const STALE_MS = Number(process.env.HUB115_MAINT_LOCK_STALE_MS || 120000);
// 锁来自别的机器（共享目录）时，本机 PID 判断没有意义，只能按时间兜底。
const REMOTE_STALE_MS = Number(process.env.HUB115_MAINT_LOCK_REMOTE_MS || 60 * 60 * 1000);
const STEAL_TRIES = 5;

let held = null;
let hbTimer = null;

function statLock() {
  try {
    const st = fs.statSync(FILE);
    let raw = '';
    try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) { raw = ''; }
    let rec = null;
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    return { exists: true, raw, rec, mtimeMs: Number(st.mtimeMs), ino: Number(st.ino) || 0 };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false };
    return { exists: true, raw: '', rec: null, mtimeMs: Date.now(), ino: 0, unreadable: true };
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
  if (!pidAlive(rec.pid)) return true;
  // 进程还在，但心跳停了：视为卡死或 PID 被复用。
  return age >= STALE_MS;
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

// 把确认已死的那把锁搬走。搬完核对 id，不是原来那把就放回去。
function steal(entry) {
  if (!entry || !entry.exists) return true;
  if (ageOf(entry) < MIN_STEAL_AGE_MS) return false;

  const wantId = entry.rec && entry.rec.id ? String(entry.rec.id) : '';

  // rename 前再确认一次：文件还是刚才看到的那一个（inode / 内容都没变），窗口尽量缩小。
  const cur = statLock();
  if (!cur.exists) return true;
  if (entry.ino && cur.ino && cur.ino !== entry.ino) return false;
  const curId = cur.rec && cur.rec.id ? String(cur.rec.id) : '';
  if (curId !== wantId) return false;

  const aside = FILE + '.stale-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.renameSync(FILE, aside);
  } catch (e) {
    const code = e && e.code;
    if (code === 'ENOENT') return true; // 别人已经搬走了，重试创建即可
    return false; // EPERM/EBUSY：交给下一轮，绝不强行覆盖
  }

  let movedId = '';
  try {
    const moved = JSON.parse(fs.readFileSync(aside, 'utf8'));
    movedId = moved && moved.id ? String(moved.id) : '';
  } catch (e) {
    movedId = '';
  }

  if (movedId !== wantId) {
    // 搬错了：搬走的是别人刚建的新锁。立刻放回原位，本轮放弃。
    let restored = false;
    try {
      fs.linkSync(aside, FILE);
      restored = true;
    } catch (e) {
      restored = false; // 原路径又被别人占了，没法放回；不删别人的内容，留 aside 备查
    }
    if (restored) {
      try { fs.rmSync(aside, { force: true }); } catch (e) { /* 忽略 */ }
    } else {
      try { console.warn('[锁] 回收时撞上新锁，已放弃，搬走的锁留在 ' + path.basename(aside)); } catch (e) { /* 忽略 */ }
    }
    return false;
  }

  try { fs.rmSync(aside, { force: true }); } catch (e) { /* 清不掉只是留个垃圾文件 */ }
  return true;
}

function stopHeartbeat() {
  if (hbTimer) {
    clearInterval(hbTimer);
    hbTimer = null;
  }
}

function startHeartbeat(token) {
  stopHeartbeat();
  hbTimer = setInterval(() => {
    try {
      const cur = statLock();
      if (!cur.exists || !cur.rec || String(cur.rec.id) !== token.id) {
        stopHeartbeat(); // 锁已经不是自己的了，别再假装续租
        return;
      }
      const now = new Date();
      fs.utimesSync(FILE, now, now);
    } catch (e) {
      stopHeartbeat();
    }
  }, HB_MS);
  if (hbTimer.unref) hbTimer.unref(); // 不要因为它把进程吊着不退出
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
      startHeartbeat(token);
      let released = false;
      return {
        label: token.label,
        id: token.id,
        release() {
          if (released) return;
          released = true;
          if (held !== token) return;
          held = null;
          stopHeartbeat();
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
  return {
    pid: cur.rec && cur.rec.pid,
    label: cur.rec && cur.rec.label,
    host: cur.rec && cur.rec.host,
    id: cur.rec && cur.rec.id,
    ageMs: ageOf(cur),
    readable: !!cur.rec,
  };
}

module.exports = { enter, state, inspect, pidAlive, FILE, __test: { statLock, isStale, steal } };
