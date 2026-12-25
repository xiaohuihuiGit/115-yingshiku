'use strict';
// 资源站「最近更新 / 热门」抓取 + 偏好打分
// 数据来自首页 _obj.inlist（三组：电影/剧集/动漫，各 12 条）
// 和分类页 /mv/ /tv/ /ac/ ?page=N（每页约 48 条，共 50 页）
const S = require('./site');
const C = require('./classify');

const DIR_OF = { mv: '电影', tv: '剧集', ac: '动画' };

// 从 HTML 里抠出 _obj.<key> 的 JSON
function extractObj(text, key, nth = 0) {
  let from = 0;
  for (let n = 0; n <= nth; n++) {
    const i = text.indexOf('_obj.' + key + '=', from);
    if (i < 0) return null;
    let j = i + key.length + 6, depth = 0, inStr = false, esc = false;
    const start = j;
    for (; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') { depth--; if (!depth) { j++; break; } }
    }
    if (n === nth) {
      try { return JSON.parse(text.slice(start, j)); } catch (e) { return null; }
    }
    from = j;
  }
  return null;
}

// 把一组平行数组转成条目
function rowsOf(g) {
  if (!g || !Array.isArray(g.t)) return [];
  const out = [];
  const n = g.t.length;
  for (let k = 0; k < n; k++) {
    const name = String(g.t[k] || '').trim();
    const id = String((g.i || [])[k] || '');
    if (!name || !id) continue;
    const q = Array.isArray(g.q) && Array.isArray(g.q[k]) ? g.q[k] : [];
    out.push({
      name,
      siteId: id,
      ty: g.ty || 'mv',
      dir: DIR_OF[g.ty] || '电影',
      year: Number((g.a || [])[k] && (g.a || [])[k][0]) || 0,
      hot: Number((g.r || [])[k]) || 0,
      douban: Number((g.d || [])[k]) || 0,
      imdb: Number((g.im || [])[k]) || 0,
      status: String((g.g || [])[k] || ''),        // 「全8集」「第7集」「预告」
      quality: q.includes('4K') ? '4K' : q.includes('BD') ? 'BDRip' : '',
      from: g.ht || '列表',
    });
  }
  return out;
}

// 首页三组（最近更新）
async function home() {
  const r = await S.page('/');
  if (r.status !== 200) return [];
  const L = extractObj(r.text, 'inlist');
  const groups = Array.isArray(L) ? L : (L ? [L] : []);
  const out = [];
  groups.forEach((g) => out.push(...rowsOf(g)));
  return out;
}

// 分类页第 page 页（1 起）
async function categoryPage(dir, page) {
  const p = dir === '剧集' ? 'tv' : dir === '动画' ? 'ac' : 'mv';
  const r = await S.page(`/${p}/?page=${page}`);
  if (r.status !== 200) return { rows: [], pages: 0 };
  const L = extractObj(r.text, 'inlist');
  const pg = extractObj(r.text, 'page');
  return { rows: rowsOf(L), pages: Number(pg && pg.pages) || 0 };
}

// 候选池：首页最近更新 + 各分类前 N 页
async function candidates(opt = {}) {
  const pages = Math.max(1, Math.min(10, Number(opt.pages) || 3));
  const dirs = opt.dirs || ['电影', '剧集', '动画'];
  const seen = new Set();
  const out = [];

  const push = (rows) => {
    rows.forEach((x) => {
      const k = x.siteId;
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push(x);
    });
  };

  push(await home());
  for (const d of dirs) {
    for (let p = 1; p <= pages; p++) {
      const { rows } = await categoryPage(d, p).catch(() => ({ rows: [] }));
      if (!rows.length) break;
      push(rows);
      await S.sleep ? S.sleep(0) : null;   // 站点自带节流，这里不额外等
    }
  }
  return out;
}

/* ---------------- 打分 ---------------- */

const norm = (s) => String(s || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fa5]/g, '');

// taste: { terms:{词:次数}, dirs:{分类:次数}, quality:{4K:次数} }
function score(x, taste) {
  let s = 0;
  // 评分：豆瓣为主，没有就用 IMDb；院线新片常常还没豆瓣分，但猫眼 9 分以上
  // 说明大众认可，按 7.6 折算，不能让「没有豆瓣条目」一刀切成低分
  const rating = x.douban || x.imdb || (x.maoyan >= 9 ? 7.6 : 0);
  s += rating * 12;
  if (!rating) {
    // 豆瓣热门榜里的新片常常还没出分，靠名次兜住，别一刀切掉
    s -= (x.src === 'douban') ? 6 : 22;
  }
  // 豆瓣热门榜名次：越靠前越热（只有推荐源条目带 rank，站内条目不受影响）
  if (x.rank) s += Math.min(50, Math.max(0, 60 - x.rank));
  // 画质
  if (x.quality === '4K') s += 20;
  else if (x.quality === 'BDRip') s += 8;
  // 热度（对数，避免一家独大）
  if (x.hot > 0) s += Math.min(16, Math.log10(x.hot + 1) * 4);
  // 首页「最近更新」那几组是编辑挑过的，加权
  if (/最近更新/.test(x.from || '')) s += 12;
  // 在更新的剧集/动漫略加分（说明是热点）
  if (/第\s*\d+\s*[集话]|更新至\s*\d+\s*[集话]/.test(x.status)) s += 6;
  if (/全\s*\d+\s*[集话]|\d+\s*集全/.test(x.status)) s += 3;
  if (/预告/.test(x.status)) s -= 25;

  // 偏好：片名命中你搜过的词
  if (taste && taste.terms) {
    const nm = norm(x.name);
    let hit = 0;
    for (const [w, c] of Object.entries(taste.terms)) {
      const nw = norm(w);
      if (nw.length >= 2 && nm.includes(nw)) hit += Math.min(3, c);
    }
    // 搜过的词只当小参考：真正看完/收藏/想看的权重更高（见 makeDailyPlan）
    s += Math.min(12, hit * 3);
  }
  // 偏好：分类
  if (taste && taste.dirs) {
    const total = Object.values(taste.dirs).reduce((a, b) => a + b, 0) || 1;
    s += ((taste.dirs[x.dir] || 0) / total) * 18;
  }
  // 偏好：画质
  if (taste && taste.quality && x.quality) {
    const total = Object.values(taste.quality).reduce((a, b) => a + b, 0) || 1;
    s += ((taste.quality[x.quality] || 0) / total) * 12;
  }
  return Number(s.toFixed(2));
}

// 是否已经在库里（按片名主干比对；同名但年份明确对不上时不算同一部）
function inLibrary(x, libNames, libYears) {
  const a = norm(C.cleanTitle(x.name));
  if (!a) return false;
  // 候选年份：优先 year 字段，其次上映日期 release，最后从片名里的 (2026) 取
  const relYear = (String((x && x.release) || '').match(/(?:19|20)\d{2}/) || [])[0] || '';
  const cy = Number((x && x.year) || 0) || Number(relYear) || Number((C.parse(String((x && x.name) || '')) || {}).year) || 0;
  for (const b of libNames) {
    if (!b) continue;
    let hit = false;
    if (a === b) hit = true;
    else if (a.length >= 3 && b.length >= 3) {
      // 一方包含另一方且长度接近（避免「沙丘」误伤「沙丘2」）
      if (a.startsWith(b) || b.startsWith(a)) {
        const diff = Math.abs(a.length - b.length);
        if (diff <= 2) hit = true;
      }
    }
    if (!hit) continue;
    // 同名片撞年份（《悲惨世界》2026 vs 2012）：库里的明确只有别的年份，就不算已有
    if (cy && libYears && typeof libYears.get === 'function') {
      const ys = libYears.get(b);
      if (ys && ys.size && !ys.has(String(cy))) continue;
    }
    return true;
  }
  return false;
}

module.exports = { home, categoryPage, candidates, score, inLibrary, extractObj, norm, DIR_OF };
