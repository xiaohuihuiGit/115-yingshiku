'use strict';
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const { execFile } = require('child_process');
const path = require('path');
const os = require('os');
const { URL } = require('url');

const N = require('./lib/n115');
const { sourceMeta } = require('./lib/audio-meta');
const DAVCACHE = require('./lib/dav-cache');
const DAVDIRS = require('./lib/dav-dirs');
const { directList } = require('./lib/hls-direct');
const S = require('./lib/search');
const WC = require('./lib/workcard');
const C = require('./lib/classify');
const store = require('./lib/store');
const JF = require('./lib/json-safe');
const site = require('./lib/site');
const favs = require('./lib/favs');
try { favs.migrate(); } catch (e) { console.log('[收藏] 旧数据迁移失败，稍后按旧格式兼容读取：' + e.message); }
const ST = require('./lib/stats');
const P = require('./lib/pack');
const MAINT = require('./lib/maint-lock');
const OB = require('./lib/submit-outbox');
const subLib = require('./lib/sub');
const HOT = require('./lib/hot');
const DAY = require('./lib/daily');
const QCLEAN = require('./lib/queue-cleanup');
const QHOLD = require('./lib/queue-hold');
const DAILY_PICK = require('./lib/daily-pick');
const DALPLAN = require('./lib/daily-balance');
const DAILY_REASON = require('./lib/daily-reason');
const DAILY_STATUS = require('./lib/daily-status');
const DUP = require('./lib/dup');
const GRAB = require('./lib/routes/grab');
const FIX = require('./lib/fix');
const REL = require('./lib/query-intent');
const FACET = require('./lib/facet');
const ACCESS = require('./lib/access');
const AUTHZ = require('./lib/authz');   // 破坏性接口的管理员清单
const STORAGE = require('./lib/cache');
const GEO = require('./lib/geo');
const BACKUP = require('./lib/backup');
const BACKUP115 = require('./lib/backup115');
const CODEBACKUP = require('./lib/codebackup');
const OPS = require('./lib/ops-watch');
const REQ = require('./lib/requests');
const USERS = require('./lib/users');
const PRIVATE = require('./lib/private-library');
const WATCH = require('./lib/watch-profile');
const MAIL = require('./lib/mail');
USERS.load();
MAIL.load();

const SECW = require('./lib/security-watch');
const NOTIF = require('./lib/notif');
const INTRO = require('./lib/intro');
const INTRO_PRE = require('./lib/intro-prewarm');
const AUTHOR = require('./lib/author');
// 署名完整性：删掉/改掉 LICENSE、NOTICE 或作者段时，启动日志会明确提醒。
try {
  const a = AUTHOR.check();
  if (!a.ok) console.log('[署名] 缺少：' + a.missing.join('、') + '（如需移除署名，请联系作者 QQ ' + a.author.qq + '）');
  if (process.env.AUTHOR_STRICT === '1' && !a.legalOk) {
    console.error('[署名] AUTHOR_STRICT=1：LICENSE / NOTICE 等版权信息缺失，停止启动');
    process.exit(1);
  }
} catch (e) { /* 不影响启动 */ }

// 自动片头/片尾分析结果：按「作品 key」缓存，扫一次以后每集都直接用
const INTRO_FILE = path.join(__dirname, 'data', 'intro-cache.json');
let INTRO_CACHE = {};
try { INTRO_CACHE = JSON.parse(fs.readFileSync(INTRO_FILE, 'utf8')) || {}; } catch (e) { INTRO_CACHE = {}; }
const INTRO_JOBS = {};
function saveIntroCache() {
  try {
    fs.mkdirSync(path.dirname(INTRO_FILE), { recursive: true });
    fs.writeFileSync(INTRO_FILE, JSON.stringify(INTRO_CACHE, null, 2));
  } catch (e) { /* 忽略 */ }
}
const SRC = require('./lib/sources');
const RECO = require('./lib/reco');
const RECS = require('./lib/recs');
const REP = require('./lib/reputation');
const META = require('./lib/meta');
const SCRAPE = require('./lib/scrape');
const PROG = require('./lib/progress');
const UIPREFS = require('./lib/ui-prefs');
const PATHS = require('./lib/paths');
const AI_CHAT = require('./lib/ai-chat-store');
const AI_NOTICE = require('./lib/ai-notice');

// 进程兜底：单个请求里漏掉的 Promise 异常不能把整个服务带走（Node 22 默认会直接退出）。
// 只记日志不退出；真正的根因仍要修，日志落在 data/logs/crash.log。
function crashLog(kind, err) {
  try {
    const line = new Date().toISOString() + ' [' + kind + '] ' + ((err && err.stack) || err) + '\n';
    fs.appendFileSync(PATHS.p('logs', 'crash.log'), line);
  } catch (e) { /* 日志写不了也不能再抛 */ }
}
process.on('unhandledRejection', (reason) => { crashLog('unhandledRejection', reason); });
process.on('uncaughtException', (err) => { crashLog('uncaughtException', err); });

// 统一时间戳：本地时间「YYYY-MM-DD HH:MM:SS」（日志每行都要带年月日时间）
function stampOf(d) {
  const x = d instanceof Date ? d : new Date(d || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate()) + ' ' + p(x.getHours()) + ':' + p(x.getMinutes()) + ':' + p(x.getSeconds());
}
// 控制台输出统一打时间戳并落盘：普通日志 → data/logs/server.log，错误 → data/logs/server.err.log。
// 不管是看门狗、桌面控制台还是 start-hidden.vbs 拉起，系统日志面板读到的都是当前进程的日志，且每行都有年月日时间。
(function teeConsole() {
  const util = require('util');
  const append = (file, line) => {
    try {
      const p = PATHS.p('logs', file);
      try { if (fs.statSync(p).size > 8 * 1024 * 1024) fs.renameSync(p, p + '.1'); } catch (e) { /* 第一次写 / 正被占用 */ }
      fs.appendFileSync(p, line + '\n');
    } catch (e) { /* 日志写不了也不能拖垮主流程 */ }
  };
  const wrap = (level, file) => {
    const orig = console[level] ? console[level].bind(console) : console.log.bind(console);
    return function () {
      var args = arguments;
      try { append(file, stampOf(new Date()) + ' ' + util.format.apply(util, args)); } catch (e) { /* 忽略 */ }
      // 标准输出管道可能被关掉（比如控制台窗口被关），写不出去不能当成异常把服务带走
      try { return orig.apply(null, args); } catch (e) { /* EPIPE 等忽略 */ }
    };
  };
  console.log = wrap('log', 'server.log');
  console.info = wrap('info', 'server.log');
  console.warn = wrap('warn', 'server.log');
  console.error = wrap('error', 'server.err.log');
})();
const DISC = require('./lib/discovery');
const SUBQ = require('./lib/subtitle-auto');
const SUBGUARD = require('./lib/subtitle-guard');
const DLNA = require('./lib/dlna');
const FOLDER_VIDEOS = require('./lib/folder-videos');

const PORT = Number(process.env.PORT || 7788);
// HTTPS 与 http 并存：证书存在才开，端口默认 7789，可用 HTTPS_PORT 改
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 7789);
let HTTPS_ON = false;
// 默认监听所有网卡：手机连同一 Wi-Fi、或走 Tailscale 才能进来
// 只想本机用就设 HOST=127.0.0.1
// 默认双栈监听（'::' 同时接 IPv4 与 IPv6）：IPv6 打通后，手机流量可直接连 http://[240e:…]:7788
const HOST = process.env.HOST || '::';
const PUB = path.join(__dirname, 'public');

let CACHE = { playhouse: null, playhouseAt: 0, cloudCid: null };

// 影视库列表缓存：优先给缓存（秒开），后台再去网盘对一遍
// 只有「数据真的变了」才重新读网盘，而不是每次刷新页面都读
const LIVE = { cache: null, at: 0, dirty: false, building: false, visitAt: 0, empty: {}, rev: 0 };
const LIVE_TTL = 8 * 60 * 1000;          // 超过 8 分钟才值得去网盘核对一次

const LIVE_FILE = PATHS.p('cache', 'library-live.json');
function saveLive(o) {
  try { fs.writeFileSync(LIVE_FILE, JSON.stringify({ ...o, stale: false })); } catch (e) { /* 忽略 */ }
}
function loadLive() {
  try {
    const c = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8'));
    // 旧缓存里混进了 59 个 .nfo 说明文件（被当成电影显示，点播放还报 500）；读出来先剔掉
    if (c && Array.isArray(c.items)) {
      const keep = (x) => x && (x.isDir || !SCRAPE.isSidecar(x.name));
      const n0 = c.items.length;
      c.items = c.items.filter(keep);
      if (Array.isArray(c.trash)) c.trash = c.trash.filter(keep);
      if (c.items.length !== n0) { try { saveLive(c); } catch (e) { /* 忽略 */ } }
    }
    return c;
  } catch (e) { return null; }
}

// 进程启动先把上次的结果装进内存，页面一打开就是有内容的
try {
  const c = loadLive();
  if (c && Array.isArray(c.items)) { LIVE.cache = c; LIVE.at = Number(c.at) || 0; }
} catch (e) { /* 忽略 */ }

// 片头/片尾自动预热：所有剧集/动画（含每日推荐、自行新下载）后台排队识别，不等点开才扫
INTRO_PRE.init({
  INTRO, INTRO_CACHE, INTRO_JOBS, saveIntroCache,
  baseUrl: () => 'http://127.0.0.1:' + PORT,
  getLibrary: () => ((LIVE.cache && LIVE.cache.items) || []),
});

function liveAge() { return LIVE.at ? Date.now() - LIVE.at : Infinity; }
function liveStale() { return LIVE.dirty || liveAge() > LIVE_TTL; }

// 后台重建缓存（串行，避免和体积统计抢 115 的请求额度）
let livePending = null;
function refreshLive() {
  if (livePending) return livePending;   // 正在重建的话，一起来的请求直接等同一个结果
  livePending = (async () => {
    LIVE.building = true;
    try {
      const out = await runHeavy(() => readLive());
      if (out && out.items) {
        LIVE.cache = out; LIVE.at = Date.now(); LIVE.dirty = false;
        LIVE.rev = (Number(LIVE.rev) || 0) + 1;
      }
      return LIVE.cache;
    } finally {
      LIVE.building = false;
      LIVE.prog = null;
      livePending = null;
    }
  })();
  return livePending;
}

// 数据变动：先改内存里的那份（界面立刻正确），再延迟去网盘核对
let liveDirtyTimer = null;
function markLiveDirty(delay = 1500) {
  LIVE.dirty = true;
  if (liveDirtyTimer) clearTimeout(liveDirtyTimer);
  liveDirtyTimer = setTimeout(() => {
    liveDirtyTimer = null;
    refreshLive().catch(() => {});
  }, delay);
  if (liveDirtyTimer.unref) liveDirtyTimer.unref();
}

// 本地增量：把某条从列表移除 / 在列表与回收站之间搬动
// 改完立刻落盘并给版本号 +1，页面下一次轻量轮询就能知道该刷新了。
function liveTouch(c) {
  if (!c) return;
  c.at = Date.now();
  LIVE.at = c.at;
  LIVE.rev = (Number(LIVE.rev) || 0) + 1;
  try { saveLive(c); } catch (e) { /* 写盘失败不影响内存里的列表 */ }
}
function liveRemove(id) {
  const c = LIVE.cache;
  if (!c) return;
  const k = String(id);
  const before = (c.items || []).length + (c.trash || []).length;
  c.items = (c.items || []).filter((x) => String(x.id) !== k);
  c.trash = (c.trash || []).filter((x) => String(x.id) !== k);
  if ((c.items || []).length + (c.trash || []).length !== before) {
    liveTouch(c);
    // 彻底不在库里了：同步清掉跟着条目走的私人片库标记和星标。
    // 移进回收站走 liveMoveToTrash，不会经过这里，所以回收站里的私人片/星标会保留。
    try { if (PRIVATE && typeof PRIVATE.forget === 'function') PRIVATE.forget(k); } catch (e) { /* 忽略 */ }
    try { if (favs && typeof favs.remove === 'function') favs.remove(k); } catch (e) { /* 忽略 */ }
  }
}
// 新归档进来的文件：先塞进内存列表，前端下一次取库就能看到，不用等 115 全量重扫
function liveInsert(entry) {
  const c = LIVE.cache;
  if (!c || !entry || !entry.id) return;
  const k = String(entry.id);
  c.items = [entry, ...(c.items || []).filter((x) => String(x.id) !== k)];
  liveTouch(c);
}

// 删除：从影视库列表挪到回收站列表（界面立刻正确，不用等网盘重读）
function liveMoveToTrash(id, dir) {
  const c = LIVE.cache;
  if (!c) { console.log('[liveMoveToTrash] 无缓存，跳过', id); return; }
  const k = String(id);
  const it = (c.items || []).find((x) => String(x.id) === k);
  if (!it) console.log('[liveMoveToTrash] 缓存里没找到', k, 'dir=', dir, 'items=', (c.items || []).length);
  c.items = (c.items || []).filter((x) => String(x.id) !== k);
  if (it) {
    const keepMin = Number(getSettings().trashKeepMin) || 1440;
    c.trash = [{ ...it, dir: dir || it.dir, time: Date.now() / 1000, leftSec: keepMin * 60, leftDays: Math.ceil(keepMin / 1440) },
      ...(c.trash || []).filter((x) => String(x.id) !== k)];
  }
  trashStamp(k);      // 记下真实的进站时间
  liveTouch(c);
}
// 找回：从回收站列表搬回影视库列表
function liveRestore(id, dir) {
  const c = LIVE.cache;
  if (!c) return;
  const k = String(id);
  const it = (c.trash || []).find((x) => String(x.id) === k);
  c.trash = (c.trash || []).filter((x) => String(x.id) !== k);
  if (it) c.items = [{ ...it, dir: dir || '电影', time: Date.now() / 1000 }, ...(c.items || [])];
  liveTouch(c);
}

// 去重索引：跟着影视库缓存走，缓存变了才重建（毫秒级，不读网盘）
let dupCache = { sig: '', idx: null };
function libIndex() {
  const c = LIVE.cache;
  if (!c || !Array.isArray(c.items)) return DUP.buildIndex([]);
  const sig = `${c.at}|${c.items.length}`;
  if (dupCache.sig === sig && dupCache.idx) return dupCache.idx;
  dupCache = { sig, idx: DUP.buildIndex(c.items) };
  return dupCache.idx;
}
// 库里有没有这部：'same' 同版本 / 'version' 不同版本 / null
function dupOf(name) {
  const l = DUP.lookup(libIndex(), name);
  if (!l.level) return null;
  return {
    level: l.level,
    hits: l.hits.slice(0, 3).map((x) => ({ id: x.id, name: x.name, dir: x.dir, res: x.res, size: x.size || 0 })),
  };
}

// 下载任务对不上时的兜底对账：文件其实已经进了库（手动整理过 / 别的路径搬过）
// 返回库里的那条，或 null。用于把「永远等待入库」的僵尸任务标记完成。
function matchInLibrary(rec) {
  const c = LIVE.cache || loadLive();
  if (!c || !Array.isArray(c.items)) return null;
  // 1) 台账里已经定了「最终文件夹名」的（金色 (2026) S01），直接按它找。
  //    以前只按长种子标题重算文件夹名，算出来的和库里差一个 S01 就对不上，
  //    结果文件明明已经搬进库了，队列还报「入库失败」。
  const fin = String(rec.finalName || '').trim();
  if (fin) {
    const exact = c.items.find((x) => x.name === fin && (!rec.dir || !x.dir || x.dir === rec.dir));
    if (exact) return exact;
    const loose = c.items.find((x) => x.name === fin);
    if (loose) return loose;
  }
  let want = '';
  try { want = P.folderName(metaOf(rec)); } catch (e) { /* 解析失败就走去重索引 */ }
  if (want) {
    const hit = c.items.find((x) => x.name === want);
    if (hit) return hit;
    // 库里常常带季号（「xxx (2026) S01」），算出来的却只有「xxx (2026)」：前缀相同也算命中
    const pre = c.items.find((x) => String(x.name || '').startsWith(want) && String(x.name || '').length - want.length <= 6);
    if (pre) return pre;
  }
  const l = DUP.lookup(libIndex(), String(rec.title || ''));
  if (l.level === 'same' && l.hits && l.hits.length) return l.hits[0];
  return null;
}

function btihOf(url) {
  const m = /btih:([0-9a-fA-F]{32,40})/i.exec(String(url || ''));
  if (m) return m[1].toLowerCase();
  const s = String(url || '').trim().toLowerCase();
  return /^[0-9a-f]{32,40}$/.test(s) ? s : '';
}

function videoRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter((x) => x && x.fid && P.isVideo(x.n) && !P.isSample(x.n));
}

function sameSizeBag(a, b) {
  if (a.length !== b.length) return false;
  const A = a.map((x) => Number(x.s || x.size || 0)).sort((x, y) => x - y);
  const B = b.map((x) => Number(x.s || x.size || 0)).sort((x, y) => x - y);
  for (let i = 0; i < A.length; i++) {
    const tol = Math.max(2 * 1024 * 1024, Math.max(A[i], B[i]) * 0.02);
    if (Math.abs(A[i] - B[i]) > tol) return false;
  }
  return true;
}

// 对账发现「库里已有」时，云下载里那一包通常是重复下载。
// 只有云下载文件夹里的视频集数和体积都与库里那份一致，才把它送回收站；
// 有任何一项对不上就不动，避免把唯一一份删掉。
async function cleanDuplicateCloud(rec, hit, ctx) {
  const at = Date.now();
  try {
    if (!rec || !hit || !hit.id) return { cleaned: false, at, why: '没有可对账的库内条目' };
    const cloud = (ctx && ctx.cloud) || await cloudCid().catch(() => null);
    if (!cloud) return { cleaned: false, at, why: '没找到云下载目录' };
    const rows = (ctx && ctx.rows) || await N.listAll(cloud);
    let cid = '';
    let taskName = '';
    if (rec.hash) {
      try {
        const tl = await allOfflineTasks();
        const t = tl.find((x) => String(x.hash || '').toLowerCase() === String(rec.hash).toLowerCase());
        if (t && t.fileId) { cid = String(t.fileId); taskName = String(t.name || ''); }
      } catch (e) { /* 任务记录没了就按云下载文件名找 */ }
    }
    if (!cid) {
      const pk = P.pickPack(rec, rows);
      if (pk.mode === 'dir' && pk.items[0] && pk.items[0].cid) {
        cid = String(pk.items[0].cid);
        taskName = String(pk.items[0].n || '');
      }
    }
    if (!cid) return { cleaned: false, at, why: '云下载里没有对应的重复文件夹' };
    if (String(cid) === String(hit.id)) return { cleaned: false, at, why: '云下载文件夹和库内条目是同一个' };
    const row = rows.find((x) => String(x.cid) === cid && !x.fid);
    if (!row) return { cleaned: false, at, why: '云下载文件夹不在当前列表里（可能已被移走）' };

    const [a, b] = await Promise.all([N.listAll(cid), N.listAll(String(hit.id))]);
    const av = videoRows(a);
    const bv = videoRows(b);
    if (!av.length || !bv.length) return { cleaned: false, at, why: '有一边读不到视频文件，暂不清理' };
    if (av.length !== bv.length) {
      return { cleaned: false, at, why: `集数不同（云下载 ${av.length} 集 / 库里 ${bv.length} 集）` };
    }
    if (!sameSizeBag(av, bv)) {
      return { cleaned: false, at, why: '视频体积和库里那份对不上，暂不清理' };
    }
    const ok = await N.trash(cid);
    if (!ok) return { cleaned: false, at, why: '115 没有接受删除请求' };
    pushLog({
      type: 'dup-clean',
      name: row.n || taskName,
      kept: hit.name,
      why: '云下载里是重复下载，集数和体积都与库里一致，已送回收站（可找回）',
    });
    console.log('[重复包] 已清理云下载重复包：', row.n || taskName, '（保留', hit.name, '）');
    return { cleaned: true, at, cid, name: row.n || taskName, kept: hit.name, count: av.length };
  } catch (e) {
    return { cleaned: false, at, why: e.message || String(e) };
  }
}

// 把一条卡住的下载记录按「库里已有」对齐成已完成
async function settleByLibrary(rec, why) {
  const hit = matchInLibrary(rec);
  if (!hit) return null;
  const clean = await cleanDuplicateCloud(rec, hit).catch((e) => ({ cleaned: false, why: e.message }));
  const rec2 = store.upsert({
    id: rec.id,
    state: 'done',
    percent: 100,
    waitNote: '',
    finalName: hit.name,
    dir: hit.dir || '',
    fid: hit.id,
    settledAt: Date.now(),
    note: why,
    dupClean: clean,
  });
  if (rec && (rec.private === true || rec.privateOnly === true) && hit.id) {
    try {
      const pr = await PRIVATE.addSettled(rec, {
        fid: hit.id, finalName: hit.name, dir: hit.dir,
        mode: hit.isDir === false ? 'file' : 'dir',
      }, hit.pickCode || hit.pickcode || '');
      if (pr && pr.ok) console.log('[私人入库] 对账后已自动设为私人：', hit.name);
      else console.log('[私人入库] 对账后自动设为私人失败：', hit.name, (pr && pr.msg) || '');
    } catch (e) {
      console.log('[私人入库] 对账后自动设为私人异常：', hit.name, e.message);
    }
  }
  // 离线列表里的任务记录顺手清掉，别让它一直挂在 115 那边
  if (rec.hash) { try { await N.offlineClear([rec.hash]); } catch (e) { /* 不影响 */ } }
  console.log('[对账]', rec.title, '→', hit.name, '（' + why + '）');
  return rec2;
}

// 收藏夹是虚拟分类，不建实体目录
const FAV_TAB = '收藏夹';
const DEF_SETTINGS = { quotaTB: 20, autoClean: false, trashKeepMin: 1440, autoTrash: true, subIntervalH: 6, autoDupClean: true, cleanLog: [] };
const TB = 1024 ** 4;

function getSettings() {
  const s = store.getSettings() || {};
  const out = { ...DEF_SETTINGS, ...s };
  // 兼容旧版「按天」设置：没写过 trashKeepMin 时，用旧的 trashKeepDays 换算
  if (out.trashKeepMin == null) out.trashKeepMin = Math.max(1, (Number(out.trashKeepDays) || 3) * 1440);
  out.trashKeepMin = Math.max(1, Math.min(525600, Number(out.trashKeepMin) || 1440));
  return out;
}
function saveSettings(patch) {
  return { ...DEF_SETTINGS, ...store.settings(patch || {}) };
}

// 115 目录配置：设置页选过的「影视库根目录 / 云下载目录」，启动和保存后都走这里生效。
// 没配过就是空，n115 那边会自动按名字（影视库 / 云下载）找。
function applyRoutes() {
  try {
    const st = getSettings();
    N.setRoutes({ libCid: st.libCid || null, libName: st.libName || '' });
    CACHE.cloudCid = st.cloudCid ? String(st.cloudCid) : null;
    CACHE.cloudAt = 0;
    // 目录换了就得重新解析：不清掉的话下次读库还是老目录，用户会以为没生效
    CACHE.playhouse = null;
    CACHE.playhouseAt = 0;
  } catch (e) { /* 读不到就用默认名字找 */ }
}
applyRoutes();

// 首页首屏要用的「当前设置」：随 HTML 一起发给浏览器，
// 免得页面先渲染标签里写死的老默认值（比如 5120GB），等接口回来才纠正。
// 只放便宜的字段，绝不在这里算体积/碰 115。
function bootStateJson() {
  const st = getSettings();
  let d = {};
  try { d = DAY.settings() || {}; } catch (e) { d = {}; }
  return JSON.stringify({
    settings: {
      quotaTB: st.quotaTB,
      autoClean: !!st.autoClean,
      trashKeepMin: st.trashKeepMin,
      autoTrash: !!st.autoTrash,
      autoDupClean: st.autoDupClean !== false,
      subIntervalH: Number(st.subIntervalH) || 6,
    },
    daily: {
      enabled: !!d.enabled,
      hour: Number(d.hour) || 0,
      quotaGB: Number(d.quotaGB) || 200,
      recoSource: d.recoSource || 'douban',
      passSet: !!SEC.status().set,
    },
    scrape: {
      hour: (() => { try { return Number(SCRAPE.settings().hour) || 0; } catch (e) { return 0; } })(),
    },
  }).replace(/</g, '\\u003c');
}
function pushLog(entry) {
  const st = getSettings();
  const log = Array.isArray(st.cleanLog) ? st.cleanLog : [];
  log.unshift({ at: Date.now(), ...entry });
  saveSettings({ cleanLog: log.slice(0, 60) });
}

let HEAVY = Promise.resolve();
function runHeavy(fn) {
  const p = HEAVY.then(fn, fn);
  HEAVY = p.then(() => {}, () => {});
  return p;
}

const PH_FILE = PATHS.p('cache', 'playhouse.json');
function savePlayhouse(p) {
  try { fs.writeFileSync(PH_FILE, JSON.stringify(p)); } catch (e) { /* 忽略 */ }
}
function loadPlayhouse() {
  try { return JSON.parse(fs.readFileSync(PH_FILE, 'utf8')); } catch (e) { return null; }
}

// 搜索结果的短期缓存（同一个词重复搜就别再跑一遍兜底链）
// ---------- 边缘加速（Cloudflare Worker 代持 115 Cookie） ----------
// 本地上行只有 10M，视频经本机转出去，人一多就卡。
// 配了边缘地址后，播放器直接从 Cloudflare 边缘拉流，视频不再走本机。
const EDGE_FILE = PATHS.p('config', 'edge.json');
let EDGE = { base: '' };
function validEdge(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
try {
  const o = JF.read(EDGE_FILE, validEdge);
  if (o) EDGE = { ...EDGE, ...o };
} catch (e) { console.log('[edge] 配置损坏，暂用默认值且不覆盖：' + e.message); }
function saveEdge(patch) {
  EDGE = { ...EDGE, ...(patch || {}) };
  try { JF.write(EDGE_FILE, EDGE, validEdge); return true; } catch (e) {
    console.log('[edge] 保存失败：' + e.message);
    return false;
  }
}
function edgeBase() {
  const b = String(EDGE.base || '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^\s]+$/i.test(b) ? b : '';
}
// 边缘签名密钥：优先读环境变量 / edge.json，其次读部署脚本生成的本地文件。
// 这个值只在本机和 Worker Secret 之间共享，接口只返回 hasKey，不把密钥发给浏览器。
const EDGE_KEY_FILE = PATHS.p('config', 'edge-key.txt');
function edgeKey() {
  const k = String(EDGE.key || process.env.EDGE_KEY || '').trim();
  if (k) return k;
  try { return String(fs.readFileSync(EDGE_KEY_FILE, 'utf8')).trim(); } catch (e) { return ''; }
}
const EDGE_SIGN = require('./lib/edge-sign');
function edgeUrl(pathname, params, ttlSec) {
  const b = edgeBase();
  const k = edgeKey();
  if (!b || !k) return '';
  return EDGE_SIGN.signUrl(b, pathname, params, k, ttlSec);
}
// 播放地址：配了边缘就交给 Worker，没配就走本机代理。
// audio 是 115 multitrack_list 的下标；不传就是 115 默认音轨，保持老地址不变。
function playUrl(pc, audio) {
  const n = Number(audio);
  const hasAudio = Number.isInteger(n) && n >= 0;
  const u = edgeUrl('/v.m3u8', hasAudio ? { pc, audio: String(n) } : { pc }, 2 * 60 * 60);
  if (u) return u;
  return '/api/play/m3u8?pc=' + encodeURIComponent(pc) + (hasAudio ? '&audio=' + n : '');
}
function edgeDirectUrl(pc) {
  return edgeUrl('/d.m3u8', { pc }, 10 * 60);
}

const SEARCH_CACHE = new Map();
// 首屏快线缓存：只存资源站/本地库这种「先出来的少量结果」，不能和完整搜索结果混用。
// 完整结果仍走 SEARCH_CACHE，避免冷查询的磁力结果被当成完整结果命中。
const FAST_CACHE = new Map();

// ---------- 在线播放：找 pickcode + 取流 ----------
const PLAY_CACHE = new Map();          // 条目 id -> {pc,name,dir,size,at}
const QPSET = new Set();               // 「入库并播」正在后台归档的 id（避免同一部被重复搬）
const QP_TRY = new Map();              // id -> 上次尝试归档的时间（失败后歇 8 秒再试，别打爆 115）
const PLAY_M3U8 = new Map();           // 播放列表文本缓存
const PLAY_DIRECT = new Map();         // 直连列表缓存：pc|UA|画质 -> 文本
function is115PlayUrl(s) {
  try {
    const u = new URL(String(s || ''));
    return /(^|\.)115\.com$/i.test(u.hostname) && /^https?:$/.test(u.protocol);
  } catch (e) { return false; }
}

// 字幕文件可能落在 115 的下载 CDN 上，白名单放宽到 cdn 域名
function is115SubUrl(s) {
  try {
    const u = new URL(String(s || ''));
    return /(^|\.)(115\.com|115cdn\.com|115vod\.com)$/i.test(u.hostname) && /^https?:$/.test(u.protocol);
  } catch (e) { return false; }
}

// ---------- 字幕文本 ----------
// 网上的字幕大半是 GBK/GB18030，直接当 UTF-8 读会整片乱码，先嗅一遍编码。
function decodeSub(buf) {
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.slice(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gb18030').decode(buf); } catch (e) { return utf8; }
}

const pad3 = (n) => String(n).padStart(3, '0').slice(0, 3);

function assTime(s) {
  const m = String(s || '').trim().match(/^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/);
  if (!m) return '';
  return m[1] + ':' + String(m[2]).padStart(2, '0') + ':' + String(m[3]).padStart(2, '0') + '.' + pad3(m[4]);
}

// 把 ASS/SSA 拆成纯文本 VTT（图形特效不还原，只保留对白和时间轴）
function assToVtt(txt) {
  let fmt = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  const out = ['WEBVTT', ''];
  for (const ln of String(txt).replace(/\r\n?/g, '\n').split('\n')) {
    if (/^Format\s*:/i.test(ln) && /Start/i.test(ln) && /End/i.test(ln)) {
      fmt = ln.replace(/^Format\s*:/i, '').split(',').map((x) => x.trim());
      continue;
    }
    if (!/^Dialogue\s*:/i.test(ln)) continue;
    const parts = ln.replace(/^Dialogue\s*:/i, '').split(',');
    const at = (k) => parts[fmt.indexOf(k)] || '';
    const st = assTime(at('Start'));
    const et = assTime(at('End'));
    if (!st || !et) continue;
    const ti = fmt.indexOf('Text');
    let body = parts.slice(ti < 0 ? parts.length - 1 : ti).join(',');
    body = body.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\n/gi, '\n').replace(/\\h/gi, ' ').trim();
    if (!body) continue;
    out.push(st + ' --> ' + et, body, '');
  }
  return out.join('\n');
}

function toVtt(txt) {
  let s = String(txt || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/^WEBVTT/.test(s.trim())) return s;
  if (/\[Script Info\]|^Dialogue\s*:/im.test(s)) return assToVtt(s);
  // SRT：小时可能只有一位，毫秒分隔是逗号
  s = s.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g, (m, a, b) => a + '.' + pad3(b));
  s = s.replace(/^(\d{1,2}:\d{2}:\d{2})\.(\d{1,3})$/gm, (m, a, b) => a + '.' + pad3(b));
  return 'WEBVTT\n\n' + s.trim() + '\n';
}

// 片名主干：去掉扩展名、分辨率、编码、年份这些尾巴，用来判断字幕是不是这一部的
function subStem(name) {
  return String(name || '')
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/[（(\[【].*?[)）\]】]/g, ' ')
    .replace(/\b(2160p|1080p|720p|4k|uhd|hdr|hdr10|dv|dolby|vision|web-?dl|bluray|blu-ray|remux|hevc|h265|h264|x265|x264|aac|dts|truehd|atmos|hq|repack)\b/gi, ' ')
    .replace(/[._\-+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// 115 的 /files/video 音轨元数据统一在 lib/audio-meta.js 解析：
// multitrack_list 有数组和「键为音轨下标」的对象两种形态，都要识别。

// 把 115 的列表改写成「全部经本机代理」：浏览器不带 115 Cookie，直连会被拒。
// 抽成函数是为了在 /api/play/info 返回时就能后台预生成一份，前端紧接着请求列表直接命中缓存。
function rewritePlaylist(txt, base, pc) {
  const master = /#EXT-X-STREAM-INF/.test(txt);
  return txt.split('\n').map((line) => {
    const s = line.trim();
    if (!s) return line;
    // 115 把音轨放在 #EXT-X-MEDIA:...URI="..." 里，以前「# 开头一律跳过」会导致
    // 浏览器直连 CDN 拿不到音轨（audioTrackLoadError），表现就是一直转圈。
    if (s.startsWith('#EXT-X-MEDIA') && /URI="[^"]+"/.test(s)) {
      return line.replace(/URI="([^"]+)"/, (m0, uri) => {
        let abs;
        try { abs = new URL(uri, base).href; } catch (e) { return m0; }
        return `URI="/api/play/m3u8?pc=${encodeURIComponent(pc)}&u=${encodeURIComponent(abs)}"`;
      });
    }
    if (s.startsWith('#')) return line;
    const abs = new URL(s, base).href;
    return master
      ? `/api/play/m3u8?pc=${encodeURIComponent(pc)}&u=${encodeURIComponent(abs)}`
      : `/api/play/seg.ts?pc=${encodeURIComponent(pc)}&u=${encodeURIComponent(abs)}`;
  }).join('\n');
}

// 取到播放地址后立刻在后台预生成列表（不等结果），用户点播放时可省一次 115 往返。
// 顺带把起播要用的子列表/音轨列表也预热，这样点击后只剩「拉第一个视频分片」这一跳。
function warmPlaylist(url, pc) {
  if (!url || !is115PlayUrl(url) || PLAY_M3U8.has(url)) return;
  setImmediate(async () => {
    try {
      const txt = await N.hlsText(url);
      const out = rewritePlaylist(txt, new URL(url), pc);
      PLAY_M3U8.set(url, { at: Date.now(), txt: out });
      while (PLAY_M3U8.size > 80) PLAY_M3U8.delete(PLAY_M3U8.keys().next().value);

      // master 里出现的子列表（含 #EXT-X-MEDIA 的音轨）最多预热 4 个，够起播用
      const seen = new Set();
      const subs = [];
      for (const m of out.matchAll(/[?&]u=([^&"\s]+)/g)) {
        let u = '';
        try { u = decodeURIComponent(m[1]); } catch (e) { /* 忽略 */ }
        if (!u || seen.has(u) || !is115PlayUrl(u)) continue;
        seen.add(u); subs.push(u);
        if (subs.length >= 4) break;
      }
      subs.forEach((sub) => {
        if (PLAY_M3U8.has(sub)) return;
        N.hlsText(sub).then((t) => {
          PLAY_M3U8.set(sub, { at: Date.now(), txt: rewritePlaylist(t, new URL(sub), pc) });
          while (PLAY_M3U8.size > 80) PLAY_M3U8.delete(PLAY_M3U8.keys().next().value);
        }).catch(() => { /* 预热失败不影响正常播放 */ });
      });
    } catch (e) { /* 预热失败不影响正常播放 */ }
  });
}

// 秒播直连列表：把 115 给的 master 列表原样交还浏览器，但地址保留成绝对 CDN 链接。
// 具体改写逻辑在 lib/hls-direct.js，STRM / 爆米花链路也复用同一份。

// 文件夹里挑出可播的视频，并按集数排序（第 1 集在最前）
const isVidName = FOLDER_VIDEOS.isVideoName;
const pickEpisodes = FOLDER_VIDEOS.pickEpisodes;
const epsOf = (vids) => vids
  .map((x) => ({ pc: String(x.pc || ''), name: String(x.n), size: Number(x.s) || 0 }))
  .filter((x) => x.pc);
// 从一包里挑「正片」：有集数的按集序第 1 集；单片就取最大的那个。
function pickMainFile(vids) {
  const list = (vids || []).filter((x) => x && x.pc);
  if (!list.length) return null;
  const numbered = list.filter((x) => FOLDER_VIDEOS.epNumOf(x) != null);
  if (numbered.length > 1) return numbered[0];
  return list.slice().sort((a, b) => (Number(b.s) || 0) - (Number(a.s) || 0))[0] || list[0];
}

// 最近一次用「递归搜索」完整刷新过的时间：个别文件夹体积和实际文件对不上，
// 刷新完不要再因为体积占比低而反复重拉 115。
const FOLDER_FRESH = new Map();
function folderIsFresh(key) {
  const t = FOLDER_FRESH.get(String(key)) || 0;
  return t && Date.now() - t < 10 * 60 * 1000;
}
function markFolderFresh(key) {
  FOLDER_FRESH.set(String(key), Date.now());
  while (FOLDER_FRESH.size > 500) FOLDER_FRESH.delete(FOLDER_FRESH.keys().next().value);
}

// 国漫/合集常见「片名 / S01E01 / 正片.mp4」：以前只翻到第一个子目录就返回，
// 76 集只能读到 1 集。现在优先用 115 目录搜索一次拿全整棵树，失败再逐目录翻。
async function deepVideos(cid, budget = 100, deadline = 0) {
  const start = String(cid);
  // 优先一枪打完：/files/search 带 cid 会递归返回整个目录树里的文件
  if (typeof N.searchTree === 'function') {
    try {
      const tree = await N.searchTree(start, { timeout: 9000, maxPages: 30 });
      let vids = pickEpisodes(tree);
      if (vids.length) {
        // 同名文件（如每集目录都叫 完美世界 1080P.mkv）补上父目录名再区分
        const baseCount = new Map();
        vids.forEach((v) => {
          const b = String(v.n || '').replace(/^.*[\\/]/, '');
          baseCount.set(b, (baseCount.get(b) || 0) + 1);
        });
        const needParent = vids.some((v) => !v.parent && baseCount.get(String(v.n || '').replace(/^.*[\\/]/, '')) > 1);
        if (needParent) {
          try {
            const top = await N.listAll(start, { urgent: true, gap: 0, retry: 0, timeout: 5000 });
            const map = new Map();
            top.filter((x) => !x.fid && x.cid).forEach((x) => map.set(String(x.cid), String(x.n || '')));
            vids = vids.map((v) => (!v.parent && map.has(String(v.cid)) ? { ...v, parent: map.get(String(v.cid)) } : v));
            vids = pickEpisodes(vids); // 拿到父目录名后重新按集号排序
          } catch (e) { /* 父目录名拿不到就按原名显示 */ }
        }
        vids = FOLDER_VIDEOS.labelEpisodes(vids);
        markFolderFresh(start);
        return vids;
      }
    } catch (e) { /* 搜索被限流就退回下面的逐目录翻 */ }
  }
  const stack = [{ cid: start, parent: '' }];
  const seen = new Set();
  const found = [];
  const seenPc = new Set();
  let left = Math.max(1, Number(budget) || 100);
  let iso = null;
  while (stack.length && left > 0) {
    if (deadline && Date.now() > deadline) break;
    const cur = stack.shift();
    if (!cur || !cur.cid || seen.has(cur.cid)) continue;
    seen.add(cur.cid);
    left -= 1;
    let rows;
    try {
      rows = await N.listAll(cur.cid, { urgent: true, gap: 80, retry: 0, timeout: 5000 });
    } catch (e) {
      const cachedDir = DAVDIRS.get({ id: cur.cid, isDir: true });
      const cachedPick = DAVCACHE.list({ id: cur.cid, isDir: true });
      const use = cachedDir.length ? cachedDir : cachedPick;
      if (!use.length) continue;
      rows = use.map((f) => ({
        fid: 'cached',
        n: String(f.name || ''),
        pc: String(f.pc || ''),
        s: Number(f.size) || 0,
        parent: cur.parent,
      }));
    }
    if (cur.parent) {
      rows = rows.map((x) => (x && x.n && !x.parent ? { ...x, parent: cur.parent } : x));
    }
    const direct = pickEpisodes(rows);
    for (const v of direct) {
      const pc = String(v.pc || '');
      if (pc && !seenPc.has(pc)) { seenPc.add(pc); found.push(v); }
    }
    // 整盘镜像兜底：交给 115 试一次在线转码，能放就赚了
    if (!iso) {
      iso = rows
        .filter((x) => x.fid && /\.iso$/i.test(String(x.n)) && (Number(x.s) || 0) > 1024 * 1024 * 1024)
        .sort((a, b) => (Number(b.s) || 0) - (Number(a.s) || 0))[0] || null;
    }
    const subs = rows.filter((x) => !x.fid && x.cid);
    const rank = (n) => (/stream/i.test(n) ? 0 : /bdmv|video|正片|movie/i.test(n) ? 1 : 2);
    subs.sort((a, b) => rank(a.n) - rank(b.n));
    // 所有子目录都排队，不再只取前 3 个（以前每集一个子目录的剧会漏掉绝大多数）
    subs.forEach((s) => stack.push({ cid: String(s.cid), parent: String(s.n || cur.parent || '') }));
  }
  if (found.length) {
    if (!stack.length && left > 0) markFolderFresh(start);
    return FOLDER_VIDEOS.labelEpisodes(pickEpisodes(found));
  }
  return iso ? [iso] : [];
}

// 115 的 files 接口被 WAF 拦时会返回 HTML，不是「片子没了」。
function friendlyN115(e) {
  const s = String((e && e.message) || e || '');
  if (/405|<!doctype|Unexpected token '<'|接口繁忙|限流/i.test(s)) {
    return '115 网盘接口暂时被限流了（405），不是片子被删；等几分钟再点重试，别连续刷新';
  }
  if (/超时|timed out|timeout/i.test(s)) {
    return '115 目录读取超时了，可能是网盘接口被限流；等 1 分钟再点重试，别连续刷新';
  }
  return s || '播放地址暂时取不到';
}

// 115 的目录接口被限流时，播放不能跟着一起卡死。
// 这里优先用已经落盘的子文件清单（WebDAV/STRM 缓存、缺字幕扫描结果）直接拿 pickcode，
// 这样电影这类「目录里就一个正片」的条目完全不用再问 115 列表接口。
function cachedFolderVideos(cid) {
  const key = String(cid || '');
  if (!key) return [];
  const map = new Map();
  const add = (name, pc, size) => {
    const n = String(name || '');
    const p = String(pc || '');
    if (!p || !isVidName(n) || FOLDER_VIDEOS.isJunkVideo(n)) return;
    const s = Number(size) || 0;
    const old = map.get(p);
    if (!old || s > old.s) map.set(p, { n, pc: p, s });
  };
  try {
    DAVDIRS.get({ id: key, isDir: true }).forEach((x) => add(x.name, x.pc, x.size));
  } catch (e) { /* 缓存读不到就继续用下一份 */ }
  try {
    DAVCACHE.list({ id: key, isDir: true }).forEach((x) => add(x.name, x.pc, x.size));
  } catch (e) { /* 缓存读不到就继续用下一份 */ }
  try {
    const items = require('./lib/subtitle-finder').missing().items || [];
    items.forEach((x) => {
      if (String(x.cid || x.folderCid || '') === key) add(x.name, x.pc, x.size);
    });
  } catch (e) { /* 缺字幕清单读不到不影响播放 */ }
  return Array.from(map.values()).map((x) => ({ fid: 'cached', n: x.n, pc: x.pc, s: x.s }));
}

// 比 /files 目录接口更抗限流的一条路：按片名走 115 搜索，结果里带
// 文件 fid、父目录 cid 和 pickcode。只留「父目录正好是这个条目 cid」的视频，
// 既不会串到网盘别处的同名文件，也能一次拿到整季选集。
async function searchFolderVideos(cid, name) {
  const key = String(cid || '');
  if (!key || !name) return [];
  const clean = String(name)
    .replace(/[（(]\s*(?:19|20)\d{2}\s*[）)]/g, ' ')
    .replace(/\b(?:4K|8K|1080P|2160P|720P|WEB-?DL|BluRay|HDR|DV|HEVC|H\.?26[45]|10bit|60FPS)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const q = clean || String(name).trim();
  if (!q) return [];
  let rows = [];
  try {
    rows = await N.searchFiles(q, 100, { retry: 0, timeout: 6000 });
  } catch (e) { return []; }
  const hit = rows.filter((x) => x.isFile && String(x.cid || '') === key);
  return pickEpisodes(hit);
}

// 条目可能是文件（fid）也可能是文件夹（cid）：文件夹就进去挑第一集
async function resolvePlayTarget(id, dirHint, nameHint) {
  const key = String(id);
  const hit = PLAY_CACHE.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit;

  // 影视库缓存里已经有 id / 名称 / 大小 / pickcode。
  // 旧逻辑为了找一个文件，会把每个分类目录整页整页列一遍（每页排队 900ms + 再等 450ms），
  // 后台刮削在跑时实测要 7~45 秒才返回。现在只列「这一个条目」自己那层目录。
  const cached = ((LIVE.cache && LIVE.cache.items) || []).find((x) => String(x.id) === key);
  let directError = null;
  if (cached) {
    try {
      // 单文件：pickcode 就能直接播，一次 115 请求都不用发
      if (!cached.isDir && cached.pickCode) {
        const out = { pc: String(cached.pickCode), name: cached.name, dir: cached.dir, size: Number(cached.size) || 0, episodes: [], at: Date.now() };
        PLAY_CACHE.set(key, out);
        return out;
      }
      // 文件夹：id 本身就是 115 的 cid，直接列这一层拿第一集
      if (cached.isDir) {
        const cachedVids = cachedFolderVideos(key);
        let vids = cachedVids;
        // 缓存只有 1 个视频、体积却远小于整个文件夹 => 旧缓存只读了第一层/第一个子目录，
        // 必须用递归搜索重拉一次（国漫每集一个子目录、合集多个子文件夹都靠这一步补齐）
        if (FOLDER_VIDEOS.cacheIncomplete(cachedVids, cached.size) && !folderIsFresh(key)) {
          let fresh = [];
          try { fresh = await deepVideos(String(key), 100, Date.now() + 15000); } catch (e) { /* 限流时先用旧缓存 */ }
          if (!fresh.length && cached.name) {
            try { fresh = await searchFolderVideos(key, cached.name); } catch (e) { /* 忽略 */ }
          }
          if (fresh.length > vids.length) vids = fresh;
        }
        if (!vids.length) {
          try { vids = await deepVideos(String(key), 100, Date.now() + 15000); } catch (e) {
            // 已知是库里的文件夹时，不再回退去扫四个分类目录：
            // 那样只会把 115 的 20 秒超时再放大 4 倍，最后还是 500。
            if (!cachedVids.length) throw new Error(friendlyN115(e));
          }
        }
        if (!vids.length && cached.name) {
          try { vids = await searchFolderVideos(key, cached.name); } catch (e) { /* 忽略 */ }
        }
        if (!vids.length) vids = cachedFolderVideos(key);
        if (!vids.length) throw new Error('这个条目里没有能在线转码的视频文件（纯 ISO 镜像 115 不给在线播放）');
        try {
          DAVDIRS.set({ id: key, isDir: true }, vids.map((x) => ({ name: x.n, pc: x.pc, size: x.s })));
        } catch (e) { /* 缓存写不进去不影响这次播放 */ }
        const main = pickMainFile(vids);
        if (main && main.pc) {
          const out = {
            pc: String(main.pc),
            name: cached.name + (vids.length > 1 ? ' · ' + main.n : ''),
            dir: cached.dir,
            size: Number(main.s) || Number(cached.size) || 0,
            episodes: epsOf(vids),
            at: Date.now(),
          };
          PLAY_CACHE.set(key, out);
          return out;
        }
      }
    } catch (e) { directError = e; /* 直接定位不成功就回退到旧的按分类查找 */ }
  }

  // 影视库缓存里没有这个条目、但前端把片名带过来了：先按片名搜一次。
  // 搜索接口和 /files 目录接口不是同一条链路，目录被限流时它通常还能用。
  if (nameHint) {
    let vids = [];
    try { vids = await deepVideos(key, 100, Date.now() + 15000); } catch (e) { vids = []; }
    if (!vids.length) {
      try { vids = await searchFolderVideos(key, nameHint); } catch (e) { vids = []; }
    }
    if (vids.length) {
      try {
        DAVDIRS.set({ id: key, isDir: true }, vids.map((x) => ({ name: x.n, pc: x.pc, size: x.s })));
      } catch (e) { /* 写入失败不影响本次播放 */ }
      const main = pickMainFile(vids) || vids[0];
      if (main && main.pc) {
        const out = {
          pc: String(main.pc),
          name: nameHint + (vids.length > 1 ? ' · ' + main.n : ''),
          dir: dirHint || '',
          size: Number(main.s) || 0,
          episodes: epsOf(vids),
          at: Date.now(),
        };
        PLAY_CACHE.set(key, out);
        return out;
      }
    }
  }

  // 兜底：影视库缓存里没有这个条目时，才按分类目录逐个找
  let ph;
  try { ph = await playhouse(); } catch (e) { throw new Error(friendlyN115(directError || e)); }
  const dirs = (ph && ph.dirs) || {};
  const order = [];
  if (dirHint && dirs[dirHint]) order.push(dirHint);
  Object.keys(dirs).forEach((d) => { if (!order.includes(d)) order.push(d); });
  if (!order.length) throw new Error('还没找到「影视库」的分类目录');

  let lastN115 = null;
  for (const d of order) {
    const rows = await N.listAll(dirs[d], { urgent: true, gap: 150 }).catch((e) => { lastN115 = e; return []; });
    const it = rows.find((x) => String(x.fid || x.cid) === key);
    if (!it) continue;
    let target = it;
    let dir = d;
    let name = it.n;
    let episodes = [];
    if (!it.fid) {
      const vids = await deepVideos(it.cid || it.id);
      if (!vids.length) throw new Error('这个条目里没有能在线转码的视频文件（纯 ISO 镜像 115 不给在线播放）');
      episodes = epsOf(vids);
      // 剧集从第 1 集起播；单片取最大的那个正片，别被一包里的小广告片顶到前面
      const main = pickMainFile(vids) || vids[0];
      target = main;
      dir = d + ' / ' + it.n;
      name = it.n + ' · ' + main.n;
    }
    if (!target.pc) throw new Error('拿不到播放凭证（pickcode）');
    const out = { pc: String(target.pc), name, dir, size: Number(target.s) || 0, episodes, at: Date.now() };
    PLAY_CACHE.set(key, out);
    return out;
  }
  if (directError || lastN115) throw new Error(friendlyN115(directError || lastN115));
  throw new Error('在影视库里没找到这个条目，刷新一下再试');
}

let playhouseBusy = null;
async function playhouse() {
  if (CACHE.playhouse && Date.now() - CACHE.playhouseAt < 5 * 60 * 1000) return CACHE.playhouse;
  // 缓存过期后，首屏、海报、播放、下载可能同时进来；只让第一个请求真去读 115，
  // 后面的等同一个 Promise，避免几路同时打 115 触发 405 限流。
  if (playhouseBusy) return playhouseBusy;
  playhouseBusy = (async () => {
    try {
      const p = await N.resolvePlayHouse();
      CACHE.playhouse = p;
      CACHE.playhouseAt = Date.now();
      savePlayhouse(p);
      return p;
    } catch (e) {
      const c = loadPlayhouse();
      if (c && c.libCid) {
        CACHE.playhouse = c;
        CACHE.playhouseAt = Date.now() - 4.5 * 60 * 1000; // 一会儿再重试
        console.log('[影视库] 目录读取失败，用上次缓存：', e.message);
        return c;
      }
      throw e;
    }
  })();
  try { return await playhouseBusy; } finally { playhouseBusy = null; }
}

let cloudCidBusy = null;
async function cloudCid() {
  // 设置里选过就用选的：10 分钟内直接复用，过期再确认一次目录还在（读不到就回退按名字找）
  if (CACHE.cloudCid && CACHE.cloudAt && Date.now() - CACHE.cloudAt < 10 * 60 * 1000) return String(CACHE.cloudCid);
  if (cloudCidBusy) return cloudCidBusy;
  cloudCidBusy = (async () => {
    const known = CACHE.cloudCid ? String(CACHE.cloudCid) : '';
    if (known) {
      try {
        await N.listAll(known, { retry: 0, gap: 0 });
        CACHE.cloudAt = Date.now();
        return known;
      } catch (e) {
        // 115 限流冷却时保留上次确认过的云下载目录 id：
        // 以前这里直接清空 CACHE.cloudCid 再去撞根目录，结果整个限流窗口里
        // autoSettle 拿不到 cloudId 就直接返回，已下完的任务一直停在「排队中」。
        if (QHOLD.isRateHold(e && e.message)) {
          CACHE.cloudCid = known;
          CACHE.cloudAt = Date.now() - 9 * 60 * 1000; // 1 分钟后再校验，别每轮都撞 115
          return known;
        }
        CACHE.cloudCid = null;
      }
    }
    const root = await N.listAll(0);
    const hit = root.find((x) => !x.fid && x.n === '云下载');
    CACHE.cloudCid = hit ? String(hit.cid) : null;
    CACHE.cloudAt = Date.now();
    return CACHE.cloudCid;
  })();
  try { return await cloudCidBusy; } finally { cloudCidBusy = null; }
}

function json(res, code, obj) {
  const raw = Buffer.from(JSON.stringify(obj));
  const rq = res._hubReq || res.req;
  const wantGz = !!(rq && /\bgzip\b/i.test(String(rq.headers['accept-encoding'] || '')));
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  let body = raw;
  // 隧道里跑的是源站 → Cloudflare 边缘这一段；影视库接口有 130KB+，
  // 不压缩经常传到一半就断，手机端表现就是「点了没反应」。
  if (wantGz && raw.length > 1024) {
    body = zlib.gzipSync(raw, { level: 6 });
    h['Content-Encoding'] = 'gzip';
    h['Vary'] = 'Accept-Encoding';
  }
  h['Content-Length'] = body.length;
  res.writeHead(code, h);
  res.end(body);
}

// 请求体接收上限：大小 1MB + 时间 30 秒。
// 只限大小不限时间的话，客户端一点点慢慢发 body 就能长期占住连接；
// 客户端中途关页面/切网时也不会触发 end，Promise 会一直挂着，所以 aborted/close/error 都要收口。
const BODY_TIMEOUT_MS = 30 * 1000;
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    let done = false;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    timer = setTimeout(() => {
      try { req.destroy(); } catch (e) { /* 已经断了 */ }
      finish({});
    }, BODY_TIMEOUT_MS);
    req.on('data', (c) => {
      b += c;
      if (b.length > 1e6) {
        try { req.destroy(); } catch (e) { /* 已经断了 */ }
        finish({});
      }
    });
    req.on('end', () => {
      try { finish(JSON.parse(b || '{}')); } catch (e) { finish({}); }
    });
    req.on('aborted', () => finish({}));
    req.on('close', () => finish({}));
    req.on('error', () => finish({}));
  });
}

// ---------------- 入库 ----------------

function normName(s) {  return String(s || '').toLowerCase()
    .replace(/\.(mkv|mp4|avi|ts|iso|rmvb|mov)$/i, '')
    .replace(/[\s\-_.\[\]【】()（）]+/g, '');
}

// 是不是像影视资源：有年份、画质、压制组标记
function looksLikeVideo(name) {
  const s = String(name || '');
  if (/(19|20)\d{2}/.test(s)) return true;
  if (/2160p|1080p|720p|4k|uhd|bluray|blu-ray|web-?dl|webrip|remux|bdrip|hdtv|hevc|x26[45]|h\.?26[45]/i.test(s)) return true;
  if (/第\s*[一二三四五六七八九十\d]{1,2}\s*季|全\s*\d{1,3}\s*集|S\d{1,2}E\d{1,3}/i.test(s)) return true;
  return false;
}

// 入库/归档前把片名对齐到标准标题库；只处理「一个拉丁字母 vs 一个汉字」的错写。
// 找不到唯一标准名就保持原样，避免把不同作品乱改。
function fixParsedTitle(p) {
  try {
    const ct = DUP.canonicalTitle(p.title, p.year);
    if (ct) p.title = ct;
  } catch (e) { /* 忽略 */ }
  return p;
}

// 一部片/一部剧的「元信息」：资料页 pText 最准（含官方片名+年份），资源名次之
function metaOf(rec) {
  const parsed = C.parse(rec.title || rec.pText || '');
  const pt = P.parsePText(rec.pText || '');
  if (pt.title && pt.title.length >= 2) parsed.title = pt.title;
  if (pt.year) parsed.year = pt.year;
  return fixParsedTitle(parsed);
}

// 入库预览：会建成什么文件夹、几集、每集叫什么
function previewOf(rec) {
  const parsed = metaOf(rec);
  const files = (rec.files || []).map((f) => (typeof f === 'string' ? { name: f } : f)).filter((f) => f && f.name);
  const vids = files.filter((f) => P.isVideo(f.name));
  // 别家源（TPB）只给文件数，也按整包对待
  const isPack = vids.length > 1 || (!vids.length && Number(rec.numFiles) >= 3);
  if (isPack) Object.assign(parsed, P.asPack(parsed));
  const name = P.folderName(parsed);
  return {
    mode: isPack ? 'pack' : 'single',
    name,
    dir: C.decide(parsed).dir,
    count: files.length || Number(rec.numFiles) || 0,
    episodes: vids.length || Number(rec.numFiles) || 0,
    sample: vids.slice(0, 3).map((f) => {
      const ep = P.episodeOf(f.name);
      return ep ? P.episodeName(parsed, ep.ep, ep.season, P.extOf(f.name)) : name + P.extOf(f.name);
    }),
  };
}

// 按「一个包」入库：建文件夹 → 全部搬进去 → 按 SxxExx 规范改名
async function settlePack(rec, pk, ph) {
  const parsed = metaOf(rec);
  let isPack = pk.mode === 'loose' || pk.items.length > 1;
  // 顶层文件夹这种落点，得先看里面有多少集，才知道是剧还是单片
  let inner = null;
  if (pk.mode === 'dir') {
    try { inner = await N.listAll(String(pk.items[0].cid)); } catch (e) { inner = []; }
    const vids = inner.filter((x) => x.fid && P.isVideo(x.n));
    const eps = vids.filter((x) => P.episodeOf(x.n));
    if (eps.length >= 2) isPack = true;
  }
  // 几百 KB 到几十 MB 的“正片”基本都是样片、字幕包或空壳文件夹。
  // 归档前按真实文件体积再挡一次，别让每日推荐选出来的 911KB 进影视库。
  {
    const packRows = pk.mode === 'dir' ? (inner || []) : pk.items;
    const vids = packRows.filter((x) => x.fid && P.isVideo(x.n));
    const videoBytes = vids.reduce((a, x) => a + (Number(x.s) || Number(x.size) || 0), 0);
    const folderBytes = Number((pk.items[0] || {}).s) || 0;
    const bytes = vids.length ? videoBytes : folderBytes;
    if (bytes > 0 && bytes < MIN_SETTLE_VIDEO_BYTES) {
      throw new Error('视频文件只有 ' + (bytes / 1024 ** 2).toFixed(0) + 'MB，不像正片，先不归档（疑似样片/字幕/空包）');
    }
  }
  if (isPack) Object.assign(parsed, P.asPack(parsed));
  if (!parsed.year) {
    const y = await S.yearOf(parsed.title).catch(() => null);
    if (y) parsed.year = y;
  }
  const { dir, reason } = C.decide(parsed);
  let dirCid = ph.dirs[dir];
  if (!dirCid) dirCid = await N.mkdir(ph.libCid, dir);
  if (!dirCid) throw new Error('创建目录失败：' + dir);

  const folder = P.folderName(parsed);
  const fids = pk.items.map((x) => String(x.fid || x.cid));

  let folderCid = null, moved = false, renamed = 0, plan = [];

  if (pk.mode === 'file') {
    // 单文件（单个 .iso / 单个 mkv）：直接改名，文件名带扩展名
    const one = pk.items[0];
    // 资源站的广告改名可能连扩展名一起吃掉，用任务标题里的扩展名兜底
    const ext = P.extOf(one.n) || P.extOf(rec.title) || P.extOf(rec.offlineName) || '';
    const newName = folder + ext;
    if (newName !== one.n) {
      moved = await N.rename(fids[0], newName);
      renamed = moved ? 1 : 0;
    }
    const ok = await N.moveMany(fids, dirCid);
    return {
      parsed, dir, reason, folder, mode: 'file', fileCount: 1, renamed, moved: ok,
      finalName: newName, fid: fids[0],
    };
  }

  if (pk.mode === 'dir') {
    // 115 自己建了顶层文件夹：改文件夹名，再把里面的分集名规整一遍
    const one = pk.items[0];
    folderCid = String(one.cid);
    const cur = String(one.n || '').trim();
    if (cur !== folder) { moved = await N.rename(folderCid, folder); renamed = moved ? 1 : 0; }
    const ok = await N.moveMany([folderCid], dirCid);
    plan = P.namePlan(parsed, (inner || []).filter((x) => x.fid));
    if (plan.length) {
      const r = await N.renameMany(plan);
      renamed += r.done;
    }
    return {
      parsed, dir, reason, folder, mode: 'dir', fileCount: (inner || []).length,
      episodes: plan.filter((x) => x.kind === 'video' && x.to !== x.from).length,
      renamed, moved: ok, finalName: folder, fid: folderCid,
    };
  }

  // pk.mode === 'loose'：一堆散落文件 → 建文件夹收进去
  folderCid = await N.mkdir(dirCid, folder);
  if (!folderCid) {
    const rows2 = await N.listAll(dirCid);
    const hit = rows2.find((x) => !x.fid && x.n === folder);
    folderCid = hit ? String(hit.cid) : null;
  }
  if (!folderCid) throw new Error('创建文件夹失败：' + folder);

  plan = P.namePlan(parsed, pk.items);
  moved = await N.moveMany(fids, folderCid);
  if (plan.length) {
    const r = await N.renameMany(plan);
    renamed = r.done;
  }
  return {
    parsed, dir, reason, folder, mode: 'loose', fileCount: pk.items.length,
    renamed, moved, finalName: folder, fid: folderCid,
    episodes: plan.filter((x) => x.kind === 'video' && x.to !== x.from).length,
  };
}

// AI 找片发起的「立即入库观看」：下载并归档完成后，往同一条 AI 对话里追加一条可播放消息。
// 老记录没带 aiCid 的，不在这里处理；打开对话时由历史接口对账当前片库补上。
function notifyAiDownload(rec, opts) {
  try {
    const r = AI_NOTICE.notify(rec, opts || {}, {
      chat: AI_CHAT,
      metaOf: (name) => { try { return (SCRAPE && SCRAPE.get && SCRAPE.get(name)) || {}; } catch (e) { return {}; } },
      liveItems: () => (LIVE.cache && LIVE.cache.items) || [],
    });
    if (r && r.ok) {
      try { store.upsert({ id: rec.id, aiNotifiedAt: Date.now() }); } catch (e) { /* 忽略 */ }
      if (r.added) {
        const item = r.update && r.update.result && r.update.result.items && r.update.result.items[0];
        console.log('[AI入库通知]', (item && item.name) || rec.title || rec.id);
      }
    }
    return !!(r && r.ok);
  } catch (e) {
    console.log('[AI入库通知] 写入失败', (e && e.message) || e);
    return false;
  }
}

async function settle(rec, ctx) {
  const ph = (ctx && ctx.ph) || await playhouse();
  const cloud = (ctx && ctx.cloud) || await cloudCid();
  if (!cloud) throw new Error('未找到「云下载」目录');

  const rows = (ctx && ctx.rows) || await N.listAll(cloud);
  let pk = P.pickPack(rec, rows);
  // 没记下真实文件名时，按 hash 去离线任务里找一次：资源站会给落地文件改名塞广告，
  // 用真实名再匹配一次，通常就能认出来（手动入库也走这里，保证不依赖 autoSettle）
  if (pk.mode === 'none' && !rec.offlineName) {
    try {
      const tl = await allOfflineTasks();
      const t = tl.find((x) => String(x.hash || '').toLowerCase() === String(rec.hash || '').toLowerCase());
      if (t && t.name) { rec.offlineName = t.name; pk = P.pickPack(rec, rows); }
    } catch (e) { /* 拿不到就按原结果处理 */ }
  }
  if (pk.mode === 'wait') throw new Error(pk.note + '，稍后自动重试');
  if (pk.mode === 'none') throw new Error('云下载里没找到对应条目，可能还在转存中');

  // 订阅追更的包：只搬新集，不新建文件夹
  if (rec.subId && subLib.get(rec.subId)) {
    return await settleIncrement(rec, pk, ph);
  }

  const r = await settlePack(rec, pk, ph);
  const wantPrivate = !!(rec && (rec.private === true || rec.privateOnly === true));
  markLiveDirty(3000);
  const rec2 = store.upsert({
    id: rec.id,
    hash: rec.hash,
    title: rec.title,
    pText: rec.pText,
    finalName: r.finalName,
    parsed: r.parsed,
    dir: r.dir,
    reason: r.reason,
    mode: r.mode,
    fileCount: r.fileCount,
    episodes: r.episodes || 0,
    fid: r.fid || '',
    renamed: r.renamed,
    moved: r.moved,
    percent: 100,
    state: r.moved ? 'done' : 'move_failed',
    waitNote: '',
    settledAt: Date.now(),
  });
  // 自动任务进来的，记台账 —— 第二天要按这份清单清理
  if (rec.auto && r.moved) {
    DAY.track({
      id: r.fid || rec.id,
      name: r.finalName,
      dir: r.dir,
      size: Number(rec.size) || 0,
      batch: rec.batch,
    });
  }
  // 私人入库：归档一成功就自动写进私人片库，再塞影视库缓存；
  // 不能等别人刷完缓存再设，否则私人影片会在公共影视库里短暂露出来。
  if (r.moved && wantPrivate) {
    try {
      const pickCode = pk && pk.mode === 'file' && pk.items && pk.items[0]
        ? (pk.items[0].pc || pk.items[0].pickCode || '') : '';
      const pr = await PRIVATE.addSettled(rec, r, pickCode);
      if (pr && pr.ok) console.log('[私人入库] 已自动设为私人：', r.finalName);
      else console.log('[私人入库] 自动设为私人失败：', rec.title, (pr && pr.msg) || '未知原因');
    } catch (e) {
      console.log('[私人入库] 自动设为私人异常：', rec.title, e.message);
    }
  }
  // 归档成功就先把这条塞进影视库缓存：以前要等下一次全量重扫（或手动刷新）才显示，
  // 队列说「已入库」而影视库翻不到，就是这么来的
  if (r.moved) {
    try {
      liveInsert({
        id: String(r.fid || rec2.fid || rec.id),
        name: r.finalName,
        dir: r.dir,
        isDir: r.mode !== 'file',
        size: Number(rec.size) || 0,
        time: Date.now() / 1000,
        pickCode: '',
        parentCid: '',
        tracked: true,
        star: false,
        quality: rec.quality || '',
        from: '本工具',
        auto: !!rec.auto,
        batch: String(rec.batch || ''),
        toolDir: String(r.dir || ''),
      });
    } catch (e) { /* 塞不进去也不影响全量重扫 */ }
  }
  DAY.learnPick({ dir: r.dir, quality: rec.quality, title: r.parsed && r.parsed.title });

  // 去重：刚归档的这版，库里是不是本来就有？
  let dupInfo = null;
  if (r.moved && r.fid && LIVE.cache && !wantPrivate) {
    const idx = DUP.buildIndex((LIVE.cache.items || []).filter((x) => String(x.id) !== String(r.fid)));
    const l = DUP.lookup(idx, r.finalName);
    if (l.level) {
      dupInfo = {
        level: l.level,
        hits: l.hits.slice(0, 2).map((h) => ({ id: h.id, name: h.name, dir: h.dir })),
      };
      // 同一版（同片名同年份同季同画质）才算白下。而且必须体积也接近 ——
      // IMAX 42.6G 和普通 4K 19.6G 以前被当成「同一版」，直接把新下的那份彻底删了，
      // 结果用户选的版本凭空消失。这里改成：体积差超 20% 就当「不同版本」，谁都不删。
      const sizeNear = (a, b) => {
        const x = Number(a) || 0, y = Number(b) || 0;
        return x > 0 && y > 0 && Math.abs(x - y) <= Math.max(x, y) * 0.2;
      };
      if (l.level === 'same' && getSettings().autoDupClean !== false) {
        const keep = l.hits[0];
        if (!sizeNear(Number(rec.size) || 0, keep && keep.size)) {
          dupInfo.why = '体积差得远，按不同版本保留';
        } else {
          // 只移进站内「_回收站」，不再物理删 —— 判错了还能找回来
          try {
            const tc = await N.mkdirPath(ph.libCid, ['_回收站', r.dir || '未分类']);
            const moved = await N.moveMany([r.fid], tc);
            if (moved) {
              dupInfo.removed = true;
              store.upsert({ id: rec.id, state: 'deleted', deletedAt: Date.now(), origDir: r.dir, trashCid: tc });
              pushLog({ type: 'dup', name: r.finalName, kept: keep && keep.name, why: '库里已有同一版，把新下的这份挪进回收站（可找回）' });
              console.log('[去重] 重复件已移入回收站：', r.finalName, '（保留', keep && keep.name, '）');
            } else {
              dupInfo.why = '自动挪进回收站没成功';
            }
          } catch (e) {
            dupInfo.why = e.message;
          }
        }
      }
    }
  }

  if (dupInfo) { try { store.upsert({ id: rec.id, dup: dupInfo }); } catch (e) {} }
  // 入库完成（或库里本来就有同一版）时，给发起这次「立即入库观看」的 AI 对话补一条可播放消息
  if (r.moved) {
    const removedDup = !!(dupInfo && dupInfo.removed);
    const keep = removedDup && dupInfo.hits && dupInfo.hits[0];
    if (keep) {
      notifyAiDownload(rec, { title: rec.aiTitle || rec.title, kind: 'exists', item: { id: keep.id, name: keep.name, dir: keep.dir } });
    } else if (!removedDup) {
      notifyAiDownload(rec, { title: rec.aiTitle || rec.title, item: { id: r.fid, name: r.finalName, dir: r.dir } });
    }
  }
  return { ...rec2, dup: dupInfo, packNote: pk.note };
}

// 115 离线任务可能分页；尽量全取，避免任务多了对不上
async function allOfflineTasks(maxPages = 10) {
  const out = [];
  let total = 0;
  for (let p = 1; p <= maxPages; p++) {
    const tl = await N.offlineTasks(p, 100);
    total = Number(tl.total) || total;
    const arr = tl.tasks || [];
    out.push(...arr);
    if (arr.length < 100 || out.length >= total) break;
    await N.sleep(300);
  }
  OB.reconcile(out);
  return out;
}

// 失败记录不常驻：老文案统一换成新说法，超过 24 小时自动从队列收走。
// 下载失败（dl_failed）必须先把 115 离线任务和云下载半成品清理干净；
// 清不掉就保留记录、过 5 分钟再试，不能把记录删了却把文件夹留在云下载里。
async function sweepFailed() {
  const FAIL = ['dl_failed', 'settle_failed', 'move_failed'];
  const nowT = Date.now();
  let fixed = 0, removed = 0, cleaned = 0, cleanFailed = 0;
  for (const rec of store.all()) {
    if (!FAIL.includes(rec.state)) continue;
    // 115 忙/限流导致的归档失败不是真的没文件：到点自动转回「归档中」重试。
    // 前 3 次快重试（5/10/20 分钟），之后 3 次慢重试（6/12/24 小时），
    // 覆盖 115 长时间维护或限流；6 次都失败才真正停在失败队列。
    if (rec.state === 'settle_failed' && rec.settleTransient &&
        Number(rec.settleRetryCount || 0) < 6 &&
        Number(rec.settleRetryAt || 0) <= nowT) {
      try {
        store.upsert({ id: rec.id, state: 'settling', percent: 100, settlingAt: nowT, settleError: '', waitNote: '' });
        console.log('[归档重试]', rec.title || rec.pText || rec.id, '到点自动重试');
      } catch (e) { /* 忽略 */ }
      continue;
    }
    const em = String(rec.settleError || '');
    if (/45 轮|手动入库/.test(em)) {
      const txt = rec.state === 'dl_failed'
        ? '115 下载失败：多是资源被屏蔽或种子失效，换个版本再下'
        : '115 显示下载成功，但云下载里一直找不到文件（可能已被 115 删除或已手动移走）。可点「重试归档」再试一次';
      try { store.upsert({ id: rec.id, settleError: txt }); fixed++; } catch (e) { /* 忽略 */ }
    }
    if (rec.state === 'dl_failed') {
      if (QCLEAN.needsFailedClean(rec, nowT)) {
        let clean;
        try { clean = await cleanQueueCloud(rec, { allowMissing: true }); }
        catch (e) {
          clean = { ok: false, taskDeleted: null, filesDeleted: 0, purged: 0, msg: e.message || String(e) };
        }
        const state = {
          ok: !!clean.ok,
          at: Date.now(),
          filesDeleted: Number(clean.filesDeleted) || 0,
          purged: Number(clean.purged) || 0,
          taskDeleted: clean.taskDeleted,
          msg: clean.msg || '',
        };
        try { store.upsert({ id: rec.id, cloudClean: state }); } catch (e) { /* 忽略 */ }
        rec.cloudClean = state;
        if (state.ok) {
          cleaned++;
          console.log('[失败清理]', rec.title || rec.pText || rec.id, '云下载残留已清理');
        } else {
          cleanFailed++;
          console.log('[失败清理]', rec.title || rec.pText || rec.id, '没清干净，稍后重试：' + (state.msg || '未知原因'));
        }
        await N.sleep(250);
      }
      // 残留还没清掉之前先不删记录，留着它下一轮继续重试，避免变成没人管的孤儿文件夹。
      if (!QCLEAN.cleanResolved(rec)) continue;
    }
    const at = Number(rec.failedAt || rec.settledAt || rec.updatedAt || rec.addedAt || 0);
    if (at && nowT - at > 24 * 3600 * 1000) {
      try { store.remove(rec.id); removed++; } catch (e) { /* 忽略 */ }
    }
  }
  if (fixed) console.log('[队列] 失败文案已更新', fixed, '条');
  if (removed) console.log('[队列] 超过 24 小时的失败记录已自动收走', removed, '条');
  return { fixed, removed, cleaned, cleanFailed };
}

// 已经标成「入库失败」、但库里其实有这一包了的记录：自动纠回来。
// 触发场景：搬迁过程中台账算出的文件夹名和库里差一个季号，文件搬进去了状态却写成失败。
function healSettleFailed() {
  const fails = store.all().filter((x) => x.state === 'settle_failed' || x.state === 'move_failed');
  if (!fails.length) return 0;
  let n = 0;
  for (const rec of fails) {
    if (!Number(rec.settledAt) && !rec.fid) continue;      // 从没成功过的不乱认，交给正常流程重试
    const hit = matchInLibrary(rec);
    if (!hit) continue;
    store.upsert({
      id: rec.id, state: 'done', percent: 100, waitNote: '', finalName: hit.name, dir: hit.dir || '',
      fid: hit.id, settleError: '', note: '库里已有，自动认定入库',
    });
    console.log('[台账] 自动纠正入库状态：', rec.title, '→', hit.name);
    n++;
  }
  return n;
}

// 以前对账只把状态改成「已入库」，云下载里的重复包没清。
// 这里对已经因「库里已有」而完成的记录补一次清理：只在集数、体积都对得上时动手。
async function cleanDoneDuplicates() {
  const list = store.all().filter((r) =>
    r && r.state === 'done' && r.hash && r.note && /库里已有/.test(String(r.note)) &&
    !(r.dupClean && r.dupClean.cleaned));
  if (!list.length) return 0;
  const cloud = await cloudCid().catch(() => null);
  if (!cloud) return 0;
  let rows = await N.listAll(cloud).catch(() => null);
  if (!rows) return 0;
  let n = 0;
  for (const rec of list) {
    const last = Number(rec.dupClean && rec.dupClean.at) || 0;
    if (last && Date.now() - last < 10 * 60 * 1000) continue;
    const hit = matchInLibrary(rec);
    if (!hit) continue;
    const clean = await cleanDuplicateCloud(rec, hit, { cloud, rows });
    store.upsert({ id: rec.id, dupClean: clean });
    if (clean && clean.cleaned) { n++; rows = null; rows = await N.listAll(cloud).catch(() => null); if (!rows) break; }
  }
  if (n) console.log('[重复包] 本轮补清', n, '个云下载重复文件夹');
  return n;
}

let autoSettleBusy = false;
let autoSettleAt = 0;
let autoSettleStartedAt = 0;
let autoSettleRun = 0;
const AUTO_SETTLE_STUCK_MS = 15 * 60 * 1000;
async function autoSettle() {
  // 防止定时器和页面轮询同时跑两遍：115 的离线任务列表被重复拉取，反而更慢
  if (autoSettleBusy) {
    const ran = Date.now() - (autoSettleStartedAt || autoSettleAt || Date.now());
    if (ran < AUTO_SETTLE_STUCK_MS) return;
    // 115 偶发请求挂住时，旧实现会让 busy 永远为 true，下载好的任务一直停在“排队中”。
    // 超时后换一代运行令牌重跑；旧 promise 即使晚回来，也不能把新锁解掉。
    console.log('[autoSettle] 上一轮已运行 ' + Math.round(ran / 60000) + ' 分钟，疑似卡住，解锁重跑');
    autoSettleRun++;
    autoSettleBusy = false;
  }
  const run = ++autoSettleRun;
  autoSettleBusy = true;
  autoSettleAt = Date.now();
  autoSettleStartedAt = autoSettleAt;
  let lock = null;
  try {
    lock = MAINT.enter('自动归档');
    if (!lock) {
      if (run === autoSettleRun) autoSettleBusy = false;
      return;
    }
    await autoSettleOnce();
  } catch (e) {
    console.log('[autoSettle]', e.message || e);
  } finally {
    if (lock) lock.release();
    if (run === autoSettleRun) autoSettleBusy = false;
  }
}
// 页面每 8 秒拉一次队列时顺手踢一下：不用等后台那一分钟，
// 115 一完成，下一次队列刷新就能看到「归档中」并马上搬进影视库。
function kickAutoSettle() {
  if (autoSettleBusy) return;
  if (Date.now() - autoSettleAt < 4000) return;
  autoSettle();
}

// ---------------- 队列换源 ----------------
// 换源不是「只删队列记录」：先取消 115 离线任务，再把云下载里已经落了一半的
// 文件夹/文件移走；配置了回收站安全密钥的，顺手彻底删除，释放空间。
const SWITCHING = new Set();
const AUTO_SWITCH_MAX = 6;
const AUTO_SWITCH_CAP_MAX = 150 * 1024 ** 3;   // 自动换源候选的整条任务体积上限；115 的 singleLimit 是单文件上限，不能拿它卡整包
const GIB = 1024 ** 3;

// 每日推荐是“计划额度”：第一次提交时占一条计划，换源只替换同一条，不再扣计划额度。
// plannedSize 保留初始体积，size 始终是当前实际体积；失败且没有换成才释放计划额度。
function plannedSizeOf(rec) {
  const n = Number(rec && rec.plannedSize);
  return Number.isFinite(n) && n > 0 ? n : (Number(rec && rec.size) || 0);
}
function autoPlannedUsed(batch, excludeId) {
  const b = String(batch || '');
  return store.all().reduce((sum, r) => {
    if (!r || !r.auto || String(r.batch) !== b || r.plannedReleased) return sum;
    if (excludeId && (String(r.id) === String(excludeId) || String(r.hash) === String(excludeId))) return sum;
    return sum + plannedSizeOf(r);
  }, 0);
}
function autoActualUsed(batch, excludeId) {
  const b = String(batch || '');
  return store.all().reduce((sum, r) => {
    if (!r || !r.auto || String(r.batch) !== b) return sum;
    if (excludeId && (String(r.id) === String(excludeId) || String(r.hash) === String(excludeId))) return sum;
    return sum + (Number(r.size) || 0);
  }, 0);
}

const ZERO_STALL_MS = 3 * 60 * 1000;          // 0% 卡 3 分钟自动换
const ZERO_STALL_BIG_MS = 5 * 60 * 1000;      // 超过 50GB 给 5 分钟
const LOW_STALL_MS = 15 * 60 * 1000;          // 0%–90% 中途卡住：15 分钟没进度自动换
const HIGH_STALL_MS = 30 * 60 * 1000;         // 90%以上卡住：30 分钟没进度自动换

function normName(s) {
  return String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');
}

function altOf(x) {
  if (!x || !x.magnet) return null;
  return {
    hash: String(x.hash || ''),
    title: String(x.title || ''),
    magnet: String(x.magnet || ''),
    quality: String(x.quality || ''),
    size: Number(x.size) || 0,
    siteId: String(x.siteId || ''),
    pText: String(x.pText || ''),
  };
}

async function findQueueAlt(rec, allowSearch) {
  const known = (rec.alts || []).map(altOf).filter((x) => x && x.magnet && x.magnet !== rec.magnet);
  if (known.length) return known[0];
  if (!allowSearch) return null;

  const q = (C && C.parse(rec.title) && C.parse(rec.title).title) || rec.title || '';
  if (!q) return null;
  let r;
  try { r = await findWithFix(q, { limit: 100 }); } catch (e) { return null; }
  // 115 返回的 singleLimit 是单文件上限，不是整条任务上限；整包按系统上限 150GB 控制。
  // 否则会把 100GB+ 的多集剧误判成“115 不收”，而账号实际上已经成功下过 252GB 的包。
  const cap = AUTO_SWITCH_CAP_MAX;
  const list = (r.items || []).filter((x) =>
    x.kind !== 'pan' && x.magnet && x.magnet !== rec.magnet &&
    String(x.hash || '').toLowerCase() !== String(rec.hash || '').toLowerCase() &&
    (!x.size || x.size <= cap)
  );
  if (!list.length) return null;
  const score = (x) => {
    let s = 0;
    if (String(x.quality || '') === String(rec.quality || '')) s += 30;
    if (x.sub) s += 20;
    s += Math.min(Number(x.seeders) || 0, 20);
    return s;
  };
  list.sort((a, b) => score(b) - score(a));
  return altOf(list[0]);
}

async function cleanQueueCloud(rec, opts = {}) {
  // allowMissing：下载最终失败后的收尾清理，云下载里本来就没有落地文件也算干净；
  // 自动换源仍要求必须定位并清掉旧文件，不能把「没找到」当成功放过去。
  const allowMissing = !!opts.allowMissing;
  const cloud = await cloudCid().catch(() => null);
  const out = { ok: true, taskDeleted: null, filesDeleted: 0, purged: 0, targets: [], msg: '' };
  if (!cloud) {
    out.ok = false;
    out.msg = '没找到「云下载」目录，无法确认文件是否删干净';
    return out;
  }

  let task = null;
  try {
    task = (await allOfflineTasks()).find((x) =>
      String(x.hash || '').toLowerCase() === String(rec.hash || '').toLowerCase()
    ) || null;
  } catch (e) { /* 拿不到任务也能按名字找云下载 */ }

  // 先把云下载里的目标找出来，再取消任务；不能先删任务，删完列表就没了。
  let rows = [];
  try { rows = await N.listAll(cloud); } catch (e) { rows = []; }
  const names = [task && task.name, rec.offlineName, rec.title, rec.finalName].filter(Boolean);
  const nks = names.map(normName).filter(Boolean);
  const targets = [];
  const add = (v) => { const s = String(v || ''); if (s && !targets.includes(s)) targets.push(s); };
  if (task && task.fileId) add(task.fileId);
  const exact = rows.filter((x) => nks.includes(normName(x.n)));
  exact.forEach((x) => add(x.fid || x.cid));
  if (!targets.length && nks.length) {
    const loose = rows.filter((x) => {
      const k = normName(x.n);
      return k && nks.some((n) => n.length >= 4 && (k.includes(n) || n.includes(k)));
    });
    if (loose.length === 1) add(loose[0].fid || loose[0].cid);
  }
  out.targets = targets;
  const hadProgress = Number(rec.percent) > 0 || Number(task && task.percent) > 0;

  // 已经下过进度、任务也已经不在了，说明之前任务被取消但没定位到文件；宁可停下来。
  if (hadProgress && !targets.length && !task && !allowMissing) {
    out.ok = false;
    out.msg = '云下载里没定位到半成品文件，先别换源';
    return out;
  }

  // 取消离线任务；任务对象上面已经抓在手里，目标 fileId 也已保存。
  if (rec.hash) {
    try { out.taskDeleted = await N.offlineClear([rec.hash]); }
    catch (e) { out.taskDeleted = false; }
  }

  if (targets.length) {
    const pass = SEC.getPass();
    let before = null;
    if (pass) {
      try { before = await N.rbList(); } catch (e) { before = null; }
    }
    const beforeRids = new Set((before || []).map((x) => String(x.rid)));
    for (const id of targets) {
      try {
        const ok = await N.trash(id, cloud);
        if (ok) out.filesDeleted++;
      } catch (e) { /* 单个失败继续，最后按结果提示 */ }
      await N.sleep(350);
    }
    if (pass && before) {
      await N.sleep(900);
      try {
        const after = await N.rbList();
        const fresh = after.filter((x) => !beforeRids.has(String(x.rid)));
        const hit = fresh.filter((x) => {
          const k = normName(x.name);
          return nks.includes(k) || nks.some((n) => n.length >= 4 && (k.includes(n) || n.includes(k)));
        });
        if (hit.length) {
          const rr = await N.rbClean(hit.map((x) => x.rid), pass);
          out.purged = Number(rr.done) || 0;
        }
      } catch (e) { /* 留在 115 回收站，不吞掉主流程 */ }
    }
  } else if (hadProgress && out.taskDeleted !== true && !allowMissing) {
    out.ok = false;
    out.msg = '云下载里没定位到半成品文件，先别换源';
  } else {
    // 0% 时云下载里可能还没落文件夹，取消任务本身就是干净的；
    // 有进度但任务已取消、列表里也没有可见落盘文件，同样按“只取消任务”处理。
    out.msg = allowMissing ? '云下载里没有残留文件' : '云下载里还没有这条落地文件，只取消任务';
  }

  if (out.ok && task && rec.hash && out.taskDeleted !== true) {
    out.ok = false;
    out.msg = '115 离线任务没取消掉，稍后重试';
  }
  if (!out.filesDeleted && out.ok && out.targets.length) {
    out.ok = false;
    out.msg = '找到了云下载文件，但 115 没有移走它';
  }
  if (out.ok && out.targets.length && SEC.getPass() && out.purged < out.filesDeleted) {
    out.ok = false;
    out.msg = '云下载文件已移入 115 回收站，但彻底删除没完成，先别换源';
  }
  return out;
}

async function switchQueueSource(id, opts = {}) {
  const rec = store.all().find((x) => String(x.id) === String(id) || String(x.hash) === String(id));
  if (!rec) return { ok: false, msg: '记录不存在（可能已经同步移除了）' };
  if (!['pending', 'downloading', 'dl_failed'].includes(rec.state)) {
    return { ok: false, msg: '这条已经不在下载中，不能换源' };
  }
  if (SWITCHING.has(String(rec.id))) return { ok: false, msg: '这条正在换源，稍等' };
  if (Number(rec.autoSwitchCount) >= AUTO_SWITCH_MAX && opts.auto) {
    return { ok: false, msg: '已经自动换过 ' + AUTO_SWITCH_MAX + ' 次，先人工看一下' };
  }
  // 没有预存备选时，自动换源要临时搜一次；搜不到就别每 8 秒重复搜
  if (opts.auto && !(rec.alts || []).length) {
    const lastTry = Number(rec.switchSearchAt) || 0;
    if (lastTry && Date.now() - lastTry < 5 * 60 * 1000) {
      return { ok: false, msg: '刚搜过备选，暂时没有别的种子' };
    }
    try { store.upsert({ id: rec.id, switchSearchAt: Date.now() }); } catch (e) { /* 忽略 */ }
  }

  const alt = await findQueueAlt(rec, true);
  if (!alt) {
    return { ok: false, msg: opts.auto ? '没有备选种子，暂不自动换源' : '没搜到其它可用种子，先别急着换' };
  }
  if (!alt.magnet || alt.magnet === rec.magnet) return { ok: false, msg: '备选种子和当前是同一个，换不了' };

  SWITCHING.add(String(rec.id));
  try {
    // 换源不占每日计划额度，但必须先过“真实空间保护”：
    // 115 单文件上限、实际体积硬顶、网盘保留余量，任何一项不过都不删旧文件。
    const st = DAY.settings();
    const newSize = Number(alt.size) || 0;
    // singleLimit 是 115 的单文件上限，不是整包上限；整包只按 150GB 系统上限卡。
    if (newSize > AUTO_SWITCH_CAP_MAX) {
      const msg = `备选 ${(newSize / GIB).toFixed(1)}GB 超过自动换源整包上限 ${(AUTO_SWITCH_CAP_MAX / GIB).toFixed(0)}GB`;
      store.upsert({ id: rec.id, switchError: msg });
      return { ok: false, msg };
    }

    const batch = String(rec.batch || dayStr());
    const planned = plannedSizeOf(rec);
    const quota = Math.max(1, Number(st.quotaGB) || 5120) * GIB;
    // 失败后计划额度如果已经释放、又被别的片补位，这条再换源就会超出今日计划额度。
    if (rec.auto && rec.plannedReleased) {
      const used = autoPlannedUsed(batch, rec.id);
      if (used + planned > quota) {
        const msg = '这条失败后计划额度已被补位，换源会超出今日计划额度';
        store.upsert({ id: rec.id, switchError: msg });
        return { ok: false, msg };
      }
    }
    const actualCapGB = Number(st.actualCapGB);
    const actualCap = Number.isFinite(actualCapGB) && actualCapGB > 0 ? actualCapGB * GIB : Infinity;
    const actualNext = rec.auto ? autoActualUsed(batch, rec.id) + newSize : 0;
    if (actualNext > actualCap) {
      const msg = `换源后本批实际体积约 ${(actualNext / GIB).toFixed(1)}GB，超过硬顶 ${(actualCap / GIB).toFixed(0)}GB`;
      store.upsert({ id: rec.id, switchError: msg });
      return { ok: false, msg };
    }

    const sp = await N.space().catch(() => null);
    const reserve = Math.max(100, Number(st.reserveGB) || 200) * GIB;
    const oldActual = Math.min(100, Math.max(0, Number(rec.percent) || 0)) / 100 * (Number(rec.size) || 0);
    if (!sp || !sp.remain || (Number(sp.remain) + oldActual - newSize) < reserve) {
      const msg = '换源会低于网盘保留空间，先不删旧文件';
      store.upsert({ id: rec.id, switchError: msg });
      return { ok: false, msg };
    }

    const alreadyClean = !!(rec.cloudClean && rec.cloudClean.ok);
    const clean = alreadyClean
      ? { ok: true, taskDeleted: null, filesDeleted: 0, purged: 0, targets: [], msg: '旧云下载文件之前已清理' }
      : await cleanQueueCloud(rec);
    if (!clean.ok) {
      store.upsert({ id: rec.id, switchError: clean.msg || '旧文件没删干净，未换源' });
      return { ok: false, msg: clean.msg || '旧文件没删干净，未换源', cleaned: clean };
    }
    const cleanState = {
      ok: true, at: Date.now(),
      filesDeleted: Number(clean.filesDeleted) || 0,
      purged: Number(clean.purged) || 0,
      taskDeleted: clean.taskDeleted,
      msg: clean.msg || '',
    };

    // 清理后再读一次真实空间：清理可能失败、也可能刚被别的任务占走。
    const sp2 = await N.space().catch(() => null);
    if (!sp2 || !sp2.remain || (Number(sp2.remain) - newSize) < reserve) {
      const msg = '旧文件已清理，但当前剩余空间不够新种子，已暂停';
      store.upsert({ id: rec.id, state: 'dl_failed', failedAt: Date.now(), switchError: msg, plannedReleased: !!rec.auto, cloudClean: cleanState });
      return { ok: false, msg, cleaned: clean };
    }

    let addMagnet = alt.magnet;
    if (alt.siteId) {
      try {
        const d = await site.btDetail(alt.siteId);
        if (d && d.ok && d.magnet) addMagnet = d.magnet;
      } catch (e) { /* 用备选里带的磁力 */ }
    }
    const g = await N.offlineAdd(addMagnet);
    if (!g.ok) {
      store.upsert({
        id: rec.id, state: 'dl_failed', failedAt: Date.now(),
        settleError: '换源失败：' + (g.msg || '115 不收这个种子') + '；旧文件已清理',
        switchError: g.msg || '', plannedReleased: !!rec.auto, cloudClean: cleanState,
      });
      return { ok: false, msg: '旧文件已清理，但新种子提交失败：' + (g.msg || '115 不收这个种子'), cleaned: clean };
    }

    const oldId = String(rec.id);
    const newId = String(g.hash || alt.hash || ('sw_' + Date.now()));
    const oldSize = Number(rec.size) || 0;
    const rest = (rec.alts || []).map(altOf).filter((x) => x && x.magnet !== addMagnet && x.magnet !== rec.magnet);
    const next = {
      ...rec,
      id: newId,
      hash: g.hash || alt.hash || '',
      title: alt.title || rec.title,
      pText: alt.pText || '',
      siteId: alt.siteId || '',
      magnet: addMagnet,
      quality: alt.quality || rec.quality || '',
      size: newSize || oldSize,
      actualSize: newSize || oldSize,
      plannedSize: planned,
      plannedReleased: false,
      switchDelta: Math.max(0, Number(rec.switchDelta || 0) + (newSize || oldSize) - oldSize),
      state: 'pending',
      percent: 0,
      rate: 0,
      leftTime: 0,
      addedAt: Date.now(),
      progressAt: Date.now(),
      switchFrom: rec.title || '',
      switchNote: (opts.auto ? (opts.reason || '卡住') + '，已自动换源' : '已手动换源') + (alt.title ? ' → ' + alt.title : ''),
      autoSwitchCount: Number(rec.autoSwitchCount || 0) + (opts.auto ? 1 : 0),
      cloudClean: null,

      switchLog: [...(rec.switchLog || []), {
        at: Date.now(), from: rec.title || '', to: alt.title || '',
        auto: !!opts.auto, reason: opts.reason || (opts.auto ? '0% 卡住' : '手动'),
        fromSize: oldSize, toSize: newSize || oldSize,
        filesDeleted: clean.filesDeleted, purged: clean.purged,
      }].slice(-6),
      alts: rest.slice(0, 5),
      switchError: '',
    };
    store.upsert(next);
    if (oldId !== newId) store.remove(oldId);
    try { DAY.untrack(oldId); } catch (e) { /* 忽略 */ }
    markLiveDirty(1500);
    console.log('[换源]', rec.title, '->', next.title, '| 删云下载', clean.filesDeleted, '| 彻底删', clean.purged);
    return {
      ok: true, from: rec.title || '', to: next.title || '', id: newId,
      filesDeleted: clean.filesDeleted, purged: clean.purged,
      taskDeleted: clean.taskDeleted, auto: !!opts.auto,
      msg: '已换源' + (clean.filesDeleted ? '，旧文件已从云下载清理' : '') + (clean.purged ? '并彻底删除' : ''),
    };
  } finally {
    SWITCHING.delete(String(rec.id));
  }
}

async function autoSettleOnce() {
  try { await sweepFailed(); } catch (e) { /* 忽略 */ }
  try { healSettleFailed(); } catch (e) { /* 忽略 */ }
  try { await cleanDoneDuplicates(); } catch (e) { /* 忽略 */ }
  const pend = store.all().filter((x) => x.state === 'pending' || x.state === 'downloading' || x.state === 'settling');
  if (!pend.length) return;

  const markWait = (rec, note) => {
    if (!note || rec.waitNote === note) return false;
    try { store.upsert({ id: rec.id, waitNote: note }); } catch (e) { /* 忽略 */ }
    rec.waitNote = note;
    return true;
  };

  let tasks = [];
  let taskErr = '';
  try { tasks = await allOfflineTasks(); } catch (e) { taskErr = (e && e.message) || String(e); }
  if (taskErr) {
    // 离线任务接口被限流时拿不到状态，但别 silently return 让卡片一直显示「排队中还没开始」；
    // 挂一句稳定的等待提示，接口恢复后下一轮自动清掉。
    const rate = QHOLD.isRateHold(taskErr);
    for (const rec of pend) {
      const note = rate
        ? (rec.state === 'settling' ? '115 接口限流中，恢复后自动归档' : '115 接口限流中，稍后自动同步')
        : '115 离线任务暂时读不到，稍后自动重试';
      if (markWait(rec, note) && rate) console.log('[等待同步]', rec.title || rec.pText || rec.id, taskErr);
    }
    return;
  }
  const byHash = {};
  tasks.forEach((t) => { byHash[String(t.hash || '').toLowerCase()] = t; });

  const WAIT_MAX = 45;                    // 约 45 分钟还没落地就不再无限等
  const cloud = await cloudCid().catch(() => null);
  let ph = null;
  let phLoaded = false;
  const getPh = async () => {
    if (phLoaded) return ph;
    phLoaded = true;
    try { ph = await playhouse(); } catch (e) { ph = null; }
    return ph;
  };
  let rows = null;                        // 每轮只列一次云下载目录，搬过文件后再刷新
  const rowsOf = async () => {
    if (!cloud) throw new Error('未找到「云下载」目录');
    if (!rows) rows = await N.listAll(cloud);
    return rows;
  };

  for (const rec of pend) {
    const ageH = (Date.now() - (Number(rec.addedAt) || Date.now())) / 3600000;
    const t = byHash[String(rec.hash || '').toLowerCase()];

    // 115 的 percent 停在 99.9x 其实已经下完；反过来 status=-1 是真失败。
    // 只按 percent 判断，就会把「下载失败」的任务永远挂在「下载中 100%」上。
    const tFailed = !!(t && (Number(t.status) === -1 || /失败/.test(String(t.statusText || ''))));
    const tDone = !!(t && (Number(t.status) === 2 || /成功/.test(String(t.statusText || '')) || Number(t.percent) >= 99.5));

    // 记录「最后一次真的有进度」的时间。0%、50%、90% 卡住都靠它算。
    const nowT = Date.now();
    const pctNow = t ? (Number(t.percent) || 0) : (Number(rec.percent) || 0);
    const prevPct = Number(rec.percent) || 0;
    let progressAt = Number(rec.progressAt) || Number(rec.addedAt) || nowT;
    if (t && pctNow > prevPct + 0.2) progressAt = nowT;
    if (progressAt !== Number(rec.progressAt)) {
      try { store.upsert({ id: rec.id, progressAt }); } catch (e) { /* 忽略 */ }
    }
    rec.progressAt = progressAt;

    // 记下 115 里落地文件的真实名字：资源站会给文件塞广告改名，后面按它匹配才找得到
    if (t && t.name && t.name !== rec.offlineName) {
      try { store.upsert({ id: rec.id, offlineName: t.name }); } catch (e) { /* 忽略 */ }
      rec.offlineName = t.name;
    }
    // 任务又出现了（比如刚提交还没登记）：把「连续缺失」计数清掉
    if (t && Number(rec.missCount)) { try { store.upsert({ id: rec.id, missCount: 0 }); } catch (e) { /* 忽略 */ } }

    // 1) 115 明确报失败：有备选就先换源；换不了才标失败，并立刻清掉这次失败留下的云下载半成品
    if (tFailed) {
      if (Number(rec.autoSwitchCount || 0) < AUTO_SWITCH_MAX) {
        const sw = await switchQueueSource(rec.id, { auto: true, reason: '115 任务失败' });
        if (sw.ok) { console.log('[自动换源]', rec.title, '失败任务已换'); continue; }
      }
      const p = Number(t.percent) || 0;
      store.upsert({ id: rec.id, state: 'dl_failed', percent: p, failedAt: Date.now(), waitNote: '', settleError: '115 下载失败（' + (t.statusText || '任务已中止') + '）：多是资源被屏蔽或种子失效，换个版本再下', plannedReleased: !!rec.auto, plannedReleasedAt: Date.now() });
      let clean;
      try { clean = await cleanQueueCloud(rec, { allowMissing: true }); }
      catch (e) { clean = { ok: false, taskDeleted: null, filesDeleted: 0, purged: 0, msg: e.message || String(e) }; }
      const cleanState = {
        ok: !!clean.ok, at: Date.now(),
        filesDeleted: Number(clean.filesDeleted) || 0,
        purged: Number(clean.purged) || 0,
        taskDeleted: clean.taskDeleted,
        msg: clean.msg || '',
      };
      try { store.upsert({ id: rec.id, cloudClean: cleanState }); } catch (e) { /* 忽略 */ }
      console.log('[下载失败]', rec.title, t.statusText || '', cleanState.ok ? '| 云下载残留已清理' : '| 云下载残留待重试：' + (cleanState.msg || ''));
      continue;
    }

    // 2) 任务还在排队/下载：只更新进度，别动云下载
    if (t && !tDone) {
      // 0% 且真的没有速度，连续卡满阈值才自动换；还在连 Peer 时不抢
      const zeroLim = (Number(rec.size) || 0) > 50 * 1024 ** 3 ? ZERO_STALL_BIG_MS : ZERO_STALL_MS;
      const idle = Number(t.rate) <= 0;
      const zeroStuck = pctNow <= 0 && idle && nowT - progressAt >= zeroLim;
      // 下到一半卡住：0%–90% 给 15 分钟，90%–99.5% 给 30 分钟。
      // 只有真的没速度才换；有速度的慢速下载不动它，免得把正在下的半成品删掉。
      const lowStuck = pctNow > 0 && pctNow < 90 && idle && nowT - progressAt >= LOW_STALL_MS;
      const highStuck = pctNow >= 90 && pctNow < 99.5 && idle && nowT - progressAt >= HIGH_STALL_MS;
      const stallReason = zeroStuck ? '0% 卡住'
        : lowStuck ? `下载到 ${pctNow.toFixed(0)}% 卡住`
        : highStuck ? `下载到 ${pctNow.toFixed(0)}% 卡住` : '';
      if (stallReason && Number(rec.autoSwitchCount || 0) < AUTO_SWITCH_MAX) {
        const sw = await switchQueueSource(rec.id, { auto: true, reason: stallReason });
        if (sw.ok) { console.log('[自动换源]', rec.title, stallReason, '已换'); continue; }
        // 没备选也不能假装换了：把原因留在卡片上，避免“怎么一直不处理”的误解
        try { store.upsert({ id: rec.id, switchError: sw.msg || '自动换源没找到备选种子' }); } catch (e) { /* 忽略 */ }
      }
      store.upsert({
        id: rec.id, state: 'downloading', percent: t.percent,
        rate: t.rate, leftTime: t.leftTime, taskAt: nowT,
        size: Number(t.size) || Number(rec.size) || 0, progressAt, waitNote: '',
      });
      continue;
    }

    // 3) 任务已完成（status=2，或 percent≥99.5），或任务记录已被 115 清掉（下载完很常见）—— 都直接尝试归档。
    //    settle() 是按「云下载」目录里的文件名匹配的，不依赖离线任务是否还在。
    //    这里先把状态切成「归档中」：115 已经下完了，只是我们在改名 / 搬目录，
    //    继续显示「排队中」会让人以为 115 还没开始下（一批 4K 剧集要搬好几分钟）。
    //    注意：115 完成后会很快把离线任务清掉（t=undefined），这时候也要立刻显示归档中。
    if (!cloud) {
      // 云下载目录暂时拿不到（115 限流或还没解析出来）。已确认下完的先标「归档中」并挂等待原因；
      // 不直接 return，避免整个队列在限流窗口里像卡死一样毫无提示。
      if (tDone) {
        if (rec.state !== 'settling') {
          store.upsert({ id: rec.id, state: 'settling', percent: 100, settlingAt: Date.now(), rate: 0, leftTime: 0 });
          rec.state = 'settling';
        }
        if (markWait(rec, '115 云下载目录暂时读取不到，稍后自动重试')) {
          console.log('[等待归档]', rec.title || rec.pText || rec.id, '云下载目录暂时读取不到');
        }
      } else {
        markWait(rec, '115 目录接口暂时读取不到，稍后自动同步');
      }
      continue;
    }
    if (rec.state !== 'settling') store.upsert({ id: rec.id, state: 'settling', percent: 100, settlingAt: Date.now(), rate: 0, leftTime: 0, waitNote: '' });
    try {
      const cur = await rowsOf();
      const phNow = await getPh();
      await settle(rec, { ph: phNow, cloud, rows: cur });
      rows = null;                       // 搬过文件，下次重新列，避免拿到已移走的条目
      console.log('[自动入库]', rec.title, '->', (store.all().find((x) => x.id === rec.id) || {}).dir);
    } catch (e) {
      const msg = e.message || '';
      // 115 限流/冷却不是归档失败：保持「归档中」+ 等待提示，下一轮（冷却结束）自动再试。
      // 以前这里会把任务打成「入库失败」并等 5 分钟，或者外层拿不到 cloudCid 直接 return，
      // 用户在 115 App 明明看到下完了，这边还挂着「排队中」。
      if (QHOLD.isRateHold(msg)) {
        if (tDone && rec.state !== 'settling') {
          try { store.upsert({ id: rec.id, state: 'settling', percent: 100, settlingAt: Date.now(), rate: 0, leftTime: 0 }); } catch (e2) { /* 忽略 */ }
          rec.state = 'settling';
        }
        if (markWait(rec, QHOLD.holdNote(msg))) {
          console.log('[等待归档]', rec.title || rec.pText || rec.id, msg);
        }
        await N.sleep(150);
        continue;
      }
      // 还在落地 / 排队这类临时问题，保持原状态，下一轮接着来
      if (/落地|排队|还在转存|没找到对应条目|未找到「云下载」/.test(msg)) {
        // 云下载里找不到文件，多半是已经被搬进库（手动整理 / 转存直入）。
        // 先对账：库里已经有就标记完成，别让它永远「等待入库」。
        const aligned = await settleByLibrary(rec, '云下载里没有文件，库里已有').catch(() => null);
        if (aligned) continue;

        // 这条以前其实归档成功过（settledAt 有）：现在云下载里没有剩余文件，多半是已经全搬进库了。
        // 只要库里还能对上那一包，就保持「已入库」，别改写成「入库失败」——台账说错比文件丢了更吓人。
        if (Number(rec.settledAt)) {
          const healed = await settleByLibrary(rec, '云下载已清空，库里已有').catch(() => null);
          if (healed) continue;
        }

        // 115 里已经没有这个离线任务、云下载里也没有文件 → 多半是你在 115 手动删了，这边同步移除，
        // 而不是傻等 45 分钟再标「入库失败」
        if (!t) {
          const miss = (Number(rec.missCount) || 0) + 1;
          if (miss >= 2 && ageH > 0.05) {          // 连续两轮（约 2 分钟）且任务不是刚提交的
            store.remove(rec.id);
            console.log('[队列] 115 里已删除，同步移除：', rec.title);
            continue;
          }
          store.upsert({ id: rec.id, missCount: miss, waitNote: '' });
          continue;
        }

        const waited = (Number(rec.waitCount) || 0) + 1;
        // 之前按「5 分钟一轮」算 6 轮，所以写 6；现在轮询改成 8–12 秒，
        // 6 轮只有一分钟，刚提交还没登记的任务会被误判失败。按 45 轮算约 6 分钟。
        const WAIT_LIMIT = 45;
        if (waited >= WAIT_LIMIT || ageH > 24) {
          store.upsert({ id: rec.id, state: 'settle_failed', failedAt: Date.now(), waitNote: '', settleError: '115 显示下载成功，但云下载里一直找不到文件（可能已被 115 删除或已手动移走）。可点「重试归档」再试一次' });
          console.log('[入库失败]', rec.title, '等了', waited, '轮都没找到文件');
        } else {
          store.upsert({ id: rec.id, waitCount: waited, waitNote: '' });
          if (waited <= 2 || waited % 10 === 0) console.log('[等待入库]', rec.title, msg);
        }
      } else {
        const transient = /115 接口繁忙|115 限流|稍后再试|429|405/i.test(msg);
        const retryN = Number(rec.settleRetryCount) || 0;
        const WAIT_MIN = [5, 10, 20, 360, 720, 1440];   // 3 次快重试 + 3 次慢重试
        if (transient && retryN < WAIT_MIN.length) {
          const waitMin = WAIT_MIN[retryN];
          const retryAt = Date.now() + waitMin * 60 * 1000;
          const waitTxt = waitMin >= 60 ? Math.round(waitMin / 60) + ' 小时' : waitMin + ' 分钟';
          store.upsert({
            id: rec.id, state: 'settle_failed', failedAt: Date.now(), waitNote: '', settleError: msg,
            settleTransient: true, settleRetryCount: retryN + 1, settleRetryAt: retryAt,
          });
          console.log('[归档重试]', rec.title, '115 忙，' + waitTxt + '后自动重试（第 ' + (retryN + 1) + '/6 次）');
        } else {
          store.upsert({
            id: rec.id, state: 'settle_failed', failedAt: Date.now(), waitNote: '', settleTransient: false,
            settleError: transient ? '115 接口繁忙，已自动重试 6 次仍失败；可点「重试归档」再试，或换版本' : msg,
          });
          console.log('[入库失败]', rec.title, transient ? '115 忙，自动重试 6 次仍失败' : msg);
        }
      }
    }
    await N.sleep(400);
  }
}

// ---------------- 订阅追更 ----------------

// 把落点摊平成文件列表（目录最多递归两层）
async function flattenItems(items, depth = 0) {
  const out = [];
  for (const it of items) {
    if (it.fid) { out.push(it); continue; }
    if (depth >= 2) continue;
    try {
      const inner = await N.listAll(String(it.cid), { gap: 250 });
      out.push(...(await flattenItems(inner, depth + 1)));
    } catch (e) { /* 读不到就算了 */ }
  }
  return out;
}

// 数一个文件夹里已有多少集
async function countEps(folderCid) {
  const rows = await N.listAll(String(folderCid));
  const files = rows.filter((x) => x.fid);
  for (const d of rows.filter((x) => !x.fid).slice(0, 4)) {
    try {
      const inner = await N.listAll(String(d.cid), { gap: 200 });
      files.push(...inner.filter((x) => x.fid));
    } catch (e) { /* 忽略 */ }
    await N.sleep(200);
  }
  return subLib.maxEpsOf(files);
}

// 找订阅对应的影视库文件夹；记录失效就按名字重建
async function subFolderCid(s, ph) {
  if (s.folderCid) {
    try {
      await N.listAll(String(s.folderCid), { gap: 120 });
      return String(s.folderCid);
    } catch (e) { /* 文件夹没了，往下重建 */ }
  }
  const dir = s.dir || '剧集';
  let dirCid = ph.dirs[dir];
  if (!dirCid) dirCid = await N.mkdir(ph.libCid, dir);
  const rows = await N.listAll(dirCid, { gap: 200 });
  const want = subLib.norm(s.folder || s.title);
  const hit = rows.find((x) => !x.fid && subLib.norm(x.n) && (
    subLib.norm(x.n) === want || subLib.norm(x.n).startsWith(want) || want.startsWith(subLib.norm(x.n))
  ));
  if (hit) {
    subLib.update(s.id, { folderCid: String(hit.cid) });
    return String(hit.cid);
  }
  const name = s.folder || P.folderName({ title: s.title, year: s.year, season: s.season, resolution: s.quality });
  const cid = await N.mkdir(dirCid, name);
  if (cid) {
    subLib.update(s.id, { folderCid: String(cid), folder: name });
    return String(cid);
  }
  const again = await N.listAll(dirCid, { gap: 200 });
  const hit2 = again.find((x) => !x.fid && x.n === name);
  if (hit2) {
    subLib.update(s.id, { folderCid: String(hit2.cid) });
    return String(hit2.cid);
  }
  throw new Error('创建订阅文件夹失败：' + name);
}

const SUB_CHECKING = new Set();

async function checkSub(s) {
  if (SUB_CHECKING.has(s.id)) return { ok: false, msg: '正在检查中' };
  SUB_CHECKING.add(s.id);
  try { return await doCheckSub(s); } finally { SUB_CHECKING.delete(s.id); }
}

async function doCheckSub(s) {
  const out = { id: s.id, title: s.title, ok: true, eps: s.eps, latest: s.eps, newEps: 0, found: 0, pick: null, started: false, msg: '' };

  // 资源站不支持多词搜索，只能搜片名；准确性靠后面的年份/集数校验兜
  let r = null;
  try { r = await S.search(s.title, { limit: 100 }); } catch (e) { r = null; }
  if (!r) {
    subLib.update(s.id, { lastCheck: Date.now(), lastMsg: '搜索失败' });
    return { ...out, ok: false, msg: '搜索失败' };
  }

  const cands = (r.items || []).filter((x) => x.magnet && x.siteId && subLib.matchTitle(x.title, s));
  out.found = cands.length;
  if (!cands.length) {
    subLib.update(s.id, { lastCheck: Date.now(), lastMsg: '没搜到匹配资源' });
    return { ...out, msg: '资源站没搜到匹配的资源' };
  }

  cands.forEach((x) => {
    x.epsEst = subLib.epsFromTitle(x.title);
    x.qs = subLib.qualityScore(x.title, s);
    x.yearHit = subLib.yearHit(x.title, s.year);
  });

  // 同名不同版（真人版 / 动画版）常靠标题年份区分：只在这一组里挑，全都没年份才看全部
  const topYear = Math.max(...cands.map((x) => x.yearHit));
  const pool = cands.filter((x) => x.yearHit === topYear);
  pool.sort((a, b) => (b.epsEst - a.epsEst) || (b.qs - a.qs) || (b.seeders - a.seeders));

  // 取集数最高的几个去详情页核实真实文件数（通常第一个就够）
  let best = null;
  let checked = 0;
  for (const c of pool) {
    if (checked >= 3) break;
    if (best && best.verified && best.latest <= s.eps) break;  // 已经验证过，且确实没新集
    checked++;
    let d = null;
    try { d = await site.btDetail(c.siteId); } catch (e) { d = null; }
    await N.sleep(300);

    // 详情页的 pText 是官方「片名 + 年份」，真人版和动画版常靠这个区分开
    if (d && d.ok && d.pText) {
      const pt = P.parsePText(d.pText);
      if (pt.year && s.year && Math.abs(pt.year - s.year) > 1) continue;
      const npt = subLib.norm(pt.title), nst = subLib.norm(s.title);
      if (npt && nst && !npt.includes(nst) && !nst.includes(npt)) continue;
    }

    const real = d && d.ok ? subLib.epsRangeOf(d.files) : { max: 0, min: 0, count: 0 };
    const latest = Math.max(c.epsEst, real.max);
    // 包里从第几集开始：接不上（比如已有 30 集，包从 125 起）多半是别的版本/别的季
    const gap = s.eps > 0 && real.min > s.eps + 1;
    const cand = { ...c, latest, fileCount: real.count || 0, verified: !!(d && d.ok), gap, minEp: real.min, pText: (d && d.pText) || '' };
    if (!best) best = cand;
    else if (cand.gap !== best.gap) { if (!cand.gap) best = cand; }
    else if (cand.latest > best.latest) best = cand;
    else if (cand.latest === best.latest && cand.qs > best.qs) best = cand;
    if (best && best.latest > s.eps && !best.gap) break;
  }

  if (!best) {
    subLib.update(s.id, { lastCheck: Date.now(), lastMsg: '没有可用的包' });
    return { ...out, msg: '没有可用的包' };
  }

  out.latest = best.latest;
  out.pick = {
    title: best.title, hash: best.hash, magnet: best.magnet, siteId: best.siteId,
    quality: best.quality, size: best.size, latest: best.latest, verified: best.verified,
    minEp: best.minEp, gap: best.gap,
  };

  if (best.latest <= s.eps) {
    subLib.update(s.id, { lastCheck: Date.now(), lastLatest: best.latest, lastMsg: `已是最新（${best.latest} 集）` });
    out.msg = `已是最新（${best.latest} 集）`;
    return out;
  }

  out.newEps = best.latest - s.eps;
  if (out.newEps > 0) NOTIF.add(s.id, s.title, best.latest, { foundTitle: best.title, msg: out.msg, uid: s.ownerUid || '' });

  // 首次订阅 / 集数暴涨 / 集号接不上：都不自动下，先让人看一眼
  const needConfirm = s.eps === 0 || out.newEps > 100 || !!best.gap;
  if (s.mode === 'notify' || needConfirm) {
    let why;
    if (s.eps === 0) why = `首次入库：共 ${best.latest} 集，等你确认`;
    else if (best.gap) why = `包从第 ${best.minEp} 集起，和你已有的 ${s.eps} 集接不上（可能是别的版本或别的季），等你确认`;
    else if (out.newEps > 100) why = `一次多出 ${out.newEps} 集（到第 ${best.latest} 集），疑似合集或跨季，等你确认`;
    else why = `发现新集（第 ${best.latest} 集），等你确认`;
    subLib.update(s.id, {
      lastCheck: Date.now(), lastLatest: best.latest,
      pending: { eps: best.latest, at: Date.now(), title: best.title, pick: out.pick },
      lastMsg: why,
    });
    subLib.log(s.id, { type: 'found', eps: best.latest, msg: best.title });
    out.msg = why;
    out.needConfirm = true;
    return out;
  }

  // 自动模式：直接提交下载（同一批还在下就别重复提交）
  if (s.pending && s.pending.hash && Date.now() - (s.pending.at || 0) < 40 * 60 * 1000) {
    out.msg = `第 ${s.pending.eps} 集的包正在下载，稍后自动入库`;
    return out;
  }
  const g = await grabSub(s, best);
  out.started = g.ok;
  out.msg = g.ok
    ? (g.dup ? `第 ${best.latest} 集这一包已经在 115 队列里，下完自动归档` : `发现第 ${best.latest} 集，已开始下载`)
    : '提交下载失败：' + g.msg;
  if (!g.ok) subLib.update(s.id, { lastCheck: Date.now(), lastMsg: out.msg });
  return out;
}

async function grabSub(s, pick) {
  // 提交前先按 hash 查三处：台账里已经入库的、台账里还在队列的、115 离线任务里已经存在的。
  // 115 在任务完成后会把记录清掉，如果不拦，追更会把同一个种子重新下一遍，云下载里就多出一整包。
  const wantHash = btihOf(pick.magnet) || String(pick.hash || '').toLowerCase();
  if (wantHash) {
    const prior = store.all().filter((r) => String(r.hash || '').toLowerCase() === wantHash);
    const done = prior.find((r) => r.state === 'done' && r.fid);
    if (done) {
      let full = false;
      try {
        const inner = await N.listAll(String(done.fid));
        full = videoRows(inner).length >= Number(pick.latest || 0);
      } catch (e) { /* 读不到目录就按台账集数判断 */ }
      if (!full && Number(done.episodes || 0) >= Number(pick.latest || 0)) full = true;
      if (full) {
        subLib.update(s.id, {
          eps: Math.max(Number(s.eps) || 0, Number(pick.latest) || 0),
          lastCheck: Date.now(), lastLatest: pick.latest, pending: null,
          lastMsg: `这一包已入库（${done.finalName || done.title}），不重复下载`,
        });
        return { ok: true, hash: wantHash, dup: true, already: true };
      }
    }
    const queued = prior.find((r) => ['pending', 'downloading', 'settling'].includes(r.state));
    if (queued) {
      subLib.update(s.id, {
        lastCheck: Date.now(), lastLatest: pick.latest,
        pending: { hash: wantHash, eps: pick.latest, at: Date.now(), title: pick.title, pick },
        lastMsg: '这一包已经在队列里了，下完自动归档（不用重复提交）',
      });
      return { ok: true, hash: wantHash, dup: true, attached: true };
    }
    try {
      const tl = await allOfflineTasks();
      const t = tl.find((x) => String(x.hash || '').toLowerCase() === wantHash);
      if (t) {
        const st = Number(t.status);
        const tDone = st === 2 || /成功/.test(String(t.statusText || '')) || Number(t.percent) >= 99.5;
        store.upsert({
          id: wantHash, hash: wantHash, title: pick.title,
          siteId: pick.siteId || '', magnet: pick.magnet,
          quality: pick.quality || '', size: pick.size || 0,
          subId: s.id, subEps: s.eps, targetEps: pick.latest,
          state: tDone ? 'settling' : 'pending', percent: Number(t.percent) || 0,
          addedAt: Date.now(), offlineName: String(t.name || ''),
        });
        subLib.update(s.id, {
          lastCheck: Date.now(), lastLatest: pick.latest,
          pending: { hash: wantHash, eps: pick.latest, at: Date.now(), title: pick.title, pick },
          lastMsg: tDone ? '这一包 115 已经下完，正在归档' : '这一包已经在 115 队列里，下完自动归档',
        });
        return { ok: true, hash: wantHash, dup: true, attached: true, task: true };
      }
    } catch (e) { /* 任务列表拿不到就继续走正常提交 */ }
  }

  let g = await N.offlineAdd(pick.magnet);
  let hash = g.ok ? String(g.hash || pick.hash || '').toLowerCase() : '';
  let dup = false;
  if (!g.ok) {
    const msg = String(g.msg || '');
    // 115 说「任务已存在 / 请勿输入重复的链接地址」= 这一包本来就在下载队列里（常见于
    // 一键入库和追更挑到同一个种子）。这不是失败：找到那条任务挂上来，下完照样自动归档。
    if (/已存在|重复|duplicate/i.test(msg)) {
      dup = true;
      try {
        const tl = await allOfflineTasks();
        const bt = (m) => { const x = /btih:([0-9a-zA-Z]+)/i.exec(String(m || '')); return x ? x[1].toLowerCase() : ''; };
        const want = bt(pick.magnet) || String(pick.hash || '').toLowerCase();
        const hit = tl.find((t) => String(t.url || '') === String(pick.magnet)) ||
                    (want ? tl.find((t) => String(t.hash || '').toLowerCase() === want) : null) ||
                    tl.find((t) => pick.hash && String(t.hash || '').toLowerCase() === String(pick.hash).toLowerCase());
        if (hit) hash = String(hit.hash || '').toLowerCase();
      } catch (e) { /* 拿不到任务列表就按名字记账 */ }
      if (!hash) hash = String(pick.hash || '').toLowerCase();
    } else {
      return { ok: false, msg };
    }
  }
  if (!hash) hash = 'sub_' + Date.now().toString(36);
  store.upsert({
    id: hash, hash,
    title: pick.title,
    siteId: pick.siteId || '',
    magnet: pick.magnet,
    quality: pick.quality || '',
    size: pick.size || 0,
    subId: s.id,
    subEps: s.eps,
    targetEps: pick.latest,
    state: 'pending',
    percent: 0,
    addedAt: Date.now(),
  });
  const note = dup ? `这一包已经在 115 队列里了，下完自动归档（不用重复提交）` : `发现第 ${pick.latest} 集，下载中`;
  subLib.update(s.id, {
    lastCheck: Date.now(),
    lastLatest: pick.latest,
    pending: { hash, eps: pick.latest, at: Date.now(), title: pick.title, pick },
    lastMsg: note,
  });
  subLib.log(s.id, { type: 'download', eps: pick.latest, msg: pick.title });
  return { ok: true, hash, dup };
}

// 订阅包的增量入库：只把「集号 > 已有集数」的搬进原文件夹，重复集删掉
async function settleIncrement(rec, pk, ph) {
  const s = subLib.get(rec.subId);
  if (!s) throw new Error('订阅记录不存在');
  const target = await subFolderCid(s, ph);
  const files = await flattenItems(pk.items);
  const meta = { title: s.title, year: s.year, season: s.season || 1 };

  const add = [], junk = [], subs = [];
  for (const f of files) {
    if (P.isVideo(f.n) && !P.isSample(f.n)) {
      const ep = P.episodeOf(f.n);
      if (ep && ep.ep > s.eps) add.push({ f, ep: ep.ep });
      else junk.push(f);
    } else if (P.isSub(f.n)) {
      subs.push(f);
    } else {
      junk.push(f);
    }
  }
  // 一个视频都没认出来，多半还在落地，别急着删
  if (!files.some((f) => P.isVideo(f.n) && !P.isSample(f.n))) {
    throw new Error('包里的视频还没落地，稍后自动重试');
  }

  let moved = 0, renamed = 0;
  const done = [];
  const epName = new Map();   // 集号 → 入库后的文件名
  // 目标文件夹里已有的文件名，撞名的不再搬（防止同一集存两份）
  const exist = new Set();
  try {
    const rows = await N.listAll(target, { gap: 150 });
    rows.filter((x) => x.fid).forEach((x) => exist.add(x.n));
  } catch (e) { /* 读不到就不做去重 */ }

  for (const x of add) {
    const to = P.episodeName(meta, x.ep, s.season || 1, P.extOf(x.f.n));
    if (exist.has(to)) { junk.push(x.f); continue; }
    if (to !== x.f.n) {
      const r = await N.rename(String(x.f.fid), to);
      if (r) renamed++;
      await N.sleep(320);
    }
    const ok = await N.moveMany([String(x.f.fid)], target);
    if (ok) {
      moved++;
      done.push({ ep: x.ep, name: to });
      epName.set(x.ep, to);
      exist.add(to);
    }
    await N.sleep(360);
  }

  // 有该搬的却一个都没搬进去，说明目标文件夹出了问题，别当成成功
  if (add.length && !moved) {
    throw new Error('新集搬不进影视库（文件夹可能被移动或删掉了），稍后重试');
  }

  // 外挂字幕跟着同集视频一起进去，没有对应视频的就丢掉
  for (const f of subs) {
    const ep = P.episodeOf(f.n);
    const base = ep && epName.get(ep.ep);
    if (!base) { junk.push(f); continue; }
    const to = base.replace(/\.[a-z0-9]{2,5}$/i, P.extOf(f.n));
    if (exist.has(to)) { junk.push(f); continue; }
    if (to !== f.n) {
      await N.rename(String(f.fid), to);
      await N.sleep(300);
    }
    const ok = await N.moveMany([String(f.fid)], target);
    if (ok) exist.add(to);
    else junk.push(f);
    await N.sleep(320);
  }

  // 搬完清掉重复集/样片/字幕，再清掉 115 自己建的临时文件夹
  for (const x of junk) {
    if (!x.fid && !x.cid) continue;
    try { await N.trash(String(x.f.fid || x.cid)); } catch (e) { /* 忽略 */ }
    await N.sleep(280);
  }
  for (const it of pk.items) {
    if (it.fid) continue;
    try { await N.trash(String(it.cid)); } catch (e) { /* 忽略 */ }
    await N.sleep(280);
  }

  const maxEp = done.reduce((a, b) => Math.max(a, b.ep), s.eps);
  subLib.update(s.id, {
    eps: maxEp,
    lastCheck: Date.now(),
    lastLatest: maxEp,
    pending: null,
    lastMsg: done.length ? `已更新到第 ${maxEp} 集` : '这轮没有新集',
  });
  subLib.log(s.id, { type: 'done', eps: maxEp, msg: `新增 ${done.length} 集` });
  markLiveDirty(3000);

  const rec2 = store.upsert({
    id: rec.id, hash: rec.hash, title: rec.title, subId: s.id,
    state: 'done', percent: 100, waitNote: '',
    finalName: s.folder || s.title, dir: s.dir, mode: 'increment',
    fileCount: done.length, episodes: done.length, renamed,
    newEps: done.map((x) => x.ep),
    moved: moved > 0, settledAt: Date.now(),
  });
  return { ...rec2, packNote: `订阅增量：新增 ${done.length} 集`, subEps: maxEp };
}

// 轮询所有到期订阅
let SUB_BUSY = false;
async function subTick(onlyId, force) {
  if (SUB_BUSY) return { ok: false, msg: '上一轮检查还没结束', items: [] };
  SUB_BUSY = true;
  try {
    const st = getSettings();
    const gapH = Math.max(1, Number(st.subIntervalH) || 6);
    const now = Date.now();
    const list = subLib.all().filter((s) => s.enabled);
    const out = [];
    for (const s of list) {
      if (onlyId && s.id !== onlyId) continue;
      if (!onlyId && !force) {
        // 正在下载的不重复提交
        if (s.pending && s.pending.hash && now - (s.pending.at || 0) < 40 * 60 * 1000) continue;
        if (now - (s.lastCheck || 0) < gapH * 3600 * 1000) continue;
      }
      try {
        out.push(await checkSub(s));
      } catch (e) {
        subLib.update(s.id, { lastCheck: Date.now(), lastMsg: '检查出错：' + e.message });
        out.push({ id: s.id, ok: false, msg: e.message });
      }
      await N.sleep(1500);
    }
    return { ok: true, checked: out.length, items: out };
  } finally {
    SUB_BUSY = false;
  }
}

// ---------------- 每日热门自动入库 ----------------

let DAILY_BUSY = false;
// 每日推荐只下正常正片：几百 KB / 几十 MB 的基本是样片、字幕包、空壳文件夹。
// 选种时先挡一道，归档时再挡一道，避免“911KB 的电影”进影视库。
const MIN_DAILY_BYTES = 100 * 1024 ** 2;
const MIN_SETTLE_VIDEO_BYTES = 30 * 1024 ** 2;

// 每日任务开始/中途的健康探针：用一部一定能查到的老片，确认资源站搜索链路真的活着。
// 只看「能不能搜到、能不能拿到磁力」，不因为列表偶尔缺体积（size）就误判整站挂掉；
// 大小留到挑种/下载前再卡（DAILY_PICK.usable 同一套口径）。
async function dailySearchProbe() {
  const notes = [];
  for (const q of ['琅琊榜', '庆余年']) {
    try {
      // 手动找片与每日推荐共用同一套搜索层：列表 hash 被资源站藏起来时只带 siteId，
      // 以前这里硬性要求 x.magnet，导致搜索明明有结果却被判“无响应”，整轮任务直接停摆。
      const r = await S.search(q, { pages: 1, timeoutMs: 4500, limit: 10 });
      const rows = (r && r.items) || [];
      const base = rows.filter((x) => DAILY_PICK.usable(x));
      const direct = base.filter((x) => x.magnet);
      if (direct.length) return { ok: true, count: base.length, via: 'magnet', notes: (r && r.notes) || [] };
      const pending = base.find((x) => x.siteId);
      if (pending) {
        // 只带 siteId 的结果还要验证“按需取磁力”也活着，搜索 + 取磁力两步都通才算健康
        const rm = await site.resMagnet(pending.siteId, { timeoutMs: 6000 }).catch(() => null);
        if (rm && rm.ok && rm.magnet) {
          return { ok: true, count: base.length, via: 'siteId', notes: (r && r.notes) || [] };
        }
        notes.push(`${q}：有结果，但按需取磁力失败（${(rm && rm.msg) || '无返回'}）`);
        continue;
      }
      notes.push(rows.length ? `${q}：搜到 ${rows.length} 条，但没有可用磁力/资源页` : `${q}：搜索返回 0 条`);
    } catch (e) {
      notes.push(`${q}：${e.message || '搜索异常'}`);
    }
  }
  return { ok: false, count: 0, notes };
}

// 推荐的年份：优先 year，其次上映日期 release，最后从片名里的 (2026) 取
function itemYearOf(x) {
  if (!x) return 0;
  const y = Number(x.year) || 0;
  if (y >= 1900 && y <= 2035) return y;
  const rel = String(x.release || '').match(/(?:19|20)\d{2}/);
  if (rel) {
    const ry = Number(rel[0]);
    if (ry >= 1900 && ry <= 2035) return ry;
  }
  const py = Number((C.parse(String(x.name || '')) || {}).year) || 0;
  return py >= 1900 && py <= 2035 ? py : 0;
}

// 拿一个片名去搜，挑综合最优的种子（具体匹配与按需磁力在 lib/daily-pick.js，
// 和手动找片共用 search.js + site.resMagnet 同一条链路）
const bestTorrent = (name, want4k, yearHint, opt) => DAILY_PICK.bestTorrent(name, want4k, yearHint, opt);

// 生成推荐清单（不下载）
// 下载前最后一道查重：直接问 115「全盘有没有这部」（不限于影视库，
// 所以你在网盘别处手动存过的也能查到），命中就跳过，不重复占空间
async function ownedOnDisk(name, yearHint) {
  const kw = C.cleanTitle(String(name || '')).trim();
  if (!kw) return null;
  const hits = await N.searchFiles(kw, 40).catch(() => []);
  if (!hits.length) return null;
  const idx2 = DUP.buildIndex(hits.map((h) => ({ id: h.id, name: h.name, dir: '', size: 0 })));
  const l = DUP.lookup(idx2, name, yearHint ? String(yearHint) : '');
  return l.level ? (l.hits[0] || null) : null;
}

async function makeDailyPlan(opts = {}) {
  const st = DAY.settings();
  // 展示清单仍是 60 条；真正下载时允许后台多拉一些候选，避免 60 条里
  // 一大半是 115 已有任务/没种子，结果 400GB 只提交了 100 多 GB。
  const planLimit = Math.max(60, Math.min(120, Number(opts.limit) || 60));
  const displayLimit = Math.min(60, planLimit);
  const wantPages = Math.max(2, Math.min(4, Number(st.pages) || 2), planLimit > 60 ? 4 : 2);
  const reviewLimit = Math.min(80, planLimit);
  const lib = LIVE.cache || loadLive() || { items: [] };
  // 「已有的东西」不只是一张表：库里、回收站（刚删的别立刻又推回来）、
  // 正在下的队列、以及每日台账，全都要算，否则就会重复下、白占空间
  const ownedNames = [];
  const ownedYears = new Map(); // 归一化片名 → 明确出现过的年份（同名不同年不算已有）
  const pushName = (n, yearHint) => {
    const v = String(n || '').trim();
    if (!v) return;
    ownedNames.push(v);
    const key = HOT.norm(C.cleanTitle(v));
    if (!key) return;
    const built = Number((C.parse(v) || {}).year) || 0;
    const hinted = Number(yearHint) || 0;
    const y = (built >= 1900 && built <= 2035) ? built : ((hinted >= 1900 && hinted <= 2035) ? hinted : 0);
    if (!y) return;
    if (!ownedYears.has(key)) ownedYears.set(key, new Set());
    ownedYears.get(key).add(String(y));
  };
  (lib.items || []).forEach((x) => pushName(x.name, x.year));
  (lib.trash || []).forEach((x) => pushName(x.name, x.year));
  try {
    store.all().forEach((r) => {
      if (r.state === 'failed' || r.state === 'deleted') return;
      pushName(r.finalName, r.year); pushName(r.title, r.year); pushName(r.pText, r.year);
    });
  } catch (e) { /* 忽略 */ }
  // 115 官方回收站里的（你刚删掉的）也别马上又推回来
  try {
    const ring = await N.rbList().catch(() => []);
    (ring || []).forEach((x) => pushName(x.name, x.year));
  } catch (e) { /* 忽略 */ }
  // 115 离线任务里已经有的也算“已有”：以前只查库里/台账，任务还在下载时
  // 会被再次选中，提交后 115 回“任务已存在”，白白占掉候选名额。
  // 必须读全量（历史任务可达几百条），只翻两页会让后半段老片漏进候选池。
  try { (await allOfflineTasks()).forEach((x) => pushName(x.name, x.year)); } catch (e) { /* 取不到就退回其它查重来源 */ }
  const libNames = ownedNames.map((n) => HOT.norm(C.cleanTitle(n)));
  const idx = libIndex();
  let ownedSkip = 0;

  // 候选池：默认多平台综合（豆瓣口碑 + 猫眼院线 + B站内容量），
  // 也可以只用豆瓣热门、或退回资源站「最近更新」
  let cands;
  if (st.recoSource === 'site') {
    cands = await HOT.candidates({ pages: wantPages, dirs: st.dirs });
  } else if (st.recoSource === 'douban') {
    cands = await RECO.candidates({ pages: wantPages }).catch(() => []);
  } else {
    cands = await RECS.candidates({ pages: wantPages }).catch(() => []);
  }
  // 拿不到（风控/断网）就逐级退回，别让今天的推荐直接变空
  if (!cands.length && st.recoSource !== 'site') {
    cands = await RECO.candidates({ pages: wantPages }).catch(() => []);
  }
  if (!cands.length) cands = await HOT.candidates({ pages: wantPages, dirs: st.dirs });

  const dirAllow = Array.isArray(st.dirs) && st.dirs.length ? st.dirs : null;
  const taste = DAY.getTaste();
  // 按账号归并观看记录：谁看过、谁没看、没看的人偏好哪个分类
  const watch = WATCH.build(USERS.all());
  // 给「因为你看过 X」找一部家里最近看过的同分类片名（只做推荐理由，不改评分）
  const watchSeeds = {};
  watch.active.forEach((p) => {
    p.items.forEach((it) => {
      const d = String(it.dir || '');
      if (!d) return;
      if (!watchSeeds[d] || (Number(it.lastAt) || 0) > (Number(watchSeeds[d].lastAt) || 0)) {
        watchSeeds[d] = { name: it.name || '', lastAt: Number(it.lastAt) || 0 };
      }
    });
  });
  // 收藏也是真信号：收藏最多的分类小幅加分
  const favDirs = {};
  let favTotal = 0;
  try {
    Object.values(favs.map() || {}).forEach((f) => {
      const d = String((f && f.dir) || '').trim();
      if (!d) return;
      favDirs[d] = (favDirs[d] || 0) + 1;
      favTotal++;
    });
  } catch (e) { /* 收藏读不到就不加这项 */ }
  const favShare = (d) => (favTotal ? (favDirs[d] || 0) / favTotal : 0);
  // 「不感兴趣」：点过的这部直接跳过，同分类/同题材的软降权
  const disStats = DAY.dislikeStats ? DAY.dislikeStats() : { dirs: {}, genres: {}, total: 0 };
  let dislikeSkip = 0;
  let watchedSkip = 0;
  let repeatedSkip = 0;
  // 整批候选都没有评分（比如退回站内、且站内不再带豆瓣分）时，就别按「没评分」扣分
  const anyRated = cands.some((x) => x.douban || x.imdb);
  const out = [];
  const cinemaWaiting = []; // 在映新片：就算今天没搜到种子，也要稳稳留在「等片源」里
  const seen = new Set();
  for (const x of cands) {
    const k = HOT.norm(x.name);
    if (seen.has(k)) continue;
    seen.add(k);
    // 用户关掉了某类（比如只看电影），就别推那类
    if (dirAllow && x.dir && !dirAllow.includes(x.dir)) continue;
    // 点过「不感兴趣」的这部以后不再推（同分类/同题材只在下面降权，不一刀切）
    if (DAY.disliked && DAY.disliked(x.name)) { dislikeSkip++; continue; }
    // 已有就别再下：库里 / 回收站 / 队列 / 台账 任一处有同名同季的都算
    // 同名但年份明确对不上的（悲惨世界 2026 vs 2012）不算已有，交给下面正常推荐
    const candYear = itemYearOf(x);
    if (HOT.inLibrary(x, libNames, ownedYears) || DUP.lookup(idx, x.name, candYear ? String(candYear) : '').level) { ownedSkip++; continue; }
    if (x.onShow && String(x.dir || '') === '电影' && x.name) {
      cinemaWaiting.push({
        name: x.name, year: candYear, release: x.release || '', dir: x.dir || '电影',
        cover: x.cover || '', onShow: true, why: '院线在映，等片源',
      });
    }
    const ws = watch.statsOf(x.name);
    const watchedN = ws ? ws.watchers.size : 0;
    const finishedN = ws ? ws.finishers.size : 0;
    const coverN = watch.coverageCount;
    // 全家有观看记录的账号都看完的，直接从推荐池剔掉；只看了一半不算看完，不硬删。
    // 刚注册还没看过东西的账号先不参与覆盖判断，避免它把所有老片重新捞回来。
    if (coverN > 0 && finishedN >= coverN) { watchedSkip++; continue; }
    let sc = HOT.score(x, taste);
    if (!anyRated && !x.douban && !x.imdb) sc += 22;
    // 多平台综合分：口碑是主项，声量只做微调；「流量片」在候选池里已经被剔掉
    if (x.badge) sc += RECS.bonus(x);
    // 全家都碰过但还没全看完的，降权，不占前排
    if (coverN > 0 && watchedN >= coverN) sc -= 12;
    // 只剩一个人没看时，不硬删：降权，并且 7 天内不再重复占推荐位
    const unseenN = coverN > 0 ? Math.max(0, coverN - watchedN) : 0;
    if (unseenN <= 1 && coverN >= 3) {
      if (DAY.recoAge(x.name) < 7 * 24 * 3600 * 1000) { repeatedSkip++; continue; }
      sc -= 18;
    }
    // 没看的人里喜欢这个分类的越多，越往前排；8 个人爱看动画，动画自然更容易进
    // 「真正看完/收藏」比「搜过的词」更重：观看亲和力提高，收藏分类再加一点。
    sc += Math.min(30, watch.unseenAffinity(ws, x.dir || '') * 10);
    // 全家长期观看量也计入分类权重；不能因为推给「已经看过的人」就完全忽略他们的口味
    sc += Math.min(16, watch.dirShare(x.dir || '') * 24);
    sc += Math.min(10, favShare(x.dir || '') * 24);
    // 点过「不感兴趣」的同分类/同题材软降权，让它们自然靠后
    const genresOfX = Array.isArray(x.genres) ? x.genres : [];
    if (disStats.total && DAY.dislikePenalty) sc -= DAY.dislikePenalty(x.dir || '', genresOfX);
    if (sc < Number(st.minScore)) continue;
    out.push({
      ...x, score: Number(sc.toFixed(2)),
      watch: {
        total: watch.activeCount, watched: watchedN,
        unseen: Math.max(0, watch.activeCount - watchedN),
        finished: finishedN, coverage: coverN,
      },
    });
  }
  out.sort((a, b) => b.score - a.score);

  // 分类保底不能在这里做：这里只排分数，后面口碑还会重排一次，
  // 先塞进来的电影会被“口碑未知”挤到最后。保底放到口碑之后、取前 60 条之前。

  // 第二道筛子：评论口碑。不能只查全局前 80 条，否则排在 80 名之后的电影
  // 永远拿不到口碑，最后被当成“未知”压死。这里按分类轮流取前面若干条，
  // 保证电影 / 剧集 / 动画各有一个公平的检查窗口。
  const catsForReview = (dirAllow && dirAllow.length
    ? dirAllow
    : [...new Set(out.map((x) => String(x.dir || '')))])
    .filter(Boolean);
  const reviewSet = [];
  const reviewSeen = new Set();
  const perCatReview = Math.max(1, Math.ceil(reviewLimit / Math.max(1, catsForReview.length)));
  for (const d of catsForReview) {
    let n = 0;
    for (const x of out) {
      if (reviewSet.length >= reviewLimit) break;
      if (n >= perCatReview) break;
      if (String(x.dir || '') === d && !reviewSeen.has(x)) {
        reviewSeen.add(x);
        reviewSet.push(x);
        n++;
      }
    }
    if (reviewSet.length >= reviewLimit) break;
  }
  for (const x of out) {
    if (reviewSet.length >= reviewLimit) break;
    if (!reviewSeen.has(x)) { reviewSeen.add(x); reviewSet.push(x); }
  }

  const tier = (x) => {
    const v = x.rep && x.rep.verdict;
    return v === 'good' ? 0 : v === 'unknown' ? 1 : v === 'mixed' ? 2 : 3;
  };
  let repMeta = { checked: 0, good: 0, bad: 0, unknown: 0, mixed: 0, total: 0, webChecked: 0 };
  try {
    repMeta = await REP.enrich(reviewSet, { max: reviewLimit });
    const kept = [];
    for (const x of out) {
      if (x.rep && x.rep.verdict === 'bad') continue;
      if (x.rep) {
        x.score = Number((x.score + REP.adjust(x.rep) + freshBoost(x)).toFixed(2));
      }
      kept.push(x);
    }
    out.length = 0;
    Array.prototype.push.apply(out, kept);
    out.sort((a, b) => tier(a) - tier(b) || b.score - a.score);
  } catch (e) {
    repMeta.error = e.message;
    out.sort((a, b) => tier(a) - tier(b) || b.score - a.score);
  }

  function freshBoost(x) {
    const y = itemYearOf(x);
    if (!y) return 0;
    const cy = new Date().getFullYear();
    if (y >= cy) return 12;
    if (y >= cy - 1) return 8;
    if (y >= cy - 2) return 2;
    return -8;
  }

  // 院线位：豆瓣高分榜会把正在上映的新片压到几十名开外（它们往往还没豆瓣分），
  // 这里挑「被压下去的在映片」提前，最多 2 部；已经在前 12 的不动，别挤掉真正的高分片
  try {
    const squeezed = out
      .map((x, i) => ({ x, i }))
      .filter((o) => o.i >= 12 && o.x.onShow && o.x.rep && o.x.rep.verdict === 'good' && !RECS.rejected(o.x) && ((o.x.maoyan >= 9.2) || (o.x.quality >= 7.2)))
      .slice(0, 2);
    squeezed.forEach((o, k) => {
      const cur = out.indexOf(o.x);
      out.splice(cur, 1);
      out.splice(Math.min(out.length, 3 + k), 0, o.x);
    });
  } catch (e) { /* 院线位失败不影响正常排序 */ }

  // 最终 60 条按分类保底：先按分类拿够保底位，再用剩下的高分候选补满。
  // 这样页面上的 60 条就不会被某一类全占，后台仍保留最多 120 条给下载循环补配额。
  const catsForPlan = (dirAllow && dirAllow.length
    ? dirAllow
    : [...new Set(out.map((x) => String(x.dir || '')))])
    .filter(Boolean);
  const balanced = DALPLAN.balance(out, {
    st, cats: catsForPlan, displayLimit, planLimit, tier,
  });
  // 把「推荐指数 232」换成一句人话理由（卡片显示短句，详情显示完整版）
  const reasonCtx = { watchSeeds, year: new Date().getFullYear() };
  (balanced.list || []).forEach((x) => {
    try {
      const r = DAILY_REASON.reasonFor(x, reasonCtx);
      x.reasonShort = r.short;
      x.reasonLong = r.long;
    } catch (e) { /* 理由生成失败不影响推荐 */ }
  });
  return {
    list: balanced.list,
    ownedSkip,
    dislikeSkip,
    repMeta: { ...repMeta, catMin: balanced.catMin, displayLimit },
    watchMeta: { accounts: watch.activeCount, coverage: watch.coverageCount, watchedSkip, repeatedSkip },
    waiting: cinemaWaiting,
  };
}

// ---------- 精确清理：只删本工具自动入库的那几条 ----------
// 铁律：
//   1. 只认台账（DAY.autoList）里记录过的 id/名称，用户自己的东西一条都不碰
//   2. 动手前先给回收站拍快照，快照里的 rid 一律不许出现在清理名单里
//   3. 每次只删「刚被自己移进回收站」的那一条，删完立刻核对 rid 是否消失
//   4. 星标（收藏夹）永不清
const SEC = require('./lib/secret');

function sameTitle(a, b) {
  const n = (s) => String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');
  const x = n(a), y = n(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

// 把台账里的条目移进回收站，并返回它自己那条的 rid
async function trashiTracked(it, pid) {
  const t0 = Math.floor(Date.now() / 1000) - 5;   // 只认「刚刚」出现的那条
  const ok = await N.trash(String(it.id), pid).catch(() => false);
  if (!ok) return { ok: false, why: '移入回收站失败' };
  trashStamp(String(it.id));     // 判重删除也是进回收站，保留期从这一刻算
  await N.sleep(900);
  const ring = await N.rbList().catch(() => null);
  if (!ring) return { ok: false, why: '回收站列表读不到' };
  return { ok: true, ring, t0 };
}

// 精确删除的引擎：传入「要删的条目」，逐条移入回收站→认出它自己的 rid→彻底删除
// 只删传进来的这些，回收站里原有的东西一律不碰（快照保护）
async function preciseDelete(list) {
  const pass = SEC.getPass();
  const out = [];

  // 上次没删干净的，接着删（那些 rid 是上一轮自己移进去的）
  let pend = SEC.pending();

  if (!list.length && !pend.length) return out;

  const ph = await playhouse().catch(() => ({ dirs: {} }));

  // 快照：此刻已在回收站里的，全部属于「用户的」，永不出现在清理名单
  let ring = await N.rbList().catch(() => null);
  if (!ring) { await N.sleep(900); ring = await N.rbList().catch(() => null); }
  if (!ring) return [{ ok: false, why: '回收站读不到（115 可能限流），等几秒再点一次' }];
  const protected0 = new Set(ring.map((x) => x.rid));

  const toClean = [];   // { rid, name, id, size, dir }
  const claimed = new Set();
  let ringCur = ring;
  // 订阅追更中的目录不删：删了追更会整部重下
  const subFolders = new Set(subLib.all().filter((s) => s.enabled !== false && s.folder).map((s) => s.folder));

  for (const it of list) {
    if (favs.has(it.id)) { out.push({ id: it.id, name: it.name, kept: true, why: '星标，保留' }); continue; }
    if (subFolders.has(it.name)) { out.push({ id: it.id, name: it.name, kept: true, why: '订阅追更中，保留' }); continue; }

    // 上一轮已经把它移进回收站但没删掉：直接认领那条，不用再移一次
    const pre = pend.find((p) => String(p.id) === String(it.id) && ringCur.some((x) => x.rid === String(p.rid)));
    if (pre) {
      claimed.add(String(pre.rid));
      toClean.push({ rid: String(pre.rid), name: it.name, id: String(it.id), size: it.size, dir: it.dir });
      pend = pend.filter((p) => String(p.rid) !== String(pre.rid));
      continue;
    }

    const pid = ph.dirs[it.dir] || '';
    const r = await trashiTracked(it, pid);
    if (!r.ok) { out.push({ id: it.id, name: it.name, ok: false, why: r.why }); continue; }
    ringCur = r.ring;

    // 只挑「刚才没有、现在出现」且名字对得上的那一条
    const fresh = r.ring.filter((x) => !protected0.has(x.rid) && !claimed.has(x.rid));
    // 名字对不上的兜底：只有「唯一新增」且确实是刚刚放进去的才敢认，防止误认用户的新条目
    const onlyFresh = fresh.length === 1 && fresh[0].dtime >= (r.t0 || 0) ? fresh[0] : null;
    const hit = fresh.find((x) => sameTitle(x.name, it.name)) || onlyFresh;
    if (!hit) { out.push({ id: it.id, name: it.name, ok: false, why: '回收站里找不到刚移入的这条' }); continue; }
    claimed.add(hit.rid);
    r.ring.forEach((x) => protected0.add(x.rid));   // 快照更新，后面的查漏只看新增
    toClean.push({ rid: hit.rid, name: it.name, id: String(it.id), size: it.size, dir: it.dir });
  }

  // 上一轮遗留的（仍确认还在回收站里的才认）
  const ringNow = new Set(ringCur.map((x) => x.rid));
  pend.filter((p) => ringNow.has(String(p.rid)) && !claimed.has(String(p.rid)))
    .forEach((p) => toClean.push({ rid: String(p.rid), name: p.name, id: String(p.id || ''), size: p.size, dir: p.dir }));
  SEC.savePending([]);

  if (!toClean.length) { if (out.some((x) => !x.ok)) markLiveDirty(3000); return out; }

  if (!pass) {
    // 没密钥：只能停在「已移入回收站」，先记账，配上密钥后下次接着删
    SEC.savePending(toClean.map((x) => ({ rid: x.rid, name: x.name, id: x.id, size: x.size, dir: x.dir, at: Date.now() })));
    toClean.forEach((x) => out.push({ id: x.id, name: x.name, ok: false, why: '缺少安全密钥，已停在回收站（未释放空间）' }));
    markLiveDirty(3000);
    return out;
  }

  // 独占删除，一次一批
  const res = await N.rbClean(toClean.map((x) => x.rid), pass);
  const gone = new Set(((await N.rbList().catch(() => [])) || []).map((x) => x.rid));

  const left = [];
  for (const x of toClean) {
    const ok = !gone.has(x.rid);
    if (ok) { if (x.id) DAY.untrack(x.id); liveRemove(x.id || x.rid); }
    else left.push({ rid: x.rid, name: x.name, id: x.id, size: x.size, dir: x.dir, at: Date.now() });
    out.push({ id: x.id, rid: x.rid, name: x.name, ok, size: x.size, dir: x.dir, released: ok ? x.size : 0, why: ok ? '' : (res.msg || '删除没生效') });
  }
  SEC.savePending(left);
  markLiveDirty(3000);
  return out;
}

// 台账对账：库里 / 回收站已经没有的条目，直接从台账里摘掉。
// 不然「已经删掉的东西」会一直挂在台账里，非要手点「彻底删除这批」才清（点了还提示"文件已不在库里"）。
// 用最后一次读到的库快照比对；快照之后才记进台账的条目不动，避免误删。
function reconcileLedger() {
  if (LIVE.dirty) return 0;                     // 刚改过库，等下一轮核对完再说
  const c = LIVE.cache || loadLive();
  if (!c || !Array.isArray(c.items)) return 0;
  const exist = new Set([...(c.items || []), ...(c.trash || [])].map((x) => String(x.id)));
  const builtAt = Number(c.at) || 0;
  let dropped = 0;
  for (const it of DAY.autoList()) {
    if (exist.has(String(it.id))) continue;
    if (builtAt && Number(it.at || 0) > builtAt) continue;
    DAY.untrack(it.id);
    dropped++;
  }
  if (dropped) console.log('[台账] 自动摘掉', dropped, '条已不存在的记录');
  return dropped;
}

// 台账补齐：下载完成后因为进程重启/旧代码没走 track，台账会漏记，
// 但下载队列里已经是 done + moved。按真实落库结果补回去，页面数量和影视库页签才对得上。
function syncAutoLedger() {
  const known = new Set(DAY.autoList().map((x) => String(x.id)));
  let added = 0;
  for (const r of store.all()) {
    if (!r.auto || r.state !== 'done' || !r.moved) continue;
    const id = String(r.fid || r.id || '');
    if (!id || known.has(id)) continue;
    DAY.track({
      id,
      name: r.finalName || r.title || r.pText || '',
      dir: r.dir || '',
      size: Number(r.size) || 0,
      batch: String(r.batch || ''),
    });
    known.add(id);
    added++;
  }
  if (added) console.log('[台账] 补记', added, '条已完成但没进台账的自动入库');
  return added;
}

// 清台账（每日任务用）：onlyBatch 指定批次（手动点「彻底删除这批」，立刻删，不看保留天数）；
// keepBatch 排除今天这批；自动清理按 settings.keepDays 判断，只清超过保留天数的旧批次。
// 正在看的（有播放进度）和星标一样转手动保留，不再自动清。
async function dailyPurge(onlyBatch, keepBatch) {
  const st = DAY.settings();
  const keepDays = DAY.clampKeepDays ? DAY.clampKeepDays(st.keepDays) : 1;
  const list = DAY.autoList().filter((x) => {
    if (keepBatch && String(x.batch) === String(keepBatch)) return false;
    if (onlyBatch) return String(x.batch) === String(onlyBatch);
    if (DAY.shouldPurgeBatch) return DAY.shouldPurgeBatch(x.batch, keepDays, dayStr());
    return true;
  });
  const batchOfId = new Map();
  list.forEach((x) => batchOfId.set(String(x.id), String(x.batch || onlyBatch || '')));
  let alive = list;
  const out = [];
  let watch = null;
  try { watch = WATCH.build(USERS.all()); } catch (e) { watch = null; }
  // 先处理「不能删的」：星标和正在看的都转为手动保留，不管缓存新不新都要保护
  const candidates = [];
  const keepManual = (it, why, recAuto) => {
    DAY.untrack(it.id);
    const rec = store.all().find((r) => String(r.fid) === String(it.id) || String(r.id) === String(it.id));
    if (rec) store.upsert({ id: rec.id, auto: recAuto });
    out.push({ ok: false, name: it.name, id: it.id, why });
  };
  list.forEach((it) => {
    // 星标了 = 你要留着：转成手动内容，计入容量配额，不再被每日任务自动清
    if (favs.has(String(it.id))) { keepManual(it, '已收藏，转为手动保留（不再自动清理）', false); return; }
    // 正在看/看过一点的（进度 ≥20% 或看了 5 分钟）也不要删，转手动保留
    const ws = watch
      ? (typeof watch.statsOfLoose === 'function' ? watch.statsOfLoose(it.name) : watch.statsOf(it.name))
      : null;
    if (ws && ws.watchers && ws.watchers.size) {
      keepManual(it, '有人正在看，转为手动保留（不再自动清理）', false);
      return;
    }
    candidates.push(it);
  });
  // 台账里记过、但库里已经找不到的（被手动删 / 移走 / 已被清空）：直接从台账移除。
  // 否则每次清理都要拿空 id 去撞一遍 115，既慢又容易触发限流（表现就是「点了没反应」）。
  const c = LIVE.cache;
  if (c && !LIVE.dirty && liveAge() < 10 * 60 * 1000) {
    const exist = new Set([...(c.items || []), ...(c.trash || [])].map((x) => String(x.id)));
    alive = [];
    for (const it of candidates) {
      if (!exist.has(String(it.id))) {
        DAY.untrack(it.id);
        out.push({ ok: false, name: it.name, id: it.id, why: '已从台账移除（文件已不在库里）' });
        continue;
      }
      alive.push(it);
    }
  } else {
    alive = candidates;
  }
  const result = out.concat(await preciseDelete(alive));
  // 清理成功后记一条「已删除，仅保留记录日志」的批次日志（和活台账分开，最多留最近 30 批）。
  // 收藏/正在看保留、删除失败的不记成已删除，它们仍留在活台账里等下次处理（或已转手动）。
  try {
    const groups = new Map();
    result.forEach((x) => {
      if (!x || !x.id) return;
      const b = batchOfId.get(String(x.id));
      if (!b) return;
      const dropped = !!(x.why && /已从台账移除/.test(String(x.why)));
      if (!(x.ok || dropped)) return;
      if (!groups.has(b)) groups.set(b, { batch: b, count: 0, size: 0, dropped: 0, items: [] });
      const g = groups.get(b);
      if (x.ok) { g.count++; g.size += Number(x.size) || 0; }
      if (dropped) g.dropped++;
      g.items.push({ name: x.name || '', size: Number(x.size) || 0, ok: !!x.ok, why: dropped ? (x.why || '') : '' });
    });
    for (const g of groups.values()) {
      try { DAY.recordPurge(g); } catch (e) { /* 日志写失败不影响清理结果 */ }
    }
  } catch (e) { /* 忽略 */ }
  return result;
}

// 本地日期（东八区）：batch 一律按本机日期算。以前用 toISOString 的 UTC 日期，
// 0:00–8:00 之间跑出来的批次会算成「昨天」，导致同一天可能连跑两轮、上一批也清不干净
function dayStr(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

async function dailyRun(opts = {}) {
  if (DAILY_BUSY) return { ok: false, msg: '上一轮任务还没结束' };
  DAILY_BUSY = true;
  const st = DAY.settings();
  const batch = dayStr();
  const wantQuota = Math.max(1, Number(st.quotaGB) || 5120) * 1024 ** 3;
  const existing = store.all().filter((r) => r.auto && String(r.batch) === batch);
  const resume = !!(opts.resume || existing.length);
  const log = { batch, purged: [], added: [], skipped: [], totalSize: 0, actualSize: 0, switchExtra: 0, resumed: resume };
  try {
    // 先做搜索链路健康检查，再清上一批。源挂了时宁可不跑，也不能把昨天
    // 已经下好的推荐清空、今天又补不回来。
    const probe = await dailySearchProbe();
    if (!probe.ok) {
      log.error = '资源站搜索当前不可用，今天没有清理上一批，也没有入库';
      log.shortReason = `搜索探针不通${probe.notes.length ? '：' + String(probe.notes[0]).slice(0, 80) : ''}`;
      DAY.saveRun({ ...log, status: 'error', finishedAt: Date.now() });
      return { ok: false, msg: log.error, ...log };
    }
    // 等片源队列里超过 30 天的自动移出，避免名单越滚越大
    try { log.waitingPruned = DAY.waitingPrune(30); } catch (e) { /* 忽略 */ }
    // 1) 先把旧日期的自动入库清掉（只删自己下的那几条，星标豁免）。
    // 不管今天这一批是全新开跑还是续跑，都要清旧台账：否则前一天漏清的条目
    // 会一直挂在页面上，直到下一轮成功开跑才消失。
    if (st.purgePrev !== false) {
      log.purged = await dailyPurge(null, batch);
      log.freed = (log.purged || []).reduce((a, x) => a + (x.ok ? (Number(x.size) || 0) : 0), 0);
    }
    if (resume) {
      // 续跑：今天的批次已经有提交记录，不能重下一遍，也不能重新把上一批当“今天”清掉。
      // 计划额度只算还没释放的记录；实际体积和换源追加单独记，换源不重新扣 400GB。
      log.added = existing.map((r) => ({
        name: r.pText || r.finalName || r.title || '',
        size: plannedSizeOf(r),
        actualSize: Number(r.size) || 0,
        plannedReleased: !!r.plannedReleased,
        quality: r.quality || '',
      }));
      log.totalSize = existing.reduce((a, r) => a + (r.plannedReleased ? 0 : plannedSizeOf(r)), 0);
      log.actualSize = existing.reduce((a, r) => a + (Number(r.size) || 0), 0);
      log.switchExtra = existing.reduce((a, r) => a + Math.max(0, Number(r.switchDelta) || (Number(r.size) || 0) - plannedSizeOf(r)), 0);
      log.resumedAt = Date.now();
    }

    // 2) 生成今天的推荐；续跑优先用今天已经保存的清单，避免清单变化后重复提交
    let plan;
    const savedPlan = DAY.get().plan;
    if (resume && savedPlan && savedPlan.batch === batch && Array.isArray(savedPlan.items) && savedPlan.items.length) {
      plan = savedPlan.items;
      log.candidates = plan.length;
      log.ownedSkip = savedPlan.ownedSkip;
      log.dislikeSkip = savedPlan.dislikeSkip || 0;
      log.rep = savedPlan.rep;
    } else {
      // 展示清单还是 60 条；下载循环多拿一些候选补配额，避免 60 条里有大量
      // “115 已有任务/没种子”时，400GB 只提交了 100 多 GB 就停。
      const planRes = await makeDailyPlan({ limit: 120 });
      plan = planRes.list;
      log.candidates = plan.length;
      log.ownedSkip = planRes.ownedSkip;
      log.dislikeSkip = planRes.dislikeSkip || 0;
      log.rep = planRes.repMeta;
      // 所有在映新片（包括没进今天 120 条候选的）都记进「等片源」，不靠每天重排碰运气
      try { if (planRes.waiting && planRes.waiting.length) DAY.waitingSync(planRes.waiting); } catch (e) { /* 忽略 */ }
      DAY.setPlan(plan.slice(0, 60), { batch, ownedSkip: planRes.ownedSkip, dislikeSkip: planRes.dislikeSkip || 0, rep: planRes.repMeta, watch: planRes.watchMeta });
    }

    if (opts.planOnly) {
      DAY.setLastRun({ ...log, waitingCount: (DAY.waitingList ? DAY.waitingList().length : 0), planOnly: true, status: 'done' });
      return { ok: true, planOnly: true, ...log, waitingCount: (DAY.waitingList ? DAY.waitingList().length : 0), plan: plan.slice(0, 60) };
    }

    // 续跑时保存的展示清单只有 60 条；如果今天还没凑满配额，再补一轮候选。
    // 这一步只补下载队列，页面仍显示原来的 60 条推荐。
    if (resume && plan.length < 120 && log.totalSize < wantQuota) {
      try {
        const moreRes = await makeDailyPlan({ limit: 120 });
        const have = new Set(plan.map((x) => nmKey(x.name)));
        const more = (moreRes.list || []).filter((x) => !have.has(nmKey(x.name)));
        if (more.length) {
          plan = plan.concat(more);
          log.candidates = plan.length;
        }
      } catch (e) { /* 补候选失败不阻断已提交的批次 */ }
    }

    // 每提交一条就把进度写回 lastRun。以前只在整轮结束时写，进程被 watchdog
    // 中途重启，页面就会一直显示上一轮，今天的 400GB 也永远续不上。
    const persist = (status) => {
      try {
        DAY.setLastRun({
          batch, status, resumed: resume, startedAt: log.startedAt || Date.now(),
          added: log.added, totalSize: log.totalSize, actualSize: log.actualSize, switchExtra: log.switchExtra,
          candidates: log.candidates || 0, ownedSkip: log.ownedSkip || 0,
          quotaUsed: log.quotaUsed || 0, freeBefore: log.freeBefore || 0,
          note: log.note || '', resumedAt: log.resumedAt || 0,
          waitingCount: (DAY.waitingList ? DAY.waitingList().length : 0),
        });
      } catch (e) { /* 进度写失败不阻断下载 */ }
    };
    log.startedAt = Date.now();
    persist('running');

    // 没密钥就别下新的：删不掉旧的，只会把网盘撑满
    if (st.purgePrev !== false && !SEC.getPass()) {
      log.error = '回收站密钥没设置，旧片删不掉，今天先不下';
      DAY.saveRun({ ...log, status: 'error' });
      return { ok: false, msg: '先去填「回收站密钥」（6 位数字），否则清不掉上一批、空间只出不进', ...log };
    }

    // 3) 实际能下多少：取「设定配额」与「剩余空间 − 保留余量」的较小值
    const sp = await N.space().catch(() => null);
    const reserve = Math.max(100, Number(st.reserveGB) || 200) * 1024 ** 3;
    let quota = wantQuota;
    if (sp && sp.remain) {
      const canUse = Math.max(0, sp.remain - reserve);
      quota = Math.min(wantQuota, canUse);
      log.freeBefore = sp.remain;
      log.quotaUsed = quota;
      if (quota < wantQuota) log.note = '剩余空间不够，今天只下 ' + (quota / 1024 ** 3).toFixed(0) + 'GB';
    }

    // 4) 逐条转存
    const cap = AUTO_SWITCH_CAP_MAX;
    let used = log.totalSize;
    let emptyStreak = 0;
    // 和 lib/daily.js 的 waitingKey 用同一个归一化，避免片名里带引号/标点时对不上号
    const waitKey = (s) => {
      try { return DAY.recoKey ? DAY.recoKey(s) : nmKey(s); } catch (e) { return nmKey(s); }
    };
    const todayNames = new Set(existing.map((r) => waitKey(r.pText || r.finalName || r.title || '')));
    // 115 的“任务已存在”是按种子 hash 判的，光按片名查重挡不住；
    // 先把当前离线任务 hash 取回来，命中就不再重复提交。
    // 同样要读全量：历史任务远超 200 条时，只翻两页会漏判、白提交一次再被 115 拒。
    const taskHashes = new Set();
    try { (await allOfflineTasks()).forEach((t) => { if (t.hash) taskHashes.add(String(t.hash).toLowerCase()); }); } catch (e) { /* 取不到就退回片名查重 */ }

    // 等片源队列：每天先重试一批（最多 30 部；想看的一部都不落），不占候选名额，出源就自动补下
    const WAITING_RETRY_MAX = 30;
    const cyNow = new Date().getFullYear();
    const isFreshItem = (it) => !!(it && (it.onShow || it.isNew || itemYearOf(it) >= cyNow));
    const waitingKeys = new Set((DAY.waitingList ? DAY.waitingList() : []).map((w) => waitKey(w.name)));
    const rememberWaiting = (item, why) => {
      const k = waitKey(item.name);
      if (!k) return;
      try {
        if (waitingKeys.has(k)) {
          DAY.waitingTouch(item.name, { why });
        } else {
          DAY.waitingAdd({
            name: item.name, year: itemYearOf(item), release: item.release || '', dir: item.dir || '',
            cover: item.cover || '', onShow: !!item.onShow, why,
          });
          // 当天这次失败也算一次尝试，页面不会出现“没搜到种子但已搜 0 次”
          DAY.waitingTouch(item.name, { why });
          waitingKeys.add(k);
        }
      } catch (e) { /* 等片源记录失败不影响主流程 */ }
    };
    const forgetWaiting = (name) => {
      const k = waitKey(name);
      if (!k) return;
      try { DAY.waitingTouch(name, { ok: true }); } catch (e) { /* 忽略 */ }
      waitingKeys.delete(k);
    };
    const waitAll = (DAY.waitingList ? DAY.waitingList() : []).slice();
    const waitRank = (a, b) => (Number(a.lastTry) || 0) - (Number(b.lastTry) || 0)
      || (Number(a.tries) || 0) - (Number(b.tries) || 0)
      || (Number(a.addedAt) || 0) - (Number(b.addedAt) || 0);
    const waitIsWant = (w) => !!(w && (w.want || w.source === 'want'));
    // 院线在映片每周搜一次就行：刚上映基本没源，天天搜白占普通重试名额（想看的照旧优先）。
    const WAIT_ONSHOW_GAP = 7 * 24 * 3600 * 1000;
    const waitOnShowDue = (w) => {
      if (!w || !w.onShow) return true;
      const lt = Number(w.lastTry) || 0;
      return !lt || (Date.now() - lt >= WAIT_ONSHOW_GAP);
    };
    const wantRows = waitAll.filter(waitIsWant).sort(waitRank);
    const otherRows = waitAll.filter((w) => !waitIsWant(w))
      .filter(waitOnShowDue)
      .sort(waitRank);
    const retryRows = wantRows.concat(otherRows.slice(0, Math.max(0, WAITING_RETRY_MAX - wantRows.length)));
    const queue = [];
    const queued = new Set();
    retryRows.forEach((w) => {
      const k = waitKey(w.name);
      if (!k || queued.has(k) || todayNames.has(k)) return;
      queue.push({
        ...w, _waiting: true, year: Number(w.year) || 0, release: w.release || '',
        onShow: !!w.onShow, dir: w.dir || '电影',
      });
      queued.add(k);
    });
    plan.forEach((it) => {
      const k = waitKey(it.name);
      // 等片源已在上面优先排过，清单里同名项跳过，避免等待片被挤到清单后面才重试
      if (k && queued.has(k)) return;
      queue.push(waitingKeys.has(k) ? { ...it, _waiting: true } : it);
      if (k) queued.add(k);
    });
    log.waitingTried = 0;

    for (const item of queue) {
      if (used >= quota) break;
      if (log.added.length >= 60) break;
      const itemKey = waitKey(item.name);
      if (todayNames.has(itemKey)) {
        log.skipped.push({ name: item.name, why: '本批已经提交过' });
        continue;
      }
      const candYear = itemYearOf(item);
      const wasWaiting = !!item._waiting || waitingKeys.has(itemKey);
      if (item._waiting) log.waitingTried = (log.waitingTried || 0) + 1;
      // 二次查重：直接问 115 全盘有没有这部（防止清单生成后你又手动存了/并发重复）
      const exists = await ownedOnDisk(item.name, candYear);
      if (exists) {
        log.skipped.push({ name: item.name, why: '库里已有（' + String(exists.name).slice(0, 40) + '）' });
        log.ownedSkip = (log.ownedSkip || 0) + 1;
        forgetWaiting(item.name);
        continue;
      }
      const best = await bestTorrent(item.name, item.quality === '4K', candYear);
      await N.sleep(700);
      if (!best) {
        log.skipped.push({ name: item.name, why: '没搜到种子' });
        if (wasWaiting || isFreshItem(item)) rememberWaiting(item, '没搜到种子');
        emptyStreak++;
        // 连续 5 部都空返回时再探一次真实的搜索链路：如果探针也空，
        // 说明不是这几部没资源，而是资源站挂了，继续跑 120 次只会浪费时间和配额。
        if (emptyStreak >= 5 && log.added.length === 0) {
          const probe = await dailySearchProbe();
          if (!probe.ok) {
            log.error = '资源站连续空返回，任务已提前停止；上一批没有被清理';
            log.shortReason = `只凑到 ${(used / 1024 ** 3).toFixed(1)}GB：资源站连续空返回，疑似会话失效或接口异常`;
            break;
          }
          emptyStreak = 0;
        }
        continue;
      }
      emptyStreak = 0;
      const size = Number(best.size) || 0;
      if (size > cap) {
        log.skipped.push({ name: item.name, why: '单个超 150G' });
        if (wasWaiting || isFreshItem(item)) rememberWaiting(item, '片源超 150G 整包上限');
        continue;
      }
      if (size && size < MIN_DAILY_BYTES) {
        log.skipped.push({ name: item.name, why: '文件太小（疑似样片/字幕）' });
        if (wasWaiting || isFreshItem(item)) rememberWaiting(item, '只有小样/字幕包，等正片');
        continue;
      }
      if (size && used + size > quota) { log.skipped.push({ name: item.name, why: '超出今日配额' }); continue; }
      const bh = btihOf(best.magnet) || String(best.hash || '').toLowerCase();
      if (bh) {
        if (taskHashes.has(String(bh).toLowerCase())) {
          log.skipped.push({ name: item.name, why: '115 已有同名任务（同种子）' });
          forgetWaiting(item.name);
          continue;
        }
        const prior = store.all().find((r) => String(r.hash || '').toLowerCase() === bh &&
          ['done', 'pending', 'downloading', 'settling'].includes(r.state));
        if (prior) {
          log.skipped.push({ name: item.name, why: '同一包已在队列或库里，不重复提交' });
          forgetWaiting(item.name);
          continue;
        }
      }
      const g = await N.offlineAdd(best.magnet);
      if (!g.ok) {
        log.skipped.push({ name: item.name, why: g.msg || '提交失败' });
        // 本来在等待的、或今年新片/在映片，提交失败也留在队列里，下一轮接着补下
        if (wasWaiting || isFreshItem(item)) rememberWaiting(item, g.msg || '115 提交失败，等下次再试');
        continue;
      }
      store.upsert({
        id: g.hash || best.hash,
        hash: g.hash || best.hash,
        title: best.title,
        pText: item.name,
        siteId: best.siteId || '',
        magnet: best.magnet,
        quality: best.quality || item.quality || '',
        size,
        actualSize: size,
        plannedSize: size,
        plannedReleased: false,
        switchDelta: 0,
        state: 'pending',
        percent: 0,
        addedAt: Date.now(),
        auto: true,
        batch,
      });
      used += size;
      log.added.push({ name: item.name, size, actualSize: size, quality: best.quality || item.quality });
      log.totalSize = used;
      log.actualSize = (Number(log.actualSize) || 0) + size;
      todayNames.add(itemKey);
      forgetWaiting(item.name);
      persist('running');
      await N.sleep(1300);
    }
    // 没到配额就停：把原因写清楚，别让页面只显示“本批已提交 10 项”让人以为 400GB 失效。
    if (used < quota) {
      if (!log.skipped.length) {
        log.shortReason = `只凑到 ${(used / 1024 ** 3).toFixed(1)}GB：候选池已经跑完`;
      } else {
        const whyCount = {};
        const labelOf = (why) => {
          const s = String(why || '');
          if (/任务已存在|重复的链接|115 已有/.test(s)) return '115 已有同名任务';
          if (/没搜到种子/.test(s)) return '没搜到可用种子';
          if (/单个超/.test(s)) return '超过 150G 整包上限';
          if (/文件太小/.test(s)) return '文件太小（疑似样片/字幕）';
          if (/超出今日配额/.test(s)) return '超出今日配额';
          if (/同一包/.test(s)) return '同包已在队列';
          if (/库里已有/.test(s)) return '库里已有';
          if (/提交失败/.test(s)) return '115 提交失败';
          return s.slice(0, 20) || '其它原因';
        };
        log.skipped.forEach((s) => {
          const k = labelOf(s.why);
          whyCount[k] = (whyCount[k] || 0) + 1;
        });
        const top = Object.entries(whyCount).sort((a, b) => b[1] - a[1]).slice(0, 3)
          .map(([k, n]) => `${k} ${n} 部`).join(' · ');
        log.shortReason = `只凑到 ${(used / 1024 ** 3).toFixed(1)}GB：${top}`;
      }
    }
    const allEmpty = used === 0 && !log.added.length && log.skipped.length > 0
      && log.skipped.every((s) => /没搜到种子/.test(String(s.why || '')));
    if (allEmpty) {
      log.error = log.error || '整批候选都没有搜到可用种子，今天没有入库';
      log.shortReason = log.shortReason || '只凑到 0.0GB：资源站整批空返回，疑似会话失效或接口异常';
    }
    log.waitingCount = (DAY.waitingList ? DAY.waitingList().length : 0);
    DAY.saveRun({ ...log, status: allEmpty ? 'error' : 'done', finishedAt: Date.now() });
    return { ok: !allEmpty, ...log };
  } catch (e) {
    DAY.saveRun({ ...log, error: e.message, status: 'error' });
    return { ok: false, msg: e.message, ...log };
  } finally {
    DAILY_BUSY = false;
  }
}

// ---------------- 容量守则 / 回收站清理 ----------------

function fmtGB(n) { return (n / 1024 ** 4).toFixed(2) + ' TB'; }

// 超过上限就按「最早入库」顺序挑，星标不动；订阅启用中的目录也不动
// （订阅目录被清了的话，追更下次会把整部剧从头下一遍，纯属白费流量）
// 每日推荐自动入库的那批：它们由每日任务自己「次日清理」，不该占用你手动保留的配额
function autoLibSet() {
  const ids = new Set();
  const names = new Set();
  store.all().forEach((r) => {
    if (!r.auto || r.state !== 'done') return;
    if (r.fid) ids.add(String(r.fid));
    if (r.finalName) names.add(nmKey(r.finalName));
  });
  return { ids, names };
}

// 全家的「上次看某部是什么时候」：谁看过都算，合并成 id -> 最近一次观看时间
function watchTimes() {
  const dir = PATHS.p('db', 'progress');
  const map = new Map();
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (e) { return map; }
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) || {};
      (d.recent || []).forEach((x) => {
        const id = String((x && x.id) || '');
        const at = Number((x && x.at) || 0);
        if (id && at && at > (map.get(id) || 0)) map.set(id, at);
      });
    } catch (e) { /* 坏文件跳过 */ }
  }
  return map;
}

async function cleanPlan(ph, limitTB) {
  const st = getSettings();
  const limit = Math.round(Number(limitTB == null ? st.quotaTB : limitTB) * TB);
  const data = await ST.build(ph);
  const favMap = favs.map();
  const subMap = new Map();
  subLib.all().forEach((s) => { if (s.enabled !== false && s.folder) subMap.set(s.folder, s.title || s.folder); });

  // 容量守则只看「你自己保留的内容」：每日推荐那批单独算、单独清
  const auto = autoLibSet();
  const isAuto = (x) => auto.ids.has(String(x.id)) || auto.names.has(nmKey(x.name));
  const autoItems = data.items.filter(isAuto);
  const autoTotal = autoItems.reduce((a, x) => a + (Number(x.size) || 0), 0);
  const manualTotal = Math.max(0, data.total - autoTotal);
  const manual = data.items.filter((x) => !isAuto(x));

  // 收藏（星标）和追更中的整部永远不进清理池
  // 追更的排除不能只比 folder 完全同名：集文件往往叫「剧名 S01E03」，
  // 所以再按「条目名里含订阅剧名」兜一层，宁可多留不可误删
  const subKeys = [...subMap.values()].map((t) => nmKey(t)).filter(Boolean);
  const isSubItem = (x) => {
    if (subMap.get(x.name) || subMap.get(x.dir)) return true;
    const n = nmKey(x.name);
    return subKeys.some((t) => t && n.includes(t));
  };
  const pool = manual.filter((x) => !favMap[x.id] && !isSubItem(x));
  // 体积未知的先补算最老的几个（一次别太多，免得被 115 限流）
  const need = pool.filter((x) => !x.size).slice(0, 6);
  if (need.length) { try { await ST.fillSizes(need, 6); } catch (e) { /* 忽略 */ } }

  // 删除顺序：最久没看的先删；从没看过的按入库时间（115 文件时间）从旧到新
  const seen = watchTimes();
  const keyed = pool.map((x) => ({ x, w: seen.get(String(x.id)) || 0 }));
  keyed.sort((a, b) => (a.w || a.x.time || 0) - (b.w || b.x.time || 0));

  let cur = manualTotal;               // 从「手动保留」的体积开始算，不含每日推荐
  const plan = [];
  for (const k of keyed) {
    const it = k.x;
    if (cur <= limit) break;
    if (!it.size) continue;              // 算不出体积的先跳过，不敢乱删
    plan.push({ ...it, why: k.w ? '最久没看' : '最早入库', watchedAt: k.w || 0 });
    cur -= it.size;
    if (plan.length >= 80) break;
  }
  return {
    total: manualTotal,                  // 只算手动保留的（不含每日推荐）
    autoTotal,                           // 每日推荐那批占用，仅供参考
    allTotal: data.total,                // 影视库总体积
    autoCount: autoItems.length,
    limit,
    over: Math.max(0, manualTotal - limit),
    after: cur,
    plan,
    count: manual.length,
    noSize: pool.filter((x) => !x.size).length,
    incomplete: [...new Set(data.bad || [])],
    favCount: Object.keys(favMap).length,
    subGuard: [...subMap.entries()].map(([folder, title]) => ({ folder, title })),
    snap: ST.snapshot(),
  };
}

async function cleanRun(ph, plan) {
  const out = [];
  for (const it of plan) {
    let ok = false;
    try {
      const tc = await N.mkdirPath(ph.libCid, ['_回收站', it.dir || '未分类']);
      ok = await N.moveMany([it.id], tc);
      if (ok) {
        store.upsert({
          id: it.id,
          title: it.name,
          finalName: it.name,
          dir: it.dir,
          origDir: it.dir,
          state: 'deleted',
          deletedAt: Date.now(),
          size: it.size,
          autoClean: true,
        });
      }
    } catch (e) { ok = false; }
    out.push({ id: it.id, name: it.name, dir: it.dir, size: it.size, ok });
    await N.sleep(500);
  }
  out.filter((x) => x.ok).forEach((x) => liveRemove(x.id));
  markLiveDirty(2000);
  ST.clear();
  return out;
}

async function trashDir(ph) {
  const subs = await N.listAll(ph.libCid, { gap: 200 });
  const tr = subs.find((x) => !x.fid && /^_?回收站$/.test(String(x.n)));
  return tr ? String(tr.cid) : null;
}

// 回收站「进站时间」台账 ---------------------------------------------------
// 115 返回的 t 是文件自己的修改时间（可能是一年多前的片源），拿它算保留期，
// 刚删的片会当场被判「已到期」、5 分钟就被自动清掉，1 天的找回窗口等于没有。
// 所以进站这一刻本地记一笔，算保留期只认这笔；老数据没记录时按「第一次看到它」起算。
const TRASH_T_FILE = () => PATHS.p('db', 'trash-time.json');
let trashT = null;
function validTrashT(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function trashTLoad() {
  if (trashT) return trashT;
  try { trashT = JF.read(TRASH_T_FILE(), validTrashT) || {}; } catch (e) {
    console.log('[回收站] 进站时间台账损坏，暂用空表且不覆盖：' + e.message);
    trashT = {};
  }
  return trashT;
}
function trashTSave() {
  try { JF.write(TRASH_T_FILE(), trashT || {}, validTrashT); } catch (e) {
    console.log('[回收站] 进站时间台账保存失败：' + e.message);
  }
}
function trashStamp(id) {
  const k = String(id);
  const m = trashTLoad();
  m[k] = Math.floor(Date.now() / 1000);
  trashTSave();
  return m[k];
}
function trashUnstamp(id) {
  const k = String(id);
  const m = trashTLoad();
  if (m[k]) { delete m[k]; trashTSave(); }
}
function trashStart(id, recDeletedAt) {
  const k = String(id);
  const m = trashTLoad();
  if (m[k]) return Number(m[k]);
  const start = recDeletedAt ? Math.floor(Number(recDeletedAt) / 1000) : Math.floor(Date.now() / 1000);
  m[k] = start;
  trashTSave();
  return start;
}
function trashGC(keepMin) {
  const m = trashTLoad();
  const cut = Math.floor(Date.now() / 1000) - (Number(keepMin) || 1440) * 60 - 7 * 86400;
  let n = 0;
  Object.keys(m).forEach((k) => { if (Number(m[k]) < cut) { delete m[k]; n++; } });
  if (n) trashTSave();
  return n;
}
// 全量扫描成功后对账：已经不在影视库/回收站里的 id，进站时间不再需要
function pruneTrashStamps(c) {
  if (!c || !Array.isArray(c.items)) return 0;
  const ids = new Set([...(c.items || []), ...(Array.isArray(c.trash) ? c.trash : [])].map((x) => String(x.id)));
  const m = trashTLoad();
  let n = 0;
  Object.keys(m).forEach((k) => { if (!ids.has(String(k))) { delete m[k]; n++; } });
  if (n) trashTSave();
  return n;
}

// 回收站过期条目
async function trashPlan(ph, minutes, filterFn) {
  const keepMin = Number(minutes == null ? getSettings().trashKeepMin : minutes) || 1440;
  const keep = keepMin;
  const cid = await trashDir(ph);
  if (!cid) return { keep: keepMin, keepMin, items: [], total: 0 };
  const subs = await N.listAll(cid, { gap: 200 });
  const recByFid = {};
  store.all().forEach((r) => { if (r.fid) recByFid[String(r.fid)] = r; if (r.id) recByFid[String(r.id)] = r; });
  let items = [];
  const now = Date.now() / 1000;
  for (const s of subs.filter((x) => !x.fid)) {
    const rows = await N.listAll(s.cid, { gap: 200 });
    rows.forEach((x) => {
      const id = String(x.fid || x.cid);
      const rec = recByFid[id];
      const t = Number(x.te || x.t) || 0;
      const start = trashStart(id, rec && rec.deletedAt ? rec.deletedAt : 0);
      const left = Math.max(0, Math.ceil(start + keepMin * 60 - now));   // 剩余秒数
      items.push({ id, name: x.n, dir: s.n, parentCid: String(s.cid), size: Number(x.s) || 0, time: t, leftSec: left, leftDays: Math.ceil(left / 86400), expire: left <= 0 });
    });
    await N.sleep(200);
  }
  if (typeof filterFn === 'function') items = items.filter(filterFn);
  items.sort((a, b) => a.leftSec - b.leftSec);
  trashGC(keepMin);
  return { keep: keepMin, keepMin, items, expireCount: items.filter((x) => x.expire).length };
}

async function trashRun(ph, minutes, filterFn) {
  const p = await trashPlan(ph, minutes, filterFn);
  const out = [];
  const pass = SEC.getPass();
  // 有密钥时，先给 115 回收站拍个快照，之后只认「这一轮刚新增」的那几条，别误删库里其它东西
  const ring0 = pass ? await N.rbList().catch(() => null) : null;
  const prot = new Set((ring0 || []).map((x) => String(x.rid)));
  const t0 = Math.floor(Date.now() / 1000) - 5;
  const expired = p.items.filter((x) => x.expire);

  // 第一步：把到期的条目移进 115 回收站
  for (const it of expired) {
    const ok = await N.trash(it.id, it.parentCid);
    out.push({ id: it.id, name: it.name, ok, physical: false });
    if (ok) { liveRemove(it.id); trashUnstamp(it.id); }
    await N.sleep(600);
  }

  // 第二步：设了密钥的，直接把「刚移进去的那几条」彻底删除（当场释放空间）
  let cleaned = 0;
  if (pass && out.some((x) => x.ok)) {
    await N.sleep(900);
    const ring = await N.rbList().catch(() => null);
    if (ring) {
      const fresh = ring.filter((x) => !prot.has(String(x.rid)) && Number(x.dtime) >= t0);
      const hits = [];
      for (const x of out.filter((y) => y.ok)) {
        const hit = fresh.find((f) => sameTitle(f.name, x.name));
        if (hit) { hits.push(hit); prot.add(String(hit.rid)); x.rid = hit.rid; }
      }
      if (!hits.length && fresh.length === out.filter((y) => y.ok).length) fresh.forEach((f) => hits.push(f));
      if (hits.length) {
        const r = await N.rbClean(hits.map((x) => x.rid), pass);
        const gone = new Set(((await N.rbList().catch(() => [])) || []).map((x) => x.rid));
        if (r && r.ok) {
          for (const h of hits) {
            if (gone.has(String(h.rid))) continue;
            cleaned++;
            const row = out.find((y) => y.rid === String(h.rid));
            if (row) row.physical = true;
          }
        }
      }
    }
  }

  markLiveDirty(2000);
  return { keep: p.keep, removed: out.filter((x) => x.ok).length, physical: cleaned, items: out };
}

// ---------------- 路由 ----------------
// 片名归一化：用于「记录 ↔ 库条目」在 id 变了之后的兜底匹配
const nmKey = (s) => String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');

// 清掉「已入库但文件已经不在了」的记录（被手动删/被 115 清掉）。
// 只删 10 分钟前的记录，避免刚入库还没在目录里出现时被误删。
function pruneStaleRecords(c) {
  if (!c || !Array.isArray(c.items)) return 0;
  const all = [...(c.items || []), ...(c.trash || [])];
  const ids = new Set(all.map((x) => String(x.id)));
  const names = new Set(all.map((x) => nmKey(x.name)));
  let n = 0;
  const staleHash = [];
  store.all().forEach((r) => {
    if (r.state !== 'done') return;
    if (Date.now() - (Number(r.settledAt) || Number(r.addedAt) || 0) < 10 * 60 * 1000) return;
    const idHit = r.fid && ids.has(String(r.fid));
    const nameHit = r.finalName && names.has(nmKey(r.finalName));
    if (!idHit && !nameHit) {
      store.remove(r.id); n++;
      if (r.hash) staleHash.push(String(r.hash));
    }
  });
  // 文件已经不在片库了，115 离线任务列表里那条「下载成功」记录也别留着：
  // 否则隔一会儿再搜同一种子重下，115 会回“任务已存在，请勿输入重复的链接地址”。
  if (staleHash.length && N && typeof N.offlineClear === 'function') {
    setTimeout(() => {
      N.offlineClear(staleHash)
        .then((ok) => { if (ok) console.log('[记录清理] 已清掉旧离线任务记录', staleHash.length, '条'); })
        .catch(() => {});
    }, 100);
  }
  return n;
}

async function readLive() {
  const ph = await playhouse();
  const recByFid = {};
  const recByName = {};
  store.all().forEach((r) => {
    if (r.fid) recByFid[String(r.fid)] = r;
    if (r.id && !recByFid[String(r.id)]) recByFid[String(r.id)] = r;
    if (r.finalName) recByName[nmKey(r.finalName)] = r;
  });
    const favMap = favs.map();
    const sizeMap = {};
    if (ST.data && ST.data.items) ST.data.items.forEach((x) => { sizeMap[x.id] = x.size; });
    // 体积统计还没算齐时，先用上一轮的数值兜着，别把已有体积刷成 0
    const prevSize = {};
    ((LIVE.cache && LIVE.cache.items) || []).forEach((x) => { if (x.size) prevSize[x.id] = x.size; });

    const items = [];
    const failedDirs = [];
    let trashPartial = false;   // 回收站目录没读全时不清理进站时间，避免把还在回收站的条目误删
    LIVE.empty = LIVE.empty || {};
    const prevItems = (LIVE.cache && LIVE.cache.items) || [];
    LIVE.prog = { done: 0, total: Object.keys(ph.dirs).filter((d) => !/回收站/.test(d)).length, dir: '' };
    for (const [dir, cid] of Object.entries(ph.dirs)) {
      if (/回收站/.test(dir)) continue;
      // 给页面报进度：手动刷新要十几秒，以前只有一行「正在和网盘同步…」干等
      LIVE.prog.dir = dir;
      let rows = [];
      try { rows = await N.listAll(cid); } catch (e) { failedDirs.push(dir); LIVE.prog.done++; continue; }

      // 读到空、但上次这个分类明明有东西 —— 115 抽风（软限流）的概率远大于你真的清空了
      // 等一秒再读一次，还是空的话先用旧数据兜着，别让整个分类凭空消失
      if (!rows.length) {
        const prevRows = prevItems.filter((x) => x.dir === dir);
        if (prevRows.length) {
          await N.sleep(1200);
          rows = await N.listAll(cid).catch(() => []);
          if (!rows.length) {
            LIVE.empty[dir] = (LIVE.empty[dir] || 0) + 1;
            if (LIVE.empty[dir] < 3) {
              failedDirs.push(dir);
              items.push(...prevRows);
              LIVE.prog.done++;
              continue;
            }
          } else {
            LIVE.empty[dir] = 0;
          }
        }
      } else {
        LIVE.empty[dir] = 0;
      }

      rows.forEach((x) => {
        // .nfo / .txt / 海报图 / 字幕 这些是原盘/资源附带的说明文件，不是片子：
        // 以前直接塞进影视库，结果库里多出一堆「速度与激情10...nfo」，点开播放还 500。
        if (x.fid && SCRAPE.isSidecar(x.n)) return;
        const fid = String(x.fid || x.cid);
        // 115 改名/移动后 id 可能变，用最终片名再兜一层
        const rec = recByFid[fid] || recByName[nmKey(x.n)];
        items.push({
          id: fid,
          name: x.n,
          dir,
          isDir: !x.fid,
          size: Number(x.s) || sizeMap[fid] || prevSize[fid] || 0,
          time: Number(x.t) || 0,
          pickCode: x.pc || '',
          parentCid: String(cid),
          tracked: !!rec,
          star: !!favMap[fid],
          quality: rec ? rec.quality || '' : '',
          from: rec ? '本工具' : '历史',
          auto: !!(rec && rec.auto),          // 是否每日推荐自动入库
          batch: rec ? String(rec.batch || '') : '',
          toolDir: rec ? String(rec.dir || dir) : '',   // 入库时归到的分类
        });
      });
      LIVE.prog.done++;
    }

    // 回收站内容
    let trash = [];
    LIVE.prog.dir = '回收站';
    try {
      const tc = await trashDir(ph);
      if (tc) {
        const subs = await N.listAll(tc, { gap: 200 });
        const keepMin = Number(getSettings().trashKeepMin) || 1440;
        const nowS = Date.now() / 1000;
        for (const s of subs.filter((x) => !x.fid)) {
          const rs = await N.listAll(s.cid, { gap: 200 });
          rs.forEach((x) => {
            const t = Number(x.t) || 0;
            const rec = recByFid[String(x.fid || x.cid)];
            const start = trashStart(String(x.fid || x.cid), rec && rec.deletedAt ? rec.deletedAt : 0);
            trash.push({
              id: String(x.fid || x.cid),
              name: x.n,
              dir: s.n,
              isDir: !x.fid,
              size: Number(x.s) || 0,
              time: t,
              parentCid: String(s.cid),
              leftSec: Math.max(0, Math.ceil(start + keepMin * 60 - nowS)),
              leftDays: Math.max(0, Math.ceil((start + keepMin * 60 - nowS) / 86400)),
            });
          });
        }
      }
    } catch (e) { trashPartial = true; /* 回收站可能还没建，或这次没读全 */ }

    items.sort((a, b) => b.time - a.time);
    trash.sort((a, b) => b.time - a.time);
    const out = { ok: true, dirs: Object.keys(ph.dirs), items, trash, at: Date.now() };
    // 有目录没读出来（115 限流）就别污染缓存，直接把上次的给前端
    if (failedDirs.length) {
      const prev = LIVE.cache || loadLive();
      if (prev && prev.items && prev.items.length > items.length) {
        return { ...prev, ok: true, stale: true, msg: "「" + failedDirs.join("、") + "」这次没读到，先显示上次的数据（点刷新可重试）" };
      }
    }
    LIVE.cache = out; LIVE.at = Date.now(); LIVE.dirty = false;
    // 新入库 / 每日推荐加进来的片：自动排队找中文字幕（开关关着就只记录不跑）
    try { SUBQ.noteLibrary(out.items, prevItems); } catch (e) { console.log('[自动字幕] 排队失败：' + e.message); }
    // 剧集/动画：后台按集补字幕，用户点开时直接有现成的，不再等点按钮才搜
    try { SUBGUARD.noteLibrary(out.items); } catch (e) { console.log('[字幕守护] 排队失败：' + e.message); }
    // 片头/片尾：不管存量、每日推荐还是刚下载的新片，都自动入队提前识别
    try { INTRO_PRE.noteLibrary(out.items, prevItems); } catch (e) { console.log('[片头预热] 排队失败：' + e.message); }
    if (!failedDirs.length) {
      saveLive(out);
      // 全量扫描成功后，把所有跟着「条目是否存在」走的附属数据一起对账：
      // 私人片库、星标、继续观看、回收站进站时间、WebDAV 目录缓存、入库记录。
      // 失败分类和回收站没读全时只做入库记录清理（它本来就有 10 分钟保护），其余不动。
      try {
        const itemIds = new Set((out.items || []).map((x) => String(x.id)));
        if (PRIVATE && typeof PRIVATE.reconcile === 'function') PRIVATE.reconcile(out, { bump: false });
        const fsync = favs && typeof favs.reconcile === 'function' ? favs.reconcile(out) : { removed: 0, remapped: 0 };
        if (fsync.removed || fsync.remapped) {
          const fm = favs.map();
          out.items.forEach((x) => { x.star = !!fm[String(x.id)]; });
        }
        const recN = typeof PROG.pruneRecent === 'function' ? PROG.pruneRecent(itemIds) : 0;
        const stampN = trashPartial ? 0 : pruneTrashStamps(out);
        const davN = typeof DAVDIRS.pruneLive === 'function' ? DAVDIRS.pruneLive(new Set(out.items.map((x) => String(x.id)))) : 0;
        if (fsync.removed || fsync.remapped) {
          console.log('[数据同步] 收藏清理', fsync.removed, '条 / 同片改id迁移星标', fsync.remapped, '条');
        }
        if (recN || stampN || davN) {
          console.log('[数据同步] 继续观看清理', recN, '条 / 回收站时间戳清理', stampN, '条 / WebDAV目录缓存清理', davN, '条');
        }
      } catch (e) { console.log('[数据同步] 附属数据对账失败：' + e.message); }
      const pruned = pruneStaleRecords(out);
      if (pruned) console.log('[记录清理] 已入库但文件不在库里，移除记录', pruned, '条');
    }
    return out;
}


// 搜不到时的自救：重试 → 作品库纠错（打错字/别名）→ 匹配模式降级 → 英文源 TPB 兜底
// 返回的 r 上可能带 corrected / suggest / retried
let SEARCH_PROG = null;   // 当前这次搜索的实时进度：哪个源跑完了、已经拿到几条

// 搜索结果不再做全局关键词过滤：原 SEARCH_JUNK / SEARCH_NON_VIDEO / SEARCH_UNSAFE
// 和 isSearchJunk() 已移除。这里只负责合并多源结果并按 magnet/hash 去重。
function mergeSearchItems(...groups) {
  const seen = new Set();
  const out = [];
  for (const arr of groups) {
    for (const x of (arr || [])) {
      if (!x) continue;
      const k = String(x.magnet || x.hash || (x.title || '') + '|' + (x.size || ''));
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(x);
    }
  }
  return out;
}

async function findWithFix(q, opt = {}) {
  // 搜索结果没出来之前，前端靠这个知道「现在在干嘛」：哪个源出完了、已经拿到几条
  SEARCH_PROG = { at: Date.now(), q, items: [], srcs: {}, note: '正在问资源站' };
  const progKeyOf = (x) => String((x && (x.hash || x.magnet || x.title)) || '');
  const pushProg = (arr) => {
    if (!SEARCH_PROG || SEARCH_PROG.q !== q) return;
    const seen = new Set(SEARCH_PROG.items.map(progKeyOf));
    (arr || []).forEach((x) => {
      const k = progKeyOf(x);
      if (!x || !k || seen.has(k)) return;
      seen.add(k);
      SEARCH_PROG.items.push(x);
    });
  };
  const progress = (ev) => {
    if (!SEARCH_PROG || SEARCH_PROG.q !== q) return;
    const firstPage = (Number(ev.page) || 1) === 1;
    // 状态文字只按第 1 页写，避免多页并行时互相覆盖；
    // 但每个源、每一页拿到的条目都立刻推给前端，谁先回谁先显示。
    if (ev.phase === 'wave' && firstPage) SEARCH_PROG.note = '正在并行搜你配置的磁力源';
    else if (ev.phase === 'begin' && firstPage) {
      SEARCH_PROG.srcs[ev.src] = { state: 'run' };
      SEARCH_PROG.note = '正在搜 ' + ev.src;
    } else if (ev.phase === 'done') {
      if (firstPage) {
        SEARCH_PROG.srcs[ev.src] = { state: 'ok', got: ev.got };
        SEARCH_PROG.note = '已问完 ' + ev.src;
      }
      if (ev.items && ev.items.length) pushProg(ev.items);
    }
  };
  const sSearch = (qq, oo) => {
    const base = oo || opt;
    const use = Object.assign({}, base, {
      onSite: (v) => {
        if ((Number(base.fromPage) || 1) !== 1) return;
        const arr = (v && v.items) || [];
        if (!arr.length) return;
        pushProg(arr);
        if (SEARCH_PROG && SEARCH_PROG.q === qq) {
          SEARCH_PROG.note = `资源站已回 ${arr.length} 条，先给你看，正在补磁力`;
        }
      },
    });
    return S.search(qq, use);
  };

  // 意图识别只保留两类：本地别名表（同步、零延迟）和明确的「XX主演/合集」演员查询。
  // 普通片名（哪怕只有 2、5 个字）一律原词直搜，不再送豆瓣探测——那是短词搜索变慢的元凶。
  const aliasHit = REL.aliasOf(q);
  const suffixIntent = /合集|全集|作品|系列|主演|演的|的电影|电视剧/.test(q);
  const needIntent = !aliasHit && suffixIntent;
  const intent = aliasHit ? { kind: 'alias', query: aliasHit, name: aliasHit } : null;

  // 「XX主演/合集」这种词先认演员再按作品搜；普通片名直接开跑。
  let activeIntent = intent;
  if (needIntent) {
    try {
      const celeb = await REL.resolve(q).catch(() => null);
      if (celeb && celeb.kind === 'celebrity') activeIntent = celeb;
    } catch (e) { /* 探测失败就当普通片名 */ }
  }

  // 磁力源和资源站从同一时刻启动。旧顺序是「await 资源站全部页/详情补全 → 才发磁力」，
  // 资源站一慢，磁力源明明 1 秒能回也要跟着等，首屏就只能看读秒。
  // 这里只改启动顺序，最后仍然合并资源站 + 磁力源，结果集合不变。
  const reqFrom = Math.max(1, Number(opt.fromPage) || 1);
  const reqPages = Math.max(1, Number(opt.pages) || 1);
  const magPages = reqFrom === 1 ? Math.max(reqPages, 2) : reqPages;  // 首屏多探一页，后续严格一页一批
  const sitePromise = activeIntent
    ? Promise.resolve({ items: [], notes: [], used: {} })
    : sSearch(q, opt).catch((e) => ({ items: [], notes: [], used: {}, error: e.message }));

  // 不再给磁力源设 7 秒总预算。每个源自己有自己的请求超时，
  // 到点只放弃这一个源，不会把还没回的其他源一起切掉。
  // 需要临时收紧时仍可由调用方显式传 magBudgetMs，不传就不设总截止时间。
  const magBudget = Number(opt.magBudgetMs) > 0
    ? Math.max(3000, Math.min(20000, Number(opt.magBudgetMs)))
    : 0;
  // 演员名本身不丢给磁力站（那里按名字会搜出一堆垃圾），其余原样搜。
  const magPromise = (q && activeIntent?.kind !== 'celebrity' && !opt.noSources)
    ? SRC.searchAll(q, {
      ...opt, progress,
      fromPage: reqFrom,
      pages: magPages,
      ...(magBudget ? { budgetMs: magBudget } : {}),
    }).catch(() => ({ items: [], used: {} }))
    : Promise.resolve({ items: [], used: {} });

  // 搜索结束时给进度打一个「完成」标记：前端进度接口/SSE 据此立刻停掉读秒。
  const finish = (res) => {
    if (SEARCH_PROG && SEARCH_PROG.q === q) {
      SEARCH_PROG.done = true;
      SEARCH_PROG.note = (res && (res.items || []).length)
        ? '搜完了'
        : '搜完了，没找到相关资源';
      if (!(res && (res.items || []).length)) SEARCH_PROG.items = [];
    }
    return res;
  };
  // 相近片名建议也和两条搜索线并行取：它不依赖结果，别在最后再串行等它 4 秒。
  const correctPromise = FIX.correct(q).catch(() => ({ candidates: [], suggest: [], notes: [] }));

  let r = await sitePromise;

  // 资源站这一页一回来就先塞进进度；sSearch 的 onSite 已在第一页解析完时推过，这里兜底。
  if ((Number(opt.fromPage) || 1) === 1 && r.items && r.items.length) {
    pushProg(r.items);
    if (SEARCH_PROG && SEARCH_PROG.q === q) {
      SEARCH_PROG.note = `资源站已回 ${r.items.length} 条，先给你看，正在补磁力`;
    }
  }

  let sr = await magPromise;

  if (activeIntent) {
    const titles = activeIntent.kind === 'celebrity'
      ? (activeIntent.works || []).map((x) => x.title).filter(Boolean)
      : [activeIntent.query].filter(Boolean);
    const relPromise = Promise.all(titles.map((t) => sSearch(t, { ...opt, fromPage: 1, pages: 1 }).catch(() => ({ items: [] }))));
    const relResults = await relPromise;
    const relItems = relResults.reduce((a, x) => a.concat(x.items || []), []);
    let magGroups = null;
    if (activeIntent.kind === 'celebrity' && !opt.noSources) {
      magGroups = await Promise.all(titles.map((t) => SRC.searchAll(t, {
        ...opt, pages: 1, page2: false,
      }).catch(() => ({ items: [], used: {} }))));
    }
    if (magGroups) {
      sr = {
        items: mergeSearchItems(...magGroups.map((g) => g.items || [])),
        used: magGroups.reduce((m, g) => {
          Object.entries(g.used || {}).forEach(([k, v]) => { m[k] = (m[k] || 0) + v; });
          return m;
        }, {}),
      };
      if (sr.items.length) {
        r.notes = [`按演员「${activeIntent.name}」的作品名补搜磁力 ${sr.items.length} 条`, ...(r.notes || [])];
      }
    }
    // 演员的作品资源放前面；普通别名仍以资源站原结果优先
    r.items = activeIntent.kind === 'celebrity'
      ? mergeSearchItems(relItems, r.items, sr.items)
      : mergeSearchItems(r.items, relItems, sr.items);
    if (activeIntent.kind === 'celebrity') {
      r.relatedActor = { name: activeIntent.name, id: activeIntent.id, works: activeIntent.works || [] };
      r.notes = [`按演员「${activeIntent.name}」找到 ${relItems.length} 条作品资源（${titles.join('、')}）`, ...(r.notes || [])];
      if (relItems.length) {
        r.notes = r.notes.filter((n) => !/^磁力\s+\d+\s*条\s*\/\s*共\s*\d+/.test(String(n)));
        if (!sr.items.length) r.notes = ['演员名不直接交给磁力站，这里按作品名找资源', ...r.notes];
      }
    } else {
      r.corrected = { from: q, to: activeIntent.query, why: '按常见别名补全片名' };
      r.notes = [`「${q}」按「${activeIntent.query}」补全后找到 ${relItems.length} 条`, ...(r.notes || [])];
    }
  } else {
    r.items = mergeSearchItems(r.items, sr.items);
  }

  if (sr.items && sr.items.length) {
    r.fromSources = true;
    // 资源站自己也会回一句“磁力 0 条 / 共 0”，那是站内结果统计；
    // 磁力源已经补到结果时把这句去掉，免得页面看着像磁力源还是空的。
    r.notes = (r.notes || []).filter((n) => !/^磁力\s+\d+\s*条\s*\/\s*共\s*\d+/.test(String(n)));
    if (!(activeIntent && activeIntent.kind === 'celebrity')) {
      const used = Object.entries(sr.used || {}).map(([k, v]) => k + ':' + v).join('、');
      r.notes = [`磁力源补充 ${sr.items.length} 条${used ? '（' + used + '）' : ''}`, ...(r.notes || [])];
    }
  }

  if (r.items.length) return finish(r);
  // 2) 资源站偶发返回空（软限流）：立刻重试一次，不再「先睡 800ms」
  const again = await sSearch(q, opt);
  if ((again.items || []).length) {
    again.retried = true;
    again.notes = ['第一次没搜到，重试后拿到 ' + again.items.length + ' 条', ...(again.notes || [])];
    return finish(again);
  }

  // 3) 原词直搜：不再自动按「相近片名」重搜，也不做匹配模式降级。
  //    搜不到只在下面列几个相近片名，由用户自己点选，不悄悄把查的词改掉。
  //    correct 已在前面和磁力并行发起，这里直接取结果，不再串行等它。
  const c = await correctPromise;

  // 4) 英文名的片：资源站没有就去 TPB 找（中文片名 TPB 没有，跳过）
  if (/[a-z]{3,}/i.test(q) && !opt.withTpb) {
    const rt = await sSearch(q, { ...opt, withTpb: true });
    if ((rt.items || []).length) {
      rt.notes = ['资源站没找到，从 TPB（海外公共源）找到 ' + rt.items.length + ' 条', ...(rt.notes || [])];
      return finish(rt);
    }
  }

  // 5) 都不行：把相近片名丢给前端点选
  r.suggest = c.suggest || [];
  if ((r.suggest || []).length) r.notes = [...(r.notes || []), '没直接命中，下面是作品库里最接近的几个片名'];
  else if (r.siteFailed) r.notes = [...(r.notes || []), '资源站这次没回应（超时），磁力源也没拿到；等几秒再点一次搜索'];
  else r.notes = [...(r.notes || []), '资源站和磁力源都搜过了，没找到相关资源，换个片名或加年份再试'];
  return finish(r);
}

// 115 扫码登录的当前会话（内存里放一份，前端只管轮询）
const QR_SESSION = { token: null, at: 0 };

// ---------- 投屏（DLNA）：把播放地址推给电视，电视自己去拉流，不经过手机 ----------
const CAST_TOKEN = require('./lib/cast-token');
const CAST_DEVICES = { at: 0, list: [] };

// 电视只能访问同一个 Wi-Fi 下的局域网 IP（隧道域名它进不去；IPv6 电视多半不支持）
function lanBase() {
  const list = addrs().filter((x) => !x.ts && !x.v6 && !/^169\.254\./.test(x.ip));
  // Windows 上 Hyper-V / VPN / 虚拟网卡可能排在 Wi-Fi 前面；按名字排一下，优先物理网卡。
  const rank = (x) => {
    const n = String(x.iface || '');
    if (/(vEthernet|Hyper-V|VMware|VirtualBox|TAP-|Tailscale|VPN|Loopback|WSL|Docker)/i.test(n)) return 2;
    if (/^(WLAN|Wi-?Fi|无线|以太网|Ethernet)/i.test(n)) return 0;
    return 1;
  };
  const ip = (list.slice().sort((a, b) => rank(a) - rank(b))[0] || {}).ip || '127.0.0.1';
  return 'http://' + ip + ':' + PORT;
}
function newCastToken(pc, url) {
  return CAST_TOKEN.sign(pc, url);
}
function castTokenOk(t, url) {
  return CAST_TOKEN.verify(t, url);
}

const routes = {
  // 作者与署名：只读公开信息
  'GET /api/about': async () => {
    const c = AUTHOR.check();
    return { ok: true, author: c.author, integrity: c };
  },

  // 服务状态已搬到 lib/routes/system.js（GET /api/status）

  // 115 扫码登录已搬到 lib/routes/login115.js（115/qr、115/qr/poll）

  // 搜索与搜索进度已搬到 lib/routes/search.js（GET /api/search、/api/search/progress）

  // 下载与任务（grab / grab-best / grab-pan / play-now / 云下载归档 / 队列维护）已搬到 lib/routes/grab.js
  // 影视库实时目录读取已搬到 lib/routes/library.js（GET /api/library/live）

  // 直接对网盘文件操作（管理台对历史文件用）
  // ---------- 回收站：删除 / 找回 / 彻底删除 ----------
  // 这一组已搬到 lib/routes/trash.js（第九批），装配在 routes 字面量之后。
  // ---------------- 设置页系统：设置 / 容量守则 / 回收站 / 收藏 ----------------
  // 这一组已经搬到 lib/routes/maint.js（按系统拆路由的第一个样板）。
  // 以后新增这类接口先想清楚它属于哪个系统，放进对应文件，别再往 server.js 里堆。
  ...require('./lib/routes/maint')({
    getSettings, saveSettings, ST, favs, accountUid, LIVE, nmKey,
    playhouse, runHeavy, cleanPlan, cleanRun, trashPlan, trashRun, pushLog, autoLibSet,
    MAINT,
    isAdminReq, isOwnerReq, readLogs, PRIVATE,
    audit, actorOf, ipOf,
  }),

  // ---------- 订阅追更 ----------

  // 豆瓣海报代理：豆瓣图床要求带豆瓣 Referer，浏览器直接引用会 418，这里服务器代取
  // 图片代理：豆瓣 / TMDB / iTunes / Bangumi / TVmaze 的海报统一从这儿出。
  // 抓到就存一份到 data/posters，之后即使源站限流或图挂了，海报墙也不会变空白。
  // 海报代理已搬到 lib/routes/media.js（GET /api/poster）

  // 播放信息与 m3u8 改写已搬到 lib/routes/play.js（GET /api/play/info、/api/play/m3u8）

  // ---------- 字幕 ----------
  // 三个来源：115 给这部片挂的字幕、同目录里的字幕文件（按片名自动匹配）、用户自己的本地文件。
  // 字幕已搬到 lib/routes/subtitles.js（GET /api/subtitle/list、/api/subtitle/text）
  // 直连/边缘直连/分片已搬到 lib/routes/play.js（play/direct、play/direct-edge、play/seg）

  // 搜索结果的作品资料（豆瓣评分/海报/导演/主演），按片名批量查，前端渐进式补上
  // 投屏 5 个接口已搬到 lib/routes/media.js（cast/devices|play|control|stream|seg）

  // 豆瓣资料批量查询已搬到 lib/routes/media.js（POST /api/meta）

  // 观看记录与通知已搬到 lib/routes/profile.js（progress ×4、notifications ×2）
  // 刮削与详情已搬到 lib/routes/media.js（posters / scrape/status|settings|run|stop|one / detail）

  // 详情页的选集（文件夹才需要，单独请求，别拖慢详情打开）
  // 相似推荐：按豆瓣缓存里的「类型 / 地区 / 导演 / 年份」打分，不再只是同目录乱抓
  // 相似片推荐已搬到 lib/routes/library-extra.js（GET /api/similar）
  // 选集列表已搬到 lib/routes/play.js（GET /api/play/episodes）

  // 自动片头/片尾已搬到 lib/routes/library-extra.js（GET /api/intro、POST /api/intro/scan）
  // 边缘加速 4 个接口已搬到 lib/routes/media.js（GET/POST /api/edge、/api/edge/cookie、/api/edge/test）

  // 片源配置已搬到 lib/routes/search.js（GET/POST /api/sources、/api/sources/remove）

  // 站内通知已搬到 lib/routes/profile.js
  // 追更（订阅）接口已搬到 lib/routes/subs.js：GET/POST /api/subs、/update、/remove、/check、/grab、/resync

  // 体积统计重建已搬到 lib/routes/library-extra.js（POST /api/stats/rebuild）
  /* ---------- 每日热门自动入库 ---------- */

  // 每日热门已搬到 lib/routes/daily.js（daily ×8）
  /* ---------- 去重 ---------- */

  // 扫库里的重复（只读缓存，毫秒级）
  // 重复片扫描与清理已搬到 lib/routes/library-extra.js（GET /api/dup/scan、POST /api/dup/clean）

  // 片源站点登录已搬到 lib/routes/site.js（site ×4）
  // ---------------- 账号系统 ----------------
  // 已搬到 lib/routes/auth.js，在 routes 对象闭合之后再 Object.assign 挂上去
  // （它的依赖里 ALLOW_PUBLIC 是 const，写在对象字面量里会撞 TDZ，起不来）。
  // 发信配置 3 个接口已搬到 lib/routes/media.js（GET/POST /api/mail、/api/mail/test）

  // 访问地址已搬到 lib/routes/system.js（GET /api/net）

  // 存储与备份已搬到 lib/routes/system.js（storage ×2、backup ×2）

  // 访问密码已搬到 lib/routes/system.js（POST /api/access）

};

// ---------- 访问控制 / 网络地址 ----------
// 查一下 Tailscale 里现在有几台设备：只有这台电脑 = 手机还没连上（最常见的原因）
let tsCache = { at: 0, data: null };
function tailscaleInfo() {
  if (Date.now() - tsCache.at < 15000 && tsCache.data) return Promise.resolve(tsCache.data);
  const cands = [
    'C:/Program Files/Tailscale/tailscale.exe',
    'C:/Program Files (x86)/Tailscale/tailscale.exe',
    'tailscale',
  ];
  const tryOne = (i) => new Promise((resolve) => {
    if (i >= cands.length) return resolve(tsCache.data || null);
    execFile(cands[i], ['status', '--json'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(tryOne(i + 1));
      try {
        const j = JSON.parse(stdout);
        const peers = Object.values(j.Peer || {}).map((p) => ({
          name: p.HostName || p.DNSName || '',
          ip: (p.TailscaleIPs || [])[0] || '',
          online: !!p.Online,
          os: p.OS || '',
        }));
        const data = { ok: true, self: (j.Self && j.Self.TailscaleIPs) || [], host: (j.Self && j.Self.HostName) || '', peers };
        tsCache = { at: Date.now(), data };
        resolve(data);
      } catch (e) { resolve(tryOne(i + 1)); }
    });
  });
  return tryOne(0);
}

// 本机 cloudflared 快速隧道的地址（从它的日志里读，免安装、手机只要浏览器）
let tunnelCache = { at: 0, data: { url: '', alive: false } };
async function tunnelInfo() {
  if (Date.now() - tunnelCache.at < 5000) return tunnelCache.data;
  let url = '';
  try {
    const p = PATHS.p('logs', 'tunnel.log');
    const txt = fs.readFileSync(p, 'utf8');
    const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g);
    if (m && m.length) url = m[m.length - 1];
  } catch (e) { url = ''; }
  // 命名隧道（固定域名）日志里没有 trycloudflare 地址，回退到凭据文件里登记的域名
  if (!url) {
    try {
      const t = JSON.parse(fs.readFileSync(PATHS.p('secrets', 'tunnel.json'), 'utf8'));
      if (t && t.host) url = 'https://' + String(t.host).replace(/^https?:\/\//, '');
    } catch (e) { /* 没配命名隧道就算了 */ }
  }
  // cloudflared 自带本地指标端口，能连上说明隧道进程还活着
  let alive = false;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 800);
    const r = await fetch('http://127.0.0.1:20241/ready', { signal: ctrl.signal });
    clearTimeout(t);
    alive = r.ok;
  } catch (e) { alive = false; }
  tunnelCache = { at: Date.now(), data: { url, alive } };
  return tunnelCache.data;
}

function ipOf(req) {
  const raw = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const isLoop = raw === '127.0.0.1' || raw === '::1' || raw === '';
  // 经本机反代（tailscale serve / cloudflared）进来时，真实来源在 X-Forwarded-For；
  // 只有「连接确实来自本机」时才采信它，避免被外部伪造
  if (isLoop) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf && /^[0-9a-fA-F:.]+$/.test(cf)) return cf;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim().replace(/^::ffff:/, '');
    if (xff && /^[0-9a-fA-F:.]+$/.test(xff)) return xff;
  }
  return raw;
}
// 是不是「本机 cloudflared 隧道」送上来的（Cloudflare 会加 cf-connecting-ip / cdn-loop）
function isTunnel(req) {
  const raw = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (!(raw === '127.0.0.1' || raw === '::1' || raw === '')) return false;
  return !!(req.headers['cf-connecting-ip'] || req.headers['cdn-loop']);
}
function isLocal(req) {
  const ip = ipOf(req);
  // 没有 remoteAddress 的请求不能当本机：正常 TCP/HTTP 一定有来源地址，
  // 空地址只可能来自异常代理或伪造，不能因此拿到免密管理员权限。
  return ip === '127.0.0.1' || ip === '::1';
}

// ---- 网络边界：只放行本机 / 局域网 / Tailscale，公网来源一律拒绝 ----
// 即使路由器把 7788 误映射到公网，外部扫描也进不来（多一层保险）
const ALLOW_PUBLIC = process.env.ALLOW_PUBLIC === '1';
// 3.0 预览：只读为主，关掉会动 115 真实数据/Cloudflare 缓存的定时任务
const PREVIEW = process.env.HUB_PREVIEW === '1';

// IPv6 直连开关（data/config/v6.json → {"direct":true}）。默认关 = 老行为。
// 家宽没有公网 IPv4，IPv6 是唯一能让访客「直连本机」的通道：打开后公网 IPv6 来源只放到登录页
// （仍必须输密码/账号，authed() 拦着），公网 IPv4 依旧一律 403。
const V6_DIRECT = (() => {
  try {
    const f = path.join(__dirname, 'data', 'config', 'v6.json');
    return !!JSON.parse(fs.readFileSync(f, 'utf8')).direct;
  } catch (e) { return false; }
})();
function isPublicV6(ip) {
  return String(ip || '').indexOf(':') >= 0 && !isPrivateIp(ip);
}
function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  // 100.64.0.0/10：Tailscale（CGNAT 段）
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^(fe80:|fc|fd)/i.test(ip)) return true;      // IPv6 链路本地 / ULA
  return false;
}
function ipScope(ip) {
  if (!ip || ip === '127.0.0.1' || ip === '::1') return 'local';
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 'tailscale';
  if (isPrivateIp(ip)) return 'lan';
  return 'public';
}
function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  const p = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return p === 'https';
}
// 统一安全响应头（对 API 与静态页面都生效）
function secHeaders(req) {
  // 配了边缘加速后，m3u8 / 分片是从 Worker 那个域名跨域拉的（页面可能是
  // 127.0.0.1 / trycloudflare / 自定义站点域名）。CSP 默认只放 'self'，
  // 不把边缘域名的 origin 加进 media-src / connect-src，页面能开但点播放会一直转圈。
  let edgeOrigin = '';
  try { const b = edgeBase(); if (b) edgeOrigin = new URL(b).origin; } catch (e) { /* 配置无效就忽略 */ }
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), screen-wake-lock=(self)',
    'Cross-Origin-Opener-Policy': 'same-origin',
    // 秒播直连：master 列表由本站签发，后续分片由浏览器原生播放器直接向 115 CDN 请求，
    // 所以 CSP 必须放行 *.115.com，否则列表能拿到、分片会被静默拦掉（表现为一直转圈）。
    'Content-Security-Policy': `default-src 'self'; img-src 'self' data: blob: https://*.doubanio.com https://*.tutu.pm; media-src 'self' blob: data: ${edgeOrigin} https://*.115.com https://115.com; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' blob: https://static.cloudflareinsights.com; worker-src 'self' blob:; connect-src 'self' ${edgeOrigin} https://cloudflareinsights.com https://*.115.com; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
  };
  if (isHttps(req)) h['Strict-Transport-Security'] = 'max-age=31536000';
  return h;
}
function cookieOf(req, name) {
  const raw = String(req.headers.cookie || '');
  const m = raw.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : '';
}
// 会话令牌：cookie 优先，其次请求头 x-hub-token。
// 手机内置浏览器 / 换入口时 cookie 经常存不住，前端把同一个签名令牌存在 localStorage，
// 每次请求带在头上，登录态就不会因为「cookie 丢了」而要求重登。
function tokenOf(req) {
  const c = cookieOf(req, 'hub_session');
  if (c) return c;
  const h = String(req.headers['x-hub-token'] || '').trim();
  return h || '';
}
// 当前登录的「注册用户」（不是老的管理员访问密码）
function currentUser(req) {
  const t = tokenOf(req);
  if (!t) return null;
  return USERS.verifyToken(t) || null;
}

// 服务器管理员：本机免密打开时，观看记录归到这个账号（data/config/owner.json）
function ownerOf() {
  try {
    const c = JSON.parse(fs.readFileSync(PATHS.p('config', 'owner.json'), 'utf8')) || {};
    return {
      uid: String(c.uid || ''), name: String(c.name || ''), phone: String(c.phone || ''),
      avatar: String(c.avatar || ''),
    };
  } catch (e) { return { uid: '', name: '', phone: '', avatar: '' }; }
}
function saveOwnerProfile(patch = {}) {
  const cur = ownerOf();
  const next = { ...cur };
  if (patch.name !== undefined) next.name = String(patch.name || '').trim().slice(0, 20) || '超级管理员';
  if (patch.avatar !== undefined) {
    const a = String(patch.avatar || '');
    if (a && !/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(a)) throw new Error('头像格式不对');
    if (a.length > 220000) throw new Error('头像太大了');
    next.avatar = a;
  }
  const file = PATHS.p('config', 'owner.json');
  fs.writeFileSync(file, JSON.stringify({ ...next, setAt: Date.now() }, null, 2));
  return next;
}
function ownerName() { return ownerOf().name; }
// 观看记录归谁：登录了归自己；本机免密（没有带任何 token）归管理员账号；
// 非本机但持有有效访问密码的归 local（家庭公用访问密码的一份记录）；
// 带着已失效/被封禁账号的旧 token 一律归 guest，不能退回管理员账号或读取旧的 local 历史。
function progressUid(req, me) {
  if (me && me.id) return me.id;
  const o = ownerOf();
  const t = req && req.headers ? tokenOf(req) : '';
  const st = ACCESS.state();
  const accessOk = !!(t && st && st.enabled && t === st.token);
  if (isLocal(req) && !t) return o.uid || 'local';
  if (isLocal(req) && accessOk) return o.uid || 'local';
  if (accessOk) return 'local';
  return 'guest';
}
// 收藏等「按账号分开的个人数据」统一用这个 uid 解析，和观看记录保持同一身份口径。
function accountUid(req) {
  return progressUid(req, currentUser(req));
}
// 管理员 = 本机 / 老访问密码 / role=admin 的账号
function isAdminReq(req) {
  // 已经登录的账号，角色说了算；本机免密只给「没登录身份、也没带旧 cookie」的请求兜底。
  // 以前本机直连直接 return true，导致同一台电脑上登录普通账号、或者旧会话失效后，
 // 后台仍按管理员/管理员放行。
  const st = ACCESS.state();
  const t = tokenOf(req);
  // 访问密码是管理员自己设的「公用钥匙」，仍按管理员级别放行
  if (st.enabled && t && t === st.token) return true;
  const me = currentUser(req);
  if (me) return me.role === 'admin';
  // 带了一个 hub_session 但认不出用户：这是失效/伪造会话，不能再退回本机管理员。
  if (t) return false;
  if (isLocal(req)) return true;
  return false;
}
function authed(req) {
  const st = ACCESS.state();
  const hasUsers = USERS.all().some((u) => u.status === 'active');
  if (isLocal(req)) return true;               // 本机永远能进
  // 什么都没设（没密码也没账号）：以前是「局域网随便进」，等于同一 Wi-Fi 的人都能看。
  // 现在只让本机进，其他人必须先设密码或建账号。
  if (!st.enabled && !hasUsers) return false;
  const t = tokenOf(req);
  if (st.enabled && t && t === st.token) return true;
  return !!currentUser(req);
}

// 注册限速：同一 IP 10 分钟最多 2 次，全天最多 8 次
const REG = new Map();
function regEntry(ip) {
  const f = REG.get(ip) || { n: 0, at: Date.now(), total: 0, day: '' };
  const today = dayStr();
  // total 是「当天」总量，不是进程生命周期总量；不按天清零会把同一公网 IP 永久锁死
  if (f.day !== today) { f.day = today; f.total = 0; }
  if (Date.now() - f.at > 10 * 60 * 1000) { f.n = 0; f.at = Date.now(); }
  REG.set(ip, f);
  return f;
}
function regTooMany(ip) {
  const f = regEntry(ip);
  return f.n >= 2 || f.total >= 8;
}
function bumpReg(ip) {
  const f = regEntry(ip);
  f.n += 1; f.total += 1;
  REG.set(ip, f);
}
// 公开注册的 IP 表不能只增不减；每小时清掉一天没动静的条目。
setInterval(() => {
  const now = Date.now();
  for (const [ip, f] of REG) if (now - f.at > 24 * 60 * 60 * 1000) REG.delete(ip);
}, 60 * 60 * 1000).unref();

// 从 User-Agent 看出「什么设备、什么浏览器」。只做展示，不参与鉴权。
function deviceOf(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  if (!ua) return '未知设备';
  const isWin = /Windows NT|WindowsWechat/i.test(ua);
  const mobile = !isWin && /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MiuiBrowser/i.test(ua);
  let os = 'Windows';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/HarmonyOS|OpenHarmony/i.test(ua)) os = '鸿蒙';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  let browser = '浏览器';
  if (/WindowsWechat/i.test(ua)) browser = '微信电脑版';
  else if (/MicroMessenger/i.test(ua)) browser = '微信内置浏览器';
  else if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  else if (/Doubao|豆包/i.test(ua)) browser = '豆包内置浏览器';
  return (mobile ? '手机' : '电脑') + ' · ' + os + ' · ' + browser;
}

// 当前请求对应的操作人：登录账号优先；本机免密时记到 owner；其余记空。
function actorOf(req) {
  const ip = ipOf(req);
  const base = { device: deviceOf(req), geo: GEO.cached(ip) };
  const me = currentUser(req);
  if (me) return { ...base, uid: String(me.id || ''), name: String(me.name || ''), role: String(me.role || 'member') };
  if (isLocal(req)) {
    const o = ownerOf();
    return { ...base, uid: String(o.uid || ''), name: String(o.name || '本机'), role: 'owner' };
  }
  return { uid: '', name: '', role: '', ...base };
}

// 审计日志（谁在什么时候、用什么设备、从哪里做了什么）
// 行格式：时间\tIP\t动作\t详情\t账号id\t账号名\t角色\t设备\tIP归属地（后两列是新版加的，旧记录兼容）
function audit(ip, action, detail, actor) {
  try {
    const a = actor || {};
    const line = [new Date().toISOString(), ip, action,
      String(detail || '').replace(/[\t\r\n]+/g, ' ').slice(0, 160),
      String(a.uid || ''), String(a.name || '').replace(/[\t\r\n]+/g, ' ').slice(0, 40), String(a.role || ''),
      String(a.device || '').replace(/[\t\r\n]+/g, ' ').slice(0, 60),
      String(a.geo || GEO.cached(ip) || '').replace(/[\t\r\n]+/g, ' ').slice(0, 80)].join('\t');
    fs.appendFileSync(PATHS.p('logs', 'audit.log'), line + '\n');
  } catch (e) { /* 忽略 */ }
}
function parseAuditLine(line) {
  const [at, ip, action, detail, uid, name, role, device, geo] = String(line || '').split('\t');
  return {
    at: at || '', ip: ip || '', action: action || '', detail: detail || '',
    uid: uid || '', name: name || '', role: role || '', device: device || '',
    geo: geo || '',
  };
}
// 读审计记录，返回最新在前；uid 为空时读全部。
function auditRead(uid, limit) {
  const n = Math.max(1, Math.min(500, Number(limit) || 120));
  const want = String(uid || '');
  // 旧审计行没有 uid，只有详情里的账号名；按账号筛选时把这类旧记录也认回来。
  let wantName = '';
  if (want) {
    try { const u = USERS.findById(want); wantName = String((u && u.name) || ''); } catch (e) {}
  }
  try {
    const f = PATHS.p('logs', 'audit.log');
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((x) => x.trim() !== '');
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
      const row = parseAuditLine(lines[i]);
      const oldHit = !row.uid && wantName && (row.name === wantName || row.detail === wantName);
      if (want && row.uid !== want && !oldHit) continue;
      out.push(row);
    }
    return out;
  } catch (e) { return []; }
}
// 读最后几条审计记录（登录、注册、改设置），设置页里展示
function auditTail(n) { return auditRead('', n || 12); }


const FAILS = new Map();               // ip -> {n, at}
function tooMany(ip) {
  const f = FAILS.get(ip);
  if (!f) return false;
  if (Date.now() - f.at > 10 * 60 * 1000) { FAILS.delete(ip); return false; }
  return f.n >= 5;
}
function bumpFail(ip) {
  const f = FAILS.get(ip);
  if (f && Date.now() - f.at <= 10 * 60 * 1000) f.n += 1;
  else FAILS.set(ip, { n: 1, at: Date.now() });
}
function clearFail(ip) { FAILS.delete(ip); }
// 登录失败表同样不能只增不减；每 10 分钟清掉过期 IP。
setInterval(() => {
  const now = Date.now();
  for (const [ip, f] of FAILS) if (now - f.at > 10 * 60 * 1000) FAILS.delete(ip);
}, 10 * 60 * 1000).unref();

// 100.64.0.0/10 是 Tailscale 的地址段
function addrs() {
  const out = [];
  const ifs = os.networkInterfaces();
  Object.keys(ifs).forEach((name) => {
    (ifs[name] || []).forEach((a) => {
      if (a.internal) return;
      if (a.family === 'IPv4') {
        const seg = a.address.split('.').map(Number);
        const ts = seg[0] === 100 && seg[1] >= 64 && seg[1] <= 127;
        out.push({ iface: name, ip: a.address, ts });
        return;
      }
      const ip = String(a.address || '').split('%')[0];
      if (!/^[23][0-9a-f]{3}:/i.test(ip)) return;   // 只要全球单播（240e/2408/2409/2xxx）
      if (/^f[cd]/i.test(ip)) return;               // 排除 ULA / 链路本地
      out.push({ iface: name, ip, v6: true });
    });
  });
  // IPv4 在前，IPv6 在后，日志和面板更好读
  out.sort((x, y) => (x.v6 ? 1 : 0) - (y.v6 ? 1 : 0));
  return out;
}

// IPv6 拼 URL 必须加方括号
function urlOf(ip) {
  return 'http://' + (ip.indexOf(':') >= 0 ? '[' + ip + ']' : ip) + ':' + PORT;
}

// 远程访问要跨境绕一圈：状态接口每次都回源查 115 空间（本机就要 2~4 秒），
// 叠加隧道延迟后手机首屏会一直干等。缓存 30 秒；掉线/异常结果不缓存，保证能及时提示。
function memoApi(fn, ttl, skipCache, keyOf) {
  // keyOf 可按身份隔离缓存（含私人片库数据的接口不能让 owner 的响应被其他账号复用）
  const slots = new Map();
  return async (...args) => {
    const req = args[0];
    const key = keyOf ? String(keyOf(req) || '') : '_';
    let slot = slots.get(key);
    if (!slot) { slot = { at: 0, val: null, pending: null }; slots.set(key, slot); }
    if (slot.val && Date.now() - slot.at < ttl) return slot.val;
    if (slot.pending) {
      if (slot.val) return slot.val;
      return slot.pending;
    }
    slot.pending = (async () => {
      try {
        const out = await fn(...args);
        if (out && !(skipCache && skipCache(out))) { slot.at = Date.now(); slot.val = out; }
        return out;
      } finally { slot.pending = null; }
    })();
    // 有旧值就立刻回，后台慢慢刷新：外网不会因为一次 115 空间查询卡住整页
    if (slot.val) { slot.pending.catch(() => {}); return slot.val; }
    return slot.pending;
  };
}
// ---------------- 账号系统装配（lib/routes/auth.js） ----------------
// 放在这里而不是 routes 字面量里：这些依赖（尤其 ALLOW_PUBLIC）要先完成初始化。
Object.assign(routes, require('./lib/routes/auth')({
  ACCESS, USERS, MAIL, SEC: SECW,
  audit, auditTail, auditRead, actorOf, readSystemLogs,
  ipOf, currentUser, authed, isLocal, ipScope, isHttps, tokenOf,
  ALLOW_PUBLIC, isAdminReq, isOwnerReq,
  regTooMany, bumpReg, tooMany, bumpFail, clearFail,
  deviceOf, GEO, ownerOf, saveOwnerProfile,
}));
// ---------------- 追更（lib/routes/subs.js）：订阅 / 检查 / 确认下载 / 重新数集 ----------------
Object.assign(routes, require('./lib/routes/subs')({
  store, subLib, getSettings, playhouse,
  N, C, P,
  fixParsedTitle, countEps, checkSub, subTick, grabSub, subFolderCid,
  currentUser, isAdminReq, isOwnerReq, ownerOf, USERS,
}));
// ---------------- 影视库台账（lib/routes/library.js）：记录读取 / 实时目录 ----------------
Object.assign(routes, require('./lib/routes/library')({
  store, kickAutoSettle,
  LIVE, LIVE_TTL, loadLive, liveAge, refreshLive,
  isPending: () => livePending,
  ST, PRIVATE, favs, accountUid,
}));
// ---------------- 找片源（lib/routes/search.js）：搜索 / 搜索进度 / 片源配置 ----------------
Object.assign(routes, require('./lib/routes/search')({
  getProg: () => SEARCH_PROG,
  SEARCH_CACHE, FAST_CACHE, LIVE, S, WC, META, findWithFix, DAY, FACET, DUP, libIndex, SRC, audit, actorOf, ipOf, PRIVATE,
}));
// ---------------- 外部连接（lib/routes/media.js）：海报 / 刮削 / 详情 / 边缘加速 / 发信 ----------------
Object.assign(routes, require('./lib/routes/media')({
  PATHS, LIVE, SCRAPE, META, RECS, isAdminReq, markLiveDirty,
  EDGE, edgeBase, edgeKey, edgeUrl, saveEdge, audit, actorOf, ipOf, N, MAIL,
  CAST_DEVICES, DLNA, newCastToken, castTokenOk, lanBase, is115PlayUrl, PRIVATE,
  favs, accountUid,
}));
// ---------------- 播放（lib/routes/play.js）：播放信息 / m3u8 / 直连 / 分片 / 选集 ----------------
Object.assign(routes, require('./lib/routes/play')({
  N, PLAY_M3U8, PLAY_DIRECT, warmPlaylist, playUrl, edgeDirectUrl, sourceMeta, resolvePlayTarget,
  is115PlayUrl, rewritePlaylist, directList, edgeBase, edgeUrl,
  audit, actorOf, ipOf, PRIVATE, friendlyN115,
}));
// ---------------- 下载与任务（lib/routes/grab.js）：一键入库 / 入库并播 / 云下载归档 / 队列维护 ----------------
Object.assign(routes, GRAB({
  dupOf, findWithFix, libIndex, DUP, N, S, C, site, store, previewOf,
  allOfflineTasks, QPSET, QP_TRY, settle, resolvePlayTarget, warmPlaylist,
  cloudCid, P, fixParsedTitle, playhouse, looksLikeVideo, settlePack,
  markLiveDirty, settleByLibrary, DAY, switchQueue: switchQueueSource,
  audit, actorOf, ipOf, PRIVATE,
  notifyAiDownload, uidOf: accountUid,
}));
// ---------------- 只读 WebDAV（lib/routes/dav.js）：给爆米花挂库用 ----------------
try { Object.assign(routes, require('./lib/routes/dav')({})); }
catch (e) { console.error('[dav] 装配失败（不影响主站）:', e && e.message); }
try { Object.assign(routes, require('./lib/routes/dav-admin')()); }
catch (e) { console.error('[dav-admin] 装配失败（不影响主站）:', e && e.message); }
// ---------------- STRM 虚拟目录（lib/routes/strm.js）：给爆米花/Infuse 扫小文本 ----------------
try { Object.assign(routes, require('./lib/routes/strm')()); }
catch (e) { console.error('[strm] 装配失败（不影响主站）:', e && e.message); }

// ffmpeg 只认 .ts 结尾的分片地址；给同一个处理器加一个带扩展名的别名
// ---------------- 回收站（lib/routes/trash.js）：删除 / 找回 / 彻底删除 ----------------
Object.assign(routes, require('./lib/routes/trash')({
  playhouse, N, SEC, store, sameTitle,
  liveMoveToTrash, liveRestore, liveRemove, trashUnstamp, markLiveDirty, META, SCRAPE,
  audit, actorOf, ipOf, PRIVATE,
}));
// ---------------- 字幕（lib/routes/subtitles.js）：清单 / 取文本 ----------------
Object.assign(routes, require('./lib/routes/subtitles')({
  N, is115SubUrl, subStem, toVtt, decodeSub, LIVE, isAdminReq, isOwnerReq, PRIVATE,
}));
// ---------------- 网盘目录（lib/routes/paths.js）：影视库根目录 / 云下载目录 ----------------
Object.assign(routes, require('./lib/routes/paths')({
  N, getSettings, saveSettings, playhouse, cloudCid, applyRoutes, markLiveDirty,
  audit, actorOf, ipOf,
}));
// ---------------- 台账周边（lib/routes/library-extra.js）：相似片 / 片头 / 去重 / 统计重建 ----------------
Object.assign(routes, require('./lib/routes/library-extra')({
  LIVE, loadLive, PATHS, nmKey, PORT,
  INTRO, INTRO_JOBS, INTRO_CACHE, saveIntroCache, INTRO_PRE,
  ST, playhouse, DUP, SEC, preciseDelete, PRIVATE,
  isOwnerReq: isPrivateOwnerReq, favs, accountUid,
}));
// ---------------- 观看记录与通知（lib/routes/profile.js） ----------------
Object.assign(routes, require('./lib/routes/profile')({
  currentUser, progressUid, PROG, LIVE, ownerName, ownerOf, isOwnerReq, isPrivateOwnerReq, NOTIF, PRIVATE, UIPREFS,
}));
// ---------------- 每日热门（lib/routes/daily.js）：状态 / 设置 / 清单 / 跑一轮 / 清理 ----------------
Object.assign(routes, require('./lib/routes/daily')({
  DAY, LIVE, loadLive, N, SEC, store,
  reconcileLedger, syncAutoLedger, dailyNext, makeDailyPlan, dayStr, dailyRun, dailyPurge, dailyAuto,
  getDailyBusy: () => DAILY_BUSY,
  resetDailyDay: () => { dailyDay = ''; },
  PRIVATE,
}));
// ---------------- 片源站点登录（lib/routes/site.js） ----------------
Object.assign(routes, require('./lib/routes/site')({ site }));
// ---------------- 内网主服务器（lib/routes/system.js）：状态 / 地址 / 存储备份 / 访问密码 ----------------
Object.assign(routes, require('./lib/routes/system')({
  N, store, playhouse, addrs, tailscaleInfo, PORT, urlOf, HOST, DISC,
  isHttpsOn: () => HTTPS_ON, HTTPS_PORT, ACCESS, tunnelInfo,
  isAdminReq, STORAGE, BACKUP, DAY, isLocal,
  OPS, BACKUP115, CODEBACKUP,
  currentUser, progressUid,
  audit, actorOf, ipOf,
}));
// ---------------- 3.0 预览：远程访问医生 / 字幕全库 / 系统体检 ----------------
Object.assign(routes, require('./lib/routes/v3')({
  addrs, tailscaleInfo, tunnelInfo, PORT, HTTPS_PORT,
  isHttpsOn: () => HTTPS_ON, ACCESS,
  isAdminReq, isOwnerReq, currentUser, ownerOf, audit, actorOf, ipOf, PATHS,
  LIVE, USERS, PRIVATE, N, BACKUP, PROG, WATCH, SCRAPE, META, C, S, findWithFix,
  DAY, RECO, RECS, OWNER_ONLY: true,
}));

Object.assign(routes, require('./lib/routes/v3-extras')({
  PRIVATE, USERS, LIVE, BACKUP, WATCH, PROG, SCRAPE, META, C, REL, S, findWithFix,
  isOwnerReq: isPrivateOwnerReq, currentUser, ownerOf, audit, actorOf, ipOf, N, PATHS,
  favs, accountUid,
}));
// ---------------- 在线更新（lib/routes/update.js）：版本 / 检查 / 下载 / 应用 ----------------
Object.assign(routes, require('./lib/routes/update')({ isAdminReq }));
// ---------------- 家庭想看申请（lib/routes/requests.js） ----------------
Object.assign(routes, require('./lib/routes/requests')({
  REQ, currentUser, isAdminReq, ownerOf, DAY, LIVE, loadLive, store, C, HOT,
}));
// ---------------- 生态接入（媒体服务器 / 字幕源 / 索引器 / 多网盘 / 插件） ----------------
// 这些模块在 2.x 一直存在，3.0 重构路由时漏了装配，导致 /ecosystem.html 整页 404。
// 管理员边界：媒体服务器和插件是系统级开关，只给超级管理员；索引器/增量/任务给管理员。
Object.assign(routes, require('./lib/routes/mediaserver')({ isOwnerReq }));
Object.assign(routes, require('./lib/routes/incremental')({ isAdminReq }));
Object.assign(routes, require('./lib/routes/prowlarr')({ isAdminReq }));
Object.assign(routes, require('./lib/routes/tasks')({ isAdminReq }));
Object.assign(routes, require('./lib/routes/cloud-drives')({ isAdminReq, isOwnerReq }));
Object.assign(routes, require('./lib/routes/douban')({ isAdminReq }));
Object.assign(routes, require('./lib/routes/emby302')({ isOwnerReq }));
Object.assign(routes, require('./lib/routes/plugins')({ isOwnerReq }));
// 对外 API / MCP：/api/v1 自己校验 Bearer token，不套网页登录态
Object.assign(routes, require('./lib/routes/api-v1')({
  loadLive, version: require('./package.json').version, PRIVATE,
}));
// ---------------- 115 扫码（lib/routes/login115.js） ----------------
Object.assign(routes, require('./lib/routes/login115')({ N, QR_SESSION, ST, markLiveDirty }));
routes['GET /api/play/seg.ts'] = routes['GET /api/play/seg'];

routes['GET /api/status'] = memoApi(routes['GET /api/status'], 30000,
  (o) => !!(o && ((o.n115 && o.n115.ok === false) || o.pending)));
routes['GET /api/cloud/pending'] = memoApi(routes['GET /api/cloud/pending'], 30000,
  (o) => !!(o && o.ok === false),
  (req) => {
    try { return PRIVATE.viewer(req).owner ? 'owner' : 'other'; } catch (e) { return 'other'; }
  });

// ---------------- 权限分层：超级管理员（owner）独占危险开关 ----------------
// owner.json 里登记的 uid = 超级管理员；其它 admin = 普通管理员（审账号、删片、看队列）。
function isOwnerReq(req) {
  // 老「访问密码」登录没有用户身份，但它是管理员自己的钥匙，按超级管理员看
  const t = tokenOf(req);
  const st = ACCESS.state();
  if (st.enabled && t && t === st.token) return true;
  const me = currentUser(req);
  // 带了一个 hub_session 但认不出用户：旧会话已失效，不能借本机地址冒充管理员
  if (!me) return !t && isLocal(req);
  try {
    const o = JSON.parse(fs.readFileSync(PATHS.p('config', 'owner.json'), 'utf8') || '{}');
    return String(o.uid || '') === String(me.id || '');
  } catch (e) { return false; }
}

// 私人片库比普通 owner 开关更严：老「访问密码」是公用钥匙，家人也可能知道，
// 不能凭它看 owner 藏起来的片。只认 owner.json 里那个账号，或本机无会话直连。
function isPrivateOwnerReq(req) {
  const t = tokenOf(req);
  const me = currentUser(req);
  if (!me) return !t && isLocal(req);
  try {
    const o = JSON.parse(fs.readFileSync(PATHS.p('config', 'owner.json'), 'utf8') || '{}');
    return String(o.uid || '') === String(me.id || '');
  } catch (e) { return false; }
}

// 私人片库在权限函数就绪后再接依赖：路由装配只拿到对象引用，真正调用时这里已经配好。
PRIVATE.configure({
  LIVE, N, USERS, ownerOf, currentUser, isOwnerReq: isPrivateOwnerReq, markLiveDirty,
});
function ownerOnlyKey(method, p) {
  if (/^\/api\/daily\/(settings|pass|run|purge|taste)/.test(p)) return true;
  if (/^\/api\/clean\//.test(p)) return true;
  if (/^\/api\/trash\/(plan|run)/.test(p)) return true;
  if (/^\/api\/(storage|backup|security)(\/|$)/.test(p)) return true;
  if (p === '/api/admin/users') return true;
  if (/^\/api\/dav(\/|$)/.test(p)) return true;
  if (/^\/api\/(sources|site)(\/|$)/.test(p)) return true;
  if (/^\/api\/(scrape|edge)(\/|$)/.test(p)) return true;
  if (p === '/api/settings' && method === 'POST') return true;
  // 每日推荐是全局共享配置：改配额/定时、立刻跑一轮、清理旧批，都只归超级管理员。
  if (/^\/api\/daily\/(settings|run|purge)$/.test(p)) return true;
  if (p === '/api/access') return true;
  if (p === '/api/admin/user' && method === 'POST') return true;
  if (/^\/api\/115\//.test(p)) return true;
  if (/^\/api\/edge/.test(p) && method === 'POST') return true;
  if (/^\/api\/mail/.test(p) && method === 'POST') return true;
  if (p === '/api/scrape/settings' && method === 'POST') return true;
  if (p === '/api/scrape/run' || p === '/api/scrape/stop') return true;
  if (p === '/api/dup/clean') return true;
  // 在线更新会覆盖程序文件，只给超级管理员
  if (/^\/api\/update(\/|$)/.test(p)) return true;
  return false;
}
Object.keys(routes).forEach((k) => {
  const i = k.indexOf(' ');
  const method = k.slice(0, i);
  const p = k.slice(i + 1);
  if (!ownerOnlyKey(method, p)) return;
  const fn = routes[k];
  routes[k] = async (req, u, body, res) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    if (!isOwnerReq(req)) return { ok: false, msg: '这个操作只有超级管理员能做（你现在登录的是普通管理员）' };
    return fn(req, u, body, res);
  };
});

// 破坏性 / 全站共享配置类接口：只认管理员（清单见 lib/authz.js）。
// 以前这些只过了 authed()，成员账号（role=member）也能删片、彻底删除、清空队列、改片源。
Object.keys(routes).forEach((k) => {
  const i = k.indexOf(' ');
  const method = k.slice(0, i);
  const p = k.slice(i + 1);
  if (!AUTHZ.needsAdmin(method, p)) return;
  const fn = routes[k];
  routes[k] = async (req, u, body, res) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限（删片、彻底删除、清空队列这类操作不对成员账号开放）' };
    return fn(req, u, body, res);
  };
});

// 首页 HTML 有 250KB+，跨境隧道一抖就传不完整，页面脚本被截断后所有按钮都失效。
// 预压缩 + ETag：手机第二次打开只回一个 304，改了文件 ETag 立刻变、不会跑旧代码。
const GZIP_CACHE = new Map();
// 首页注入了设置，压缩结果按 ETag 缓存一份（设置不变就不重复压 350KB 的页面）
const BOOT_PAGE = { key: '', buf: null };
function gzipOf(file, mtimeMs) {
  const hit = GZIP_CACHE.get(file);
  if (hit && hit.at === mtimeMs) return hit.buf;
  const buf = zlib.gzipSync(fs.readFileSync(file), { level: 6 });
  GZIP_CACHE.set(file, { at: mtimeMs, buf });
  return buf;
}

// 访问日志缓冲：攒 0.7 秒一起写，避免每个请求都同步落盘拖慢响应
const ACC = [];
let ACC_T = null;
// 日志滚动交给 lib/logrot（可单测）：超 8MB 切档，老档留 14 天
const LOGROT = require('./lib/logrot');
// 播放器日志：WebDAV / STRM / 播放直链单独记一份，10MB 上限，超了删最旧的行
const PLAYERLOG = require('./lib/player-log');

// 读日志尾部：只取最后 N 行，最多读 512KB，日志再大也不会把内存和页面拖死
function readLogs(lines = 60) {
  const n = Math.max(5, Math.min(300, Number(lines) || 60));
  const out = {};
  [['server', 'server.log'], ['err', 'server.err.log'], ['access', 'access.log']].forEach(([k, file]) => {
    try {
      const p = PATHS.p('logs', file);
      if (!fs.existsSync(p)) { out[k] = { lines: [], bytes: 0 }; return; }
      const size = fs.statSync(p).size;
      const start = Math.max(0, size - 512 * 1024);
      const buf = fs.readFileSync(p);
      const text = buf.slice(start).toString('utf8');
      const all = text.split(/\r?\n/).filter((x) => x.trim() !== '');
      out[k] = { lines: all.slice(-n), bytes: size };
    } catch (e) {
      out[k] = { lines: [], bytes: 0, err: e.message };
    }
  });
  return out;
}

// 系统日志中心：按来源分组，组内最新在前。只有超级管理员能读。
function readSystemLogs(lines = 120) {
  const n = Math.max(20, Math.min(500, Number(lines) || 120));
  const specs = [
    ['server', '运行日志', 'server.log'],
    ['err', '错误日志', 'server.err.log'],
    ['access', '访问日志', 'access.log'],
    ['tunnel', '隧道日志', 'tunnel.log'],
    ['tunnelErr', '隧道错误', 'tunnel.err.log'],
  ];
  return specs.map(([key, name, file]) => {
    try {
      const p = PATHS.p('logs', file);
      if (!fs.existsSync(p)) return { key, name, lines: [], bytes: 0 };
      const st = fs.statSync(p);
      const size = st.size;
      const start = Math.max(0, size - 512 * 1024);
      const all = fs.readFileSync(p).slice(start).toString('utf8').split(/\r?\n/).filter((x) => x.trim() !== '');
      // 旧日志行（升级前 stdout 重定向写的）没有时间戳：统一补上文件最后写入时间，保证每行都有年月日时间
      const fallback = stampOf(st.mtime);
      const stamped = all.map((x) => (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(x) ? x : fallback + ' ' + x));
      return { key, name, lines: stamped.slice(-n).reverse(), bytes: size };
    } catch (e) {
      return { key, name, lines: [], bytes: 0, err: e.message };
    }
  });
}

const handleReq = async (req, res) => {
  res._hubReq = req;   // json() 靠它读 Accept-Encoding，决定要不要压 API 响应
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const key = `${req.method} ${u.pathname}`;

  // 所有响应都带上安全头（防嵌入、防嗅探、禁 referrer 等）
  Object.entries(secHeaders(req)).forEach(([k, v]) => res.setHeader(k, v));

  // 排障用访问记录：来源 IP / 路径 / 状态码 / 耗时，落在 data/logs/access.log
  // 手机连不上时先看这里——请求到底有没有到服务器，一眼就能分清是「网不通」还是「服务器慢」
  try {
    const t0 = Date.now();
    const s0 = ipOf(req);
    res.on('finish', () => {
      try {
        if (u.pathname.startsWith('/dl/')) return;   // 大文件下载不记，免得刷屏
        const line = [new Date().toISOString(), s0, req.method, u.pathname + (u.search || '').slice(0, 80),
          res.statusCode, (Date.now() - t0) + 'ms'].join('\t');
        ACC.push(line);
        if (!ACC_T) {
          ACC_T = setTimeout(() => {
            ACC_T = null;
            try {
              LOGROT.rotateLog(PATHS.DIRS.logs, 'access.log', 8 * 1024 * 1024);
              fs.appendFileSync(PATHS.p('logs', 'access.log'), ACC.join('\n') + '\n');
              if (ACC.length > 400) ACC.splice(0, ACC.length - 400);
              else ACC.length = 0;
            } catch (e2) { ACC.length = 0; }
          }, 700);
        }
      } catch (e3) { /* 忽略 */ }
    });
  } catch (e4) { /* 忽略 */ }

  // 播放器日志：爆米花 / Infuse 通过 WebDAV、STRM 或播放直链调片，单独记一份，方便查谁在播什么
  try {
    if (/^\/(dav|strm|play)(\/|$)/.test(u.pathname)) {
      const pt0 = Date.now();
      const proute = u.pathname.split('/')[1];
      res.on('finish', () => {
        PLAYERLOG.write({
          req, res, ip: ipOf(req), route: '/' + proute,
          path: u.pathname + (u.search || '').slice(0, 80),
          ms: Date.now() - pt0,
        });
      });
    }
  } catch (e5) { /* 日志不能影响播放 */ }

  // ---- 网络边界：公网来源直接拒绝（本机 / 局域网 / Tailscale / 你自己开的隧道 才放行） ----
  const srcIp = ipOf(req);
  const viaTunnel = isTunnel(req);
  if (viaTunnel && !ACCESS.state().enabled) {
    // 隧道是公网可达的，没有密码就等于把库敞开，宁可不给进
    const m = '还没设访问密码：先在电脑上（设置 → 远程访问）设一个密码，隧道才会放行';
    if (u.pathname.startsWith('/api/')) return json(res, 403, { ok: false, msg: m });
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><meta charset="utf-8"><body style="font:16px/1.7 system-ui;padding:2rem;max-width:32rem">'
      + '<h3>还差一步：设置访问密码</h3><p>' + m + '</p></body>');
  }
  const v6Direct = V6_DIRECT && ACCESS.state().enabled && isPublicV6(srcIp);
  if (!ALLOW_PUBLIC && !viaTunnel && !v6Direct && ipScope(srcIp) === 'public') {
    console.log('[拦截] 公网访问', srcIp, u.pathname);
    if (u.pathname.startsWith('/api/')) return json(res, 403, { ok: false, msg: '公网访问已被拦截（只允许本机 / 局域网 / Tailscale）' });
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden：只允许本机 / 局域网 / Tailscale 访问');
  }

  // ---- WebDAV 根路径兼容：爆米花有的版本先 PROPFIND /，再忽略“路径”字段 ----
  // 只对 DAV 方法生效，网页 GET / 不受影响；内部转给 /strm，密码仍由 STRM handler 校验。
  if (u.pathname === '/' && req.method === 'OPTIONS') {
    res.writeHead(200, { 'DAV': '1,2', 'Allow': 'OPTIONS, PROPFIND, GET, HEAD', 'MS-Author-Via': 'DAV', 'Content-Length': '0' });
    return res.end();
  }
  if (u.pathname === '/' && req.method === 'PROPFIND') {
    req.url = '/strm' + (u.search || '');
    const fn = routes['PROPFIND /strm'];
    if (!fn) { res.writeHead(404); return res.end('Not Found'); }
    try { await fn(req, u, {}, res); }
    catch (e) { console.log('[STRM ROOT ERR]', e.message); if (!res.headersSent) { res.writeHead(500); } res.end('STRM error'); }
    return;
  }
  // ---- 跨站请求拦截：POST 且 Origin 与本站不一致 → 拒绝（防 CSRF） ----
  if (req.method === 'POST' && u.pathname.startsWith('/api/') && req.headers.origin) {
    let oh = '';
    try { oh = new URL(req.headers.origin).host; } catch (e) { oh = ''; }
    if (oh && oh !== String(req.headers.host || '')) {
      return json(res, 403, { ok: false, msg: '跨站请求已被拦截' });
    }
  }

  // ---- 门禁：非本机访问需要密码（设置里开启后生效） ----
  const openApi = u.pathname === '/api/auth/login' || u.pathname === '/api/auth/state'
    || u.pathname === '/api/register' || u.pathname === '/api/auth/me'
    // 投屏：电视没有登录态，靠一次性令牌放行（handler 里校验）
    || u.pathname === '/api/cast/stream' || u.pathname === '/api/cast/seg';
  const openPage = u.pathname === '/login.html' || u.pathname === '/register.html'
    // WebDAV 客户端（爆米花）没有网页登录态，靠它自己的 Basic 密码鉴权
    || u.pathname === '/dav' || u.pathname.startsWith('/dav/')
    // STRM 目录走 DAV Basic；/play 走 .strm 里的路径令牌，不依赖网页登录态
    || u.pathname === '/strm' || u.pathname.startsWith('/strm/')
    || u.pathname === '/play' || u.pathname.startsWith('/play/')
    // 安卓安装包：成员还没装 Tailscale 就进不了站点，这个文件先无条件放行（开源包，不含任何私密数据）
    || u.pathname.startsWith('/dl/')
    // PWA 外壳：manifest 与图标不含数据，被门禁 302 到登录页会让「添加到主屏幕」装不上
    || u.pathname === '/manifest.json' || u.pathname === '/favicon.ico'
    || u.pathname === '/icon.svg' || /^\/icon-\d+\.png$/.test(u.pathname);
  if (!openApi && !openPage && !authed(req)) {
    if (u.pathname.startsWith('/api/')) {
      return json(res, 401, { ok: false, needLogin: true, msg: '需要访问密码' });
    }
    // 用 302 而不是直接吐登录页：CDN 不会缓存重定向，
    // 否则「未登录版首页」可能被边缘缓存后发给所有人
    const back = encodeURIComponent(u.pathname + (u.search || ''));
    res.writeHead(302, { Location: '/login.html?next=' + back, 'Cache-Control': 'private, no-store' });
    return res.end();
  }

  if (u.pathname.startsWith('/api/')) {
    const fn = routes[key];
    if (!fn) return json(res, 404, { ok: false, msg: 'no such api' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const out = await fn(req, u, body, res);
      if (!res.headersSent) json(res, 200, out);   // 代理图片这类已经自己写过响应的，就不再包 JSON
    } catch (e) {
      // 「库里找不到这条」属于客户端拿着旧 id，不该算服务器 500（日志里会误导成崩溃）
      const notFound = /没找到|不存在|缺少 id|没有能在线转码|拿不到播放凭证/.test(String(e.message || ''));
      if (!notFound) console.log('[API ERR]', key, e.message);
      json(res, notFound ? 404 : 500, { ok: false, msg: e.message });
    }
    return;
  }

  // WebDAV（只读）：非 /api 路由，单独派发，PROPFIND 这类方法也要收
  if (u.pathname === '/dav' || u.pathname.startsWith('/dav/')) {
    // 路由键只有 /dav 一个，子路径交给 handler 自己按 req.url 解析
    const fn = routes[`${req.method} /dav`];
    if (!fn) { res.writeHead(404); return res.end('Not Found'); }
    try { await fn(req, u, {}, res); }
    catch (e) { console.log('[DAV ERR]', key, e.message); if (!res.headersSent) { res.writeHead(500); } res.end('DAV error'); }
    return;
  }

  // STRM 虚拟目录：同样走 WebDAV 方法，但目录里放的是 .strm 文本
  if (u.pathname === '/strm' || u.pathname.startsWith('/strm/')) {
    const fn = routes[`${req.method} /strm`];
    if (!fn) { res.writeHead(404); return res.end('Not Found'); }
    try { await fn(req, u, {}, res); }
    catch (e) { console.log('[STRM ERR]', key, e.message); if (!res.headersSent) { res.writeHead(500); } res.end('STRM error'); }
    return;
  }

  // .strm 里的播放地址：路径 token 鉴权，不需要网页登录态/DAV 密码
  if (u.pathname === '/play' || u.pathname.startsWith('/play/')) {
    const fn = routes[`${req.method} /play`];
    if (!fn) { res.writeHead(404); return res.end('Not Found'); }
    try { await fn(req, u, {}, res); }
    catch (e) { console.log('[PLAY ERR]', key, e.message); if (!res.headersSent) { res.writeHead(500); } res.end('PLAY error'); }
    return;
  }

  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(PUB, p);
  if (!file.startsWith(PUB) || !fs.existsSync(file)) {
    res.writeHead(404); return res.end('Not Found');
  }
  const ext = path.extname(file);
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.apk': 'application/vnd.android.package-archive' }[ext] || 'application/octet-stream';
  const st = fs.statSync(file);
  // 目录也会通过 existsSync；不拦掉的话 createReadStream 会抛 EISDIR，未处理会直接把进程打挂。
  if (!st.isFile()) {
    res.writeHead(404); return res.end('Not Found');
  }
  const textType = /\.(html?|js|css|json|webmanifest|svg)$/i.test(file);
  // 首页：把「当前设置」注进 HTML，第一帧就是真实值。
  // ETag 里带上这份状态的指纹 —— 设置一改 ETag 就变，浏览器不会拿旧页面显示旧数字。
  if (p === '/index.html') {
    const boot = bootStateJson();
    const text = fs.readFileSync(file, 'utf8').replace('window.__BOOT__={};', 'window.__BOOT__=' + boot + ';');
    const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '-' + crypto.createHash('sha1').update(boot).digest('hex').slice(0, 8) + '"';
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, no-cache');
    if (String(req.headers['if-none-match'] || '').split(',').some((x) => x.trim() === etag)) {
      res.writeHead(304); return res.end();
    }
    const wantGz = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    let buf;
    if (BOOT_PAGE.key !== etag || !BOOT_PAGE.buf) {
      BOOT_PAGE.key = etag;
      BOOT_PAGE.buf = {
        plain: Buffer.from(text),
        gz: zlib.gzipSync(Buffer.from(text), { level: 6 }),
      };
    }
    buf = wantGz ? BOOT_PAGE.buf.gz : BOOT_PAGE.buf.plain;
    const hdr = { 'Content-Type': mime, 'Content-Length': buf.length };
    if (wantGz) { hdr['Content-Encoding'] = 'gzip'; hdr.Vary = 'Accept-Encoding'; }
    res.writeHead(200, hdr);
    return res.end(buf);
  }
  // no-cache + ETag：允许存，但每次问一次；文件一改 ETag 就变，改代码刷新立刻生效
  const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
  res.setHeader('ETag', etag);
  // public 让 Cloudflare 边缘能存页面（手机直接从边缘拿，不必每次穿越隧道）；
  // no-cache 让浏览器每次用 ETag 校验，改了代码立刻生效，不会跑旧 JS。
  res.setHeader('Cache-Control', textType ? 'public, no-cache' : 'public, max-age=86400');
  if (ext === '.apk') res.setHeader('Content-Disposition', 'attachment; filename="tailscale-1.104.6.apk"');
  if (String(req.headers['if-none-match'] || '').split(',').some((x) => x.trim() === etag)) {
    res.writeHead(304); return res.end();
  }
  const wantGzip = textType && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  if (textType) {
    const buf = wantGzip ? gzipOf(file, st.mtimeMs) : fs.readFileSync(file);
    if (wantGzip) { res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Vary', 'Accept-Encoding'); }
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length });
    return res.end(buf);
  }
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': st.size });
  const rs = fs.createReadStream(file);
  rs.on('error', (e) => {
    console.log('[STATIC ERR]', e && e.message ? e.message : e);
    try { res.destroy(); } catch (x) { /* 已断开 */ }
  });
  rs.pipe(res);
};
const server = http.createServer((req, res) => {
  // async 路由里任何漏掉的异常都在这里收口，避免一个坏请求把 Node 进程带走。
  Promise.resolve(handleReq(req, res)).catch((e) => {
    console.log('[REQ ERR]', e && e.message ? e.message : e);
    try {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (!res.writableEnded) res.end('服务处理失败');
    } catch (x) { /* 已断开 */ }
  });
});

// cloudflared 会复用 HTTP/2 长连接，Node 默认 5 秒 keepAlive 会把仍在复用的连接掐断，
// 隧道日志刷 "http2: stream closed"，外网表现就是页面能开、点什么都没数据回来。
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
// 注意：requestTimeout 管的是「收完客户端整个请求」的时间，不是往客户端发视频流的时间。
// 设 0 会让一个连上却不发完请求的连接永久占住，几百个就够把服务拖死；120 秒对正常请求足够宽。
server.requestTimeout = 120000;

function banner() {
  const url = 'http://127.0.0.1:' + PORT;
  console.log('');
  console.log('  115 影视库助手已启动');
  console.log('  本机：' + url + '（资源站登录：' + url + '/setup.html）');
  const list = addrs();
  list.filter((x) => !x.ts && !x.v6).forEach((x) => console.log('  局域网：' + urlOf(x.ip) + '  (' + x.iface + '，手机同 Wi-Fi 可用)'));
  const v6 = list.filter((x) => x.v6);
  if (v6.length) v6.forEach((x) => console.log('  IPv6：' + urlOf(x.ip) + '  (' + x.iface + '，手机开流量也能连)'));
  else console.log('  IPv6：本机还没有公网 IPv6（路由器 WAN 侧没拿到前缀，见 README 的「IPv6 直连」）');
  const ts = list.filter((x) => x.ts);
  if (ts.length) ts.forEach((x) => console.log('  Tailscale：' + urlOf(x.ip) + '  (装在外面的手机也能进)'));
  else console.log('  远程：还没装 Tailscale / 其它穿透');
  console.log('  访问密码：' + (ACCESS.state().enabled ? '已开启（非本机需要密码）' : '未设置（建议在设置里加一个）'));
  console.log('');
}

// '::' 是双栈（IPv4+IPv6）监听；个别系统/环境不支持时自动退回只监听 IPv4，不至于起不来
let listenRetried = false;
server.on('error', (e) => {
  if (!listenRetried && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTO', 'EINVAL'].includes(e.code)) {
    listenRetried = true;
    console.log('  IPv6 监听不可用（' + e.code + '），改为只监听 IPv4');
    server.listen(PORT, '0.0.0.0', banner);
    return;
  }
  // 只有端口被占用才必须退出；其它运行期错误（如 TLS/连接重置）记日志即可，别把整个影视库带下线。
  if (e.code !== 'EADDRINUSE') {
    console.log('[server] 监听异常：' + e.code + ' ' + e.message + '（服务继续运行）');
    return;
  }
  console.log('[server] 启动失败：' + e.code + ' ' + e.message);
  process.exit(1);
});
server.listen(PORT, HOST, banner);

// 服务起来后开始后台预热片头/片尾：全库剧集 + 每日推荐 + 新下载自动排队
setTimeout(() => { try { INTRO_PRE.start(); } catch (e) { console.log('[片头预热] 启动失败：' + e.message); } }, 5000);

// 安全告警待发队列：上次发信失败、或服务重启前没发出去的，起来后补发一次
setTimeout(() => { SECW.flush().catch(() => {}); }, 10000);
// 运行守护：外部心跳、每日摘要、115/下载异常；云备份自己也按周期跑
OPS.start();
BACKUP115.start();
CODEBACKUP.start();
// 局域网自发现：UDP 上等着同网段设备的问询（tools\find-hub.js 就是配套的小工具）
DISC.start();

// ---------- HTTPS 监听（可选，和 http 并存） ----------
// data/secrets/https 下放着 privkey.pem + fullchain.pem 才启用，没有就只跑 http，不影响任何现有访问。
// 这是自签证书：浏览器第一次会提示「不安全」，手机上可以点「继续访问」，或者把 fullchain.pem 装成受信任证书，之后就干净了。
// 原来的 http 端口不动 —— Tailscale、云端隧道、老设备仍走 http，两个入口同时可用。
try {
  const tlsDir = PATHS.p('secrets', 'https');
  const kf = path.join(tlsDir, 'privkey.pem');
  const cf = path.join(tlsDir, 'fullchain.pem');
  if (fs.existsSync(kf) && fs.existsSync(cf)) {
    const hs = require('https').createServer({
      key: fs.readFileSync(kf),
      cert: fs.readFileSync(cf),
      minVersion: 'TLSv1.2',
    }, handleReq);
    hs.keepAliveTimeout = 65000;
    hs.headersTimeout = 66000;
    hs.requestTimeout = 120000;   // 同 http：只限制收请求的时间，不影响视频响应流
    hs.on('error', (e) => console.log('[https] 监听 ' + HTTPS_PORT + ' 失败：' + e.code + '，http 端口仍可用'));
    hs.listen(HTTPS_PORT, '0.0.0.0', () => {
      HTTPS_ON = true;
      const lan = addrs().filter((x) => !x.ts && !x.v6).map((x) => 'https://' + x.ip + ':' + HTTPS_PORT);
      console.log('  HTTPS：https://127.0.0.1:' + HTTPS_PORT
        + (lan.length ? '（局域网 ' + lan.join(' / ') + '）' : '')
        + '  自签证书，首次访问点「继续访问」即可');
    });
  } else {
    console.log('  HTTPS：未启用（data/secrets/https 下没有 privkey.pem + fullchain.pem）');
  }
} catch (e) {
  console.log('[https] 启动失败：' + e.message + '（http 端口仍可用）');
}

// 启动 8 秒后先归档一次（重启后不用干等一分钟），之后每 12 秒一次；
// 前台队列每 8 秒拉一次 /api/library，也会顺手 kick 一次，所以 115 完成后通常几秒内进归档
setTimeout(() => { autoSettle(); }, 8 * 1000);
setInterval(() => { autoSettle(); }, 12 * 1000);

// ---------- 后台：刮削补全 ----------
// 旧片子不可能一上线就全刮完，所以让它在后台自己慢慢补：每 8 分钟挑一批缺海报的，
// 一次最多 40 部（手动点「全部刮削」才一次跑完）。
let lastScrapeDay = '';
let scrapeBusy = false;
async function scrapeTick() {
  if (scrapeBusy) return;
  const st = SCRAPE.settings();
  if (!st.on) return;
  if (SCRAPE.status().running) return;
  const items = ((LIVE.cache && LIVE.cache.items) || []).filter((x) => x.name);
  if (!items.length) return;
  // 说明文件、以及最近刚搜过没搜到的，不算「缺海报」：不然每 8 分钟都把同一批重新数一遍
  const scrapeable = items.filter((x) => !SCRAPE.isSidecar(x.name) && !SCRAPE.missedRecently(x.name));
  const missing = scrapeable.filter((x) => !SCRAPE.get(x.name));
  if (!missing.length) return;
  const now = new Date();
  const today = dayStr(now);
  const daily = lastScrapeDay !== today && now.getHours() >= Number(st.hour || 4);
  if (daily) lastScrapeDay = today;
  const take = daily ? missing.slice(0, 200) : (st.autoNew ? missing.slice(0, 40) : []);
  if (!take.length) return;
  scrapeBusy = true;
  console.log('[刮削] 后台补全', take.length, '部（库里还缺', missing.length, '）');
  try {
    await SCRAPE.runBatch(take.map((x) => ({ name: x.name })), { mode: 'missing' });
    markLiveDirty(1500);
  } catch (e) {
    console.log('[刮削] 出错', e.message);
  } finally {
    scrapeBusy = false;
  }
}
// ---------- 后台：等域名在 Cloudflare 生效，自动把 Worker 绑上去 ----------
// 用户在阿里云改了 NS 之后不用管，这里每 10 分钟看一眼：一旦变成 active，
// 立刻把 hub-edge 绑到这个域名上，并把地址写进边缘加速配置。
async function bindEdgeDomain() {
  const f = PATHS.p('secrets', 'cf.json');
  let c;
  try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return; }
  if (!c || c.done || c.binding) return;
  const H = { 'X-Auth-Email': c.email, 'X-Auth-Key': c.key, 'Content-Type': 'application/json', Accept: 'application/json' };
  const base = 'https://api.cloudflare.com/client/v4';
  try {
    const r = await fetch(`${base}/zones/${c.zoneId}`, { headers: H });
    const j = await r.json();
    const st = j && j.result && j.result.status;
    if (st !== 'active') return;
    c.binding = true;
    fs.writeFileSync(f, JSON.stringify(c, null, 1));
    const rb = await fetch(`${base}/accounts/${c.accountId}/workers/domains`, {
      method: 'PUT', headers: H,
      body: JSON.stringify({ environment: 'production', hostname: c.host, service: 'hub-edge', zone_id: c.zoneId }),
    });
    const jb = await rb.json();
    c.binding = false;
    c.done = true;
    c.bindOk = !!jb.success;
    c.bindMsg = jb.success ? '' : JSON.stringify(jb.errors || []).slice(0, 200);
    fs.writeFileSync(f, JSON.stringify(c, null, 1));
    if (jb.success) {
      saveEdge({ base: 'https://' + c.host });
      console.log('[边缘] 域名已生效，Worker 已绑定：https://' + c.host);
    } else {
      console.log('[边缘] 绑定失败：' + c.bindMsg);
    }
  } catch (e) { console.log('[边缘] 检查出错：' + e.message); }
}
setTimeout(() => { bindEdgeDomain().catch(() => {}); }, 30 * 1000);
setInterval(() => { bindEdgeDomain().catch(() => {}); }, 10 * 60 * 1000);

setTimeout(() => { scrapeTick().catch(() => {}); }, 2 * 60 * 1000);
setInterval(() => { scrapeTick().catch(() => {}); }, 8 * 60 * 1000);

// ---------- 后台任务：体积统计 / 容量守则 / 回收站清理 ----------

let statsFails = 0, badRetry = 0;
async function warmStats() {
  if (PREVIEW) return;
  try {
    await runHeavy(async () => {
      const ph = await playhouse();
      await ST.build(ph, true);
    });
    const sn = ST.snapshot();
    statsFails = 0;
    console.log('[体积统计] 完成：', fmtGB(sn.total), sn.count, '项', sn.unknown ? `（${sn.unknown} 项体积未知）` : '');
    // 体积算齐了 → 让影视库缓存重新对一遍，把 0 体积补上（去重算「白占多少」要靠它）
    markLiveDirty(3000);
    if (sn.bad && sn.bad.length) {
      if (badRetry < 4) { badRetry++; setTimeout(warmStats, 6 * 60 * 1000); }
    } else badRetry = 0;
  } catch (e) {
    statsFails++;
    console.log('[体积统计] 失败', e.message, '（第', statsFails, '次）');
    // 115 限流时别频繁重试，越试封得越久
    if (statsFails <= 2) setTimeout(warmStats, 25 * 60 * 1000);
  }
}

let lastQuotaRun = 0;
async function autoQuota() {
  if (PREVIEW) return;
  const st = getSettings();
  if (!st.autoClean) return;
  if (Date.now() - lastQuotaRun < 30 * 60 * 1000) return;
  const lock = MAINT.enter('容量清理');
  if (!lock) return;   // 回收站/手动清理正在动文件，这轮先让开
  try {
    const ph = await playhouse();
    const p = await runHeavy(() => cleanPlan(ph));
    if (p.incomplete && p.incomplete.length) { console.log("[容量守则] 有分类统计不完整，先不动手"); return; }
    if (p.total <= p.limit) return;
    lastQuotaRun = Date.now();
    const out = await cleanRun(ph, p.plan);
    const freed = out.filter((x) => x.ok).reduce((a, x) => a + (x.size || 0), 0);
    pushLog({ type: 'quota-auto', limit: p.limit, before: p.total, after: p.after, freed, items: out.filter((x) => x.ok).map((x) => x.name).slice(0, 20) });
    console.log('[容量守则] 清理', out.filter((x) => x.ok).length, '项，释放', fmtGB(freed));
  } catch (e) {
    console.log('[容量守则] 失败', e.message);
  } finally {
    lock.release();
  }
}

async function autoTrash() {
  if (PREVIEW) return;
  const st = getSettings();
  if (!st.autoTrash) return;
  const lock = MAINT.enter('回收站清理');
  if (!lock) return;   // 容量清理/手动清理正在动文件，这轮先让开
  try {
    const ph = await playhouse();
    const r = await trashRun(ph, st.trashKeepMin);
    if (r.removed) {
      console.log('[回收站] 自动清空', r.removed, '项（保留', r.keep, '分钟）');
      pushLog({ type: 'trash-auto', keep: r.keep, items: (r.items || []).filter((x) => x.ok).map((x) => x.name).slice(0, 20) });
      markLiveDirty(2000);
    }
  } catch (e) {
    console.log('[回收站] 失败', e.message);
  } finally {
    lock.release();
  }
}

setTimeout(() => { warmStats(); }, 45 * 1000);
setTimeout(() => { autoTrash(); }, 90 * 1000);
setInterval(() => { autoQuota(); }, 10 * 60 * 1000);
// 每 5 分钟看一次：保留时间可以设到 30 分钟，按小时跑会让「30 分钟」形同虚设
setInterval(() => { autoTrash(); }, 5 * 60 * 1000);
setInterval(() => { warmStats(); }, 60 * 60 * 1000);
// 缓存守则：超过上限只削最旧的海报缓存；日志超上限才清访问/隧道日志，不动台账与密钥
function cacheTrimTick() {
  try {
    const r = STORAGE.enforce();
    if (r.freed) console.log('[缓存守则] 清海报', r.trimmedPosters, '张，日志', r.trimmedLogs, '个，释放', (r.freed / 1048576).toFixed(1), 'MB');
  } catch (e) {
    console.log('[缓存守则] 失败', e.message);
  }
}
setTimeout(cacheTrimTick, 60 * 1000);
setInterval(cacheTrimTick, 5 * 60 * 1000).unref();
// 台账每日快照：同一天只建一次，保留最近 14 份；写台账前的上一版另存为 library.json.bak
function backupTick() {
  if (PREVIEW) return;
  try {
    const b = BACKUP.maybeCreate();
    if (b) console.log('[台账备份] 已创建', b.name, '共', b.count, '份');
  } catch (e) {
    console.log('[台账备份] 失败', e.message);
  }
}
setTimeout(backupTick, 10 * 1000);
setInterval(backupTick, 30 * 60 * 1000).unref();
// 启动时清一次过期日志档（access.log 切出去的老档只留 14 天）
LOGROT.pruneLogs(PATHS.DIRS.logs, 14);
// 台账和真实库对账：删掉的东西不该在台账里继续挂着（页面开着时也在后台自己清）
setInterval(() => { try { reconcileLedger(); } catch (e) { /* 忽略 */ } }, 15 * 60 * 1000);

// 有人正在看页面时，趁空闲把影视库缓存养着 —— 这样他随时刷新都是秒开
// 20 分钟没人打开过页面就不刷了，省 115 的请求额度
setInterval(() => {
  if (Date.now() - (LIVE.visitAt || 0) > 20 * 60 * 1000) return;
  if (LIVE.building || ST.snapshot().building) return;
  if (liveAge() > LIVE_TTL) refreshLive().catch(() => {});
}, 2 * 60 * 1000);

// 爆米花/WebDAV 不会打开网页，不能只靠「有人访问页面」才刷新真实库。
// 每天凌晨 4 点后自动重扫一次，让新入库、手动整理、4K 原盘和剧集都进 /strm。
let liveScanDay = '';
function liveDailyScan() {
  if (PREVIEW) return;
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (liveScanDay === day) return;
  if (now.getHours() < 4) return;
  if (LIVE.building || (ST.snapshot && ST.snapshot().building)) return;
  liveScanDay = day;
  console.log('[影视库] 每日自动扫描开始', day);
  refreshLive()
    .then(() => console.log('[影视库] 每日自动扫描完成', day))
    .catch((e) => {
      liveScanDay = '';
      console.log('[影视库] 每日自动扫描失败', e.message);
    });
}
setTimeout(liveDailyScan, 3 * 60 * 1000);
setInterval(liveDailyScan, 10 * 60 * 1000).unref();

// ---------- 订阅追更 ----------
// 真正的检查间隔由设置里的 subIntervalH 控制，这里只是每 20 分钟来问一次
function subAuto() {
  if (PREVIEW) return;
  if (!subLib.all().filter((s) => s.enabled).length) return;
  subTick().then((r) => {
    if (!r || !r.items || !r.items.length) return;
    const hit = r.items.filter((x) => x.started || (x.newEps > 0));
    if (hit.length) console.log('[订阅]', hit.map((x) => `${x.title} → ${x.msg}`).join(' | '));
  }).catch((e) => console.log('[订阅]', e.message));
}
setTimeout(() => { subAuto(); }, 3 * 60 * 1000);
setInterval(() => { subAuto(); }, 20 * 60 * 1000);

// ---------- 每日热门自动入库 ----------
// 每 10 分钟问一次「到点没」；当天失败会在 1 小时后自动重试，最多 3 次。
// dailyDay 保留给外部 resetDailyDay 用，不再作为「今天跑过就永远跳过」的闸门。
let dailyDay = '';
// 下一次到点时间（给设置页显示，证明这个时间是活的；失败后显示自动重试时间）
function dailyNext(st) {
  const s = st || DAY.settings();
  if (!s || !s.enabled) return null;
  const now = new Date();
  const h = Number(s.hour == null ? 4 : s.hour);
  const today = dayStr(now);
  const last = DAY.get().lastRun;
  const retry = DAY.get().retry;
  const lastDone = !!(last && last.batch === today && !last.planOnly && last.status === 'done');
  const retrySame = !!(retry && String(retry.batch) === today);
  const retryMax = Number(DAY.RETRY_MAX) || 3;
  // 今天失败还没用完重试次数：下一次就是自动重试时间，别显示成明天 5 点
  if (!lastDone && retrySame) {
    const attempts = Number(retry.attempts) || 0;
    if (attempts < retryMax) {
      const atRetry = Math.max(now.getTime(), Number(retry.nextAt) || now.getTime());
      return {
        at: atRetry, hour: h, todayDone: false, enabled: true,
        retryAt: atRetry, retryNext: attempts + 1, retryMax,
      };
    }
    const tm = new Date(now);
    tm.setDate(tm.getDate() + 1);
    tm.setHours(h, 0, 0, 0);
    return { at: tm.getTime(), hour: h, todayDone: false, enabled: true, failedToday: true };
  }
  const todayDone = lastDone || DAY.get().auto.some((x) => x && x.batch === today);
  const at = new Date(now);
  at.setHours(h, 0, 0, 0);
  if (todayDone || at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return { at: at.getTime(), hour: h, todayDone, enabled: true };
}
function dailyAuto() {
  if (PREVIEW) return;
  const st = DAY.settings();
  if (!st.enabled) return;
  if (DAILY_BUSY) return;
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const h = Number(st.hour == null ? 4 : st.hour);
  const last = DAY.get().lastRun;
  const retry = DAY.get().retry;
  const todayRun = last && last.batch === day && !last.planOnly ? last : null;
  if (todayRun && todayRun.status === 'done') return;
  const retrySame = !!(retry && String(retry.batch) === day);
  // 升级前留下的失败记录没有重试状态，不自动补跑，避免半夜突然清旧片、下一大批
  if (todayRun && todayRun.status === 'error' && !retrySame) return;
  const retryMax = Number(DAY.RETRY_MAX) || 3;
  if (retrySame) {
    const attempts = Number(retry.attempts) || 0;
    if (attempts >= retryMax) return;
    const nextAt = Number(retry.nextAt) || 0;
    if (nextAt && now.getTime() < nextAt) return;
  }
  if (now.getHours() < h) return;
  const retryTag = retrySame ? `（第 ${(Number(retry.attempts) || 0) + 1} 次自动重试）` : '';
  const hasTodayBatch = store.all().some((x) => x.auto && String(x.batch) === day);
  // 今天已经有一批自动任务在跑/跑过，但上一轮可能被重启打断：不能再直接跳过，
  // 否则 400GB 只下了几项就永远停在那里。接着这批没跑完的配额继续提交。
  if (hasTodayBatch) {
    console.log('[每日] 续跑未完成批次', day + retryTag);
    dailyRun({ resume: true })
      .then((r) => {
        console.log('[每日] 续跑完成：', r.ok ? `本批共 ${r.added.length} 项，累计 ${(r.totalSize / 1024 ** 3).toFixed(1)}GB` : r.msg);
        // 每日推荐刚转存/归档完，延迟刷新一次真实库，/strm 马上能扫到新片。
        if (r.ok) markLiveDirty(5000);
      })
      .catch((e) => console.log('[每日] 续跑失败', e.message));
    return;
  }
  console.log('[每日] 开始执行', day + retryTag);
  dailyRun()
    .then((r) => {
      console.log('[每日] 完成：', r.ok ? `转入 ${r.added.length} 项，清理 ${(r.purged || []).filter((x) => x.ok).length} 项` : r.msg);
      if (r.ok) markLiveDirty(5000);
    })
    .catch((e) => console.log('[每日] 失败', e.message));
}
setInterval(() => { dailyAuto(); }, 10 * 60 * 1000);
setTimeout(() => { dailyAuto(); }, 90 * 1000);

// ---------- 边缘缓存自动清理 ----------
// Cloudflare 现在把「网页本体」在边缘存 6 小时（规则名：网页静态资源边缘缓存）：
// 访客打开页面直接从边缘拿，不用每次穿隧道回源，链路一抖也不至于卡在「正在加载」。
// 代价是改了 public/ 里的页面，边缘还留着旧版。这里盯文件指纹，一改就自动 purge，
// 不用再靠人记住「改完必须手动清缓存」这回事。
(function edgePurgeWatch() {
  if (PREVIEW) { console.log('[purge] 预览模式，已跳过边缘缓存监视'); return; }
  const PTH = require('./lib/paths');
  let CF = null;
  try { CF = JSON.parse(fs.readFileSync(PTH.p('secrets', 'cf.json'), 'utf8')); } catch (e) { return; }
  if (!CF || !CF.email || !CF.key || !CF.zoneId) return;
  const SITE = CF.site || ('hub.' + (CF.name || 'example.com'));   // 走隧道那个域名
  const STORE = PTH.p('config', 'edge-purge.json');
  const WATCH = /\.(html?|js|css|json|webmanifest|svg|png|ico)$/i;
  let last = new Map();
  try { Object.entries(JSON.parse(fs.readFileSync(STORE, 'utf8'))).forEach(([k, v]) => last.set(k, v)); } catch (e) { /* 首次运行 */ }

  function scan(dir, rel, out) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return out; }
    for (const n of names) {
      const full = path.join(dir, n);
      const r = rel ? rel + '/' + n : n;
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (st.isDirectory()) { scan(full, r, out); continue; }
      if (WATCH.test(n)) out.set(r, st.size + ':' + Math.floor(st.mtimeMs));
    }
    return out;
  }
  const snap = () => scan(PUB, '', new Map());
  const urlsOf = (rel) => (rel === 'index.html')
    ? ['https://' + SITE + '/', 'https://' + SITE + '/index.html']
    : ['https://' + SITE + '/' + rel];

  let timer = null, errAt = 0;
  function purge(files) {
    fetch('https://api.cloudflare.com/client/v4/zones/' + CF.zoneId + '/purge_cache', {
      method: 'POST',
      headers: { 'X-Auth-Email': CF.email, 'X-Auth-Key': CF.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files }),
    }).then((r) => r.json()).then((j) => {
      if (j && j.success) console.log('[purge] 边缘缓存已清：', files.join(' '));
      else console.log('[purge] 清理失败：', JSON.stringify((j && j.errors) || j));
    }).catch((e) => {
      if (Date.now() - errAt > 60 * 1000) { errAt = Date.now(); console.log('[purge] 清理失败：', e.message); }
    });
  }
  function check() {
    const now = snap();
    const files = [];
    now.forEach((v, k) => { if (last.get(k) !== v) urlsOf(k).forEach((u) => files.push(u)); });
    last = now;
    try { fs.writeFileSync(STORE, JSON.stringify(Object.fromEntries(now))); } catch (e) { /* 忽略 */ }
    if (!files.length) return;
    clearTimeout(timer);
    timer = setTimeout(() => purge([...new Set(files)]), 5000);   // 连着改几个文件时合并成一次
  }
  check();                                            // 启动时对比一次：服务停着的时候改过也会清
  setInterval(check, 20 * 1000);
  console.log('[purge] 已开启：public/ 一改就自动清边缘缓存（不用再手动 purge）');
})();
