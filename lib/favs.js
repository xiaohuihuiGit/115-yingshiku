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

module.exports = { all, has, set, map };
