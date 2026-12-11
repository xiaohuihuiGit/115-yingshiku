'use strict';
// 容量清理 / 回收站清理 / 自动归档共用的一把跨进程锁，落在 data/db/maint.lock.json。
// 具体抢锁/回收/续租/释放的机制在 lib/file-lock.js，这里只负责：
// 1. 同一进程内只能有一个任务持锁（内存里的 held）；
// 2. 持有期间按 HB_MS 续租，续租失败（锁被换掉）就停止心跳；
// 3. 参数口径：2 秒内不回收、心跳停 2 分钟判卡死、跨机器只按时间兜底且不承诺强互斥。
const FL = require('./file-lock');
const P = require('./paths');

const FILE = process.env.HUB115_MAINT_LOCK_FILE || P.p('db', 'maint.lock.json');
const MIN_STEAL_AGE_MS = Number(process.env.HUB115_MAINT_LOCK_MIN_AGE_MS || 2000);
const HB_MS = Number(process.env.HUB115_MAINT_LOCK_HB_MS || 15000);
const STALE_MS = Number(process.env.HUB115_MAINT_LOCK_STALE_MS || 120000);
const REMOTE_STALE_MS = Number(process.env.HUB115_MAINT_LOCK_REMOTE_MS || 60 * 60 * 1000);

let held = null;
let hbTimer = null;

function opts(label) {
  return {
    label: label,
    minAgeMs: MIN_STEAL_AGE_MS,
    staleMs: STALE_MS,
    remoteStaleMs: REMOTE_STALE_MS,
  };
}

function stopHeartbeat() {
  if (hbTimer) {
    clearInterval(hbTimer);
    hbTimer = null;
  }
}

function startHeartbeat(handle) {
  stopHeartbeat();
  hbTimer = setInterval(() => {
    if (!handle.touch()) stopHeartbeat(); // 锁已经不是自己的了，别再假装续租
  }, HB_MS);
  if (hbTimer.unref) hbTimer.unref(); // 不要因为它把进程吊着不退出
}

function enter(label) {
  if (held) return null;
  const handle = FL.acquire(FILE, opts(label || '清理任务'));
  if (!handle) return null;

  held = { id: handle.id, label: handle.label, at: Date.now(), handle: handle };
  startHeartbeat(handle);

  let released = false;
  return {
    label: handle.label,
    id: handle.id,
    release() {
      if (released) return;
      released = true;
      if (!held || held.handle !== handle) return;
      held = null;
      stopHeartbeat();
      handle.release(); // 内部先搬走再核对 id，不会误删后来者的锁
    },
  };
}

function state() {
  if (!held) return null;
  return { label: held.label, heldMs: Date.now() - held.at, pid: process.pid, id: held.id };
}

// 只给测试和诊断用：看看锁文件当前是谁的。
function inspect() {
  const cur = FL.readEntry(FILE);
  if (!cur) return null;
  return {
    pid: cur.rec && cur.rec.pid,
    label: cur.rec && cur.rec.label,
    host: cur.rec && cur.rec.host,
    id: cur.rec && cur.rec.id,
    ageMs: Date.now() - Number(cur.mtimeMs || 0),
    readable: !!cur.rec,
  };
}

module.exports = {
  enter,
  state,
  inspect,
  pidAlive: FL.pidAlive,
  FILE,
  __test: {
    statLock: () => FL.readEntry(FILE),
    isStale: (entry) => FL.isStale(entry, opts('')),
    steal: (entry) => FL.stealIfStale(FILE, entry, opts('')),
    touchHeld: () => (held && held.handle ? held.handle.touch() : false),
  },
};
