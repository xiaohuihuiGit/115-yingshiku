'use strict';
// 带所有权的单文件锁原语：抢锁、续租、回收、释放四步都围绕「inode + owner id」做，
// 不再出现“先读一下、再按路径删”的裸操作。
//
// 设计要点：
// 1. 创建是原子的：先写临时文件并 fsync，再 link 到正式路径（目标存在时原子 EEXIST）；
//    不支持硬链接的文件系统退回 O_CREAT|O_EXCL。
// 2. 回收死锁：rename 到唯一名字 → 从搬走的文件里读 owner id → 不是原来那把就 link 回原位并放弃。
// 3. 释放也走同一套：rename 到唯一名字 → 核对 id → 是自己的才删，不是自己的放回去。
//    这样“读到了自己的锁、删之前被别人换掉”的窗口就不存在了——删的永远是搬走的那个副本。
// 4. 续租用 fd：open → fstat 比 inode → 从 fd 读内容比 id → futimes(fd)。
//    被换掉的锁不会再被旧持有者的心跳续命。
//
// 能力边界（写死在注释里，免得被当成“绝对安全”）：
// 只保证同一台机器上的多进程互斥。共享目录/网络盘上，各机器的 PID 与文件时间戳不可信，
// 不承诺强互斥；跨机器场景请只让一台机器写同一个数据目录。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

let hook = null;

function fire(point, info) {
  if (!hook) return;
  try { hook(point, info || {}); } catch (e) { /* 钩子只给测试用，不能影响主流程 */ }
}

function parse(raw) {
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function idOf(entry) {
  return entry && entry.rec && entry.rec.id ? String(entry.rec.id) : '';
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    const code = e && e.code;
    if (code === 'ESRCH' || code === 'EINVAL') return false;
    // EPERM 等：进程很可能还在，只是没权限查。宁可等，也不抢。
    return true;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* 退化成自旋 */ }
  }
}

// 用 fd 读，保证 ino / 内容 / 时间戳来自同一个文件对象。
function readEntry(p) {
  let fd = null;
  try {
    fd = fs.openSync(p, 'r');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return { exists: true, ino: 0, raw: '', mtimeMs: Date.now(), rec: null, unreadable: true };
  }
  try {
    const st = fs.fstatSync(fd);
    let raw = '';
    try { raw = fs.readFileSync(fd, 'utf8'); } catch (e) { raw = ''; }
    return { exists: true, ino: Number(st.ino) || 0, raw: raw, mtimeMs: Number(st.mtimeMs), rec: parse(raw) };
  } finally {
    fs.closeSync(fd);
  }
}

function writeExclusive(file, rec) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const body = JSON.stringify(rec, null, 1);
  const tmp = path.join(dir, '.' + path.basename(file) + '.new-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  try {
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } catch (e) { /* 部分文件系统不支持 */ }
    fs.closeSync(fd);
  } catch (e) { /* 只是加固，失败不影响 link */ }
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    const code = e && e.code;
    if (code === 'EEXIST') return false;
    if (code === 'EPERM' || code === 'ENOSYS' || code === 'EXDEV' || code === 'EACCES' || code === 'EINVAL' || code === 'UNKNOWN' || code === 'ENOTSUP') {
      let fd = null;
      try {
        fd = fs.openSync(file, 'wx');
      } catch (err) {
        if (err && err.code === 'EEXIST') return false;
        throw err;
      }
      try {
        fs.writeFileSync(fd, body, 'utf8');
        try { fs.fsyncSync(fd); } catch (err) { /* 同上 */ }
      } finally {
        fs.closeSync(fd);
      }
      return true;
    }
    throw e;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (e) { /* 清不掉不影响结果 */ }
  }
}

// 把搬走的锁放回原位（原路径已被占则放弃，把副本留着备查，绝不删别人的内容）。
function restore(aside, file) {
  try {
    fs.linkSync(aside, file);
    try { fs.rmSync(aside, { force: true }); } catch (e) { /* 忽略 */ }
    return true;
  } catch (e) {
    try { console.warn('[锁] 原路径已被占用，搬走的锁留在 ' + path.basename(aside)); } catch (err) { /* 忽略 */ }
    return false;
  }
}

function isStale(entry, opts) {
  if (!entry || !entry.exists) return true;
  const age = Date.now() - Number(entry.mtimeMs || 0);
  const rec = entry.rec;
  if (!rec || !rec.pid) return age >= opts.minAgeMs;
  if (rec.host && rec.host !== os.hostname()) return age >= opts.remoteStaleMs;
  if (Number(rec.pid) === process.pid) return false;
  if (!pidAlive(rec.pid)) return true;
  return age >= opts.staleMs;
}

function stealIfStale(file, entry, opts) {
  if (!entry || !entry.exists) return true;
  if (Date.now() - Number(entry.mtimeMs || 0) < opts.minAgeMs) return false;

  const wantId = idOf(entry);

  // rename 前再确认一次：文件还是刚才看到的那一个。
  const cur = readEntry(file);
  if (!cur) return true;
  if (entry.ino && cur.ino && cur.ino !== entry.ino) return false;
  if (idOf(cur) !== wantId) return false;

  fire('beforeStealRename', { file: file });
  const aside = file + '.stale-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.renameSync(file, aside);
  } catch (e) {
    const code = e && e.code;
    if (code === 'ENOENT') return true;
    return false;
  }
  fire('afterStealRename', { file: file, aside: aside });

  const moved = readEntry(aside);
  if (idOf(moved) !== wantId) {
    // 搬错了：搬走的是别人刚建的新锁，放回去，本轮放弃。
    restore(aside, file);
    return false;
  }
  try { fs.rmSync(aside, { force: true }); } catch (e) { /* 留个垃圾文件不影响正确性 */ }
  return true;
}

function makeHandle(file, rec, opts) {
  const cur = readEntry(file);
  const ino = cur && idOf(cur) === rec.id ? cur.ino : 0;
  const token = { id: rec.id, ino: ino, file: file, label: rec.label };
  return {
    id: rec.id,
    path: file,
    label: rec.label,

    // 续租：只有确认「同一个 inode + 同一个 id」时才 touch，改不动别人的锁。
    touch() {
      let fd = null;
      try {
        fd = fs.openSync(file, 'r+');
      } catch (e) {
        return false;
      }
      try {
        const st = fs.fstatSync(fd);
        const ino = Number(st.ino) || 0;
        if (token.ino && ino && ino !== token.ino) return false;
        let raw = '';
        try { raw = fs.readFileSync(fd, 'utf8'); } catch (e) { raw = ''; }
        const curRec = parse(raw);
        if (!curRec || String(curRec.id) !== token.id) return false;
        const now = new Date();
        fs.futimesSync(fd, now, now);
        return true;
      } catch (e) {
        return false;
      } finally {
        fs.closeSync(fd);
      }
    },

    // 释放：先搬走再核对，删的永远是搬走的副本，不是 PATH 上的当前文件。
    release() {
      fire('beforeReleaseRename', { file: file });
      const aside = file + '.rel-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      try {
        fs.renameSync(file, aside);
      } catch (e) {
        return false; // 已经没了，或被别人先搬走
      }
      fire('afterReleaseRename', { file: file, aside: aside });
      const moved = readEntry(aside);
      if (idOf(moved) === token.id) {
        try { fs.rmSync(aside, { force: true }); } catch (e) { /* 忽略 */ }
        return true;
      }
      // 搬走的是别人的锁：放回去
      restore(aside, file);
      return false;
    },

    owner() {
      const e = readEntry(file);
      return e ? { id: idOf(e), pid: e.rec && e.rec.pid, label: e.rec && e.rec.label } : null;
    },
  };
}

function acquire(file, options) {
  const opts = Object.assign({
    minAgeMs: 2000,
    staleMs: 120000,
    remoteStaleMs: 60 * 60 * 1000,
    tries: 5,
    label: '',
  }, options || {});

  const rec = {
    id: crypto.randomBytes(8).toString('hex'),
    pid: process.pid,
    host: os.hostname(),
    label: String(opts.label || ''),
    at: Date.now(),
  };

  for (let i = 0; i <= opts.tries; i++) {
    let ok = false;
    try {
      ok = writeExclusive(file, rec);
    } catch (e) {
      return null;
    }
    if (ok) return makeHandle(file, rec, opts);

    const cur = readEntry(file);
    if (!cur) continue;
    if (cur.rec && Number(cur.rec.pid) === process.pid) return null;
    if (!isStale(cur, opts)) return null;
    if (!stealIfStale(file, cur, opts)) return null;
  }
  return null;
}

module.exports = {
  acquire,
  isStale,
  pidAlive,
  sleepSync,
  readEntry,
  stealIfStale,
  __test: {
    setHook(fn) { hook = typeof fn === 'function' ? fn : null; },
    readEntry,
    stealIfStale,
  },
};
