'use strict';
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');

const DB_DIR = process.env.HUB115_DB_DIR || PATHS.DIRS.db;
const BACKUP_DIR = process.env.HUB115_BACKUP_DIR || PATHS.DIRS.backups;
const SIZES_FILE = path.join(DB_DIR, 'backup-sizes.json');
const KEEP = 60;
// 快照间隔：以前是「一天只建一份」，凌晨改的数据可能要等到当天第一个 tick 才进快照，
// 最多差六小时。改成两小时一份，保留 60 份（约 5 天）。
const GAP_MS = 2 * 60 * 60 * 1000;
// 账号哈希和登录态不进快照：恢复范围本来就排除账号，备份包也不能额外带走密码哈希。
const SENSITIVE_FILES = new Set(['users.json']);

function nameToMs(n) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(String(n || ''));
  if (!m) return 0;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function list() {
  try {
    return fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{8}-\d{6}(-\d+)?$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch (e) {
    return [];
  }
}

function dirBytes(dir) {
  let bytes = 0, files = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { const r = dirBytes(p); bytes += r.bytes; files += r.files; }
      else if (e.isFile()) { try { bytes += fs.statSync(p).size; files++; } catch (err) {} }
    }
  } catch (e) {}
  return { bytes, files };
}

// 每份快照建好后不会再变，体积/文件数只需要算一次。以前每次统计都重扫 60 份快照、21 万个文件，
// 同步 IO 要 3 秒多，把整个服务的事件循环卡住，设置页一直「读取中」；这里按快照名持久化缓存。
let snapSizeCache = null;
function loadSnapSizes() {
  if (snapSizeCache) return snapSizeCache;
  try {
    const raw = JSON.parse(fs.readFileSync(SIZES_FILE, 'utf8'));
    snapSizeCache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) { snapSizeCache = {}; }
  return snapSizeCache;
}
function saveSnapSizes() {
  try {
    fs.mkdirSync(path.dirname(SIZES_FILE), { recursive: true });
    fs.writeFileSync(SIZES_FILE, JSON.stringify(loadSnapSizes()));
  } catch (e) { /* 缓存写失败只影响下次重算，不影响主流程 */ }
}

function listDetailed() {
  const cache = loadSnapSizes();
  let dirty = false;
  const out = list().map((name) => {
    const hit = cache[name];
    let r;
    if (hit && Number.isFinite(hit.bytes) && Number.isFinite(hit.files)) {
      r = { bytes: hit.bytes, files: hit.files };
    } else {
      r = dirBytes(path.join(BACKUP_DIR, name));
      cache[name] = { bytes: r.bytes, files: r.files, at: Date.now() };
      dirty = true;
    }
    return { name, ...r };
  });
  const alive = new Set(out.map((x) => x.name));
  for (const k of Object.keys(cache)) {
    if (!alive.has(k)) { delete cache[k]; dirty = true; }
  }
  if (dirty) saveSnapSizes();
  return out;
}

function stats() {
  const items = listDetailed();
  let bytes = 0, files = 0;
  for (const it of items) { bytes += it.bytes || 0; files += it.files || 0; }
  return { count: items.length, bytes, files, latest: items[0] ? items[0].name : null, keep: KEEP };
}

function prune() {
  const all = list();
  for (const name of all.slice(KEEP)) {
    try { fs.rmSync(path.join(BACKUP_DIR, name), { recursive: true, force: true }); } catch (e) {}
  }
}

function copyTree(src, dest) {
  const st = fs.statSync(src);
  if (st.isFile() && SENSITIVE_FILES.has(path.basename(src))) return;
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (/\.bak/i.test(e.name) || /\.tmp$/i.test(e.name)) continue;
      if (e.isFile() && SENSITIVE_FILES.has(e.name)) continue;
      copyTree(path.join(src, e.name), path.join(dest, e.name));
    }
  } else if (st.isFile()) {
    fs.copyFileSync(src, dest);
  }
}

function create() {
  const base = stamp();
  let name = base;
  let n = 2;
  while (fs.existsSync(path.join(BACKUP_DIR, name))) name = base + '-' + n++;
  const dest = path.join(BACKUP_DIR, name);
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(DB_DIR, { withFileTypes: true })) {
    if (/\.bak/i.test(e.name) || /\.tmp$/i.test(e.name)) continue;
    copyTree(path.join(DB_DIR, e.name), path.join(dest, e.name));
  }
  prune();
  return { name, ...stats() };
}

function maybeCreate() {
  const all = list();
  if (all[0]) {
    const t = nameToMs(all[0]);
    if (t && Date.now() - t < GAP_MS) return null;
  }
  return create();
}

function latestFile(name) {
  for (const snap of list()) {
    const p = path.join(BACKUP_DIR, snap, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// 恢复范围刻意不含 users.json、secrets：账号、密码、115 登录态不跟着快照回滚。
const SAFE_FILES = [
  'library.json', 'favorites.json', 'subs.json', 'daily.json',
  'notifications.json', 'taste.json', 'trash-time.json', 'rb-pending.json',
  'private-library.json',
];
const SAFE_DIRS = ['progress'];

function validLibrary(p) {
  const o = JSON.parse(fs.readFileSync(p, 'utf8'));
  return !!o && Array.isArray(o.items);
}

function copyAtomic(src, dest) {
  const tmp = dest + '.restore.tmp';
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
}

function restore(name) {
  if (!list().includes(name)) throw new Error('没有这个快照');
  const snapDir = path.join(BACKUP_DIR, name);
  const lib = path.join(snapDir, 'library.json');
  if (!fs.existsSync(lib)) throw new Error('快照里没有 library.json');
  if (!validLibrary(lib)) throw new Error('快照里的台账结构不对，已取消恢复');

  const safety = create();
  const restored = [];
  for (const fn of SAFE_FILES) {
    const src = path.join(snapDir, fn);
    if (!fs.existsSync(src)) continue;
    if (fn === 'library.json' && !validLibrary(src)) throw new Error('台账校验失败，已取消恢复');
    copyAtomic(src, path.join(DB_DIR, fn));
    restored.push(fn);
  }
  for (const dn of SAFE_DIRS) {
    const src = path.join(snapDir, dn);
    if (!fs.existsSync(src)) continue;
    copyTree(src, path.join(DB_DIR, dn));
    restored.push(dn + '/');
  }
  return { snapshot: name, restored, safety: safety.name, ...stats() };
}

module.exports = { stats, create, maybeCreate, latestFile, list, listDetailed, restore, BACKUP_DIR, KEEP };
