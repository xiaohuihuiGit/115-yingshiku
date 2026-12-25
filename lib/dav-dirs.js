'use strict';
// WebDAV / STRM 的「上次成功扫到的文件清单」缓存。
// 115 偶发 405 / 返回 HTML 时，至少还能用上一次的完整目录顶一会儿，
// 不会因为一次限流让整部剧从爆米花里消失。只存文件名 / 大小 / pickcode，不存直链。
const fs = require('fs');
const P = require('./paths');
const JF = require('./json-safe');

const FILE = process.env.HUB115_DAV_DIRS || P.p('cache', 'dav-dirs.json');
const TTL = 30 * 24 * 60 * 60 * 1000;
const MAX_DIRS = 800;
const MAX_FILES = 4000;
let mem = null;

function valid(o) {
  return !!o && typeof o === 'object' && o.items && typeof o.items === 'object';
}
function load() {
  if (mem) return mem;
  const o = JF.read(FILE, valid);
  mem = o || { version: 1, items: {} };
  if (!mem.items || typeof mem.items !== 'object') mem.items = {};
  return mem;
}
function idOf(it) {
  if (!it) return '';
  return String(it.fid || it.id || it.cid || '') || (String(it.dir || '其他') + '/' + String(it.title || ''));
}
function save() { JF.write(FILE, mem, valid); }
function prune() {
  const now = Date.now();
  Object.keys(mem.items).forEach((k) => {
    const v = mem.items[k];
    if (!v || !Array.isArray(v.files) || !v.files.length || now - Number(v.at || 0) > TTL) delete mem.items[k];
  });
  const keys = Object.keys(mem.items);
  if (keys.length > MAX_DIRS) {
    keys.sort((a, b) => Number(mem.items[a].at || 0) - Number(mem.items[b].at || 0));
    keys.slice(0, keys.length - MAX_DIRS).forEach((k) => delete mem.items[k]);
  }
}
function get(it) {
  const db = load();
  const k = idOf(it);
  const v = db.items[k];
  if (!v || !Array.isArray(v.files) || !v.files.length) return [];
  if (Date.now() - Number(v.at || 0) > TTL) { delete db.items[k]; save(); return []; }
  return v.files;
}
function set(it, files) {
  const list = (files || []).filter((f) => f && f.name).slice(0, MAX_FILES).map((f) => ({
    name: String(f.name),
    size: Number(f.size) || 0,
    pc: String(f.pc || ''),
    ...(Number.isInteger(f.order) ? { order: f.order } : {}),
  }));
  const db = load();
  const k = idOf(it);
  if (!list.length) { delete db.items[k]; save(); return; }
  db.items[k] = { at: Date.now(), files: list };
  prune();
  save();
}
function del(it) {
  const db = load();
  const k = idOf(it);
  if (!db.items[k]) return false;
  delete db.items[k];
  save();
  return true;
}
function size() { return Object.keys(load().items).length; }
// 全量扫描后摘掉已不在影视库里的目录缓存；只做清理，不影响正在用的目录
function pruneLive(ids) {
  const keep = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids.map(String) : []);
  if (!keep.size) return 0;
  const db = load();
  let n = 0;
  Object.keys(db.items).forEach((k) => {
    if (!keep.has(String(k))) { delete db.items[k]; n++; }
  });
  if (n) save();
  return n;
}

module.exports = { get, set, del, size, pruneLive, FILE };
