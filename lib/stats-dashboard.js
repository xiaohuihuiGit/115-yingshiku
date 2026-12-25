'use strict';
/*
 * 管理员统计面板：按现有观看记录、失败台账、安全事件做一个「今天成员看得怎么样」的概览。
 * 不引入 Prometheus/Grafana，先把最常见的几件事看清楚。
 */
const fs = require('fs');
const path = require('path');
const JF = require('./json-safe');
const PATHS = require('./paths');
const USERS = require('./users');
USERS.load();

const PROG_DIR = PATHS.p('db', 'progress');
const EVENTS = PATHS.p('db', 'stats-events.json');
let store = null;
try { store = require('./store'); } catch (e) { store = null; }
let PRIVATE = null;
try { PRIVATE = require('./private-library'); } catch (e) { PRIVATE = null; }

function day0(t) {
  const d = new Date(t || Date.now());
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function validEvents(a) { return Array.isArray(a); }
function readEvents() {
  const a = JF.read(EVENTS, validEvents);
  return Array.isArray(a) ? a : [];
}
function writeEvents(a) {
  try { JF.write(EVENTS, a, validEvents); } catch (e) { /* 忽略 */ }
}
const stallSeen = new Map();
function noteStall(uid, pc, name) {
  const key = String(uid || '') + '|' + String(pc || '');
  const now = Date.now();
  const last = stallSeen.get(key) || 0;
  if (now - last < 20 * 1000) return { ok: true, skipped: 'too-soon' };
  stallSeen.set(key, now);
  const a = readEvents();
  a.unshift({ at: now, day: day0(now), uid: String(uid || ''), pc: String(pc || ''), name: String(name || '').slice(0, 120) });
  writeEvents(a.slice(0, 5000));
  return { ok: true };
}

function readProgress(file) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(PROG_DIR, file), 'utf8'));
    return {
      recent: Array.isArray(d.recent) ? d.recent : [],
      seen: Array.isArray(d.seen) ? d.seen : [],
      pos: d.pos && typeof d.pos === 'object' ? d.pos : {},
    };
  } catch (e) { return { recent: [], seen: [], pos: {} }; }
}

function summary(opts) {
  const o = opts || {};
  const req = o.req || null;
  const ownerName = String(o.ownerName || '超级管理员');
  // 普通管理员能看统计，但不能从「最后观看」里看到 owner 的私人影片；只有私人片库可访问者能看。
  const canSeeRow = (x) => {
    if (!req || !PRIVATE) return true;
    try {
      if (typeof PRIVATE.canAccessId === 'function' && !PRIVATE.canAccessId(req, x && x.id)) return false;
      if (typeof PRIVATE.canAccessPc === 'function' && !PRIVATE.canAccessPc(req, x && x.pc)) return false;
      return true;
    } catch (e) { return false; }
  };
  const users = (USERS.all() || []).map((u) => ({ id: String(u.id), name: u.nickname || u.name || '', role: u.role || 'member' }));
  const byId = new Map(users.map((u) => [u.id, u]));
  const today0 = day0();
  const accounts = [];
  const plays = new Map();
  let completions = 0;
  let recentCount = 0;
  try {
    const files = fs.readdirSync(PROG_DIR).filter((f) => f.endsWith('.json') && !f.includes('.before-') && !f.includes('.bak'));
    for (const f of files) {
      const uid = f.replace(/\.json$/, '');
      const u = byId.get(uid) || (uid === 'local' ? { id: 'local', name: ownerName + '（本机）', role: 'owner' } : { id: uid, name: uid, role: 'member' });
      const d = readProgress(f);
      const recent = d.recent.filter((x) => x && x.id && canSeeRow(x));
      const today = recent.filter((x) => Number(x.at) >= today0);
      const done = today.filter((x) => Number(x.dur) > 0 && Number(x.pos) / Number(x.dur) >= 0.9);
      today.forEach((x) => plays.set(String(x.pc || x.id), x));
      completions += done.length;
      recentCount += recent.length;
      const last = recent.sort((a, b) => Number(b.at) - Number(a.at))[0] || null;
      accounts.push({
        uid, name: u.name || uid, role: u.role || 'member',
        today: today.length, done: done.length,
        total: recent.length,
        lastAt: last ? Number(last.at) || 0 : 0,
        lastTitle: last ? (last.epName || last.name || '') : '',
        lastPercent: last && Number(last.dur) > 0 ? Math.min(100, Math.round((Number(last.pos) / Number(last.dur)) * 100)) : 0,
      });
    }
  } catch (e) { /* 目录不存在就返回空 */ }
  accounts.sort((a, b) => b.lastAt - a.lastAt);

  const events = readEvents().filter((x) => Number(x.day) === today0);
  const security = (() => {
    try {
      const a = JF.read(PATHS.p('db', 'security-events.json'), Array.isArray) || [];
      const cut = Date.now() - 24 * 3600 * 1000;
      return a.filter((x) => Number(x.atMs) >= cut).length;
    } catch (e) { return 0; }
  })();
  let dlFail = 0, dlPending = 0;
  try {
    if (store) {
      const a = store.all();
      dlFail = a.filter((x) => ['dl_failed', 'settle_failed', 'move_failed'].includes(x.state)).length;
      dlPending = a.filter((x) => ['pending', 'downloading', 'settling'].includes(x.state)).length;
    }
  } catch (e) { /* 忽略 */ }

  return {
    ok: true,
    at: Date.now(),
    today: {
      plays: plays.size,
      completions,
      stalls: events.length,
      accounts: accounts.filter((x) => x.today > 0).length,
    },
    accounts,
    totals: { recent: recentCount, accounts: accounts.length },
    downloads: { failed: dlFail, pending: dlPending },
    security24h: security,
  };
}

module.exports = { summary, noteStall };
