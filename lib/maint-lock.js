'use strict';
// 容量清理 / 回收站清理 / 自动归档共用的一把锁。
// 锁状态同时落在 data/db/maint.lock.json，避免同一台机器起两份服务时互相踩文件；
// 崩溃后若旧进程 PID 已不存在，会自动回收这把锁。
const fs = require('fs');
const path = require('path');
const P = require('./paths');

const FILE = process.env.HUB115_MAINT_LOCK_FILE || P.p('db', 'maint.lock.json');
let held = null;

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    return null;
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return false; }
}

function writeLock(label) {
  const tmp = FILE + '.tmp';
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, label: String(label || '任务'), at: Date.now() }, null, 1), 'utf8');
  fs.renameSync(tmp, FILE);
}

function clearLock() {
  try { fs.rmSync(FILE, { force: true }); } catch (e) { /* 忽略清理失败 */ }
}

function enter(label) {
  if (held) return null;

  const old = readLock();
  if (old && old.pid !== process.pid && pidAlive(old.pid)) return null;
  if (old && old.pid !== process.pid) clearLock();

  const token = { label: String(label || '清理任务'), at: Date.now() };
  try { writeLock(token.label); } catch (e) { return null; }
  held = token;
  let released = false;
  return {
    label: token.label,
    release() {
      if (released) return;
      released = true;
      // 只释放自己拿到的锁，不能让旧任务的 release 误删后来者的锁
      if (held === token) {
        clearLock();
        held = null;
      }
    },
  };
}

function state() {
  if (!held) return null;
  return { label: held.label, heldMs: Date.now() - held.at, pid: process.pid };
}

module.exports = { enter, state };
