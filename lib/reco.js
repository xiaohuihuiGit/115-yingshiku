'use strict';
// 推荐来源：豆瓣热门（电影 / 剧集）
//
// 为什么不用站内排行：资源站首页「最近更新」本质是「谁最近上传」，不代表大众口碑，
// 所以按它挑片会「水」。这里改用豆瓣的「热门」榜——反映当下真实的讨论度/口碑。
//
// 豆瓣早已关闭公开 API，这里用的是网页版内部 JSON 接口：
//   GET https://movie.douban.com/j/search_subjects?type=movie|tv&tag=热门&page_limit=50&page_start=0
// 仅用于本机、低频、个人用途；结果缓存 6 小时，避免频繁请求触发风控。
const fs = require('fs');
const path = require('path');

const P = require('./paths');
const DIR = P.DIRS.cache;
const F_CACHE = P.p('cache', 'reco-cache.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TTL = 6 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readCache() {
  try { return JSON.parse(fs.readFileSync(F_CACHE, 'utf8')); } catch (e) { return null; }
}
function writeCache(o) {
  try {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(F_CACHE, JSON.stringify(o));
  } catch (e) { /* 忽略 */ }
}

function rateNum(s) { const n = parseFloat(s); return Number.isFinite(n) ? n : 0; }

async function getJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: 'https://movie.douban.com/explore',
      },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

// 豆瓣「热门」列表（type=movie|tv），pages 页、每页 50 条
async function hotList(type, pages) {
  const out = [];
  for (let p = 0; p < pages; p++) {
    const url = `https://movie.douban.com/j/search_subjects?type=${type}&tag=${encodeURIComponent('热门')}&page_limit=50&page_start=${p * 50}`;
    let j;
    try { j = await getJson(url); } catch (e) { break; }
    const arr = (j && j.subjects) || [];
    if (!arr.length) break;
    arr.forEach((s, i) => {
      const name = String(s.title || '').trim();
      if (!name) return;
      const rank = p * 50 + i + 1;
      out.push({
        name,
        douban: rateNum(s.rate),
        year: 0,
        status: s.episodes_info || '',
        dir: type === 'tv' ? '剧集' : '电影',
        from: '豆瓣热门',
        src: 'douban',
        rank,
        doubanId: s.id || '',
        url: s.url || '',
        cover: s.cover || '',
        isNew: !!s.is_new,
        // 名次本身就是热度，折算成与站内一致的量级给打分用
        hot: Math.max(1, Math.round((120 - Math.min(rank, 119)) * 8)),
      });
    });
    if (arr.length < 50) break;
    await sleep(250);
  }
  return out;
}

// 汇总：热门电影 + 热门剧集（去掉重复）
async function candidates(opt = {}) {
  const pages = Math.max(1, Math.min(4, Number(opt.pages) || 2));

  if (!opt.fresh) {
    const c = readCache();
    if (c && Array.isArray(c.items) && c.items.length
        && Date.now() - (c.at || 0) < TTL && (c.pages || 0) >= pages) {
      return c.items;
    }
  }

  const out = [];
  const seen = new Set();
  const push = (arr) => arr.forEach((x) => {
    const k = x.doubanId || x.name;
    if (!x.name || seen.has(k)) return;
    seen.add(k);
    out.push(x);
  });

  let ok = 0;
  try { const m = await hotList('movie', pages); if (m.length) ok++; push(m); } catch (e) { /* 忽略 */ }
  try { const t = await hotList('tv', pages); if (t.length) ok++; push(t); } catch (e) { /* 忽略 */ }

  if (ok) writeCache({ at: Date.now(), pages, items: out });
  return out;
}

module.exports = { candidates, hotList };
