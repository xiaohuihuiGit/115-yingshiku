'use strict';
/*
 * 多平台综合推荐（每日热门的候选池 + 口碑判定）
 *
 * 为什么要做：只吃豆瓣热门，候选会偏「文艺向」，院线新片、短视频平台上真正火的片子进不来；
 * 反过来只看猫眼/社媒热度，又容易推到「买流量、口碑拉胯」的片子。
 * 所以这里把几路信号分开取、分开用：
 *   - 豆瓣   → 只用来发现候选和做弱先验，评论口碑由 reputation.js 另算
 *   - 猫眼   → 院线在映 / 想看人数（购票意愿，不等于质量）
 *   - 抖音   → 已完全去掉：不做热榜词、不做浏览器采集、不扫码
 *   - B 站   → 不再用播放量当口碑；评论由 reputation.js 单独抓
 *   - 网页搜索 → 作为豆瓣短评、B 站评论之外的第三维旁证，由 reputation.js 服务端直取
 *
 * 判定规则（核心是防踩雷）：
 *   · 口碑 >= 7.5 且有社媒声量 → 正常推荐，加分
 *   · 口碑 6.0~7.5            → 正常候选，不加不减
 *   · 口碑 < 6.0 且声量大     → 判为「流量片」，直接不进推荐（这是用户最烦的一类）
 *   · 没有豆瓣分、猫眼也低     → 判为「新片待观察」，降权但不封杀
 *   · 上一年及更早的片子，口碑 >= 7.5 才允许回流推荐
 */
const fs = require('fs');
const P = require('./paths');
const RECO = require('./reco');
const HOT = require('./hot');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_M = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const F_CACHE = P.p('cache', 'recs-cache.json');
const DIR = P.DIRS.cache;
const TTL = 3 * 3600 * 1000;
const CACHE_VER = 3;   // 3 起带上上映年份（同名新旧版如《悲惨世界》2026/2012 要靠它区分）；旧缓存不能复用

const norm = (s) => String(s || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fa5]/g, '');
const yearOfText = (s) => { const m = String(s || '').match(/(?:19|20)\d{2}/); return m ? Number(m[0]) : 0; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readCache() { try { return JSON.parse(fs.readFileSync(F_CACHE, 'utf8')); } catch (e) { return null; } }
function writeCache(o) {
  try { if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(F_CACHE, JSON.stringify(o)); } catch (e) { /* 忽略 */ }
}

async function getJson(url, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', ...headers }, signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const txt = await r.text();
    try { return JSON.parse(txt); } catch (e) { return null; }
  } finally { clearTimeout(t); }
}

/* ---------------- 猫眼：正在热映 ---------------- */
async function maoyanNow() {
  const j = await getJson('https://m.maoyan.com/ajax/movieOnInfoList?token=', { 'User-Agent': UA_M, Referer: 'https://m.maoyan.com/' });
  const list = (j && j.movieList) || [];
  return list.map((m) => ({
    id: Number(m.id) || 0,
    name: String(m.nm || '').trim(),
    maoyan: Number(m.sc) || 0,             // 猫眼购票评分，口径比豆瓣高，只作参考
    wish: Number(m.wish) || 0,             // 想看人数 = 真实的购票意愿
    release: String(m.rt || ''),           // 上映日期
    version: String(m.version || ''),      // IMAX / 杜比视界 之类
    star: String(m.star || ''),
    cover: String(m.img || '').replace(/^http:/, 'https:'),
    onShow: /上映|放映/.test(String(m.showInfo || '')) || Number(m.showst) === 3,
  })).filter((x) => x.name);
}

/* ---------------- B 站：有没有人在真做内容 ---------------- */
async function biliBuzz(name) {
  const j = await getJson('https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent(name),
    { Referer: 'https://search.bilibili.com/' });
  const arr = (j && j.data && j.data.result) || [];
  const top = arr.slice(0, 12);
  const views = top.reduce((a, x) => a + (Number(x.play) || 0), 0);
  const recTitles = top.filter((x) => /推荐|必看|安利|神作|年度|解说|影评|拉片|一口气/.test(String(x.title || ''))).length;
  return { videos: arr.length, views, rec: recTitles };
}

/* ---------------- 合成 ---------------- */
function qOf(x) {
  if (x.douban > 0) return x.douban;
  // 没有豆瓣分时，猫眼 9.0+ 视为「大众认可」，折算成 7.6；低于 8.5 不给分
  if (x.maoyan >= 9.0) return 7.6;
  return 0;
}

function buzzOf(x) {
  let b = 0;
  // 口碑不用热榜/播放量代替：这里只留「想看人数」这一个购票意愿信号，
  // 真正的好评/差评由 lib/reputation.js 从豆瓣短评 + B 站评论里读。
  if (x.wish >= 200000) b += 2.2; else if (x.wish >= 80000) b += 1.2;
  return Number(b.toFixed(2));
}

function verdict(x) {
  const q = qOf(x);
  const b = buzzOf(x);
  if (q && q < 6.0 && b >= 2.5) return '流量片';
  if (!q) return '新片待观察';
  if (q >= 7.5) return '口碑好';
  if (q >= 6.0) return '口碑一般';
  return '口碑差';
}

// 分数修正：口碑是主项，声量只是「值得看一眼」，不能盖过口碑
function bonus(x) {
  const q = qOf(x);
  const b = buzzOf(x);
  let s = 0;
  if (q) s += (q - 7.0) * 9;                 // 7 分为零轴：8.5 → +13.5，6.0 → -9
  else s -= 8;                               // 完全没分：降权，但不封杀
  s += Math.min(8, b);                       // 声量最多 +8
  if (x.onShow) s += 16;                     // 正在院线上映：窗口期就这几周，错过就只能等网盘
                                             // （豆瓣出分往往滞后，只给 +3 的话院线片永远排不进前 60）
  if (x.doubanVoices >= 100000) s += 3;      // 豆瓣评价人数多 = 真有人看
  if (x.quality === '4K') s += 6;
  return Number(s.toFixed(2));
}

function rejected(x) {
  const v = verdict(x);
  if (v === '流量片') return true;
  // 上一年及更早的片子：口碑不到 7.5 就不回流，避免「老片凑数」
  const y = Number(x.year) || 0;
  const cy = new Date().getFullYear();
  if (y && y < cy && qOf(x) && qOf(x) < 7.5) return true;
  return false;
}

async function candidates(opt = {}) {
  const pages = Math.max(1, Math.min(4, Number(opt.pages) || 2));
  if (!opt.fresh) {
    const c = readCache();
    if (c && c.v === CACHE_VER && Array.isArray(c.items) && c.items.length && Date.now() - (c.at || 0) < TTL && (c.pages || 0) >= pages) return c.items;
  }

  const out = [];
  const idx = new Map();
  const push = (x) => {
    const k = norm(x.name);
    if (!k) return;
    if (idx.has(k)) {
      const old = idx.get(k);
      // 合并：豆瓣条目留口碑，猫眼条目补在映/想看
      Object.assign(old, {
        year: old.year || x.year || 0,
        maoyan: old.maoyan || x.maoyan || 0,
        wish: Math.max(old.wish || 0, x.wish || 0),
        onShow: old.onShow || x.onShow || false,
        release: old.release || x.release || '',
        version: old.version || x.version || '',
        cover: old.cover || x.cover || '',
        star: old.star || x.star || '',
        src: (old.src && old.src !== x.src) ? 'douban+maoyan' : (old.src || x.src),
      });
      return;
    }
    const item = { ...x, maoyan: x.maoyan || 0, wish: x.wish || 0, onShow: !!x.onShow };
    idx.set(k, item);
    out.push(item);
  };

  // 1) 豆瓣热门（电影 + 剧集）
  const db = await RECO.candidates({ pages }).catch(() => []);
  db.forEach((x) => push({ ...x, src: 'douban' }));

  // 2) 猫眼正在热映（院线新片基本只有这里有）
  let my = [];
  try { my = await maoyanNow(); } catch (e) { /* 忽略 */ }
  const cy = new Date().getFullYear();
  my.forEach((x) => push({
    name: x.name, dir: '电影', year: yearOfText(x.release) || 0, status: '', from: '猫眼热映', src: 'maoyan',
    maoyan: x.maoyan, wish: x.wish, onShow: x.onShow, release: x.release,
    version: x.version, star: x.star, cover: x.cover,
    hot: Math.min(200, Math.round((x.wish || 0) / 1000)),
  }));

  // 3) 动画单独补一路：豆瓣热门只有 movie/tv，没有动画分类；
  //    这里从资源站的 /ac/ 动画页取候选，否则每日推荐永远只有电影和剧集。
  try {
    const ac = await HOT.candidates({ pages, dirs: ['动画'] });
    ac.filter((x) => String(x.dir || '') === '动画').forEach((x) => push({ ...x, src: 'site' }));
  } catch (e) { /* 动画源失败不影响电影/剧集 */ }

  // 3) 热榜、播放量不再参与口碑打分：
  //    排行榜只能用来发现片子，评论口碑统一交给 lib/reputation.js（含服务端网页搜索）。
  out.forEach((x) => {
    x.buzz = buzzOf(x);
    x.quality = qOf(x);
    x.badge = verdict(x);
  });

  const items = out.filter((x) => !rejected(x));
  writeCache({ v: CACHE_VER, at: Date.now(), pages, items, dropped: out.length - items.length });
  return items;
}

module.exports = { candidates, maoyanNow, biliBuzz, bonus, verdict, rejected, qOf, buzzOf, maoyanLookup };

/* ---------------- 豆瓣没有条目时，用猫眼补评分/上映信息/一句话短评 ---------------- */
// 猫眼没有「简介」字段（detailmovie 里只有 shortComment 一句话短评），
// 所以这里补的是：购票评分、上映日期、在映状态、短评，别指望拿到长简介。
async function maoyanLookup(name) {
  const k = norm(name);
  if (!k) return null;
  let hit = null;
  const c = readCache();
  if (c && Array.isArray(c.items)) {
    hit = c.items.find((x) => norm(x.name) === k && (x.maoyan > 0 || x.myId));
  }
  if (!hit) {
    try {
      const list = await maoyanNow();
      hit = list.find((x) => norm(x.name) === k);
    } catch (e) { /* 忽略 */ }
  }
  if (!hit) return null;
  let note = '';
  let rate = Number(hit.maoyan) || 0;
  let id = hit.myId || hit.id || 0;
  if (!id) {
    // 旧缓存里没存 id，现场取一次列表找 id
    try {
      const list = await maoyanNow();
      const m = list.find((x) => norm(x.name) === k);
      if (m) id = m.id;
    } catch (e) { /* 忽略 */ }
  }
  if (id) {
    const d = await getJson('https://m.maoyan.com/ajax/detailmovie?movieId=' + id, { 'User-Agent': UA_M, Referer: 'https://m.maoyan.com/' });
    const dm = (d && d.detailMovie) || {};
    note = String(dm.shortComment || '').trim();
    rate = rate || Number(dm.sc) || 0;
  }
  return { rate, note, release: hit.release || '', onShow: !!hit.onShow, name: hit.name, img: hit.cover || '', source: '猫眼' };
}
