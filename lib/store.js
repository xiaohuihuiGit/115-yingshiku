'use strict';
const fs = require('fs');
const path = require('path');
const BACKUP = require('./backup');

const DATA = process.env.HUB115_DB_DIR || require('./paths').DIRS.db;
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });

const FILE = path.join(DATA, 'library.json');
const EMPTY = { items: [], settings: {} };

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function valid(o) {
  return !!o && Array.isArray(o.items) && (o.settings == null || typeof o.settings === 'object');
}

function parseFile(p) {
  const o = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!valid(o)) throw new Error('台账结构不对：items 不是数组');
  return o;
}

function corruptName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  let name = FILE + '.corrupt-' + stamp;
  let n = 1;
  while (fs.existsSync(name)) name = FILE + '.corrupt-' + stamp + '-' + n++;
  return name;
}

function candidates() {
  const out = [];
  const bak = FILE + '.bak';
  if (fs.existsSync(bak)) out.push(bak);
  try {
    for (const e of fs.readdirSync(DATA, { withFileTypes: true })) {
      if (e.isFile() && /^library\.json\.bak-/.test(e.name)) out.push(path.join(DATA, e.name));
    }
  } catch (e) {}
  out.sort((a, b) => {
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch (e) { return 0; }
  });
  const daily = BACKUP.latestFile('library.json');
  if (daily) out.push(daily);
  return out;
}

function recover() {
  const good = [];
  for (const p of candidates()) {
    try {
      const o = parseFile(p);
      if (valid(o)) good.push({ path: p, data: o });
      if (good.length) break;
    } catch (e) {}
  }
  if (!good.length) {
    throw new Error('library.json 已损坏，且没有可用备份；原文件已保留，请先手动恢复');
  }
  const keep = corruptName();
  try { fs.renameSync(FILE, keep); } catch (e) {}
  const tmp = FILE + '.restore.tmp';
  fs.copyFileSync(good[0].path, tmp);
  fs.renameSync(tmp, FILE);
  console.warn('[台账] 检测到损坏，已从备份恢复：' + good[0].path + '；坏文件保留为 ' + keep);
  return clone(good[0].data);
}

function read() {
  if (!fs.existsSync(FILE)) return clone(EMPTY);
  try {
    return parseFile(FILE);
  } catch (e) {
    return recover();
  }
}

function backupCurrent() {
  if (!fs.existsSync(FILE)) return;
  // 先确认当前文件本身可读，损坏的台账不能覆盖上一份好备份
  parseFile(FILE);
  const tmp = FILE + '.bak.tmp';
  fs.copyFileSync(FILE, tmp);
  fs.renameSync(tmp, FILE + '.bak');
}

function write(obj) {
  if (!valid(obj)) throw new Error('拒绝写入结构不对的台账');
  backupCurrent();
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
  fs.renameSync(tmp, FILE);
}

// 入库记录：id 用 infoHash 或 fid
function upsert(item) {
  const db = read();
  const key = item.id || item.hash || item.fid;
  const i = db.items.findIndex((x) => (x.id || x.hash || x.fid) === key);
  if (i >= 0) db.items[i] = { ...db.items[i], ...item };
  else db.items.unshift({ ...item, addedAt: Date.now() });
  write(db);
  return db.items.find((x) => (x.id || x.hash || x.fid) === key);
}

function all() {
  const db = read();
  return db.items.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
}

function remove(key) {
  const db = read();
  const before = db.items.length;
  db.items = db.items.filter((x) => (x.id || x.hash || x.fid) !== key);
  write(db);
  return before - db.items.length;
}

function settings(patch) {
  const db = read();
  db.settings = { ...(db.settings || {}), ...(patch || {}) };
  write(db);
  return db.settings;
}

function getSettings() {
  return read().settings || {};
}

module.exports = { upsert, all, remove, settings, getSettings, read, write };
