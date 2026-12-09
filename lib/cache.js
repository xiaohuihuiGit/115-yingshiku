'use strict';
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');
const LOGCAP = require('./logcap');

const CACHE_DIR = PATHS.DIRS.cache;
const POSTER_DIR = path.join(CACHE_DIR, 'posters');
const LOG_DIR = PATHS.DIRS.logs;
const DB_DIR = PATHS.DIRS.db;
const CFG = PATHS.p('config', 'storage.json');
const MB = 1024 * 1024;

const META_FILES = ['meta-cache.json', 'scrape.json', 'reco-cache.json', 'recs-cache.json', 'size-cache.json', 'playhouse.json'];
const DEFAULT = { cacheCapMB: 1024, logCapMB: 50, autoTrim: true };

function validSettings(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

function number(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function readSettings() {
  let o = null;
  try { o = JF.read(CFG, validSettings); } catch (e) {
    console.log('[cache] 配置损坏，使用默认值且暂不覆盖：' + e.message);
  }
  if (!o) return { ...DEFAULT };
  return {
    cacheCapMB: number(o.cacheCapMB, 50, 10240, DEFAULT.cacheCapMB),
    logCapMB: number(o.logCapMB, 2, 200, DEFAULT.logCapMB),
    autoTrim: o.autoTrim !== false,
  };
}

function saveSettings(patch) {
  const cur = readSettings();
  const next = {
    cacheCapMB: number(patch && patch.cacheCapMB, 50, 10240, cur.cacheCapMB),
    logCapMB: number(patch && patch.logCapMB, 2, 200, cur.logCapMB),
    autoTrim: patch && patch.autoTrim != null ? !!patch.autoTrim : cur.autoTrim,
  };
  JF.write(CFG, next, validSettings);
  return next;
}

function inside(root, p) {
  const a = path.resolve(root).toLowerCase();
  const b = path.resolve(p).toLowerCase();
  return b === a || b.startsWith(a + path.sep);
}

function fileSize(p) {
  try { return fs.statSync(p).isFile() ? fs.statSync(p).size : 0; } catch (e) { return 0; }
}

function dirStats(dir) {
  let bytes = 0, files = 0;
  const seen = new Set();
  function walk(d) {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of list) {
      const p = path.join(d, ent.name);
      if (!inside(dir, p)) continue;
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        try {
          const st = fs.statSync(p);
          if (seen.has(p)) continue;
          seen.add(p); bytes += st.size; files++;
        } catch (e) { /* 文件可能在清理中消失 */ }
      }
    }
  }
  walk(dir);
  return { bytes, files };
}

function metaStats() {
  let bytes = 0, files = 0;
  for (const name of META_FILES) {
    const p = path.join(CACHE_DIR, name);
    if (!fs.existsSync(p)) continue;
    bytes += fileSize(p); files++;
  }
  return { bytes, files };
}

function backupStats() {
  let bytes = 0, files = 0;
  try {
    for (const ent of fs.readdirSync(DB_DIR, { withFileTypes: true })) {
      if (!ent.isFile() || !/\.bak/i.test(ent.name)) continue;
      const p = path.join(DB_DIR, ent.name);
      bytes += fileSize(p); files++;
    }
  } catch (e) { /* 目录不存在 */ }
  return { bytes, files };
}

function stats() {
  const allCache = dirStats(CACHE_DIR);
  const posters = dirStats(POSTER_DIR);
  const meta = metaStats();
  const logs = dirStats(LOG_DIR);
  const backups = backupStats();
  const live = fileSize(path.join(CACHE_DIR, 'library-live.json'));
  return {
    cacheBytes: allCache.bytes,
    cacheFiles: allCache.files,
    posterBytes: posters.bytes,
    posterFiles: posters.files,
    metaBytes: meta.bytes,
    metaFiles: meta.files,
    liveBytes: live,
    logBytes: logs.bytes,
    logFiles: logs.files,
    backupBytes: backups.bytes,
    backupFiles: backups.files,
    totalBytes: allCache.bytes + logs.bytes + backups.bytes,
  };
}

function listFiles(dir) {
  let out = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (!inside(dir, p)) continue;
      if (ent.isDirectory()) out = out.concat(listFiles(p));
      else if (ent.isFile()) {
        try { out.push({ path: p, size: fs.statSync(p).size, mtime: fs.statSync(p).mtimeMs }); } catch (e) {}
      }
    }
  } catch (e) {}
  return out;
}

function removeOlderThan(dir, keepBytes) {
  const files = listFiles(dir).sort((a, b) => a.mtime - b.mtime);
  let total = files.reduce((s, x) => s + x.size, 0);
  let removed = 0, freed = 0;
  for (const f of files) {
    if (total <= keepBytes) break;
    try {
      fs.unlinkSync(f.path);
      total -= f.size; removed++; freed += f.size;
    } catch (e) { /* 正在播放/占用的文件跳过 */ }
  }
  return { removed, freed };
}

function clean(target, dryRun) {
  target = String(target || '');
  let removed = 0, freed = 0;
  if (target === 'posters' || target === 'all') {
    const files = listFiles(POSTER_DIR);
    if (dryRun) {
      removed += files.length;
      freed += files.reduce((s, x) => s + x.size, 0);
    } else {
      for (const f of files) {
        try { fs.unlinkSync(f.path); removed++; freed += f.size; } catch (e) {}
      }
    }
  }
  if (target === 'metadata' || target === 'all') {
    for (const name of META_FILES) {
      const p = path.join(CACHE_DIR, name);
      if (!fs.existsSync(p)) continue;
      const size = fileSize(p);
      if (dryRun) { removed++; freed += size; continue; }
      try { fs.unlinkSync(p); removed++; freed += size; } catch (e) {}
    }
  }
  if (target === 'logs' || target === 'all') {
    for (const f of LOGCAP.listLogs(LOG_DIR)) {
      const p = f.p;
      const size = fileSize(p);
      if (dryRun) { removed++; freed += size; continue; }
      try { fs.truncateSync(p, 0); removed++; freed += size; } catch (e) {}
    }
  }
  if (!['posters', 'metadata', 'logs', 'all'].includes(target)) return { target, removed: 0, freed: 0, error: 'unknown target' };
  return { target, removed, freed };
}

function enforce() {
  const s = readSettings();
  const result = { trimmedPosters: 0, trimmedLogs: 0, freed: 0 };
  if (s.autoTrim) {
    const total = dirStats(CACHE_DIR).bytes;
    if (total > s.cacheCapMB * MB) {
      const poster = dirStats(POSTER_DIR).bytes;
      const keep = Math.max(0, poster - (total - s.cacheCapMB * MB));
      const r = removeOlderThan(POSTER_DIR, keep);
      result.trimmedPosters = r.removed; result.freed += r.freed;
    }
  }
  // 日志上限始终执行：默认 50MB，可在设置里改到 2–200MB，不跟海报缓存的自动清理开关联动。
  const logTotal = dirStats(LOG_DIR).bytes;
  if (logTotal > s.logCapMB * MB) {
    // 总上限按设置里的 logCapMB；超了按文件新旧、文件内行顺序从最前面删，近期日志保住。
    const r = LOGCAP.enforce(LOG_DIR, s.logCapMB * MB);
    result.trimmedLogs = r.trimmed;
    result.freed += r.freed;
  }
  return result;
}

module.exports = { stats, settings: readSettings, saveSettings, clean, enforce };
