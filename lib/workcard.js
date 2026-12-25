'use strict';
// 作品卡层：资源站的「综合搜索(type=8)」返回作品卡（海报/评分/简介/季数），
// 补上我们系统原来只有散装磁力条目、没有作品维度的缺口。
// 数据源全部来自资源站原生接口，不猜、不爬页面文本。
const site = require('./site');
const S = require('./search');

// 从 HTML 里抠出 `_obj.xxx=` 后面的 JSON（括号平衡扫描，和 site.js 内部同款）
function grabObj(html, key) {
  const tag = `_obj.${key}=`;
  const i = String(html || '').indexOf(tag);
  if (i < 0) return null;
  const start = i + tag.length;
  let j = start, depth = 0, inStr = false, esc = false;
  for (; j < html.length; j++) {
    const c = html[j];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) { j++; break; } }
  }
  try { return JSON.parse(html.slice(start, j)); } catch (e) { return null; }
}

const norm = (s) => String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');

// 中文季号/部号转成阿拉伯数字：「鱿鱼游戏 第二季」→「鱿鱼游戏 2」，
// 这样用户搜「鱿鱼游戏2」能选中正确的第二季作品卡，而不是同前缀的真人挑战赛。
const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function cnNum(s) {
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 1) return CN_NUM[s] || 0;
  const i = s.indexOf('十');
  if (i < 0) return 0;
  const hi = i === 0 ? 1 : (CN_NUM[s[0]] || 0);
  const lo = i === s.length - 1 ? 0 : (CN_NUM[s[i + 1]] || 0);
  return hi * 10 + lo;
}
function compactSeason(s) {
  return String(s || '').replace(/第([一二三四五六七八九十\d]+)(季|部)/g, (m, num) => {
    const n = cnNum(num);
    return n ? String(n) : m;
  });
}
const normSeason = (s) => norm(compactSeason(s));

// 标题贴合度：完全相等 > 别名/英文名完全相等 > 前缀 > 包含 > 0。带年份的查询优先匹配同年作品。
function scoreCard(c, q) {
  const nc = norm(c.title), nq = norm(q);
  const ncs = normSeason(c.title), nqs = normSeason(q);
  const aliases = [c.name, ...(String(c.ename || '').split('/'))].map(norm).filter(Boolean);
  const aliasesSeason = [c.name, ...(String(c.ename || '').split('/'))].map(normSeason).filter(Boolean);
  let s = 0;
  if (nc === nq || (nqs && ncs === nqs)) s = 100;
  else if (aliases.includes(nq) || (nqs && aliasesSeason.includes(nqs))) s = 95;
  else if (nc.startsWith(nq) || (nqs && ncs.startsWith(nqs))) s = 80;
  else if (nc.includes(nq) || (nqs && ncs.includes(nqs))) s = 60;
  else if (nq.includes(nc) || (nqs && nqs.includes(ncs) && ncs.length >= 2)) s = 40;
  else s = 10;
  const y = (String(q).match(/(19|20)\d{2}/) || [])[0];
  if (y && String(c.year) === y) s += 30;
  // 副标题/别名命中也算
  if (norm(c.ename).includes(nq) || (nqs && normSeason(c.ename).includes(nqs)) || (c.name && norm(c.name).includes(nq))) s += 15;
  return s;
}

// 评分取值：列表接口 pf.db.s 是每个作品一个分的数组（如 [7.2,6.9,6.7,5.8,0]），
// 详情页 pf.db.s 是单个字符串（如 "7.2"）。按索引取当前作品那一档，
// 0 / 空 / 非数字一律当作"没有评分"，不能把整个数组拼成一串。
function pickScore(v, i) {
  let raw = Array.isArray(v) ? v[i] : v;
  if (raw == null) return '';
  const s = String(raw).replace(/,/g, '').trim();
  if (!s) return '';
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return '';
  return s.length > 6 ? n.toFixed(1) : s;
}

function cardOf(L, i) {
  const pf = (L.pf || {});
  const db = pf.db || {}, im = pf.im || {}, my = pf.my || {};
  const dir = String((L.d || [])[i] || '');
  const id = String((L.i || [])[i] || '');
  return {
    title: String((L.title || [])[i] || '').trim(),
    name: String((L.name || [])[i] || '').trim(),
    year: Number((L.year || [])[i]) || 0,
    dir,
    id,
    info: String((L.info || [])[i] || ''),
    ename: String((L.ename || [])[i] || ''),
    daoyan: (L.daoyan || [])[i] || '',
    bianju: (L.bianju || [])[i] || '',
    zhuyan: (L.zhuyan || [])[i] || '',
    rateDb: pickScore(db.s, i),
    rateIm: pickScore(im.s, i),
    rateMy: pickScore(my.s, i),
    poster: (dir && id) ? `https://s.tutu.pm/img/${dir}/${id}/256.webp` : '',
  };
}

// 查询核心词：去掉年份和标点，用来判断一张卡是不是"同一个系列/strip"
function coreOf(q) {
  return compactSeason(String(q || '').replace(/(19|20)\d{2}/g, '').replace(/[\s:_：·\-—()（）]/g, '').toLowerCase());
}

// 是否属于同一系列：中文前缀命中，或者英文名/别名同前缀命中。
// 例：查「生化危机」时，资源站详情页的 xle 只有老版 6 部，
//     2026 重启版「生化危机：爆发夜」（英文名 Resident Evil）、2021「新生化危机」
//     （英文 Resident Evil: Welcome to Raccoon City）等独立作品要补进同一个系列下拉。
function sameFranchise(c, head, core) {
  const t = coreOf(c && c.title);
  if (!t) return false;
  if (core && core.length >= 2 && (t === core || t.startsWith(core))) return true;
  const base = norm((head && head.name) || '');
  if (base.length >= 4) {
    const names = [c.name, ...(String(c.ename || '').split('/'))].map(norm).filter(Boolean);
    if (names.some((n) => n === base || n.startsWith(base))) return true;
  }
  return false;
}

// 季名清洗：季名常带 [1] 序号、年份、冒号副标题，直接搜会 0 条。
// 这里只去掉前缀序号和年份；冒号保留（资源站标题本来就用冒号），同时给一个无冒号备选。
function queryVariants(name) {
  let s = String(name || '').replace(/^\[[^\]]+\]\s*/, '').trim();
  const noYear = s.replace(/\s*(19|20)\d{2}\s*$/, '').trim();
  if (noYear) s = noYear;
  const out = [s];
  // 冒号/破折号的副标题加一个去标点版本，例如「迪迦奥特曼：最终圣战」→「迪迦奥特曼最终圣战」
  const plain = s.replace(/[\s:_：·\-—]/g, '');
  if (plain && plain !== s) out.push(plain);
  // 磁力站文件名用阿拉伯数字（「完美世界2」），资源站季名用中文（「完美世界 第二季」）。
  // 把「第N季/第N部」转成「基础名+N」补一个变体，否则切季 0 条。
  const cnNum = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const m = s.match(/^(.*?)第([一二三四五六七八九十\d]+)(季|部|集|卷)?$/);
  if (m) {
    const n = /^\d+$/.test(m[2]) ? m[2] : cnNum[m[2]];
    const base = String(m[1] || '').trim();
    if (n && base) { out.push(base + n); out.push(base + ' ' + n); }
  }
  return [...new Set(out.filter(Boolean))];
}

// type=8 综合搜索 → 挑最匹配的一张作品卡（置顶那张），并带上它的季数/系列列表。
// 两种数据形态：
//   A) 详情页有 _obj.d.xle → 一部作品多个季（凡人修仙传 / 活佛济公 / 小黄人）
//   B) 没有 xle，但 type=8 返回多部同系列作品 → 把这些作品本身当"部/季"（铠甲勇士 / 迪迦 / 喜羊羊）
async function workcard(q) {
  q = String(q || '').trim();
  if (!q) return { ok: false, card: null, seasons: [], kind: '' };
  let r;
  try { r = await site.search(q, { type: 8, mode: 1, page: 1 }); }
  catch (e) { return { ok: false, card: null, seasons: [], kind: '', note: e.message }; }
  if (!r.ok) return { ok: false, card: null, seasons: [], kind: '' };
  const L = (r.search || {}).l || {};
  const ids = L.i || [];
  if (!ids.length) return { ok: true, card: null, seasons: [], kind: '' };

  const allCards = ids.map((_, i) => cardOf(L, i)).filter((c) => c.title && c.id);
  // scoreCard 的 10 分表示「资源站模糊搜索里毫不相干的条目」（片名、别名、英文名都没有包含查询词）。
  // 资源站没收录的片（例如《爱的多米诺》）也会返回一堆带“多米诺/爱”的近似结果，
  // 以前不筛分数直接拿第一名，会把《多米诺骨牌 1977》硬套成《爱的多米诺》的置顶作品卡。
  // 只保留确实和查询词有标题关系的卡片；一张都没有就返回空卡，让页面直接展示磁力源结果。
  const cards = allCards.filter((c) => scoreCard(c, q) > 10);
  cards.sort((a, b) => scoreCard(b, q) - scoreCard(a, q));
  const card = cards[0] || null;
  if (!card) return { ok: true, card: null, seasons: [], kind: '' };

  // A) 详情页 xle：一部作品多个季
  let seasons = [];
  try {
    const det = await site.detail(card.dir, card.id);
    const d = grabObj(det.raw, 'd') || {};
    const xle = d.xle || {};
    const us = xle.u || [], ts = xle.t || [], ss = xle.s || [];
    seasons = ts.map((t, i) => ({
      id: String(us[i] || ''),
      name: String(t || '').trim(),
      current: String(ss[i] || '') === '1' || String(us[i] || '') === card.id,
    })).filter((x) => x.name && x.id);
  } catch (e) { /* 季数拿不到不影响作品卡本身 */ }
  if (seasons.length > 1) {
    // xle 只是资源站挂的"正统系列"（生化危机只有老版 6 部）；
    // 重启版、衍生电影、同名剧集/动画在 type=8 里是独立作品，补进下拉但不改原有序号。
    const core = coreOf(q);
    const have = new Set(seasons.map((x) => x.id));
    const extras = cards
      .filter((c) => c.id && !have.has(c.id) && sameFranchise(c, card, core))
      .sort((a, b) => (a.year || 9999) - (b.year || 9999) || String(a.title).localeCompare(String(b.title), 'zh'))
      .slice(0, Math.max(0, 30 - seasons.length))
      .map((c) => ({
        id: c.id,
        name: c.title + (c.year ? ` ${c.year}` : ''),
        current: false,
        workDir: c.dir,
      }));
    if (extras.length) {
      seasons = seasons.concat(extras);
      return { ok: true, card, seasons, kind: 'seasons', label: '部' };
    }
    return { ok: true, card, seasons, kind: 'seasons', label: '季' };
  }

  // B) 没有 xle：同系列的多部作品当"部"。必须按核心词过滤，
  //    type=8 是模糊搜索，会混进「马石山十勇士」「铁甲钢拳」这类无关结果。
  const core = coreOf(q);
  let series = cards.filter((c) => {
    const t = coreOf(c.title);
    if (!core || !t) return false;
    // 查询词本身就是作品名（如「铠甲勇士」「喜羊羊与灰太狼」），标题包含它才算同系列；
    // 「迪迦奥特曼」这类还允许「XX奥特曼」的宽泛命中由下面的二次规则处理。
    return t.includes(core) || (core.length >= 3 && core.includes(t) && t.length >= 2);
  });
  // 若严格过滤后仍只有 1 部，退回取 top N 里主题相近的（把兜底范围放宽到公共后缀，如「奥特曼」）
  if (series.length <= 1 && cards.length > 1) {
    const tail = core.length >= 4 ? core.slice(-3) : '';
    if (tail) series = cards.filter((c) => coreOf(c.title).includes(tail));
  }
  series = series.slice(0, 30);
  if (series.length > 1) {
    seasons = series.map((c, i) => ({
      id: c.id,
      name: c.title + (c.year ? ` ${c.year}` : ''),
      current: c.id === card.id,
      workDir: c.dir,
    }));
    return { ok: true, card, seasons, kind: 'works', label: '部' };
  }
  return { ok: true, card, seasons: [], kind: 'single' };
}

// 按季/部名取资源：磁力(type=4) + 该作品的「作品页磁力」。
// 切季时前端会带 dir/id：资源站新片/预告的磁力只挂在作品页，type=4 搜不到，
// 所以有 dir/id 时直接补拉 /res/downurl/{dir}/{id}；网盘分享页 115 离线不认，不进结果。
// 季名清洗后可能多个变体，逐个搜并把结果合并，避免「带年份/冒号 → 0 条」。
async function seasonResources(name, opt = {}) {
  name = String(name || '').trim();
  const dir = String(opt.dir || '').trim();
  const id = String(opt.id || '').trim();
  if (!name && !(dir && id)) return { ok: false, items: [] };
  const qs = name ? queryVariants(name) : [];
  let direct = { items: [] };
  if (dir && id) {
    try {
      const cleanName = String(name || '').replace(/^\s*\d+\s*[.、]\s*/, '').trim();
      const card = opt.card || { title: cleanName || name, dir, id };
      direct = await site.workMagnetsByCard(dir, id, card, {});
    } catch (e) { direct = { items: [] }; }
  }
  const magSets = await Promise.all(
    qs.map((v) => S.searchSite(v, {
      mode: 1, fromPage: 1, pages: 2, page2: true,
      skipWorkMagnets: !!(dir && id),
    }).catch(() => ({ items: [] })))
  );
  const seen = new Set(), items = [];
  const push = (x) => {
    if (!x) return;
    if (id && x.workId && String(x.workId) !== id) return;  // 同一系列别的片，别混进来
    const k = x.siteId || x.magnet || (x.hash || '') + '|' + x.title;
    if (seen.has(k)) return;
    seen.add(k); items.push(x);
  };
  for (const x of (direct.items || [])) push(x);
  for (const set of magSets) {
    for (const x of (set.items || [])) push(x);
  }
  return { ok: true, name, items, qs };
}

// 按 dir/id 取某一季/某一部的作品卡信息（切季后用它更新置顶卡：标题/年份/评分/主演/海报）
async function cardById(dir, id) {
  dir = String(dir || ''); id = String(id || '');
  if (!dir || !id) return null;
  try {
    const det = await site.detail(dir, id);
    const d = grabObj(det.raw, 'd') || {};
    if (!d.title) return null;
    const pf = d.pf || {}, db = pf.db || {}, im = pf.im || {}, my = pf.my || {};
    return {
      title: String(d.title || '').trim(),
      name: String(d.name || '').trim(),
      year: Number(d.year) || 0,
      dir,
      id,
      info: [d.leixing, d.diqu, d.yuyan].filter(Boolean).join(' / '),
      ename: String(d.ename || ''),
      daoyan: String(d.daoyan || ''),
      bianju: String(d.bianju || ''),
      zhuyan: String(d.zhuyan || ''),
      rateDb: pickScore(db.s),
      rateIm: pickScore(im.s),
      rateMy: pickScore(my.s),
      poster: `https://s.tutu.pm/img/${dir}/${id}/256.webp`,
    };
  } catch (e) { return null; }
}

module.exports = { workcard, seasonResources, cardById, grabObj, _internal: { scoreCard, coreOf } };
