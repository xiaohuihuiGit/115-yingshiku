'use strict';
// WebDAV 用的 pickcode 缓存：只存 115 的文件指针，不存直链。
// 115 直链有时效，缓存下来会播到旧地址；pickcode 相对稳定，失效时再重查。
const fs = require('fs');
const P = require('./paths');
const JF = require('./json-safe');

const FILE = process.env.HUB115_DAV_CACHE || P.p('cache', 'dav-pickcodes.json');
const TTL = 30 * 24 * 60 * 60 * 1000;
const MAX = 5000;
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
  return String(it.fid || it.id || it.hash || '') || (String(it.dir || '其他') + '/' + String(it.title || ''));
}
function key(it, file) { return idOf(it) + '\n' + String(file || ''); }
function save() { JF.write(FILE, mem, valid); }
function prune() {
  const now = Date.now();
  Object.keys(mem.items).forEach((k) => {
    const v = mem.items[k];
    if (!v || !v.pc || now - Number(v.at || 0) > TTL) delete mem.items[k];
  });
  const keys = Object.keys(mem.items);
  if (keys.length > MAX) {
    keys.sort((a, b) => Number(mem.items[a].at || 0) - Number(mem.items[b].at || 0));
    keys.slice(0, keys.length - MAX).forEach((k) => delete mem.items[k]);
  }
}
function get(it, file) {
  const db = load();
  const k = key(it, file);
  const v = db.items[k];
  if (!v) return '';
  if (Date.now() - Number(v.at || 0) > TTL) { delete db.items[k]; save(); return ''; }
  return String(v.pc || '');
}
function set(it, file, pc) {
  if (!pc) return '';
  const db = load();
  db.items[key(it, file)] = { pc: String(pc), at: Date.now() };
  prune();
  save();
  return String(pc);
}
function del(it, file) {
  const db = load();
  const k = key(it, file);
  if (!db.items[k]) return false;
  delete db.items[k];
  save();
  return true;
}
// 某个目录下曾经拿过 pickcode 的文件清单；115 列表接口抽风时给播放器兜底。
function list(it) {
  const db = load();
  const prefix = idOf(it) + '\n';
  return Object.keys(db.items)
    .filter((k) => k.startsWith(prefix) && db.items[k] && db.items[k].pc)
    .map((k) => ({ name: k.slice(prefix.length), size: 0, pc: String(db.items[k].pc) }));
}
function size() { return Object.keys(load().items).length; }
function _clear() {
  mem = { version: 1, items: {} };
  try { if (fs.existsSync(FILE)) fs.unlinkSync(FILE); } catch (e) { /* 忽略 */ }
}

module.exports = { get, set, del, list, size, _clear, TTL, FILE };