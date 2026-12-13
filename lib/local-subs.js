'use strict';
/*
 * 本地字幕目录：
 *  - 用户可以在设置里指定一个「字幕库」目录（可含子目录）；
 *  - 播放时按片名 + 集号匹配，优先用本地字幕，不用等 115；
 *  - 同时把 SRT 原始缓存、AI 识别成品、STRM 字幕缓存纳入匹配；
 *  - 只读扫描，绝不动用户目录里的文件（清理只清 data/cache 下的缓存）。
 */
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const STORAGE = require('./cache');

const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
const MAX_DEPTH = 5;
const MAX_FILES = 4000;
const INDEX_TTL = 15000;

const FIXED = [
  { key: 'srt', label: 'SRT 缓存', dir: () => path.join(PATHS.DIRS.cache, 'srt') },
  { key: 'asr', label: 'AI 识别', dir: () => path.join(PATHS.DIRS.cache, 'asr') },
  { key: 'strm', label: 'STRM 字幕', dir: () => path.join(PATHS.DIRS.cache, 'strm-subs') },
];

let indexCache = { at: 0, stamp: '', files: [] };

function normText(s) {
  return String(s || '')
    .replace(/\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts|srt|ass|ssa|vtt)$/i, '')
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)/g, ' ')
    .replace(/\b(2160p|1080p|720p|480p|4k|uhd|hdr|dv|web-dl|webrip|bluray|bdrip|remux|x265|x264|h\.?265|h\.?264|hevc|aac|ddp?5\.1|dts|10bit|8bit|60fps|50fps|30fps)\b/gi, ' ')
    .replace(/\bS\d{1,2}E\d{1,3}\b/gi, ' ')
    .replace(/\bS\d{1,2}\b/gi, ' ')
    .replace(/第\s*\d+\s*[集话期]/g, ' ')
    .replace(/(?:^|[^\d])E(?:P)?\d{1,3}(?:[^\d]|$)/gi, ' ')
    .replace(/[._\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function baseKey(name) {
  return normText(name).toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, '');
}

function epOf(name) {
  const s = String(name || '');
  let m = s.match(/S\d{1,2}E(\d{1,3})/i);
  if (!m) m = s.match(/第\s*(\d{1,3})\s*[集话期]/);
  if (!m) m = s.match(/(?:^|[^\d])E(?:P)?(\d{1,3})(?:[^\d]|$)/i);
  return m ? Number(m[1]) : 0;
}

function matchScore(videoName, subName) {
  const vb = baseKey(videoName);
  const sb = baseKey(subName);
  if (!vb || !sb) return 0;
  const ve = epOf(videoName);
  const se = epOf(subName);
  const exactBase = vb === sb;
  const closeBase = exactBase || vb.includes(sb) || sb.includes(vb);
  if (!closeBase) return 0;
  if (ve && se) return ve === se ? (exactBase ? 100 : 82) : 0;
  if (ve && !se) return exactBase ? 62 : 50;
  if (!ve && se) return exactBase ? 58 : 45;
  return exactBase ? 100 : 72;
}

function walk(dir, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of list) {
    if (out.length >= MAX_FILES) break;
    if (ent.name.startsWith('.')) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { walk(p, depth + 1, out); continue; }
    if (!ent.isFile() || !SUB_RE.test(ent.name)) continue;
    let st;
    try { st = fs.statSync(p); } catch (e) { continue; }
    out.push({ path: p, name: ent.name, size: st.size, mtime: st.mtimeMs });
  }
}

function roots() {
  const s = STORAGE.settings();
  const out = [{ key: 'sub', label: '字幕目录', dir: String(s.subtitleDir || '') }];
  for (const f of FIXED) out.push({ key: f.key, label: f.label, dir: f.dir() });
  return out.filter((x) => x.dir);
}

function buildIndex() {
  const rs = roots();
  const files = [];
  const stamp = rs.map((r) => r.key + ':' + r.dir).join('|');
  for (const r of rs) {
    const one = [];
    walk(r.dir, 0, one);
    for (const f of one) {
      files.push({
        root: r.key, source: r.label, dir: r.dir,
        rel: path.relative(r.dir, f.path).replace(/\\/g, '/'),
        name: f.name, size: f.size, mtime: f.mtime,
        base: baseKey(f.name), ep: epOf(f.name),
      });
    }
  }
  indexCache = { at: Date.now(), stamp, files };
  return files;
}

function index() {
  const stamp = roots().map((r) => r.key + ':' + r.dir).join('|');
  if (Date.now() - indexCache.at < INDEX_TTL && indexCache.stamp === stamp) return indexCache.files;
  return buildIndex();
}

function list(videoName, opts) {
  const o = opts || {};
  const limit = Math.max(1, Math.min(30, Number(o.limit) || 12));
  const vn = String(videoName || '');
  if (!vn) return [];
  const out = [];
  for (const f of index()) {
    const score = matchScore(vn, f.name);
    if (!score) continue;
    out.push({ ...f, score });
  }
  // 同一份字幕既在字幕目录又在缓存里时，优先字幕目录，避免菜单里出现两条一模一样的。
  out.sort((a, b) => b.score - a.score
    || ({ sub: 0, srt: 1, asr: 2, strm: 3 }[a.root] || 9) - ({ sub: 0, srt: 1, asr: 2, strm: 3 }[b.root] || 9)
    || a.name.localeCompare(b.name));
  const seen = new Set();
  const uniq = [];
  for (const x of out) {
    const k = x.base + '#' + x.ep;
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(x);
    if (uniq.length >= limit) break;
  }
  return uniq.map((x) => ({
    name: x.name, kind: 'local', root: x.root, rel: x.rel,
    size: x.size, auto: x.score >= 60, source: x.source, score: x.score,
  }));
}

function rootDir(key) {
  const hit = roots().find((r) => r.key === String(key || ''));
  return hit ? hit.dir : '';
}

function read(key, rel) {
  const root = rootDir(key);
  if (!root) throw new Error('字幕目录不存在');
  const relSafe = String(rel || '').replace(/\\/g, '/');
  if (!relSafe || relSafe.split('/').some((x) => x === '..' || x === '')) throw new Error('字幕路径不合法');
  const full = path.resolve(root, relSafe);
  const a = path.resolve(root).toLowerCase();
  const b = full.toLowerCase();
  if (b !== a && !b.startsWith(a + path.sep)) throw new Error('字幕路径越界');
  if (!SUB_RE.test(full)) throw new Error('不是字幕文件');
  const st = fs.statSync(full);
  if (!st.isFile()) throw new Error('不是文件');
  if (st.size > 8 * 1024 * 1024) throw new Error('字幕文件太大');
  return { buf: fs.readFileSync(full), name: path.basename(full), size: st.size };
}

function invalidate() { indexCache = { at: 0, stamp: '', files: [] }; }

module.exports = { list, read, baseKey, epOf, matchScore, invalidate, roots };
