'use strict';
// 观看记录 / 播放进度：按账号分文件存在 data/progress/<uid>.json
// 以前全塞在浏览器 localStorage 里，多人共用一个浏览器就会互相串进度。
//
// 结构：{ recent: [{id,dir,name,pc,pos,dur,at}], seen: [...], pos: {pickcode: 秒} }
const fs = require('fs');
const path = require('path');
const JF = require('./json-safe');

const DIR = require('./paths').p('db', 'progress');
const MAX_RECENT = 30;
const MAX_POS = 800;

function valid(o) { return !!o && typeof o === 'object' && Array.isArray(o.recent) && o.pos && typeof o.pos === 'object'; }

function fileOf(uid) {
  const k = String(uid || 'local').replace(/[^\w-]/g, '_').slice(0, 40) || 'local';
  return path.join(DIR, k + '.json');
}
function load(uid) {
  try {
    const d = JF.read(fileOf(uid), valid) || {};
    return {
      recent: Array.isArray(d.recent) ? d.recent : [],
      seen: Array.isArray(d.seen) ? d.seen : [],
      pos: d.pos && typeof d.pos === 'object' ? d.pos : {},
    };
  } catch (e) {
    console.log('[progress] 读取失败：' + e.message);
    return { recent: [], seen: [], pos: {} };
  }
}
function save(uid, d) {
  try {
    JF.write(fileOf(uid), d, valid);
  } catch (e) { console.log('[progress] 保存失败：' + e.message); }
  return d;
}

function get(uid) { return load(uid); }

// 全量替换「继续观看」列表（前端只维护最近 20~30 条，直接覆盖最省事）；
// 同时把每条观看过的片名沉淀到 seen，避免最近列表滚动后「看过」被忘掉。
function setRecent(uid, list) {
  const d = load(uid);
  const incoming = (Array.isArray(list) ? list : [])
    .filter((x) => x && x.id)
    .slice(0, MAX_RECENT)
    .map((x) => ({
      id: String(x.id), dir: String(x.dir || ''), name: String(x.name || ''),
      pc: String(x.pc || ''), pos: Math.max(0, Math.floor(Number(x.pos) || 0)),
      dur: Math.max(0, Math.floor(Number(x.dur) || 0)), at: Number(x.at) || Date.now(),
      epName: String(x.epName || '').slice(0, 200), epLabel: String(x.epLabel || '').slice(0, 40),
    }));
  const seen = new Map();
  (Array.isArray(d.seen) ? d.seen : []).concat(Array.isArray(d.recent) ? d.recent : [])
    .forEach((x) => { if (x && x.id) seen.set(String(x.id), x); });
  incoming.forEach((x) => {
    const prev = seen.get(x.id) || {};
    seen.set(x.id, {
      ...prev, ...x,
      pos: Math.max(Number(prev.pos) || 0, Number(x.pos) || 0),
      dur: Math.max(Number(prev.dur) || 0, Number(x.dur) || 0),
      at: Math.max(Number(prev.at) || 0, Number(x.at) || 0),
    });
  });
  d.recent = incoming;
  d.seen = Array.from(seen.values())
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, 800);
  return save(uid, d);
}

// 单集进度
function setPos(uid, pc, sec) {
  const k = String(pc || '');
  if (!k) return load(uid);
  const d = load(uid);
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s) d.pos[k] = s; else delete d.pos[k];
  const keys = Object.keys(d.pos);
  if (keys.length > MAX_POS) keys.slice(0, keys.length - MAX_POS).forEach((x) => delete d.pos[x]);
  return save(uid, d);
}

function del(uid, id) {
  const d = load(uid);
  d.recent = d.recent.filter((x) => String(x.id) !== String(id));
  d.seen = (Array.isArray(d.seen) ? d.seen : []).filter((x) => String(x.id) !== String(id));
  return save(uid, d);
}

// 某部片（文件夹）下所有集的进度一起清掉（删片/看完时用）
function clearItem(uid, pcs) {
  const d = load(uid);
  const list = (Array.isArray(pcs) ? pcs : [pcs]).map(String).filter(Boolean);
  list.forEach((pc) => { if (pc) delete d.pos[pc]; });
  d.seen = (Array.isArray(d.seen) ? d.seen : []).filter((x) => !list.includes(String(x.pc || '')));
  return save(uid, d);
}

function all() {
  try { return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).length; } catch (e) { return 0; }
}

// 全量扫描后对账所有账号的「继续观看」：只留还在实时库里的片。
// pos/seen 是分集进度和看过记录，不在这个列表里展示，不在这里动。
function pruneRecent(ids) {
  const keep = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids.map(String) : []);
  if (!keep.size) return 0;   // 库为空或扫描异常时不动，避免误清全部记录
  let removed = 0;
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')); } catch (e) { return 0; }
  files.forEach((f) => {
    const p = path.join(DIR, f);
    let d = null;
    try { d = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return; }
    if (!d || !Array.isArray(d.recent)) return;
    const kept = d.recent.filter((x) => x && (!x.id || keep.has(String(x.id))));
    if (kept.length === d.recent.length) return;
    removed += d.recent.length - kept.length;
    d.recent = kept;
    try { JF.write(p, d, valid); } catch (e) { /* 单文件写失败不影响其他账号 */ }
  });
  return removed;
}

module.exports = { get, setRecent, setPos, del, clearItem, all, pruneRecent, fileOf };
