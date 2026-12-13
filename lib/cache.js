'use strict';
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');
const LOGCAP = require('./logcap');

const CACHE_DIR = PATHS.DIRS.cache;
const POSTER_DIR = path.join(CACHE_DIR, 'posters');
const SUB_TEXT_DIR = path.join(CACHE_DIR, 'subtitle-text');
const SRT_DIR = path.join(CACHE_DIR, 'srt');
const ASR_DIR = path.join(CACHE_DIR, 'asr');
const LOG_DIR = PATHS.DIRS.logs;
const DB_DIR = PATHS.DIRS.db;
const CFG = PATHS.p('config', 'storage.json');
const MB = 1024 * 1024;
const SUB_FILE_RE = /\.(srt|ass|ssa|vtt)$/i;

const META_FILES = ['meta-cache.json', 'scrape.json', 'reco-cache.json', 'recs-cache.json', 'size-cache.json', 'playhouse.json'];
const DEFAULT = {
  cacheCapMB: 1024,
  logCapMB: 50,
  subtitleCacheCapMB: 128,
  srtCacheCapMB: 256,
  asrCapMB: 1024,
  autoTrim: true,
  subtitleDir: path.join(PATHS.DATA, 'subtitles'),
};

function validSettings(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

function number(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function dirValue(v, fallback) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return fallback;
  if (s.length > 260) throw new Error('字幕目录路径太长');
  // 相对路径按项目根目录算，不跟当前工作目录跑；整个文件夹搬走也能继续用。
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(PATHS.ROOT, s);
}

// 项目目录里面的路径写相对路径，便携版换盘符/换目录后不会指向旧位置。
function dirPersist(abs) {
  const rel = path.relative(PATHS.ROOT, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/');
  return abs;
}

function readSettings() {
  let o = null;
  try { o = JF.read(CFG, validSettings); } catch (e) {
    console.log('[cache] 配置损坏，使用默认值且暂不覆盖：' + e.message);
  }
  if (!o) return { ...DEFAULT };
  let subtitleDir = DEFAULT.subtitleDir;
  try { subtitleDir = dirValue(o.subtitleDir, DEFAULT.subtitleDir); } catch (e) { subtitleDir = DEFAULT.subtitleDir; }
  return {
    cacheCapMB: number(o.cacheCapMB, 50, 10240, DEFAULT.cacheCapMB),
    logCapMB: number(o.logCapMB, 2, 200, DEFAULT.logCapMB),
    subtitleCacheCapMB: number(o.subtitleCacheCapMB, 10, 10240, DEFAULT.subtitleCacheCapMB),
    srtCacheCapMB: number(o.srtCacheCapMB, 10, 10240, DEFAULT.srtCacheCapMB),
    asrCapMB: number(o.asrCapMB, 10, 20480, DEFAULT.asrCapMB),
    autoTrim: o.autoTrim !== false,
    subtitleDir,
  };
}

function saveSettings(patch) {
  const cur = readSettings();
  const p = patch || {};
  let subtitleDir = cur.subtitleDir;
  if (p.subtitleDir != null) {
    subtitleDir = dirValue(p.subtitleDir, cur.subtitleDir);
    try { fs.mkdirSync(subtitleDir, { recursive: true }); } catch (e) {
      throw new Error('字幕目录建不了：' + e.message);
    }
  }
  const next = {
    cacheCapMB: number(p.cacheCapMB, 50, 10240, cur.cacheCapMB),
    logCapMB: number(p.logCapMB, 2, 200, cur.logCapMB),
    subtitleCacheCapMB: number(p.subtitleCacheCapMB, 10, 10240, cur.subtitleCacheCapMB),
    srtCacheCapMB: number(p.srtCacheCapMB, 10, 10240, cur.srtCacheCapMB),
    asrCapMB: number(p.asrCapMB, 10, 20480, cur.asrCapMB),
    autoTrim: p.autoTrim != null ? !!p.autoTrim : cur.autoTrim,
    subtitleDir,
  };
  // 对外返回绝对路径，写盘时项目内的目录存相对路径（便携版换目录不失效）。
  JF.write(CFG, { ...next, subtitleDir: dirPersist(subtitleDir) }, validSettings);
  try { require('./local-subs').invalidate(); } catch (e) { /* 首次加载时可能还没这个模块 */ }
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

function dirStats(dir, maxFiles, filter) {
  let bytes = 0, files = 0;
  const limit = Number(maxFiles) || 20000;
  const seen = new Set();
  function walk(d) {
    if (files >= limit) return;
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of list) {
      if (files >= limit) return;
      const p = path.join(d, ent.name);
      if (!inside(dir, p)) continue;
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        if (filter && !filter(p)) continue;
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

function asrTempStats() {
  let bytes = 0, files = 0;
  for (const f of listFiles(ASR_DIR)) {
    if (/\.(srt|json)$/i.test(f.path)) continue;
    bytes += f.size; files++;
  }
  return { bytes, files };
}

function stats() {
  const s = readSettings();
  const allCache = dirStats(CACHE_DIR);
  const posters = dirStats(POSTER_DIR);
  const meta = metaStats();
  const logs = dirStats(LOG_DIR);
  const backups = backupStats();
  const live = fileSize(path.join(CACHE_DIR, 'library-live.json'));
  const subText = dirStats(SUB_TEXT_DIR);
  const srt = dirStats(SRT_DIR);
  const asr = dirStats(ASR_DIR);
  const asrTemp = asrTempStats();
  const local = dirStats(s.subtitleDir, 5000, (p) => SUB_FILE_RE.test(p));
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
    subtitleBytes: subText.bytes,
    subtitleFiles: subText.files,
    srtBytes: srt.bytes,
    srtFiles: srt.files,
    asrBytes: asr.bytes,
    asrFiles: asr.files,
    asrTempBytes: asrTemp.bytes,
    asrTempFiles: asrTemp.files,
    subtitleDir: s.subtitleDir,
    subtitleDirBytes: local.bytes,
    subtitleDirFiles: local.files,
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

function removeOlderThan(dir, keepBytes, filter) {
  const files = listFiles(dir).filter(filter || (() => true)).sort((a, b) => a.mtime - b.mtime);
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

function cleanDir(dir, dryRun, filter) {
  const files = listFiles(dir).filter(filter || (() => true));
  let removed = 0, freed = 0;
  for (const f of files) {
    if (dryRun) { removed++; freed += f.size; continue; }
    try { fs.unlinkSync(f.path); removed++; freed += f.size; } catch (e) {}
  }
  return { removed, freed };
}

function clean(target, dryRun) {
  target = String(target || '');
  let removed = 0, freed = 0;
  const add = (r) => { removed += r.removed; freed += r.freed; };
  if (target === 'posters' || target === 'all') {
    add(cleanDir(POSTER_DIR, dryRun));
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
  if (target === 'subtitle' || target === 'all') add(cleanDir(SUB_TEXT_DIR, dryRun));
  if (target === 'srt' || target === 'all') add(cleanDir(SRT_DIR, dryRun));
  // AI 识别的音频临时文件单独清；成品 .srt 不动，避免把已经生成的字幕删掉。
  if (target === 'asr-temp') add(cleanDir(ASR_DIR, dryRun, (f) => !/\.(srt|json)$/i.test(f.path)));
  if (target === 'logs' || target === 'all') {
    for (const f of LOGCAP.listLogs(LOG_DIR)) {
      const p = f.p;
      const size = fileSize(p);
      if (dryRun) { removed++; freed += size; continue; }
      try { fs.truncateSync(p, 0); removed++; freed += size; } catch (e) {}
    }
  }
  if (!['posters', 'metadata', 'logs', 'subtitle', 'srt', 'asr-temp', 'all'].includes(target)) return { target, removed: 0, freed: 0, error: 'unknown target' };
  return { target, removed, freed };
}

function enforce() {
  const s = readSettings();
  const result = { trimmedPosters: 0, trimmedLogs: 0, trimmedSubtitle: 0, trimmedSrt: 0, trimmedAsr: 0, freed: 0 };
  if (s.autoTrim) {
    const sub = removeOlderThan(SUB_TEXT_DIR, s.subtitleCacheCapMB * MB);
    result.trimmedSubtitle = sub.removed; result.freed += sub.freed;
    const srt = removeOlderThan(SRT_DIR, s.srtCacheCapMB * MB);
    result.trimmedSrt = srt.removed; result.freed += srt.freed;
    const asr = removeOlderThan(ASR_DIR, s.asrCapMB * MB, (f) => !/\.(srt|json)$/i.test(f.path));
    result.trimmedAsr = asr.removed; result.freed += asr.freed;
    const total = dirStats(CACHE_DIR, 20000, (p) => !p.startsWith(path.join(CACHE_DIR, 'codebackup') + path.sep)).bytes;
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
    const r = LOGCAP.enforce(LOG_DIR, s.logCapMB * MB);
    result.trimmedLogs = r.trimmed;
    result.freed += r.freed;
  }
  return result;
}

module.exports = { stats, settings: readSettings, saveSettings, clean, enforce, DEFAULT };
