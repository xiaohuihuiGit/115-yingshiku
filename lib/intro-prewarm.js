'use strict';
/*
 * 全库片头片尾自动预热（7 点就绪版）
 *
 * 目标：不是只修当前库里几部剧，而是所有剧集/动画——包括每日推荐自动入库、
 * 用户自己重新下载/手动放进 115 的新片——都在后台自动排队识别片头片尾。
 * 用户点开任何一集时缓存已经就绪，直接自动跳片头/片尾。
 *
 * 调度：
 *   1) 每日推荐台账（data/db/daily.json）里今天/最近 3 天的条目最高优先级；
 *   2) 影视库刷新时对比上次列表，新出现的剧集/动画高优先级插队；
 *   3) 最近入库（3 天内）的剧集次优先，其余存量剧集低优先级慢慢补全；
 *   4) 失败 30 分钟重试，无明显重复段 24 小时后才复查，成功缓存 7 天内不重复扫；
 *   5) 同时只跑 1 部剧（每部剧内部仍 3 集并发抽音频），避免和字幕守护/用户看片抢 115。
 */
const fs = require('fs');
const PATHS = require('./paths');
const JF = require('./json-safe');

const FILE = PATHS.p('data', 'intro-prewarm.json');
const DEFAULT = {
  enabled: true,
  at: 0,
  queue: [],
  active: null,
  shows: {},
  epCache: {},
  last: '',
  log: [],
};
const SHOW_DIR_RE = /剧集|动画|动漫|番剧|综艺|短剧/;
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const RATE_RE = /115\s*限流|115\s*排队|排队中|约\s*30\s*秒|稍后再试|rate.?limit|too many/i;
const TTL_OK = 7 * 24 * 3600 * 1000;
const TTL_NOHIT = 24 * 3600 * 1000;
const TTL_FAIL = 30 * 60 * 1000;
const TTL_EP = 12 * 3600 * 1000;
const RATE_PAUSE = 3 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let CTX = null;
let ST = null;
let busy = false;
let started = false;
let pausedUntil = 0;
let dailyBusy = false;
let timer = null;

function validObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function now() { return Date.now(); }
function baseOf() {
  if (!CTX) return '';
  return String(typeof CTX.baseUrl === 'function' ? CTX.baseUrl() : CTX.baseUrl || '').replace(/\/+$/, '');
}
function keyOf(id, dir) { return String(id || '') + '|' + String(dir || ''); }

function load() {
  let s = null;
  try { s = JF.read(FILE, validObj); } catch (e) { s = null; }
  const out = clone(DEFAULT);
  if (s) {
    out.enabled = s.enabled !== false;
    out.at = Number(s.at) || 0;
    out.queue = Array.isArray(s.queue) ? s.queue.filter((x) => x && x.id && x.name && x.dir).slice(0, 500) : [];
    out.active = null;
    out.shows = validObj(s.shows) ? s.shows : {};
    const ec = validObj(s.epCache) ? s.epCache : {};
    out.epCache = {};
    for (const [k, v] of Object.entries(ec)) {
      if (v && Array.isArray(v.eps) && now() - Number(v.at || 0) < 24 * 3600 * 1000) out.epCache[k] = v;
    }
    out.last = typeof s.last === 'string' ? s.last : '';
    out.log = Array.isArray(s.log) ? s.log.slice(-80) : [];
  }
  return out;
}
function state() { if (!ST) ST = load(); return ST; }
function save() {
  const s = state();
  s.at = now();
  try { JF.write(FILE, s, validObj); } catch (e) { console.log('[片头预热] 保存失败：' + e.message); }
}
function log(msg) {
  const s = state();
  s.last = String(msg || '').slice(0, 220);
  s.log.push({ at: now(), msg: s.last });
  if (s.log.length > 80) s.log = s.log.slice(-80);
  console.log('[片头预热] ' + s.last);
}

function isShowDir(dir) { return SHOW_DIR_RE.test(String(dir || '')); }
function cleanShow(raw) {
  const id = String((raw && (raw.id || raw.cid)) || '');
  const name = String((raw && raw.name) || '').trim();
  const dir = String((raw && raw.dir) || '');
  if (!id || !name || !isShowDir(dir)) return null;
  return {
    id, name, dir,
    priority: Number(raw && raw.priority) || 0,
    at: Number(raw && raw.at) || now(),
  };
}
function sortQueue(arr) {
  arr.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0)
    || (Number(b.at) || 0) - (Number(a.at) || 0));
}

// 已有可用缓存就不重复扫：成功结果（含片头或片尾）7 天，无明显重复段 24 小时。
// 旧版算法（ver 不等于当前 VERSION）一律视为没有缓存，全部重扫。
function cacheCovers(id, dir) {
  if (!CTX) return false;
  const rec = CTX.INTRO_CACHE[keyOf(id, dir)];
  if (!rec || Number(rec.ver) !== Number(CTX.INTRO.VERSION)) return false;
  if (rec.ok === false) return false;
  const age = now() - Number(rec.at || 0);
  if (rec.head || rec.tail) return age < TTL_OK;
  return age < TTL_NOHIT;
}
function cooling(id) {
  const sh = state().shows[String(id || '')];
  if (!sh || Number(sh.nextAt || 0) <= now()) return false;
  // 失败/暂未下载完/非多集剧集的冷却靠这里；成功或无重复段由缓存版本与有效期（cacheCovers）决定，
  // 这样算法升级 VERSION 后旧缓存会立刻重扫，不会被旧的 nextAt 挡住。
  return sh.state === 'fail' || sh.state === 'skip' || sh.state === 'wait';
}
function markShow(show, patch) {
  const s = state();
  const k = String(show.id || '');
  const old = s.shows[k] || {};
  s.shows[k] = Object.assign({}, old, {
    id: k,
    name: show.name || old.name || '',
    dir: show.dir || old.dir || '',
    lastAt: now(),
  }, patch || {});
  // 只留最近 600 条，防止台账无限长
  const keys = Object.keys(s.shows);
  if (keys.length > 600) {
    keys.sort((a, b) => Number(s.shows[a].lastAt || 0) - Number(s.shows[b].lastAt || 0));
    for (const kk of keys.slice(0, keys.length - 600)) delete s.shows[kk];
  }
}

function enqueueShows(list) {
  const s = state();
  let added = 0, bumped = 0;
  for (const raw of list || []) {
    const sh = cleanShow(raw);
    if (!sh) continue;
    if (cacheCovers(sh.id, sh.dir) || cooling(sh.id)) continue;
    const idx = s.queue.findIndex((x) => String(x.id) === sh.id && String(x.dir) === sh.dir);
    if (idx >= 0) {
      if (sh.priority > (Number(s.queue[idx].priority) || 0)) {
        s.queue[idx].priority = sh.priority;
        s.queue[idx].at = now();
        bumped++;
      }
      continue;
    }
    s.queue.push(sh);
    added++;
  }
  if (added || bumped) {
    sortQueue(s.queue);
    save();
  }
  return added;
}

// 影视库每次重建都会来这里报到：新出现的剧集/动画立即插队，存量慢慢补齐。
function noteLibrary(items, prevItems) {
  if (!started || !CTX) return { added: 0 };
  const s = state();
  if (!s.enabled) return { added: 0 };
  const prev = Array.isArray(prevItems) ? prevItems : [];
  const prevSet = new Set(prev.map((x) => String((x && x.id) || '')).filter(Boolean));
  const hasPrev = prev.length > 0;
  const list = [];
  const recentSec = now() / 1000 - 3 * 24 * 3600;
  for (const it of items || []) {
    if (!it || !it.isDir || !isShowDir(it.dir)) continue;
    const id = String(it.id || '');
    if (!id) continue;
    const isNew = hasPrev && !prevSet.has(id);
    const isRecent = (Number(it.time) || 0) > recentSec;
    let priority = 80;
    if (isNew) priority = 900;
    else if (it.tracked || it.auto) priority = 650;
    else if (isRecent) priority = 800;
    else if (it.star) priority = 300;
    list.push({ id, name: it.name, dir: it.dir, priority, at: it.time ? Number(it.time) * 1000 : now() });
  }
  const added = enqueueShows(list);
  if (added) log('影视库入队 ' + added + ' 部剧集/动画（新入库与今日推荐优先）');
  if (added) schedule(800);
  return { added, queued: s.queue.length };
}

// 每日推荐台账：5 点跑出来的新批次即使还没触发影视库刷新，这里也会在 1 分钟内发现并插队。
async function prepareDaily() {
  if (dailyBusy || !CTX) return;
  dailyBusy = true;
  try {
    const s = state();
    if (!s.enabled) return;
    let daily = null;
    try { daily = JSON.parse(fs.readFileSync(PATHS.p('db', 'daily.json'), 'utf8')); } catch (e) { daily = null; }
    if (!daily || !Array.isArray(daily.auto)) return;
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const day = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
    const day3 = (() => { const x = new Date(now() - 3 * 24 * 3600 * 1000); return x.getFullYear() + '-' + p2(x.getMonth() + 1) + '-' + p2(x.getDate()); })();
    const list = [];
    for (const it of daily.auto) {
      if (!it || !it.id || !it.name || !isShowDir(it.dir)) continue;
      const batch = String(it.batch || '');
      const at = Number(it.at) || 0;
      const isToday = batch === day;
      const recent = isToday || (batch && batch >= day3) || (at && now() - at < 3 * 24 * 3600 * 1000);
      if (!recent) continue;
      list.push({
        id: it.id, name: it.name, dir: it.dir,
        priority: isToday ? 1000 : 700,
        at: at || now(),
      });
    }
    const added = enqueueShows(list);
    if (added) {
      log('每日推荐入队 ' + added + ' 部（优先处理，不等点开才识别）');
      schedule(500);
    }
  } catch (e) {
    console.log('[片头预热] 读取每日推荐失败：' + e.message);
  } finally {
    dailyBusy = false;
  }
}

function schedule(ms) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; pump().catch(() => {}); }, Math.max(300, Number(ms) || 1200));
  if (timer.unref) timer.unref();
}

async function episodesOf(show) {
  const s = state();
  const id = String(show.id || '');
  const dir = String(show.dir || '');
  const ck = s.epCache[id];
  if (ck && String(ck.dir || '') === dir && Array.isArray(ck.eps) && now() - Number(ck.at || 0) < TTL_EP) {
    return ck.eps;
  }
  const base = baseOf();
  const url = base + '/api/play/episodes?id=' + encodeURIComponent(id) + '&dir=' + encodeURIComponent(dir);
  const ctrl = new AbortController();
  const t = setTimeout(() => { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }, 35000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    const j = await r.json();
    if (!j || !j.ok) throw new Error(String((j && j.msg) || '读取剧集列表失败'));
    const eps = (j.episodes || [])
      .map((x) => ({ pc: String((x && x.pc) || ''), name: String((x && x.name) || '') }))
      .filter((x) => x.pc);
    s.epCache[id] = { at: now(), dir, eps };
    const keys = Object.keys(s.epCache);
    if (keys.length > 300) {
      keys.sort((a, b) => Number(s.epCache[a].at || 0) - Number(s.epCache[b].at || 0));
      for (const k of keys.slice(0, keys.length - 300)) delete s.epCache[k];
    }
    save();
    return eps;
  } finally {
    clearTimeout(t);
  }
}

async function runJob(show) {
  const s = state();
  const id = String(show.id || '');
  const dir = String(show.dir || '');
  const key = keyOf(id, dir);
  if (CTX.INTRO_JOBS[key]) { schedule(6000); return; }
  CTX.INTRO_JOBS[key] = { at: now(), prewarm: true };
  markShow(show, { state: 'running', msg: '正在识别片头/片尾…' });
  s.active = { id, name: show.name, dir, key, at: now() };
  save();
  try {
    let eps = [];
    try { eps = await episodesOf(show); } catch (e) {
      const msg = String((e && e.message) || e);
      if (/没有能在线转码的视频文件|纯\s*ISO/i.test(msg)) {
        markShow(show, { state: 'skip', nextAt: now() + 30 * 24 * 3600 * 1000, msg: '没有能在线播放的视频（如纯 ISO 镜像），跳过片头预热' });
        log('跳过不支持在线播放的条目：' + show.name + ' — ' + msg.slice(0, 100));
        return;
      }
      if (RATE_RE.test(msg)) pausedUntil = Math.max(pausedUntil, now() + RATE_PAUSE);
      markShow(show, { state: 'fail', nextAt: now() + TTL_FAIL, msg: '读取剧集列表失败：' + msg.slice(0, 100) });
      log('读取剧集列表失败，30 分钟后再试：' + show.name + ' — ' + msg.slice(0, 100));
      return;
    }
    if (!eps || eps.length < 2) {
      // 每日推荐 5 点开始转存/离线下载时，台账里已经有一条记录，但文件夹可能还没下完；
      // 最近入库的剧集多等几次（3/8 分钟），别一次“只有 1 集”就把它锁 24 小时。
      const st = s.shows[id] || {};
      const attempts = (Number(st.attempts) || 0) + 1;
      const recent = (Number(show.priority) || 0) >= 650 || (now() - Number(show.at || 0) < 3 * 24 * 3600 * 1000);
      if (recent && attempts <= 3) {
        const wait = (Number(show.priority) || 0) >= 900 ? 3 * 60 * 1000 : 8 * 60 * 1000;
        markShow(show, {
          state: 'wait', attempts, nextAt: now() + wait,
          msg: eps && eps.length ? ('剧集还没下载/整理完（当前 ' + eps.length + ' 集），稍后再识别') : '剧集目录暂时是空的，稍后再识别',
        });
        log('剧集暂未齐，' + Math.round(wait / 60000) + ' 分钟后再查：' + show.name + '（' + (eps ? eps.length : 0) + ' 集）');
      } else {
        markShow(show, { state: 'skip', attempts, nextAt: now() + TTL_NOHIT, msg: '不是多集剧集，跳过片头对比' });
      }
      return;
    }
    const pcs = eps.map((x) => x.pc).filter(Boolean);
    if (pcs.length < 2) {
      markShow(show, { state: 'skip', nextAt: now() + TTL_NOHIT, msg: '剧集里取不到两集视频' });
      return;
    }
    let r = null, err = null;
    try { r = await CTX.INTRO.analyze(baseOf(), pcs, { maxSamples: 3 }); } catch (e) { err = e; }
    const at = now();
    if (r) {
      CTX.INTRO_CACHE[key] = r.ok ? r : {
        ok: false, ver: CTX.INTRO.VERSION, at,
        eps: pcs.slice(0, 5), head: null, tail: null, byPc: {},
        msg: r.msg || '没有识别出片头/片尾',
      };
      CTX.saveIntroCache();
      if (r.ok && (r.head || r.tail)) {
        markShow(show, { state: 'ready', nextAt: at + TTL_OK, msg: '已识别' });
        const h = r.head ? ('片头 ' + r.head.from + '~' + r.head.to + 's') : '';
        const t = r.tail ? ('片尾 ' + r.tail.outLen + 's') : '';
        log('已识别：' + show.name + (h || t ? '（' + [h, t].filter(Boolean).join('，') + '）' : ''));
      } else if (r.ok) {
        // 真实无重复片头/片尾（比如每集开头直接正片）：记录下来，不反复刮 115
        markShow(show, { state: 'nohit', nextAt: at + TTL_NOHIT, msg: r.msg || '没有明显重复段' });
        log('无明显片头/片尾（24 小时内不重复扫）：' + show.name);
      } else {
        const msg = String(r.msg || '没有识别出片头/片尾');
        if (RATE_RE.test(msg)) pausedUntil = Math.max(pausedUntil, at + RATE_PAUSE);
        markShow(show, { state: 'fail', nextAt: at + TTL_FAIL, msg });
        log('识别失败，30 分钟后再试：' + show.name + ' — ' + msg.slice(0, 100));
      }
    } else {
      const msg = String((err && err.message) || err || '未知错误');
      if (/没有能在线转码的视频文件|纯\s*ISO/i.test(msg)) {
        markShow(show, { state: 'skip', nextAt: at + 30 * 24 * 3600 * 1000, msg: '没有能在线播放的视频（如纯 ISO 镜像），跳过片头预热' });
        log('跳过不支持在线播放的条目：' + show.name + ' — ' + msg.slice(0, 100));
      } else {
        if (RATE_RE.test(msg)) pausedUntil = Math.max(pausedUntil, at + RATE_PAUSE);
        markShow(show, { state: 'fail', nextAt: at + TTL_FAIL, msg });
        log('识别出错，30 分钟后再试：' + show.name + ' — ' + msg.slice(0, 100));
      }
    }
  } finally {
    try { delete CTX.INTRO_JOBS[key]; } catch (e) { /* 忽略 */ }
    const st = state();
    const idx = st.queue.findIndex((x) => String(x.id) === id && String(x.dir) === dir);
    if (idx >= 0) st.queue.splice(idx, 1);
    st.active = null;
    save();
  }
}

async function pump() {
  if (!CTX || busy) return;
  const s = state();
  if (!s.enabled) return;
  if (now() < pausedUntil) { schedule(pausedUntil - now() + 500); return; }
  // 已扫过/冷却中的条目直接弹出，别占着队头
  while (s.queue.length) {
    const top = s.queue[0];
    if (!top || !top.id || !top.dir) { s.queue.shift(); continue; }
    if (cacheCovers(top.id, top.dir) || cooling(top.id)) { s.queue.shift(); continue; }
    break;
  }
  if (!s.queue.length) { save(); return; }
  const job = s.queue[0];
  const key = keyOf(job.id, job.dir);
  if (CTX.INTRO_JOBS[key]) { schedule(6000); return; }
  busy = true;
  try { await runJob(job); } catch (e) { console.log('[片头预热] 任务异常：' + ((e && e.message) || e)); }
  busy = false;
  schedule(1200);
}

function kick() {
  if (!started || !CTX) return { ok: false, msg: '预热还没启动' };
  prepareDaily().catch(() => {});
  noteLibrary(CTX.getLibrary ? CTX.getLibrary() : [], []);
  schedule(500);
  return { ok: true, queued: state().queue.length };
}

function status() {
  const s = state();
  const states = { ready: 0, nohit: 0, fail: 0, skip: 0, running: 0 };
  for (const v of Object.values(s.shows || {})) {
    if (v && states[v.state] != null) states[v.state]++;
  }
  return {
    ok: true,
    enabled: s.enabled,
    started,
    busy,
    pausedUntil,
    queued: s.queue.length,
    top: (s.queue || []).slice(0, 8).map((x) => ({ id: x.id, name: x.name, dir: x.dir, priority: x.priority })),
    active: s.active,
    shows: states,
    last: s.last,
    log: (s.log || []).slice(-12),
  };
}

function init(ctx) {
  CTX = ctx || null;
  ST = null;
  try { state(); } catch (e) { /* 忽略 */ }
}

function start() {
  if (started || !CTX) return;
  started = true;
  const s = state();
  if (!s.enabled) return;
  try { noteLibrary(CTX.getLibrary ? CTX.getLibrary() : [], []); } catch (e) { console.log('[片头预热] 启动入队失败：' + e.message); }
  prepareDaily().catch(() => {});
  // 每 20 秒看一次队列；每 60 秒扫一次每日推荐台账（新批次出现后 1 分钟内插队）
  setInterval(() => { pump().catch(() => {}); }, 20 * 1000).unref();
  setInterval(() => { prepareDaily().catch(() => {}); }, 60 * 1000).unref();
  schedule(2000);
}

module.exports = {
  init,
  start,
  kick,
  status,
  noteLibrary,
  prepareDaily,
  _test: { isShowDir, cleanShow, keyOf },
};