'use strict';
// 星标（收藏夹）：本地持久化，按 115 文件 id（fid/cid）记录
// 星标条目不会被容量守则自动清理
const fs = require('fs');
const path = require('path');
const JF = require('./json-safe');

const DATA = require('./paths').DIRS.db;
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'favorites.json');

function valid(o) { return Array.isArray(o) || (!!o && Array.isArray(o.items)); }

function read() {
  const j = JF.read(FILE, valid);
  if (!j) return { items: [] };
  if (Array.isArray(j)) return { items: j };
  return { items: Array.isArray(j.items) ? j.items : [] };
}

function write(o) {
  JF.write(FILE, o, valid);
}

function all() {
  return read().items.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
}

function has(id) {
  return read().items.some((x) => String(x.id) === String(id));
}

function set(id, on, meta) {
  const db = read();
  const k = String(id);
  db.items = db.items.filter((x) => String(x.id) !== k);
  if (on) {
    db.items.unshift({
      id: k,
      name: (meta && meta.name) || '',
      dir: (meta && meta.dir) || '',
      at: Date.now(),
    });
  }
  write(db);
  return !!on;
}

function map() {
  const m = {};
  all().forEach((x) => { m[String(x.id)] = x; });
  return m;
}

// 彻底删片后同步摘掉星标（移进回收站时保留，找回还在）
function remove(id) {
  const k = String(id);
  const db = read();
  const before = db.items.length;
  db.items = db.items.filter((x) => String(x.id) !== k);
  if (db.items.length === before) return false;
  write(db);
  return true;
}

// 全量扫描后对账：还在库/回收站的星标保留；115 搬动/重建导致条目换了 id 时，
// 如果片名+分类唯一匹配到新条目，就把星标迁到新 id（不然页面上会丢星）；
// 两边都找不到的旧收藏清掉，避免设置页收藏数比收藏页实际数量多。
function norm(s) { return String(s || '').trim().toLowerCase(); }
function reconcile(cache) {
  if (!cache || !Array.isArray(cache.items)) return { removed: 0, remapped: 0 };
  const all = [...(cache.items || []), ...(Array.isArray(cache.trash) ? cache.trash : [])];
  const exist = new Set(all.map((x) => String(x.id)));
  const byKey = new Map();
  all.forEach((x) => {
    if (!x || !x.id) return;
    const k = norm(x.name) + '|' + norm(x.dir);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(x);
  });
  const db = read();
  const out = [];
  const used = new Set();
  let removed = 0;
  let remapped = 0;
  db.items.forEach((f) => {
    if (!f || !f.id) { removed++; return; }
    const id = String(f.id);
    if (exist.has(id)) {
      if (!used.has(id)) { used.add(id); out.push(f); } else removed++;
      return;
    }
    const key = norm(f.name) + '|' + norm(f.dir);
    const cand = (byKey.get(key) || []).filter((x) => exist.has(String(x.id)) && !used.has(String(x.id)));
    if (cand.length === 1) {
      const nf = { ...f, id: String(cand[0].id), name: cand[0].name || f.name, dir: cand[0].dir || f.dir };
      used.add(nf.id);
      out.push(nf);
      remapped++;
      return;
    }
    removed++;
  });
  if (removed || remapped) write({ items: out });
  return { removed, remapped };
}

module.exports = { all, has, set, remove, reconcile, map };
