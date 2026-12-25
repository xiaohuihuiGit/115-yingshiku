'use strict';
/*
 * 全库字幕守护（7 点就绪版）
 *
 * 目标：每日推荐新入库的片 + 库里存量的片，在用户看片之前就把字幕准备好，7 点后打开任何一集/一部都有字幕。
 *
 * 处理顺序（每一条缺字幕的视频）：
 *   1) 目录里/本机缓存已有同名 .srt/.ass → 直接算完成
 *   2) 原片带内封文本字幕（MKV/MP4）→ 用 ffmpeg 从 115 原片提取成 .srt，写本机缓存 + 传回 115
 *   3) 原片没有文字轨（或只有 PGS 图形字幕）→ 交给语音识别（AI 识别）兜底
 *
 * 调度：
 *   - 夜间 22:30–06:50 并发提取内封字幕（默认 4 路），白天 2 路；用户正在看的片自动插队；
 *   - 语音识别同一时间只跑一集（服务端会限流），失败只短退避，不再一停 24 小时；
 *   - 只要有视频缺字幕，守护自己会从每日推荐台账 / 缺字幕清单里补排，不依赖用户点开才排队。
 */
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');
const N = require('./n115');
const FINDER = require('./subtitle-finder');
const ASR = require('./subtitle-asr');
const ONLINE = require('./subtitle-online');
const EMBED = require('./subtitle-embed');

const FILE = PATHS.p('data', 'subtitle-guard.json');
const LOCK = path.join(PATHS.p('cache'), 'asr', 'guard.lock');
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
const JUNK_RE = /https?:|www\.|更多高清|更多高品质|请访问|无水印高清电影/i;
const NORUN = process.env.SUBTITLE_GUARD_NORUN === '1';
const DEFAULT = {
  enabled: true,
  at: 0,
  scanAt: 0,
  scanMsg: '',
  scanCursor: 0,
  queue: [],
  embed: [],
  asrQueue: [],
  active: null,
  asrActive: [],
  done: {},
  failStreak: 0,
  embedFailStreak: 0,
  pausedUntil: 0,
  embedPausedUntil: 0,
  last: '',
  log: [],
  dailyPreparedDay: '',
  dailyChecked: {},
};
// 115 同时开太多路原片连接会返回 403/断流：2 路内封 + 1 路识别已经能把家宽跑满，也更稳。
const NIGHT_WORKERS = Math.max(1, Math.min(6, Number(process.env.SUBTITLE_EMBED_WORKERS) || 2));
const DAY_WORKERS = Math.max(1, Math.min(3, Number(process.env.SUBTITLE_EMBED_DAY_WORKERS) || 2));
const RATE_RE = /115\s*限流|115\s*排队|排队中|约\s*30\s*秒|稍后再试|rate.?limit|too many/i;
// 115 账号异常/登录失效：继续一集一集重试只会持续打 115 接口、刷爆日志，还可能加重风控，必须整队暂停。
const AUTH_RE = /账号异常|请登录手机App|验证激活|登录失效|未登录|请重新登录|not\s*login/i;
const AUTH_PAUSE_MS = 10 * 60 * 1000;
const ASR_FAIL_LIMIT = 3;
const ASR_PAUSE_MS = 30 * 60 * 1000;
const EMBED_FAIL_LIMIT = 3;
const EMBED_PAUSE_MS = 15 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    out.scanCursor = Number(s.scanCursor) || 0;
    out.scanning = false;
    out.queue = Array.isArray(s.queue) ? s.queue.filter((x) => x && x.folderCid && x.name && x.pc).slice(0, 2000) : [];
    // 上次进程被 kill 时还在提取的条目，重新放回队列（内封提取从头来，避免直接漏掉）
    out.embed = [];
    const oldEmbed = Array.isArray(s.embed) ? s.embed.filter((x) => x && x.folderCid && x.name && x.pc) : [];
    for (const x of oldEmbed) if (!out.queue.some((q) => keyOf(q) === keyOf(x))) out.queue.push(x);
    out.asrQueue = Array.isArray(s.asrQueue) ? s.asrQueue.filter((x) => x && x.folderCid && x.name).slice(0, 1000) : [];
    out.asrActive = Array.isArray(s.asrActive) ? s.asrActive.filter((x) => x && x.folderCid && x.name) : [];
    if (s.active && s.active.folderCid && s.active.name && !out.asrActive.some((x) => keyOf(x) === keyOf(s.active))) {
      out.asrActive.push(s.active);
    }
    out.active = null;
    out.done = validObj(s.done) ? s.done : {};
    out.failStreak = Number(s.failStreak) || 0;
    out.embedFailStreak = Number(s.embedFailStreak) || 0;
    out.pausedUntil = Number(s.pausedUntil) || 0;
    out.embedPausedUntil = Number(s.embedPausedUntil) || 0;
    out.last = typeof s.last === 'string' ? s.last : '';
    out.log = Array.isArray(s.log) ? s.log.slice(-80) : [];
    out.dailyPreparedDay = typeof s.dailyPreparedDay === 'string' ? s.dailyPreparedDay : '';
    out.dailyChecked = validObj(s.dailyChecked) ? s.dailyChecked : {};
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
  if (s.log.length > 80) s.log = s.log.slice(-80);
  console.log('[字幕守护] ' + s.last);
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!n || n === process.pid) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}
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
function keyOf(x) { return String((x && (x.pc || x.name || '')) || ''); }
function titleOf(x) { return String((x && (x.title || x.name)) || '').replace(/\s+/g, ' ').trim(); }
function doneOk(k) { const d = state().done[k]; return !!(d && d.state === 'ok'); }
function inEmbed(k) { return state().embed.some((x) => keyOf(x) === k); }
function inAsr(k) {
  const s = state();
  return s.asrQueue.some((x) => keyOf(x) === k) || (s.asrActive || []).some((x) => keyOf(x) === k);
}
function inQueue(k) {
  const s = state();
  return s.queue.some((x) => keyOf(x) === k) || inEmbed(k) || inAsr(k);
}
function sortQueue(arr) {
  arr.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0)
    || String(a.title).localeCompare(String(b.title), 'zh-CN')
    || (Number(a.ep) || 9999) - (Number(b.ep) || 9999));
}

function cleanItem(x, priority) {
  const folderCid = String(x.folderCid || x.cid || '');
  const name = String(x.name || '');
  const pc = String(x.pc || '');
  if (!folderCid || !name || !pc) return null;
  if (JUNK_RE.test(name)) return null;
  if (!VIDEO_RE.test(name)) return null;
  return {
    pc, name, folderCid,
    showCid: String(x.id || x.showCid || ''),
    title: titleOf(x),
    dir: String(x.dir || ''),
    ep: epNum(name),
    at: Date.now(),
    priority: Number(priority == null ? x.priority : priority) || 0,
  };
}

// 单集入队；同一条目只留一次，按「优先级 + 标题 + 集号」排序
function enqueue(list, opts) {
  const s = state();
  const o = opts || {};
  let added = 0;
  let bumped = 0;
  for (const raw of list || []) {
    const x = cleanItem(raw, o.priority);
    if (!x) continue;
    const k = keyOf(x);
    if (!k || doneOk(k)) continue;
    const hitQ = s.queue.find((q) => keyOf(q) === k);
    if (hitQ) { if (x.priority > (Number(hitQ.priority) || 0)) { hitQ.priority = x.priority; bumped++; } continue; }
    const hitA = (s.asrQueue || []).find((q) => keyOf(q) === k);
    if (hitA) { if (x.priority > (Number(hitA.priority) || 0)) { hitA.priority = x.priority; bumped++; } continue; }
    if (inEmbed(k)) continue;
    const d = s.done[k];
    if (d && d.state === 'fail' && Date.now() - (d.at || 0) < 5 * 60 * 1000) continue;
    s.queue.push(x);
    added++;
  }
  if (added || bumped) {
    sortQueue(s.queue);
    sortQueue(s.asrQueue || []);
    if (added) log('已排 ' + added + ' 集，待补 ' + s.queue.length + ' 集' + (s.asrQueue.length ? '，待识别 ' + s.asrQueue.length + ' 集' : ''));
    if (!added && bumped) log('已把 ' + bumped + ' 集提到优先队列');
    save();
  }
  return added;
}

function enqueueFromMissing(items) {
  let m = [];
  try { m = FINDER.missing().items || []; } catch (e) { m = []; }
  if (!m.length && Array.isArray(items)) {
    m = items.filter((x) => x && x.isDir && !JUNK_RE.test(String(x.name || '')))
      .map((x) => ({ id: x.id, title: x.name, dir: x.dir, name: '', pc: '', cid: '' }));
  }
  return enqueue(m);
}

/* 每日推荐台账：把今天新入库的整季/电影都排进来（优先于老库存量），按集号从小到大先补第 1 集 */
async function prepareDaily(force) {
  if (NORUN) return { ok: false, msg: '预览模式' };
  const s = state();
  if (!s.enabled) return { ok: false, msg: '字幕守护未开启' };
  let daily = null;
  try { daily = JSON.parse(fs.readFileSync(PATHS.p('db', 'daily.json'), 'utf8')); } catch (e) { daily = null; }
  if (!daily || !Array.isArray(daily.auto)) return { ok: true, added: 0, msg: '没有每日推荐台账' };
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const day = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  const rows = daily.auto.filter((x) => x && x.id && (x.batch === day || !x.batch));
  if (!rows.length) return { ok: true, added: 0, msg: '今天没有自动入库条目' };
  if (!validObj(s.dailyChecked)) s.dailyChecked = {};
  let added = 0;
  let failed = 0;
  const folderSet = new Set();
  for (const it of rows) {
    const id = String(it.id || '');
    const name = String(it.name || '');
    if (!id || !name || JUNK_RE.test(name)) continue;
    const ck = s.dailyChecked[id];
    // 每 10 分钟重查一次今日推荐目录：中间失败/被限流漏掉的集要靠这轮重新捞回队列，
    // 不能因为某次排队后 missing=0 就一整天不再看。
    if (!force && ck && Date.now() - Number(ck.at || 0) < 10 * 60 * 1000) continue;
    // id 就是这批新入库的目录（剧集是整季目录，电影是单部目录）；查一层视频/字幕
    let list = null;
    let listErr = null;
    try { list = await N.listAll(id, { gap: 200 }); } catch (e) { listErr = e; }
    if (!list || !list.length) {
      if (listErr) {
        const lm = String((listErr && listErr.message) || listErr);
        if (RATE_RE.test(lm)) {
          // 目录列表接口被风控：换 /files/search 限定 cid 兜底（同一个目录能读到全部文件）
          const kw = String(name).replace(/\([^)]*\)|（[^）]*）/g, ' ')
            .replace(/第[一二三四五六七八九十0-9]+季|\bS\d{1,2}\b|\b(4K|1080P|2160P|HDR)\b|20\d{2}/gi, ' ')
            .replace(/\s+/g, ' ').trim().split(' ')[0] || '';
          if (kw) {
            try {
              const sr = await N.listBySearch(id, kw, { retry: 0, timeout: 15000 });
              const mine = (sr || []).filter((x) => String(x.cid || '') === String(id));
              if (mine.length) {
                list = mine;
                listErr = null;
                log('目录列表被限流，已用搜索通道读到：' + name + '（' + mine.length + ' 项）');
              }
            } catch (e2) { /* 兜底也失败就按限流处理 */ }
          }
        }
        if (listErr) {
          failed++;
          log('今日推荐读取失败（稍后重试）：' + name + ' — ' + lm.slice(0, 80));
          if (RATE_RE.test(lm)) {
            // 115 正在限流：别把后面 9 部也挨个撞一遍，整体等 3 分钟再来
            s.pausedUntil = Math.max(Number(s.pausedUntil) || 0, Date.now() + 3 * 60 * 1000);
            s.embedPausedUntil = Math.max(Number(s.embedPausedUntil) || 0, Date.now() + 3 * 60 * 1000);
            setTimeout(() => { prepareDaily(false).catch(() => {}); }, 3 * 60 * 1000).unref();
            break;
          }
          await sleep(900);
          continue;
        }
      } else continue;
    }
    const vids = list.filter((x) => x && x.fid && VIDEO_RE.test(String(x.n || '')));
    if (!vids.length) { s.dailyChecked[id] = { at: Date.now(), missing: 0, note: 'no_direct_video' }; continue; } // 合集/原盘等多层目录交给缺字幕清单
    const subs = list.filter((x) => x && x.fid && SUB_RE.test(String(x.n || '')));
    const subStems = new Set(subs.map((x) => FINDER.stemKey(String(x.n || ''))));
    const todo = [];
    for (const v of vids) {
      const vn = String(v.n || '');
      const stem = FINDER.stemKey(vn);
      if (stem && (subStems.has(stem) || EMBED.findCached(vn))) continue;
      todo.push({
        pc: String(v.pc || ''), name: vn, folderCid: id, title: name,
        dir: String(it.dir || ''), priority: 500 + (epNum(vn) <= 1 ? 50 : 0),
        ep: epNum(vn),
      });
    }
    s.dailyChecked[id] = { at: Date.now(), missing: todo.length };
    if (!todo.length) { await sleep(350); continue; }
    folderSet.add(id);
    // 同一部剧按集顺序排；enqueue 会自己排序
    const n = enqueue(todo, {});
    added += n;
    await sleep(350);
  }
  s.dailyPreparedDay = day;
  save();
  if (added) log('今日推荐已排 ' + added + ' 集，优先补字幕');
  if (failed) setTimeout(() => { prepareDaily(false).catch(() => {}); }, 60 * 1000).unref();
  return { ok: true, added, folders: folderSet.size, failed };
}

async function scanLibrary(items, limit) {
  if (NORUN) return { ok: false, msg: '预览模式不扫库' };
  const s = state();
  if (s.scanning) return { ok: false, msg: '正在扫' };
  if (FINDER.status().running) return { ok: false, msg: '缺字幕扫描正在跑' };
  s.scanning = true; s.scanMsg = '正在扫库里的缺字幕…'; save();
  try {
    const dirs = (items || []).filter((x) => x && x.name && x.isDir);
    if (!dirs.length) { s.scanMsg = '影视库目录为空，先刷新影视库'; s.scanAt = Date.now() - 5 * 3600 * 1000; log(s.scanMsg); return { ok: false, msg: s.scanMsg }; }
    const cur = Math.max(0, Number(s.scanCursor) || 0) % dirs.length;
    // 每次从上次扫到的位置接着往后扫：一次只扫 20 个文件夹，并放慢节奏，避免把 115 接口打到限流。
    const rotated = dirs.slice(cur).concat(dirs.slice(0, cur));
    const lim = Math.max(1, Math.min(20, Number(limit) || 20));
    await FINDER.scan({ items: rotated, limit: lim, delayMs: 700 });
    const fm = FINDER.status();
    const scanned = Number(fm.scanned) || 0;
    if (dirs.length && scanned) s.scanCursor = (cur + scanned) % dirs.length;
    s.scanAt = Date.now();
    s.scanMsg = fm.msg || '扫完';
    enqueueFromMissing();
    log(s.scanMsg + '（已排到第 ' + scanned + ' 个文件夹起）');
    return { ok: true, msg: s.scanMsg, scanned };
  } catch (e) {
    s.scanMsg = '扫描失败：' + e.message;
    log(s.scanMsg);
    return { ok: false, msg: s.scanMsg };
  } finally {
    s.scanning = false; save();
    pump();
  }
}

function status(opts) {
  const s = state();
  const o = opts || {};
  const folderCid = String(o.folderCid || '');
  const title = String(o.title || '');
  const sameScope = (x) => !!(x && ((folderCid && String(x.folderCid) === folderCid) || (title && x.title === title)));
  const allPending = [...s.queue, ...(s.embed || []), ...(s.asrQueue || [])];
  const mineList = allPending.filter(sameScope);
  const scopedActiveItem = [
    ...(s.embed || []).map((x) => ({ ...x, mode: 'embed' })),
    ...(s.asrActive || []).map((x) => ({ ...x, mode: 'asr' })),
  ].find(sameScope);
  const embedActive = s.embed || [];
  const asrActive = s.asrActive || [];
  const active = asrActive[0] || (embedActive[0] ? { title: embedActive[0].title, name: embedActive[0].name, folderCid: embedActive[0].folderCid, at: embedActive[0].at, mode: 'embed' } : null);
  const scopeActive = !!scopedActiveItem;
  const titles = (() => {
    const map = new Map();
    for (const x of s.queue) {
      const k = x.title + '|' + x.folderCid;
      if (!map.has(k)) map.set(k, { title: x.title, folderCid: x.folderCid, queued: 0 });
      map.get(k).queued++;
    }
    return Array.from(map.values()).slice(0, 30);
  })();
  return {
    ok: true,
    enabled: s.enabled,
    scanning: !!s.scanning,
    scanAt: s.scanAt,
    scanMsg: s.scanMsg,
    queued: s.queue.length + (s.asrQueue || []).length + embedActive.length,
    pendingEmbed: s.queue.length + embedActive.length,
    pendingAsr: (s.asrQueue || []).length + (s.asrActive || []).length,
    activeAsr: (s.asrActive || []).map((x) => ({ title: x.title, name: x.name })),
    doneCount: Object.values(s.done).filter((x) => x && x.state === 'ok').length,
    active: active ? { title: active.title, name: active.name, folderCid: active.folderCid, at: active.at, mode: active.mode || 'asr' } : null,
    embedActive: embedActive.map((x) => ({ title: x.title, name: x.name })),
    workers: desiredWorkers(),
    paused: Math.max(Number(s.pausedUntil) || 0, Number(s.embedPausedUntil) || 0) > Date.now(),
    pausedUntil: Math.max(Number(s.pausedUntil) || 0, Number(s.embedPausedUntil) || 0),
    failStreak: s.failStreak,
    last: s.last,
    mine: { title, folderCid, queued: mineList.length, active: scopeActive, current: scopedActiveItem ? scopedActiveItem.name : (mineList[0] ? mineList[0].name : '') },
    titles,
    dailyPreparedDay: s.dailyPreparedDay || '',
  };
}

async function folderHasSub(folderCid, videoName) {
  if (EMBED.findCached(videoName)) return { n: (EMBED.findCached(videoName) || {}).name || '本机缓存', local: true };
  const rows = await N.listAll(String(folderCid), { gap: 180 }).catch(() => []);
  const stem = FINDER.stemKey(videoName);
  if (!stem) return null;
  return (rows || []).find((x) => x && x.fid && SUB_RE.test(String(x.n || '')) && FINDER.stemKey(String(x.n || '')) === stem) || null;
}

const DIR_CACHE = new Map();
async function remoteDirOf(folderCid) {
  const k = String(folderCid || '');
  if (!k) throw new Error('缺少目录');
  if (DIR_CACHE.has(k)) return DIR_CACHE.get(k);
  const p = await ONLINE.resolveRemoteDir(k, { background: true });
  if (DIR_CACHE.size > 160) DIR_CACHE.clear();
  DIR_CACHE.set(k, p);
  return p;
}

function desiredWorkers() {
  const n = Number(process.env.SUBTITLE_EMBED_WORKERS) || 0;
  if (n > 0) return Math.max(1, Math.min(6, n));
  const t = new Date();
  const h = t.getHours();
  // 22:00 到次日 7:00 全速补字幕：用户 7 点后点开任何片都必须已有字幕，夜间不能只跑 2 路慢慢磨。
  if (h >= 22 || h < 7) return NIGHT_WORKERS;
  return DAY_WORKERS;
}

function inDailyWindow() {
  const t = new Date();
  const h = t.getHours(), m = t.getMinutes();
  return (h === 4 && m >= 40) || h === 5 || h === 6;
}

function pendingDailyCount(s) {
  let n = 0;
  for (const x of [...(s.queue || []), ...(s.embed || []), ...(s.asrQueue || []), ...(s.asrActive || [])]) {
    if (x && Number(x.priority) >= 500) n++;
  }
  return n;
}

function addAsr(it, delayMs) {
  const s = state();
  const k = keyOf(it);
  if (!k || doneOk(k)) return;
  const hit = s.asrQueue.find((x) => keyOf(x) === k);
  if (hit) { if (delayMs) hit.after = Math.max(Number(hit.after) || 0, Date.now() + delayMs); return; }
  if ((s.asrActive || []).some((x) => keyOf(x) === k)) return;
  const item = { ...it, after: delayMs ? Date.now() + delayMs : 0 };
  s.asrQueue.push(item);
  sortQueue(s.asrQueue);
}

function pauseForAuth(s, msg) {
  const was = Number(s.pausedUntil) > Date.now();
  const until = Date.now() + AUTH_PAUSE_MS;
  s.pausedUntil = Math.max(Number(s.pausedUntil) || 0, until);
  s.embedPausedUntil = Math.max(Number(s.embedPausedUntil) || 0, until);
  if (!was) log('115 账号异常，字幕守护暂停 ' + Math.round(AUTH_PAUSE_MS / 60000) + ' 分钟等待恢复：' + String(msg || '').slice(0, 80));
}

async function runEmbed(it) {
  const s = state();
  const k = keyOf(it);
  const holdRate = (msg) => {
    delete s.done[k];
    const wait = 45000;
    s.embedPausedUntil = Math.max(Number(s.embedPausedUntil) || 0, Date.now() + wait);
    if (!s.queue.some((q) => keyOf(q) === k)) s.queue.push(it);
    sortQueue(s.queue);
    log('115 限流，等 45 秒再继续：' + it.name + ' — ' + String(msg || '').slice(0, 60));
  };
  const holdAuth = (msg) => {
    delete s.done[k];
    if (!s.queue.some((q) => keyOf(q) === k)) s.queue.push(it);
    sortQueue(s.queue);
    pauseForAuth(s, msg);
  };
  const holdEmbedFail = (msg) => {
    s.embedFailStreak = (Number(s.embedFailStreak) || 0) + 1;
    if (s.embedFailStreak >= EMBED_FAIL_LIMIT) {
      s.embedFailStreak = 0;
      s.embedPausedUntil = Math.max(Number(s.embedPausedUntil) || 0, Date.now() + EMBED_PAUSE_MS);
      delete s.done[k];
      if (!s.queue.some((q) => keyOf(q) === k)) s.queue.push(it);
      sortQueue(s.queue);
      log('内封提取连续失败，暂停 ' + Math.round(EMBED_PAUSE_MS / 60000) + ' 分钟再试：' + String(msg || '').slice(0, 80));
    }
  };
  try {
    const hit = await folderHasSub(it.folderCid, it.name).catch(() => null);
    if (hit) {
      s.done[k] = { state: 'ok', at: Date.now(), msg: '已有字幕：' + (hit.n || '') };
      log('跳过：已有字幕 ' + it.name);
      return;
    }
    const dir = await remoteDirOf(it.folderCid).catch(() => '');
    const r = await EMBED.extract({
      pc: it.pc, name: it.name, folderCid: it.folderCid, title: it.title,
      remoteDir: dir || undefined, timeoutMs: 12 * 60 * 1000,
    });
    if (r && r.ok) {
      s.done[k] = { state: 'ok', at: Date.now(), msg: '内封提取：' + (r.name || '') };
      s.failStreak = 0;
      s.embedFailStreak = 0;
      log('内封提取完成：' + it.title + ' ' + it.name + '（' + (r.cues || 0) + ' 句）');
      return;
    }
    const msg = String((r && r.msg) || '');
    if (r && AUTH_RE.test(msg)) { holdAuth(msg); return; }
    if (r && RATE_RE.test(msg)) { holdRate(msg); return; }
    if (r && /no_embedded|bad_args/.test(String(r.code || ''))) {
      // 原片没有文字轨：转语音识别兜底，不算失败
      s.embedFailStreak = 0;
      addAsr(it, 0);
      s.done[k] = { state: 'wait_asr', at: Date.now(), msg: (r.msg || '没有内封文本字幕') + '，已转语音识别' };
      log('无内封字幕，转识别：' + it.name + ' — ' + (r.msg || ''));
      return;
    }
    // 超时/网络/上传失败：连续失败达到阈值就整队暂停，避免把 700 多集逐个撞一遍
    s.done[k] = { state: 'fail', at: Date.now(), msg: (r && r.msg) || '内封提取失败' };
    log('提取失败：' + it.name + ' — ' + ((r && r.msg) || '未知错误'));
    holdEmbedFail(msg);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (AUTH_RE.test(msg)) { holdAuth(msg); }
    else if (RATE_RE.test(msg)) { holdRate(msg); }
    else {
      s.done[k] = { state: 'fail', at: Date.now(), msg: msg.slice(0, 180) };
      log('提取异常：' + it.name + ' — ' + msg);
      holdEmbedFail(msg);
    }
  } finally {
    s.embed = (s.embed || []).filter((x) => keyOf(x) !== k);
    save();
    setTimeout(() => { pump(); }, 200).unref();
  }
}

async function startAsr(it, slot) {
  const s = state();
  if (!Array.isArray(s.asrActive)) s.asrActive = [];
  // 不再在这里先列 115 目录（容易被限流拖慢/打断）：asr-batch 自己用 pickcode 直接取原片。
  const r = ASR.start(it.folderCid, it.folderCid, 1, it.name, it.title, it.pc, it.name, slot || 1);
  if (!r || r.ok === false) throw new Error((r && r.msg) || 'ASR 起不来');
  s.asrActive.push({ ...it, mode: 'asr', slot: Number(slot) || 1, at: Date.now(), pid: r.pid || 0 });
  s.last = '正在识别：' + it.title + ' ' + it.name;
  log(s.last);
  save();
}

async function checkActive() {
  const s = state();
  if (!Array.isArray(s.asrActive)) s.asrActive = [];
  const active = s.asrActive.slice();
  if (!active.length) return;
  for (const a of active) {
    // 进程还活着就继续等；进程自己退出后再核实有没有写出字幕
    if (a.pid && pidAlive(a.pid)) continue;
    const st = ASR.status();
    const lastMsg = String((st && st.last) || '');
    s.asrActive = (s.asrActive || []).filter((x) => keyOf(x) !== keyOf(a));
    const retry = { ...a };
    delete retry.starting; delete retry.dir; delete retry.pid; delete retry.at; delete retry.current; delete retry.slot;
    const localHit = EMBED.findCached(a.name);
    if (localHit) {
      s.done[keyOf(a)] = { state: 'ok', at: Date.now(), msg: '已生成：' + (localHit.name || '本机缓存') };
      s.failStreak = 0;
      log('识别补好：' + a.title + ' ' + a.name);
      continue;
    }
    // 本机没有新字幕，再看识别日志：115 账号异常时连 folderHasSub 都不要去打，直接整队暂停，等账号恢复
    if (AUTH_RE.test(lastMsg)) {
      s.done[keyOf(a)] = { state: 'wait_auth', at: Date.now(), msg: '115 账号异常，稍后自动重试' };
      addAsr(retry, AUTH_PAUSE_MS);
      pauseForAuth(s, lastMsg);
      continue;
    }
    const hit = await folderHasSub(a.folderCid, a.name).catch(() => null);
    if (hit) {
      s.done[keyOf(a)] = { state: 'ok', at: Date.now(), msg: '已生成：' + (hit.n || '') };
      s.failStreak = 0;
      log('识别补好：' + a.title + ' ' + a.name);
      continue;
    }
    const err = '语音识别进程退出但没有生成字幕文件';
    s.done[keyOf(a)] = { state: 'fail', at: Date.now(), msg: err };
    s.failStreak++;
    log('识别失败：' + a.name + ' — ' + err);
    if (s.failStreak >= ASR_FAIL_LIMIT) {
      // 连续失败到阈值就整队暂停，不再把剩余几百集逐个起进程撞一遍
      const until = Date.now() + ASR_PAUSE_MS;
      const was = Number(s.pausedUntil) > Date.now();
      s.pausedUntil = Math.max(Number(s.pausedUntil) || 0, until);
      addAsr(retry, ASR_PAUSE_MS);
      if (!was) log('语音识别连续失败 ' + s.failStreak + ' 次，暂停 ' + Math.round(ASR_PAUSE_MS / 60000) + ' 分钟再试');
    } else {
      addAsr(retry, Math.min(5 * 60 * 1000, 30000 * s.failStreak));
    }
  }
  save();
}

let pumping = false;
function asrSlotsWanted() {
  const env = Number(process.env.SUBTITLE_ASR_WORKERS);
  const n = env > 0 ? env : desiredWorkers();
  return Math.max(1, Math.min(3, n));
}
async function pump() {
  if (NORUN || pumping) return;
  pumping = true;
  try {
    const s = state();
    if (!s.enabled) return;
    if (!Array.isArray(s.asrActive)) s.asrActive = [];
    try { EMBED.setConcurrency(desiredWorkers()); } catch (e) {}
    await checkActive();
    // 同一时间最多 3 条下载流（ASR 2 路 + 内封 1 路；ASR 空闲时内封自动回到 2 路），
    // 避免 4 路并发触发 115 403/空文件；ASR 优先占位，不再被内封挤成单路串行。
    const MAX_STREAMS = 3;
    const asrWanted = asrSlotsWanted();
    const reserveDaily = inDailyWindow() && pendingDailyCount(s) > 0;
    // 1) 语音识别：多槽位并行，优先每日推荐
    if (s.pausedUntil > Date.now()) {
      setTimeout(() => { pump(); }, Math.max(1000, Number(s.pausedUntil) - Date.now() + 200)).unref();
    } else {
      while (s.asrActive.length < asrWanted && s.asrQueue.length && s.asrActive.length + (s.embed || []).length < MAX_STREAMS) {
        const now = Date.now();
        const ready = (x) => !x.after || x.after <= now;
        let idx = reserveDaily
          ? s.asrQueue.findIndex((x) => Number(x.priority) >= 500 && ready(x))
          : s.asrQueue.findIndex((x) => ready(x));
        if (idx < 0) break;
        const cand = s.asrQueue[idx];
        if (doneOk(keyOf(cand))) { s.asrQueue.splice(idx, 1); save(); continue; }
        s.asrQueue.splice(idx, 1);
        const slot = [1, 2, 3, 4].find((n) => !s.asrActive.some((x) => Number(x.slot) === n)) || 1;
        try {
          await startAsr(cand, slot);
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (AUTH_RE.test(msg)) {
            delete s.done[keyOf(cand)];
            addAsr(cand, AUTH_PAUSE_MS);
            pauseForAuth(s, msg);
          } else if (RATE_RE.test(msg) || /正在跑|等这一轮/.test(msg)) {
            delete s.done[keyOf(cand)];
            addAsr(cand, 60000);
            s.pausedUntil = Math.max(Number(s.pausedUntil) || 0, Date.now() + 60000);
            log('识别暂不可用，1 分钟后重试：' + cand.name + ' — ' + msg.slice(0, 60));
          } else {
            s.done[keyOf(cand)] = { state: 'fail', at: Date.now(), msg: msg.slice(0, 180) };
            s.failStreak++;
            addAsr(cand, Math.min(15 * 60 * 1000, 2 * 60 * 1000 * s.failStreak));
            log('起识别失败：' + cand.name + ' — ' + msg);
          }
          save();
        }
      }
    }
    // 2) 内封提取：从视频里抽字幕，比整片语音识别便宜得多
    if (Number(s.embedPausedUntil) > Date.now()) {
      setTimeout(() => { pump(); }, Math.max(500, Number(s.embedPausedUntil) - Date.now() + 200)).unref();
    } else {
      const asrBacklog = s.asrActive.length + s.asrQueue.length;
      const reserved = Math.min(asrWanted, asrBacklog);
      const embedCap = Math.min(desiredWorkers(), Math.max(1, MAX_STREAMS - Math.max(s.asrActive.length, reserved)));
      let slots = embedCap - (s.embed || []).length;
      while (slots > 0 && s.queue.length) {
        // 5–7 点只要每日推荐还有没补完的，就把全部带宽留给每日推荐，老库存先停手
        if (reserveDaily && (Number(s.queue[0].priority) || 0) < 500) break;
        const it = s.queue.shift();
        if (!it) break;
        const k = keyOf(it);
        if (!k || doneOk(k)) continue;
        s.embed.push({ ...it, at: Date.now() });
        save();
        runEmbed(it);
        slots--;
      }
    }
  } catch (e) {
    console.log('[字幕守护] pump 失败：' + e.message);
  } finally {
    pumping = false;
  }
}
function tick() { pump(); }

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
  let hit = 0;
  for (const x of s.queue) {
    if (String(x.folderCid) === folderCid || (title && x.title === title)) { x.priority = 900; hit++; }
  }
  for (const x of s.asrQueue) {
    if (String(x.folderCid) === folderCid || (title && x.title === title)) { x.priority = 900; x.after = 0; hit++; }
  }
  for (const x of s.asrActive || []) {
    if (String(x.folderCid) === folderCid || (title && x.title === title)) { x.priority = 900; hit++; }
  }
  // 同剧已经在提取中的也算命中，不必重复排
  for (const x of s.embed || []) {
    if (String(x.folderCid) === folderCid || (title && x.title === title)) { x.priority = 900; hit++; }
  }
  if (!hit && name) {
    const added = enqueue([{ pc: o.pc, name, folderCid, title: title || name, dir: o.dir || '' }], { priority: 900 });
    hit = added;
  }
  if (hit) {
    sortQueue(s.queue); sortQueue(s.asrQueue);
    save();
    log('优先处理：' + (title || name) + '（' + hit + ' 集）');
  }
  pump();
  return { ok: true, ...status({ folderCid, title }) };
}

function setEnabled(on) {
  const s = state();
  s.enabled = !!on;
  save();
  if (s.enabled) pump();
  return status();
}
function resume() {
  const s = state();
  s.pausedUntil = 0;
  s.failStreak = 0;
  s.last = '已手动恢复字幕队列';
  log(s.last);
  save();
  pump();
  return status();
}
function enqueueMovies(items, priority) {
  const list = [];
  for (const x of items || []) {
    if (!x || x.isDir) continue;
    const name = String(x.name || '');
    const pc = String(x.pickCode || x.pc || '');
    const folderCid = String(x.parentCid || x.cid || '');
    if (!name || !pc || !folderCid || !VIDEO_RE.test(name) || JUNK_RE.test(name)) continue;
    list.push({ pc, name, folderCid, title: name.replace(VIDEO_RE, ''), dir: String(x.dir || ''), ep: 9999 });
  }
  return enqueue(list, { priority: Number(priority) || 50 });
}

let booted = false;
async function boot(items) {
  if (NORUN) return;
  const s = state();
  try {
    if (!s.enabled) return;
    // 旧版本「连续失败停 24 小时」的脏暂停才清零；新版 10~30 分钟的账号/失败退避要跨重启保留，避免一重启又去撞 115。
    const now = Date.now();
    if (!(Number(s.pausedUntil) > now && Number(s.pausedUntil) - now <= 2 * 3600 * 1000)) s.pausedUntil = 0;
    if (!(Number(s.embedPausedUntil) > now && Number(s.embedPausedUntil) - now <= 2 * 3600 * 1000)) s.embedPausedUntil = 0;
    s.failStreak = 0;
    s.embedFailStreak = 0;
    save();
    enqueueFromMissing(items);
    enqueueMovies(items, 50);
    // 先排「今天每日推荐」再开提取：这批必须排在最前面，不能先被老库存占满并发
    try { await prepareDaily(false); } catch (e) { log('今日推荐排队失败：' + ((e && e.message) || e)); }
    booted = true;
    tick();
    if (Date.now() - (s.scanAt || 0) > 6 * 3600 * 1000 && !s.scanning) {
      setTimeout(() => scanLibrary(items, 20).catch(() => {}), 45000).unref();
    }
  } catch (e) {
    booted = true;
  }
}
function noteLibrary(items) {
  if (NORUN) return 0;
  const s = state();
  if (!s.enabled) return 0;
  if (!booted) return 0; // 等 boot 先排完今日推荐，避免老队列抢先开跑
  const n = enqueueFromMissing(items);
  enqueueMovies(items, 50);
  prepareDaily(false).then(() => { pump(); }).catch(() => {});
  if (!s.scanning && Date.now() - (s.scanAt || 0) > 60 * 60 * 1000) {
    setTimeout(() => scanLibrary(items, 20).catch(() => {}), 8000).unref();
  }
  pump();
  return n;
}

module.exports = {
  status, priority, scanLibrary, enqueue, enqueueFromMissing, prepareDaily, noteLibrary,
  setEnabled, resume, tick, pump, load, save, boot, claim, EMBED,
};

if (process.env.SUBTITLE_GUARD_NORUN !== '1') {
  setTimeout(async () => {
    try {
      if (!claim()) return;
      const LIVE_FILE = PATHS.p('cache', 'library-live.json');
      let items = [];
      try { const d = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); items = d.items || []; } catch (e) {}
      await boot(items);
      setInterval(() => { pump(); }, 20 * 1000).unref();
      // 每 5 分钟：把当天每日推荐新入库的条目排进来（查过的跳过）；凌晨到 7 点前轮转扫整库缺字幕
      setInterval(() => {
        try {
          prepareDaily(false).catch(() => {});
          const s = state();
          const h = new Date().getHours();
          if (h >= 0 && h < 7 && Date.now() - (s.scanAt || 0) > 60 * 60 * 1000 && !s.scanning) {
            let its = [];
            try { const d = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); its = d.items || []; } catch (e) {}
            scanLibrary(its, 20).catch(() => {});
          }
        } catch (e) {}
      }, 5 * 60 * 1000).unref();
    } catch (e) { /* 起不来就算了 */ }
  }, 70000).unref();
}