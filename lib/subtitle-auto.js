'use strict';
/*
 * 自动补字幕
 *
 * 目的：新入库的片（含搜索入库、每日推荐自动入库）不用手动点，后台自己按片名去字幕站找中文字幕，
 * 下好改成「视频同名.ass/srt」传回 115 同目录，网页播放器的字幕菜单里就能直接选。
 *
 * 边界（都是刻意的）：
 *  - 每个片一条任务，串行跑，一天最多 dailyLimit 部，避免把 115 和字幕站打到限流；
 *  - 目录里已经有 .srt/.ass 的直接跳过，不重复挂；
 *  - 失败记 24 小时冷却，同一部片不会反复重试拖住队列；
 *  - 只有明确开了开关才会动，关掉就只排队不执行。
 */
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');
const N = require('./n115');
const ONLINE = require('./subtitle-online');

const CFG = PATHS.p('data', 'subtitle-auto.json');
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
// 资源站塞进来的广告文件名（「更多高品质资源请访问 www.xxx.com」）不是片子，别去字幕站白搜
const JUNK_RE = /https?:|www\.|更多高清|更多高品质|请访问|无水印高清电影/i;
// 只自动处理电影：剧集是「一季一个目录、一集一个文件」，字幕站按季名搜不到，
// 硬排进来只会白占每天的名额，所以剧集/动画先不碰。
const MOVIE_DIRS = /^(电影|4K原盘电影)$/;
const DEFAULT = {
  enabled: true,
  dailyLimit: 6,
  day: '',
  used: 0,
  queue: [],
  done: {},
  log: [],
  last: '',
  running: false,
};

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function validObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function normalize(input) {
  const out = clone(DEFAULT);
  if (!validObj(input)) return out;
  out.enabled = input.enabled !== false;
  out.dailyLimit = Math.max(1, Math.min(30, Number(input.dailyLimit) || out.dailyLimit));
  out.day = typeof input.day === 'string' ? input.day : '';
  out.used = Number(input.used) || 0;
  out.queue = Array.isArray(input.queue) ? input.queue.filter((x) => x && (x.pc || x.id)).slice(0, 200) : [];
  out.done = validObj(input.done) ? input.done : {};
  out.log = Array.isArray(input.log) ? input.log.slice(-40) : [];
  out.last = typeof input.last === 'string' ? input.last : '';
  out.running = false;
  return out;
}
let ST = null;
function load() {
  if (ST) return ST;
  try { ST = normalize(JF.read(CFG, validObj)); } catch (e) { ST = clone(DEFAULT); }
  if (ST.day !== today()) { ST.day = today(); ST.used = 0; }
  return ST;
}
function save() {
  // running 只在本进程内有意义：写盘时钉成 false，免得进程被杀后页面永远显示「正在跑」
  const data = clone(ST || load());
  data.running = false;
  try { JF.write(CFG, data, validObj); } catch (e) { console.log('[自动字幕] 保存失败：' + e.message); }
}
function log(msg) {
  const s = load();
  s.last = msg;
  s.log.push({ at: Date.now(), msg: String(msg).slice(0, 160) });
  if (s.log.length > 40) s.log = s.log.slice(-40);
}

function status() {
  const s = load();
  const done = Object.entries(s.done || {});
  let guard = null;
  try { guard = require('./subtitle-guard').status(); } catch (e) { guard = null; }
  return {
    ok: true,
    enabled: s.enabled,
    dailyLimit: s.dailyLimit,
    used: s.used,
    queue: s.queue.length,
    running: !!s.running,
    last: s.last,
    log: (s.log || []).slice(-8),
    okCount: done.filter(([, v]) => v && v.state === 'ok').length,
    failCount: done.filter(([, v]) => v && v.state === 'fail').length,
    guardQueued: guard ? guard.queued : 0,
    guardActive: guard && guard.active ? (guard.active.title + ' · ' + guard.active.name) : '',
    guardPaused: guard ? guard.paused : false,
    guardLast: guard ? guard.last : '',
  };
}

function setEnabled(on) {
  const s = load();
  s.enabled = !!on;
  save();
  if (s.enabled) run();
  return status();
}

function keyOf(x) {
  return String((x && (x.pc || x.id)) || '');
}

function enqueue(list) {
  const s = load();
  let n = 0;
  for (const x of list || []) {
    const k = keyOf(x);
    if (!k) continue;
    const d = s.done[k];
    // 已经处理过（成功 / 24 小时内失败）的不重复排队
    if (d && (d.state === 'ok' || (d.state === 'fail' && Date.now() - (d.at || 0) < 24 * 3600 * 1000))) continue;
    if (s.queue.some((q) => keyOf(q) === k)) continue;
    s.queue.push({ id: String(x.id || ''), pc: String(x.pc || ''), name: String(x.name || ''), dir: String(x.dir || ''), title: String(x.title || x.name || '') });
    n++;
  }
  if (n) { save(); run(); }
  return n;
}

// 影视库刚同步完：只把「这次新出现的」排进队列，第一次全量加载不动
function noteLibrary(items, prevItems) {
  const s = load();
  if (!s.enabled) return 0;
  if (!Array.isArray(items) || !items.length) return 0;
  if (!Array.isArray(prevItems) || !prevItems.length) return 0;
  const seen = new Set(prevItems.map((x) => String(x.id)));
  const fresh = items.filter((x) => {
    if (!x || seen.has(String(x.id))) return false;
    if (JUNK_RE.test(String(x.name || ''))) return false;
    if (x.isDir) return MOVIE_DIRS.test(String(x.dir || '')) && !/原盘|BDMV|REMUX/i.test(String(x.name || ''));
    return VIDEO_RE.test(String(x.name || ''));
  });
  // 队列是持久的：一次来了 20 部也全排上，后台按每天上限一部一部消化，没轮到的下次开机接着跑
  // 不能 slice(0,20)：第 21 部之后会在这次同步后变成旧条目，永远不会再补。
  return enqueue(fresh.slice(0, 200));
}

function backfill(items, limit) {
  const s = load();
  const cap = Math.max(1, Math.min(60, Number(limit) || 20));
  const pool = (items || []).filter((x) => x && !JUNK_RE.test(String(x.name || '')) &&
    (x.isDir ? (MOVIE_DIRS.test(String(x.dir || '')) && !/原盘|BDMV|REMUX/i.test(String(x.name || ''))) : VIDEO_RE.test(String(x.name || ''))));
  const picked = [];
  for (const x of pool) {
    const k = keyOf(x);
    if (!k) continue;
    if (s.done[k]) continue;
    if (s.queue.some((q) => keyOf(q) === k)) continue;
    picked.push(x);
    if (picked.length >= cap) break;
  }
  const n = enqueue(picked);
  log(n ? '已排队 ' + n + ' 部，等后台一部一部找' : '没有可补的片（可能都处理过或已在队列里）');
  save();
  return status();
}

async function folderHasSub(cid) {
  const rows = await N.listAll(String(cid), { urgent: true, gap: 140 }).catch(() => []);
  return (rows || []).some((x) => x && x.fid && SUB_RE.test(String(x.n || '')));
}

async function resolveVideo(item) {
  if (item.pc) {
    const v = await N.videoInfo(item.pc).catch(() => null);
    if (v && v.file_name && v.parent_id) return { pc: item.pc, name: v.file_name, folderCid: String(v.parent_id) };
  }
  if (item.id) {
    const rows = await N.listAll(String(item.id), { urgent: true, gap: 140 }).catch(() => []);
    const f = (rows || []).find((x) => x.fid && VIDEO_RE.test(String(x.n || '')) && x.pc);
    if (f) return { pc: String(f.pc), name: String(f.n), folderCid: String(item.id) };
  }
  return null;
}

async function withTimeout(p, ms, msg) {
  let timer = null;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(msg || '等太久了')), ms); });
  try { return await Promise.race([p, t]); } finally { if (timer) clearTimeout(timer); }
}

async function run() {
  if (process.env.SUBTITLE_AUTO_NORUN === '1') return;   // 测试用：只验证排队逻辑，不碰网络
  const s = load();
  if (!s.enabled || s.running) return;
  s.running = true;
  save();
  try {
    while (s.queue.length && s.used < s.dailyLimit) {
      const item = s.queue.shift();
      const k = keyOf(item);
      if (!k) continue;
      try {
        // 单部片最多等 3 分钟：字幕站抽风时不能让它把整个队列卡死一晚上
        await withTimeout((async () => {
          const v = await resolveVideo(item);
          if (!v) throw new Error('找不到这部片的视频文件');
          if (await folderHasSub(v.folderCid)) {
            s.done[k] = { state: 'ok', at: Date.now(), msg: '目录里已有字幕，跳过' };
            log('跳过：' + v.name + '（已有字幕）');
            return;
          }
          const meta = ONLINE.parseMeta(v.name, item.title || item.name || '', '');
          const found = await ONLINE.searchForVideo(v.name, meta);
          const best = found && found.best;
          if (!best || !best.id) throw new Error('字幕站没有对得上的中文');
          const r = await ONLINE.attach({ folderCid: v.folderCid, videoName: v.name, subtitleId: String(best.id) });
          s.done[k] = { state: 'ok', at: Date.now(), msg: '已挂：' + (r.name || '') };
          s.used++;
          log('已挂：' + (r.name || v.name));
        })(), 180000, '字幕站或 115 太久没回，这部先跳过');
      } catch (e) {
        const msg = ONLINE.cleanErr(e) || '失败';
        // 原盘/多集目录里没有单个视频文件：不是失败，也不该占今天的名额
        const noVideo = /找不到这部片的视频文件/.test(msg);
        s.done[k] = { state: noVideo ? 'ok' : 'fail', at: Date.now(), msg: noVideo ? '目录里没有单个视频文件，先不自动挂' : msg };
        if (!noVideo) s.used++;
        log((noVideo ? '跳过：' : '失败：') + (item.name || item.title || k) + ' — ' + (noVideo ? '目录里没有单个视频文件' : msg));
      }
      save();
    }
    if (!s.queue.length) log('队列跑完了');
  } finally {
    s.running = false;
    save();
  }
}

module.exports = { status, setEnabled, enqueue, noteLibrary, backfill, run, load, save };

// 开机接着跑：上次没消化完的队列不用等人点，等影视库自己同步稳了再开工
setTimeout(() => {
  try {
    const s = load();
    if (s.enabled && s.queue.length) run();
  } catch (e) { /* 起不来就算了，别影响主服务 */ }
}, 45000).unref();
