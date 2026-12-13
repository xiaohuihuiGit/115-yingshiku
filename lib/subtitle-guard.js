'use strict';
/*
 * 全库字幕守护：不是等用户点进播放器再找，而是后台先把「缺字幕的剧集」排成队，
 * 一集一集交给语音识别，生成好直接传回 115 同目录；播放器打开时只负责取现成的。
 *
 * 边界：
 *  - 只接剧集/动画等「一集一个文件」的目录，电影仍走 subtitle-auto 的在线字幕队列；
 *  - 同一时间只跑一集，避免 ASR 服务被并发打限流；
 *  - 连续失败就暂停一段时间，不拿同一部片反复撞墙；
 *  - 用户打开某部剧时只调整队列优先级，不打断已经在跑的那一集。
 */
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');
const N = require('./n115');
const FINDER = require('./subtitle-finder');
const ASR = require('./subtitle-asr');
const ONLINE = require('./subtitle-online');

const FILE = PATHS.p('data', 'subtitle-guard.json');
const LOCK = path.join(PATHS.p('cache'), 'asr', 'guard.lock');
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
const JUNK_RE = /https?:|www\.|更多高清|更多高品质|请访问|无水印高清电影/i;
const MOVIE_DIRS = /^(电影|4K原盘电影)$/;
const NORUN = process.env.SUBTITLE_GUARD_NORUN === '1';
const DEFAULT = {
  enabled: true,
  at: 0,
  scanAt: 0,
  scanMsg: '',
  queue: [],
  active: null,
  done: {},
  failStreak: 0,
  pausedUntil: 0,
  last: '',
  log: [],
};

function validObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function load() {
  let s = null;
  try { s = JF.read(FILE, validObj); } catch (e) { s = null; }
  const out = clone(DEFAULT);
  if (s) {
    out.enabled = s.enabled !== false;
    out.at = Number(s.at) || 0;
    out.scanAt = Number(s.scanAt) || 0;
    out.scanMsg = typeof s.scanMsg === 'string' ? s.scanMsg : '';
    out.scanning = false; // 进程重启后旧任务已经没了，不能让「正在扫」永远挂着
    out.queue = Array.isArray(s.queue) ? s.queue.filter((x) => x && x.folderCid && x.name).slice(0, 800) : [];
    out.active = s.active && s.active.folderCid ? s.active : null;
    out.done = validObj(s.done) ? s.done : {};
    out.failStreak = Number(s.failStreak) || 0;
    out.pausedUntil = Number(s.pausedUntil) || 0;
    out.last = typeof s.last === 'string' ? s.last : '';
    out.log = Array.isArray(s.log) ? s.log.slice(-60) : [];
  }
  return out;
}
let ST = null;
function state() { if (!ST) ST = load(); return ST; }
function save() {
  const s = state();
  s.at = Date.now();
  try { JF.write(FILE, s, validObj); } catch (e) { console.log('[字幕守护] 保存失败：' + e.message); }
}
function log(msg) {
  const s = state();
  s.last = String(msg || '').slice(0, 200);
  s.log.push({ at: Date.now(), msg: s.last });
  if (s.log.length > 60) s.log = s.log.slice(-60);
  console.log('[字幕守护] ' + s.last);
}

// 连续失败不是「再等 20 分钟」就能好：115 的目录接口被 WAF 限流时，
// 每 20 分钟重试一次只会继续把冷却时间顶长，最后连正常点播都拿不到目录。
// 失败越多退得越久，给 115 留出恢复窗口；用户仍可在控制台手动恢复。
function pauseAfterFail(s) {
  const n = Number(s.failStreak) || 0;
  if (n < 2) return;
  const ms = n >= 8 ? 24 * 60 * 60 * 1000 : (n >= 4 ? 6 * 60 * 60 * 1000 : 20 * 60 * 1000);
  s.pausedUntil = Math.max(Number(s.pausedUntil) || 0, Date.now() + ms);
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!n || n === process.pid) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

// 同一时间只能有一个进程跑队列：服务端和独立 worker 都 require 本模块，
// 没有锁的时候两边会同时给同一集发 ASR，既烧额度又会互相覆盖 state。
function claim() {
  let old = null;
  try { old = JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch (e) { old = null; }
  if (old && Number(old.pid) !== process.pid && pidAlive(old.pid)) return false;
  try {
    fs.mkdirSync(path.dirname(LOCK), { recursive: true });
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: Date.now() }));
    return true;
  } catch (e) { return true; }
}

function epNum(name) {
  const n = String(name || '');
  let m = n.match(/S\d{1,2}E(\d{1,3})/i) || n.match(/(?:^|[^\d])E(?:P)?(\d{1,3})(?:[^\d]|$)/i);
  if (m) return Number(m[1]) || 9999;
  m = n.match(/第\s*(\d{1,3})\s*[集话期]/);
  if (m) return Number(m[1]) || 9999;
  return 9999;
}
function folderKey(x) { return String((x && (x.folderCid || x.cid || x.id)) || ''); }
function keyOf(x) { return String((x && (x.pc || x.name || '')) || ''); }

function titleOf(x) { return String((x && (x.title || x.name)) || '').replace(/\s+/g, ' ').trim(); }

function doneOk(k) { const d = state().done[k]; return !!(d && d.state === 'ok'); }
function inQueue(k) { return state().queue.some((x) => keyOf(x) === k); }

// 单集入队；同一条目只留一次，按「标题 + 集号」排序
function enqueue(list, opts) {
  const s = state();
  const o = opts || {};
  let added = 0;
  for (const x of list || []) {
    const folderCid = String(x.folderCid || x.cid || '');
    const name = String(x.name || '');
    const pc = String(x.pc || '');
    if (!folderCid || !name || !pc) continue;
    if (JUNK_RE.test(name)) continue;
    if (MOVIE_DIRS.test(String(x.dir || ''))) continue;   // 电影交给在线字幕队列
    if (!VIDEO_RE.test(name)) continue;
    const k = keyOf({ pc, name });
    if (!k || doneOk(k) || inQueue(k)) continue;
    const d = s.done[k];
    if (d && d.state === 'fail' && Date.now() - (d.at || 0) < 6 * 3600 * 1000) continue;
    s.queue.push({
      pc, name, folderCid,
      showCid: String(x.id || x.showCid || ''),
      title: titleOf(x),
      dir: String(x.dir || ''),
      ep: epNum(name),
      at: Date.now(),
      priority: Number(o.priority) || 0,
    });
    added++;
  }
  if (added) {
    // 用户正在看的剧插到最前；其余按集号从小到大，先补第 1 集
    s.queue.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0)
      || String(a.title).localeCompare(String(b.title), 'zh-CN')
      || (Number(a.ep) || 9999) - (Number(b.ep) || 9999));
    if (s.queue.length > 800) s.queue = s.queue.slice(0, 800);
    log('已排 ' + added + ' 集，待补 ' + s.queue.length + ' 集');
    save();
  }
  return added;
}

// 影视库同步完 / 启动时：把「缺字幕清单」里已经扫到的剧集全部排队
function enqueueFromMissing(items) {
  let m = [];
  try { m = FINDER.missing().items || []; } catch (e) { m = []; }
  if (!m.length && Array.isArray(items)) {
    // 清单还没扫过时，先用当前库里的顶层条目兜底：至少把新剧的第一集排上
    m = items.filter((x) => x && x.isDir && !MOVIE_DIRS.test(String(x.dir || '')))
      .map((x) => ({ id: x.id, title: x.name, dir: x.dir, name: '', pc: '', cid: '' }));
  }
  return enqueue(m);
}

// 扫描整库：FINDER 自己会限制每个目录的递归深度，这里只负责定期触发
async function scanLibrary(items, limit) {
  if (NORUN) return { ok: false, msg: '预览模式不扫库' };
  const s = state();
  if (s.scanning) return { ok: false, msg: '正在扫' };
  if (Number(s.pausedUntil) > Date.now()) return { ok: false, msg: '字幕队列暂停中，先让 115 恢复' };
  if (FINDER.status().running) return { ok: false, msg: '缺字幕扫描正在跑' };
  s.scanning = true; s.scanMsg = '正在扫库里的缺字幕…'; save();
  try {
    await FINDER.scan({ items: items || [], limit: Number(limit) || 60 });
    s.scanAt = Date.now();
    s.scanMsg = FINDER.status().msg || '扫完';
    enqueueFromMissing();
    log(s.scanMsg);
    return { ok: true, msg: s.scanMsg };
  } catch (e) {
    s.scanMsg = '扫描失败：' + e.message;
    log(s.scanMsg);
    return { ok: false, msg: s.scanMsg };
  } finally {
    s.scanning = false; save();
  }
}

function status(opts) {
  const s = state();
  const o = opts || {};
  const folderCid = String(o.folderCid || '');
  const title = String(o.title || '');
  const mine = s.queue.filter((x) => (folderCid && String(x.folderCid) === folderCid) || (title && x.title === title));
  const active = s.active;
  const scopeActive = !!(active && ((folderCid && String(active.folderCid) === folderCid) || (title && active.title === title)));
  return {
    ok: true,
    enabled: s.enabled,
    scanning: !!s.scanning,
    scanAt: s.scanAt,
    scanMsg: s.scanMsg,
    queued: s.queue.length,
    doneCount: Object.values(s.done).filter((x) => x && x.state === 'ok').length,
    active: active ? { title: active.title, name: active.name, folderCid: active.folderCid, at: active.at } : null,
    paused: s.pausedUntil > Date.now(),
    pausedUntil: s.pausedUntil,
    failStreak: s.failStreak,
    last: s.last,
    mine: {
      title, folderCid,
      queued: mine.length,
      active: scopeActive,
      current: scopeActive ? active.name : '',
    },    titles: (() => {
      const map = new Map();
      for (const x of s.queue) {
        const k = x.title + '|' + x.folderCid;
        if (!map.has(k)) map.set(k, { title: x.title, folderCid: x.folderCid, queued: 0 });
        map.get(k).queued++;
      }
      return Array.from(map.values()).slice(0, 30);
    })(),
  };
}

async function folderHasSub(folderCid, videoName) {
  const rows = await N.listAll(String(folderCid), { urgent: true, gap: 120 }).catch(() => []);
  const stem = FINDER.stemKey(videoName);
  if (!stem) return null;
  return (rows || []).find((x) => x && x.fid && SUB_RE.test(String(x.n || '')) && FINDER.stemKey(String(x.n || '')) === stem) || null;
}

const DIR_CACHE = new Map();
async function remoteDirOf(folderCid) {
  const k = String(folderCid || '');
  if (!k) throw new Error('缺少目录');
  if (DIR_CACHE.has(k)) return DIR_CACHE.get(k);
  const p = await ONLINE.resolveRemoteDir(k);
  if (DIR_CACHE.size > 100) DIR_CACHE.clear();
  DIR_CACHE.set(k, p);
  return p;
}

function startNext() {
  if (NORUN) return false;
  const s = state();
  if (!s.enabled || s.active || ASR.status().running) return false;
  if (s.pausedUntil > Date.now()) return false;
  if (!s.queue.length) return false;
  const it = s.queue.shift();
  if (!it) return false;
  // 先占住 active，避免目录解析那几秒里下一次 tick 又起一集
  s.active = { ...it, at: Date.now(), starting: true };
  save();
  (async () => {
    try {
      const dir = await remoteDirOf(it.folderCid);
      const r = ASR.start(it.folderCid, dir, 1, it.name, it.title);
      if (!r || r.ok === false) throw new Error((r && r.msg) || 'ASR 起不来');
      s.active = { ...it, dir, at: Date.now(), pid: r.pid || 0 };
      s.last = '正在补：' + it.title + ' ' + it.name;
      log(s.last);
      save();
    } catch (e) {
      s.active = null;
      s.failStreak++;
      s.done[keyOf(it)] = { state: 'fail', at: Date.now(), msg: String(e.message || e).slice(0, 180) };
      log('起任务失败：' + it.name + ' — ' + (e.message || e));
      if (s.failStreak >= 2) pauseAfterFail(s);
      save();
      setTimeout(() => tick(), 1200).unref();
    }
  })();
  return true;
}

async function checkActive() {
  const s = state();
  const a = s.active;
  if (!a) return;
  // 正在解析 115 路径 / 起子进程：给它 2 分钟，不要刚占位就判失败
  if (a.starting && Date.now() - (a.at || 0) < 2 * 60 * 1000) return;
  const st = ASR.status();
  if (st.running) {
    // 同一集在跑，保持状态；ASR 的 current 用于面板显示
    if (st.current && st.current !== a.name) a.current = st.current;
    return;
  }
  const hit = await folderHasSub(a.folderCid, a.name).catch(() => null);
  if (hit) {
    s.done[keyOf(a)] = { state: 'ok', at: Date.now(), msg: '已生成：' + hit.n };
    s.failStreak = 0;
    s.active = null;
    log('补好：' + a.title + ' ' + a.name);
  } else {
    const err = String(st.last || '识别结束但没有字幕文件').slice(0, 200);
    s.done[keyOf(a)] = { state: 'fail', at: Date.now(), msg: err };
    s.failStreak++;
    s.active = null;
    log('失败：' + a.name + ' — ' + err);
    if (s.failStreak >= 2 || /未返回 task_id|申请上传地址|限流|quota|额度/i.test(err)) {
      pauseAfterFail(s);
      log('连续失败，暂停 ' + Math.round((s.pausedUntil - Date.now()) / 60000) + ' 分钟再试');
    }
  }
  save();
}

let busy = false;
async function tick() {
  if (NORUN) return;
  if (busy) return;
  busy = true;
  try {
    const s = state();
    if (!s.enabled) return;
    if (s.active) await checkActive();
    if (!s.active && s.queue.length) startNext();
  } catch (e) {
    console.log('[字幕守护] tick 失败：' + e.message);
  } finally {
    busy = false;
  }
}

async function priority(opts) {
  const o = opts || {};
  const s = state();
  let folderCid = String(o.folderCid || '');
  let name = String(o.name || '');
  let title = String(o.title || '');
  if (!folderCid && o.pc) {
    const v = await N.videoInfo(String(o.pc)).catch(() => null);
    if (v) {
      folderCid = String(v.parent_id || '');
      name = name || String(v.file_name || '');
    }
  }
  if (!folderCid) return { ok: false, msg: '拿不到这一集的目录' };
  // 已经排着的整部剧提到最前
  let hit = 0;
  for (const x of s.queue) {
    if (String(x.folderCid) === folderCid || (title && x.title === title)) {
      x.priority = 100;
      hit++;
    }
  }
  if (!hit && name) {
    const added = enqueue([{ pc: o.pc, name, folderCid, title: title || name, dir: o.dir || '' }], { priority: 100 });
    hit = added;
  }
  if (hit) {
    s.queue.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0)
      || String(a.title).localeCompare(String(b.title), 'zh-CN')
      || (Number(a.ep) || 9999) - (Number(b.ep) || 9999));
    save();
    log('优先处理：' + (title || name) + '（' + hit + ' 集）');
  }
  tick();
  return { ok: true, ...status({ folderCid, title }) };
}

function setEnabled(on) {
  const s = state();
  s.enabled = !!on;
  save();
  if (s.enabled) tick();
  return status();
}

// 体检里的「恢复队列」：只清暂停标记和连续失败计数，不重启服务，也不跳过已完成的集。
function resume() {
  const s = state();
  s.pausedUntil = 0;
  s.failStreak = 0;
  s.last = '已手动恢复字幕队列';
  log(s.last);
  save();
  tick();
  return status();
}

function boot(items) {
  if (NORUN) return;
  try {
    const s = state();
    if (!s.enabled) return;
    if (Number(s.failStreak) >= 4) {
      s.pausedUntil = Math.max(Number(s.pausedUntil) || 0, Date.now() + 6 * 60 * 60 * 1000);
      s.last = '连续失败 ' + s.failStreak + ' 次，先停 6 小时，别再把 115 目录接口打限流';
      save();
    }
    enqueueFromMissing(items);
    // 上次留下的 active 如果进程已经没了，先让 checkActive 收尾
    tick();
    if (Date.now() - (s.scanAt || 0) > 6 * 3600 * 1000 && !s.scanning) {
      setTimeout(() => scanLibrary(items, 60).catch(() => {}), 8000).unref();
    }
  } catch (e) { /* 启动失败不影响主服务 */ }
}

// 影视库每次同步完调用：不要每次都重扫整库，隔一小时以上才补一轮，避免和播放抢 115
function noteLibrary(items) {
  if (NORUN) return 0;
  const s = state();
  if (!s.enabled) return 0;
  const n = enqueueFromMissing(items);
  if (!s.scanning && Date.now() - (s.scanAt || 0) > 60 * 60 * 1000) {
    setTimeout(() => scanLibrary(items, 60).catch(() => {}), 3000).unref();
  }
  return n;
}

module.exports = { status, priority, scanLibrary, enqueue, enqueueFromMissing, noteLibrary, setEnabled, resume, tick, load, save, boot, claim };

// 开机后先等主服务/影视库同步稳定，再开始排队；不阻塞启动
if (process.env.SUBTITLE_GUARD_NORUN !== '1') {
  setTimeout(() => {
    try {
      if (!claim()) return;
      const LIVE_FILE = PATHS.p('cache', 'library-live.json');
      let items = [];
      try { const d = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); items = d.items || []; } catch (e) {}
      boot(items);
      setInterval(() => tick(), 30000).unref();
      setInterval(() => {
        try {
          const s = state();
          if (Date.now() - (s.scanAt || 0) > 6 * 3600 * 1000) {
            let its = [];
            try { const d = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); its = d.items || []; } catch (e) {}
            scanLibrary(its, 60).catch(() => {});
          }
        } catch (e) {}
      }, 30 * 60 * 1000).unref();
    } catch (e) { /* 起不来就算了 */ }
  }, 70000).unref();
}
