'use strict';
// 每日自动入库：设置、自动入库台账（用于第二天清理）、偏好学习
const P = require('./paths');
const JF = require('./json-safe');
const F_DAILY = P.p('db', 'daily.json');
const F_TASTE = P.p('db', 'taste.json');

const DEF = {
  enabled: false,        // 每日自动任务开关
  hour: 4,               // 每天几点跑
  quotaGB: 5120,         // 每天最多下多少（GB）—— 5TB
  reserveGB: 200,        // 永远给网盘留的余量，配额会自动按剩余空间打折
  actualCapGB: 2048,     // 换源不占计划额度，但当天实际体积超过这个硬顶就暂停自动换源
  pages: 3,              // 每个分类翻几页候选
  dirs: ['电影', '剧集', '动画'],
  catMin: { 电影: 20, 剧集: 25, 动画: 10 },  // 每天展示的 60 条里，各分类至少留几条
  recoSource: 'mixed',   // 推荐来源：mixed=多平台综合 · douban=只用豆瓣热门 · site=资源站最近更新
  minScore: 55,          // 低于这个分不选
  purgePrev: true,       // 开跑前清掉上一批自动入库的（只删自己下的）
  keepLast: true,        // 星标的永不清理
};

function valid(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function normalizeCatMin(v) {
  const src = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const out = {};
  ['电影', '剧集', '动画'].forEach((d) => {
    const n = Number(src[d]);
    out[d] = Number.isFinite(n) ? Math.max(0, Math.min(60, Math.floor(n))) : DEF.catMin[d];
  });
  return out;
}
function read(f, d) {
  try { const o = JF.read(f, valid); return o == null ? d : o; } catch (e) {
    console.log('[daily] 读取失败：' + e.message);
    return d;
  }
}
function write(f, o) {
  try { JF.write(f, o, valid); } catch (e) { console.log('[daily] 保存失败：' + e.message); }
}

let store = read(F_DAILY, null);
if (!store || typeof store !== 'object') store = {};
store.settings = { ...DEF, ...(store.settings || {}) };
store.settings.catMin = normalizeCatMin(store.settings.catMin);
store.auto = Array.isArray(store.auto) ? store.auto : [];
store.history = Array.isArray(store.history) ? store.history : [];
store.purgeLog = Array.isArray(store.purgeLog) ? store.purgeLog : [];
store.plan = store.plan || null;
store.lastRun = store.lastRun || null;
store.reco = store.reco && typeof store.reco === 'object' ? store.reco : {};
// 等片源队列：搜不到种子的新片/在映片不再当天丢掉，每天自动重试，出源自动补下
store.waiting = Array.isArray(store.waiting) ? store.waiting : [];

function save() { write(F_DAILY, store); }

// 本机日期（东八区）：0:00–8:00 之间不能再按 UTC 算成昨天
function localDay() {
  const x = new Date();
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

function get() { return store; }
function settings(patch) {
  if (patch) {
    const allow = {};
    Object.keys(DEF).forEach((k) => { if (patch[k] !== undefined) allow[k] = patch[k]; });
    // catMin 是对象，不能整块覆盖：页面只提交改动的分类时，其他分类的保底要继续保留
    if (allow.catMin && typeof allow.catMin === 'object' && !Array.isArray(allow.catMin)) {
      const cur = store.settings.catMin && typeof store.settings.catMin === 'object' ? store.settings.catMin : DEF.catMin;
      const next = { ...cur };
      ['电影', '剧集', '动画'].forEach((d) => {
        if (allow.catMin[d] === undefined) return;
        const n = Number(allow.catMin[d]);
        if (Number.isFinite(n)) next[d] = Math.max(0, Math.min(60, Math.floor(n)));
      });
      allow.catMin = next;
    } else if (allow.catMin !== undefined) {
      delete allow.catMin;
    }
    store.settings = { ...store.settings, ...allow };
    save();
  }
  return store.settings;
}

/* ---------- 自动入库台账 ---------- */

// 记一条自动入库的东西（第二天要清的就靠它）
function track(entry) {
  const id = String(entry.id || '');
  if (!id) return;
  store.auto = store.auto.filter((x) => String(x.id) !== id);
  store.auto.push({
    id,
    name: entry.name || '',
    dir: entry.dir || '',
    size: Number(entry.size) || 0,
    batch: entry.batch || localDay(),
    at: Date.now(),
  });
  // 只留最近 10 批，防止无限增长
  const batches = [...new Set(store.auto.map((x) => x.batch))].sort();
  while (batches.length > 10) {
    const kill = batches.shift();
    store.auto = store.auto.filter((x) => x.batch !== kill);
  }
  save();
}
function untrack(id) {
  const k = String(id);
  store.auto = store.auto.filter((x) => String(x.id) !== k);
  save();
}
function autoList() { return store.auto; }
function autoOfBatch(batch) {
  return store.auto.filter((x) => !batch || x.batch === batch);
}

// 已清理记录日志：某天这批自动入库已经彻底删掉/已不在库里，只留一条记录给页面看，
// 最多保留最近 30 批，和正在等待清理的活台账（store.auto）分开，避免把“已删除”当成“还在库里”。
const PURGE_LOG_MAX = 30;
function recordPurge(rec) {
  const batch = String((rec && rec.batch) || '');
  if (!batch) return null;
  const raw = Array.isArray(rec.items) ? rec.items : [];
  const items = raw.map((x) => ({
    name: String((x && x.name) || ''),
    size: Number(x && x.size) || 0,
    ok: !!(x && x.ok),
    dropped: !!(x && x.why && /已从台账移除/.test(String(x.why))),
    why: (x && x.why) ? String(x.why).slice(0, 120) : '',
  })).filter((x) => x.ok || x.dropped).slice(0, 120);
  const count = Number(rec.count != null ? rec.count : items.filter((x) => x.ok).length) || 0;
  const size = Number(rec.size != null ? rec.size : items.filter((x) => x.ok).reduce((a, x) => a + x.size, 0)) || 0;
  const dropped = Number(rec.dropped != null ? rec.dropped : items.filter((x) => x.dropped).length) || 0;
  if (!count && !dropped) return null;
  let entry = store.purgeLog.find((x) => x && x.batch === batch);
  if (entry) {
    const oldItems = Array.isArray(entry.items) ? entry.items : [];
    const seen = new Set(oldItems.map((x) => `${x.name}|${x.size}|${x.ok ? 1 : 0}`));
    items.forEach((x) => {
      const k = `${x.name}|${x.size}|${x.ok ? 1 : 0}`;
      if (!seen.has(k)) { oldItems.push(x); seen.add(k); }
    });
    entry.items = oldItems.slice(0, 120);
    entry.count = (Number(entry.count) || 0) + count;
    entry.size = (Number(entry.size) || 0) + size;
    entry.dropped = (Number(entry.dropped) || 0) + dropped;
    entry.at = Date.now();
    store.purgeLog = store.purgeLog.filter((x) => x !== entry);
    store.purgeLog.unshift(entry);
  } else {
    entry = { batch, at: Date.now(), count, size, dropped, items };
    store.purgeLog.unshift(entry);
  }
  store.purgeLog = store.purgeLog.slice(0, PURGE_LOG_MAX);
  save();
  return entry;
}
function purgeLog() { return store.purgeLog; }

function recoKey(name) {
  return String(name || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fa5]/g, '');
}
function recoAge(name) {
  const k = recoKey(name);
  const at = Number((store.reco || {})[k]) || 0;
  return at ? Date.now() - at : Infinity;
}
function rememberReco(items) {
  const now = Date.now();
  (items || []).forEach((x) => {
    const k = recoKey(x && x.name);
    if (k) store.reco[k] = now;
  });
  // 只保留最近 90 天，最多 1500 个片名，避免台账无限膨胀
  const keys = Object.keys(store.reco);
  const old = now - 90 * 24 * 3600 * 1000;
  keys.forEach((k) => { if (Number(store.reco[k]) < old) delete store.reco[k]; });
  const left = Object.keys(store.reco);
  if (left.length > 1500) {
    left.sort((a, b) => Number(store.reco[a]) - Number(store.reco[b]))
      .slice(0, left.length - 1500)
      .forEach((k) => delete store.reco[k]);
  }
}
function setPlan(items, meta) {
  store.plan = { at: Date.now(), items: items || [], ...(meta || {}) };
  rememberReco(items);
  save();
}
function saveRun(run) {
  store.lastRun = { at: Date.now(), ...run };
  // 续跑同一批只保留一条历史，不要把“中断 -> 续跑完成”写成两条重复记录
  const old = store.history.findIndex((x) => x && x.batch === store.lastRun.batch);
  if (old >= 0) store.history.splice(old, 1);
  store.history.unshift(store.lastRun);
  store.history = store.history.slice(0, 30);
  save();
}
function setLastRun(patch) {
  store.lastRun = { ...(store.lastRun || {}), ...patch };
  save();
}

/* ---------- 等片源队列（搜不到种子的新片/在映片，隔天自动再试） ---------- */

const WAIT_DAYS = 30;     // 连续 30 天没资源自动移出，避免名单越滚越大
const WAIT_MAX = 150;     // 最多保留 150 部

function waitingKey(name) { return recoKey(name); }
function waitingList() { return store.waiting; }
function _waitUpsert(item, now) {
  const name = String((item && item.name) || '').trim();
  const k = waitingKey(name);
  if (!k) return null;
  const year = Number(item.year) || 0;
  let e = store.waiting.find((x) => waitingKey(x.name) === k);
  if (e) {
    e.year = year || Number(e.year) || 0;
    e.release = item.release || e.release || '';
    e.dir = item.dir || e.dir || '';
    e.cover = item.cover || e.cover || '';
    e.onShow = !!(e.onShow || item.onShow);
    e.lastSeenAt = now;
    if (item.why) e.why = item.why;
    // 「想看」清单提交的片名：标记出来，每日重试时排在最前面，页面也能区分
    if (item.want) {
      e.want = true;
      e.source = 'want';
      if (!e.wantAt) e.wantAt = now;
    }
  } else {
    e = {
      name, year, release: item.release || '', dir: item.dir || '', cover: item.cover || '',
      onShow: !!item.onShow, addedAt: now, lastSeenAt: now, lastTry: 0, tries: 0,
      why: item.why || '没搜到种子',
    };
    if (item.want) { e.want = true; e.source = 'want'; e.wantAt = now; }
    store.waiting.push(e);
  }
  return e;
}
function _waitCap() {
  if (store.waiting.length <= WAIT_MAX) return;
  store.waiting.sort((a, b) => (Number(a.addedAt) || 0) - (Number(b.addedAt) || 0));
  store.waiting = store.waiting.slice(-WAIT_MAX);
}
// 记一部等片源的片子（已存在就补齐年份/在映状态，不重置已等天数）
function waitingAdd(item) {
  const e = _waitUpsert(item, Date.now());
  if (!e) return null;
  _waitCap();
  save();
  return e;
}
// 候选池里所有在映片一次性同步进队列（只写一次盘）
function waitingSync(items) {
  if (!Array.isArray(items) || !items.length) return 0;
  const now = Date.now();
  let n = 0;
  items.forEach((it) => { if (_waitUpsert(it, now)) n++; });
  _waitCap();
  if (n) save();
  return n;
}
// 重试结果：ok=true 表示已经下到/库里已有，移出队列；否则累加尝试次数和最后原因
function waitingTouch(name, opt = {}) {
  const k = waitingKey(name);
  if (!k) return null;
  const i = store.waiting.findIndex((x) => waitingKey(x.name) === k);
  if (i < 0) return null;
  if (opt.ok) {
    store.waiting.splice(i, 1);
    save();
    return true;
  }
  const e = store.waiting[i];
  e.tries = (Number(e.tries) || 0) + 1;
  e.lastTry = Date.now();
  if (opt.why) e.why = String(opt.why);
  save();
  return e;
}
function waitingRemove(name) {
  const k = waitingKey(name);
  if (!k) return false;
  const before = store.waiting.length;
  store.waiting = store.waiting.filter((x) => waitingKey(x.name) !== k);
  if (store.waiting.length !== before) { save(); return true; }
  return false;
}
// 撤回「想看」：普通等片源项直接移出；仍在院线的保留排队，但清掉想看标记，
// 避免清单里已经撤回了，每日推荐还把它当“想看”优先重搜、页面也还标着想看。
function waitingUnwant(name) {
  const k = waitingKey(name);
  if (!k) return false;
  const i = store.waiting.findIndex((x) => waitingKey(x.name) === k);
  if (i < 0) return false;
  const e = store.waiting[i];
  if (!e.onShow) {
    store.waiting.splice(i, 1);
    save();
    return true;
  }
  delete e.want;
  delete e.wantAt;
  if (e.source === 'want') delete e.source;
  // 在映片的等待原因本来是在映，被“想看”覆盖后撤回时要还原，不能在卡片上继续写“用户想看”
  if (/^用户想看/.test(String(e.why || ''))) e.why = '院线在映，等片源';
  save();
  return true;
}
function waitingPrune(days = WAIT_DAYS) {
  const cut = Date.now() - Math.max(1, Number(days) || WAIT_DAYS) * 24 * 3600 * 1000;
  const before = store.waiting.length;
  store.waiting = store.waiting.filter((x) => (Number(x.addedAt) || 0) >= cut);
  if (store.waiting.length !== before) save();
  return before - store.waiting.length;
}
// 页面展示用：补上「已等几天」；家里人提交的「想看」排最前，其次在映片、新加入的
function waitingView() {
  const now = Date.now();
  return store.waiting
    .slice()
    .sort((a, b) => {
      const r = (x) => x && x.want ? 0 : (x && x.onShow ? 1 : 2);
      return r(a) - r(b) || ((Number(b.addedAt) || 0) - (Number(a.addedAt) || 0));
    })
    .map((x) => ({
      ...x,
      why: x.why || '没搜到种子',
      waitedDays: Math.max(0, Math.floor((now - (Number(x.addedAt) || now)) / (24 * 3600 * 1000))),
    }));
}

/* ---------- 偏好学习 ---------- */

let taste = read(F_TASTE, null);
if (!taste || typeof taste !== 'object') taste = {};
taste.terms = taste.terms || {};
taste.dirs = taste.dirs || {};
taste.quality = taste.quality || {};
taste.updated = taste.updated || 0;

function saveTaste() { write(F_TASTE, taste); }
function getTaste() { return taste; }

// 备份恢复后让内存里的每日设置/偏好重新读盘（不改正在跑的任务）
function reload() {
  store = read(F_DAILY, null);
  if (!store || typeof store !== 'object') store = {};
  store.settings = { ...DEF, ...(store.settings || {}) };
  store.settings.catMin = normalizeCatMin(store.settings.catMin);
  store.auto = Array.isArray(store.auto) ? store.auto : [];
  store.history = Array.isArray(store.history) ? store.history : [];
  store.purgeLog = Array.isArray(store.purgeLog) ? store.purgeLog : [];
  store.plan = store.plan || null;
  store.lastRun = store.lastRun || null;
  store.reco = store.reco && typeof store.reco === 'object' ? store.reco : {};
  store.waiting = Array.isArray(store.waiting) ? store.waiting : [];
  taste = read(F_TASTE, null);
  if (!taste || typeof taste !== 'object') taste = {};
  taste.terms = taste.terms || {};
  taste.dirs = taste.dirs || {};
  taste.quality = taste.quality || {};
  taste.updated = taste.updated || 0;
}

// 用户搜了什么 —— 只有搜出结果才记，避免错字污染
function learnTerm(q) {
  const w = String(q || '').trim();
  if (w.length < 2 || w.length > 20) return;
  taste.terms[w] = Math.min(20, (taste.terms[w] || 0) + 1);
  // 词太多就淘汰最久没用的
  const ks = Object.keys(taste.terms);
  if (ks.length > 60) {
    ks.sort((a, b) => taste.terms[a] - taste.terms[b]);
    ks.slice(0, ks.length - 60).forEach((k) => delete taste.terms[k]);
  }
  taste.updated = Date.now();
  saveTaste();
}

// 用户入库/星标了什么 —— 分类与画质偏好
function learnPick(meta) {
  if (!meta) return;
  if (meta.dir) taste.dirs[meta.dir] = (taste.dirs[meta.dir] || 0) + 1;
  if (meta.quality) taste.quality[meta.quality] = (taste.quality[meta.quality] || 0) + 1;
  if (meta.title) learnTerm(meta.title);
  taste.updated = Date.now();
  saveTaste();
}

function resetTaste() {
  taste = { terms: {}, dirs: {}, quality: {}, updated: 0 };
  saveTaste();
}

module.exports = {
  get, settings, getSettings: settings,
  track, untrack, autoList, autoOfBatch, recordPurge, purgeLog,
  setPlan, saveRun, setLastRun,
  waitingList, waitingAdd, waitingSync, waitingTouch, waitingRemove, waitingUnwant, waitingPrune, waitingView,
  getTaste, learnTerm, learnPick, resetTaste, reload,
  recoAge, recoKey,
  DEF,
};
