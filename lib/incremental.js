'use strict';
// 115 目录增量：不扫全库，只每 2 分钟看 4 个分类目录的 mtime/新增项。
// 115 的列表自带 te（最后修改时间），比每次递归扫几千个文件轻得多。
// 如果用户开了「最近记录」，以后可以在这里换成 115 生活事件；现在先用目录 mtime 兜底。
const fs = require('fs');
const PATHS = require('./paths');
const N = require('./n115');

const FILE = PATHS.p('cache', 'incremental.json');
let timer = null;
let running = false;
let last = { at: 0, changed: [], checked: 0, msg: '还没跑过', first: true };
let onChange = null;

function load() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (o && typeof o === 'object') last = Object.assign(last, o);
  } catch (e) { /* 首次 */ }
}
function save() {
  try {
    fs.mkdirSync(PATHS.DIRS.cache, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(last, null, 2), 'utf8');
  } catch (e) { /* 忽略 */ }
}
load();

function normRows(rows) {
  return (rows || []).filter((x) => x && !x.fid && x.cid).map((x) => ({
    cid: String(x.cid), n: String(x.n || ''), te: String(x.te || x.t || ''),
  }));
}

async function snapshot() {
  const ph = await N.resolvePlayHouse();
  const out = {};
  const want = new Set(['电影', '剧集', '动画', '4K原盘电影']);
  for (const [name, cid] of Object.entries(ph.dirs || {})) {
    if (!want.has(name)) continue;
    const rows = await N.listAll(String(cid), { retry: 0, gap: 0 }).catch(() => []);
    out[name] = normRows(rows);
  }
  return out;
}

function diff(prev, next) {
  const changed = [];
  for (const [dir, rows] of Object.entries(next || {})) {
    const old = new Map(((prev && prev[dir]) || []).map((x) => [x.cid, x]));
    for (const r of rows) {
      const p = old.get(r.cid);
      if (!p) changed.push({ dir, name: r.n, cid: r.cid, type: 'new' });
      else if (p.te !== r.te) changed.push({ dir, name: r.n, cid: r.cid, type: 'changed' });
      old.delete(r.cid);
    }
    for (const p of old.values()) changed.push({ dir, name: p.n, cid: p.cid, type: 'removed' });
  }
  return changed;
}

async function scan(opts) {
  if (running) return { ok: false, msg: '增量扫描正在跑' };
  running = true;
  const o = opts || {};
  try {
    const next = await snapshot();
    const changed = [];
    if (!last.first && last.snap) changed.push(...diff(last.snap, next));
    last = {
      at: Date.now(), snap: next, changed: changed.slice(0, 50),
      checked: Object.values(next).reduce((a, b) => a + b.length, 0),
      msg: last.first ? '已建立目录基线' : (changed.length ? '发现 ' + changed.length + ' 个变更' : '没有变化'),
      first: false,
    };
    save();
    if (changed.length && typeof onChange === 'function') {
      try { await onChange(changed); } catch (e) { console.log('[增量] 回调失败：' + e.message); }
    }
    return { ok: true, ...status() };
  } catch (e) {
    last.msg = '增量扫描失败：' + (e && e.message ? e.message : String(e));
    save();
    return { ok: false, msg: last.msg };
  } finally { running = false; }
}

function status() {
  return {
    ok: true, running, at: last.at, checked: last.checked || 0,
    changed: last.changed || [], msg: last.msg || '',
    intervalSec: 120,
  };
}

function start(opts) {
  const o = opts || {};
  onChange = typeof o.onChange === 'function' ? o.onChange : onChange;
  if (timer) return status();
  const interval = Math.max(60, Number(o.intervalSec) || 120) * 1000;
  setTimeout(() => { scan().catch(() => {}); }, 60000);
  timer = setInterval(() => { scan().catch(() => {}); }, interval);
  if (timer.unref) timer.unref();
  return status();
}
function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  return { ok: true };
}

module.exports = { scan, status, start, stop, diff, load, save };
