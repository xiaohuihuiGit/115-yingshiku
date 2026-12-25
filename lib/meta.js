'use strict';
// 作品资料：按片名去豆瓣查评分 / 海报 / 类型 / 导演 / 主演，用于搜索结果的作品卡。
//
// 数据源（豆瓣网页版内部接口，无公开 API）：
//   1) j/subject_suggest?q=片名         → 精确挑出对应条目（id / 年份 / 海报 / 集数）
//   2) j/subject_abstract?subject_id=   → 评分 / 导演 / 主演 / 地区 / 类型 / 集数 / 短评
// 结果缓存 7 天，低频、本机、个人使用。
const fs = require('fs');
const path = require('path');

const P = require('./paths');
const DIR = P.DIRS.cache;
const FILE = P.p('cache', 'meta-cache.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TTL = 7 * 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cache = {};
try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { cache = {}; }
function save() {
  try {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(cache));
  } catch (e) { /* 忽略 */ }
}

const norm = (s) => String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');

async function getJson(url, referer) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: referer || 'https://movie.douban.com/',
      },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

// 按片名 + 年份查一部作品的资料
// 备用搜索：movie 的 subject_suggest 被限流时会返回空数组，
// www.douban.com/j/search_suggest 仍然可用（字段更全：年份/封面/简介都在）
let suggestBlockedUntil = 0;
async function suggestFallback(title) {
  try {
    const j = await getJson('https://www.douban.com/j/search_suggest?q=' + encodeURIComponent(title) + '&cat=1002', 'https://www.douban.com/');
    const cards = (j && j.cards) || [];
    return cards
      .filter((c) => /subject\/\d+/.test(String(c.url || '')))
      .map((c) => {
        // card_subtitle 形如「8.7分 / 2023 / 中国大陆 / 剧情 爱情 / 王家卫 / 胡歌 马伊琍」
        const parts = String(c.card_subtitle || '').split('/').map((s) => s.trim());
        const rateM = (parts[0] || '').match(/([\d.]+)\s*分/);
        return {
          id: (String(c.url).match(/subject\/(\d+)/) || [])[1],
          title: c.title || '',
          year: String(c.year || parts[1] || ''),
          img: c.cover_url || '',
          episode: '',
          type: 'movie',
          rate: rateM ? rateM[1] : '',
          region: parts[2] || '',
          types: (parts[3] || '').split(/\s+/).filter(Boolean),
          directors: (parts[4] || '').split(/\s+/).filter(Boolean),
          actors: (parts[5] || '').split(/\s+/).filter(Boolean),
        };
      });
  } catch (e) { return []; }
}

// 片名归一：库里很多是「中文：副标题 English Title (2023) 2160p」这种混写，
// 拿整串去搜豆瓣必然搜不到（实测《变形金刚：超能勇士崛起 Transformers Rise of the Beasts》直接空），
// 所以要拆成几个候选：整串 → 纯中文 → 纯英文
function titleCandidates(raw) {
  const s = String(raw || '').trim();
  const clean = s
    .replace(/\.(mkv|mp4|avi|ts|iso)$/i, '')
    .replace(/\b(2160p|1080p|720p|4k|hdr10?|remux|web-?dl|bluray|blu-?ray|hevc|x26[45]|ddp?[0-9.]*|aac|truehd|atmos)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const out = [];
  const push = (v) => { const x = v.replace(/[\s\-–—_·:：,，。]+$/g, '').replace(/^[\s\-–—_·:：,，]+/, '').trim(); if (x && !out.includes(x)) out.push(x); };
  push(clean);
  // 去掉英文段（保留中文、数字里的年份先不动）
  const zh = clean.replace(/[A-Za-z][A-Za-z0-9'’\-:&!,. ]*/g, '').replace(/[\s\-–—_·:：]+$/g, '').trim();
  if (zh.length >= 2 && zh !== clean) push(zh);
  // 只保留英文段（国产片一般用不到，外语片反过来有用）
  const en = clean.replace(/[\u4e00-\u9fa5]/g, ' ').replace(/[\s:：·、，]+/g, ' ').trim();
  if (en.length >= 3 && en !== clean && /[A-Za-z]/.test(en)) push(en);
  return out.slice(0, 3);
}

async function fetchMeta(title, year) {
  async function queryOne(q) {
    let arr = [];
    // subject_suggest 被限流时会一直返回空数组，连续失败就先别试它，省时间也省得被打得更狠
    if (Date.now() > suggestBlockedUntil) {
      const sug = await getJson('https://movie.douban.com/j/subject_suggest?q=' + encodeURIComponent(q));
      arr = Array.isArray(sug) ? sug : [];
      if (!arr.length) suggestBlockedUntil = Date.now() + 10 * 60 * 1000;
    }
    if (!arr.length) arr = await suggestFallback(q);
    if (!arr.length) return null;
    const want = norm(q);
    const y = String(year || '');
    return arr.find((x) => norm(x.title) === want && (!y || !x.year || String(x.year) === y))
      || arr.find((x) => norm(x.title) === want)
      || arr.find((x) => norm(x.title).startsWith(want) || want.startsWith(norm(x.title)))
      || arr[0];
  }

  let best = null;
  for (const q of titleCandidates(title)) {
    best = await queryOne(q);
    if (best) break;
  }
  if (!best) return null;

  // 备用接口已经把评分/地区/类型/导演/主演带回来了，就不用再多打一次 abstract
  if (best.rate !== undefined && !best.episode) {
    return {
      id: String(best.id || ''),
      title: best.title || title,
      year: String(best.year || ''),
      rate: best.rate || '',
      star: 0,
      img: best.img || '',
      url: '',
      directors: (best.directors || []).slice(0, 3),
      actors: (best.actors || []).slice(0, 8),
      types: (best.types || []).slice(0, 5),
      region: best.region || '',
      episodes: '',
      duration: '',
      isTv: false,
      comment: '',
    };
  }

  let s = {};
  try {
    const abs = await getJson('https://movie.douban.com/j/subject_abstract?subject_id=' + encodeURIComponent(best.id));
    s = (abs && abs.subject) || {};
  } catch (e) { s = {}; }

  return {
    id: String(best.id || ''),
    title: s.title || best.title || title,
    year: String(s.release_year || best.year || ''),
    rate: s.rate || '',
    star: Number(s.star) || 0,
    img: best.img || '',
    url: s.url || best.url || '',
    directors: (s.directors || []).slice(0, 3),
    actors: (s.actors || []).slice(0, 8),
    types: (s.types || []).slice(0, 5),
    region: s.region || '',
    episodes: String(s.episodes_count || best.episode || ''),
    duration: s.duration || '',
    isTv: !!s.is_tv,
    comment: (s.short_comment && s.short_comment.content) || '',
  };
}

// list: [{ title, year }]，返回 { '归一化片名|年份': meta }
async function lookupMany(list) {
  const out = {};
  const seen = new Set();
  for (const it of (Array.isArray(list) ? list : []).slice(0, 20)) {
    const title = String((it && it.title) || '').trim();
    if (!title) continue;
    const year = String((it && it.year) || '');
    const nt = norm(title);
    const key = nt + '|' + year;
    if (seen.has(key)) continue;
    seen.add(key);

    const fresh = (c) => c && c.data && Date.now() - (c.at || 0) < TTL;

    // 1) 精确命中
    if (fresh(cache[key])) { out[key] = cache[key].data; continue; }

    // 2) 同一部片、年份不同的缓存（豆瓣标题带年份，用前缀比）
    const altKey = Object.keys(cache).find((k) => {
      if (!k.startsWith(nt + '|')) return false;
      const c = cache[k];
      return fresh(c);
    });
    if (altKey) { out[key] = cache[altKey].data; cache[key] = cache[altKey]; continue; }

    try {
      const d = await fetchMeta(title, year);
      if (d) { cache[key] = { at: Date.now(), data: d }; out[key] = d; }
    } catch (e) { /* 查不到就算了，前端不显示卡片 */ }
    await sleep(400);
  }
  save();
  return out;
}

// 详情页用的「完整资料」：多拿一段简介（subject_abstract 里没有，只有 rexxar 有）
const UA_M = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const fullCache = {};
// 豆瓣 rexxar 详情接口现在对未登录/机房 IP 会直接返回 400 subject_ip_rate_limit；
// 撞到限流就先歇 30 分钟，详情页直接走移动网页版取简介，别每次都白等一次。
let rexxarDetailDeadUntil = 0;

function decodeHtml(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return ''; }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(Number(n)); } catch (e) { return ''; }
    })
    .replace(/&amp;/gi, '&');
}

// 豆瓣移动网页版（m.douban.com/movie/subject/<id>/，电影和剧集都用这个路径）
// 服务端直出剧情简介，不受 rexxar 限流影响：
//   <section class="subject-intro"><h2>剧情简介</h2><div class="bd"><p>...</p></div></section>
function parseMobileIntro(html) {
  const h = String(html || '');
  const sec = h.match(/<section[^>]*class=["'][^"']*\bsubject-intro\b[^"']*["'][^>]*>([\s\S]*?)<\/section>/i);
  if (sec) {
    const body = sec[1].replace(/<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>/gi, ' ');
    const p = body.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const raw = p ? p[1] : body;
    const txt = decodeHtml(raw.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
      .split('\n')
      .map((s) => s.replace(/[ \t\u00a0]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n')
      .trim();
    if (txt) return txt;
  }
  // 兜底：meta description 形如「片名豆瓣评分：7.0 简介：……」，可能比正文短
  const m = h.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i)
    || h.match(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i);
  if (m) {
    const desc = decodeHtml(m[1]);
    const hit = desc.match(/简介[:：]\s*([\s\S]+)$/);
    if (hit && hit[1].trim()) return hit[1].trim();
  }
  return '';
}

async function fetchMobileDetail(id) {
  const key = String(id || '');
  if (!key) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch('https://m.douban.com/movie/subject/' + encodeURIComponent(key) + '/', {
      headers: {
        'User-Agent': UA_M,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: 'https://m.douban.com/',
      },
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const intro = parseMobileIntro(await r.text());
    if (!intro) return null;
    return { intro, aka: [], episodes: '', countries: '', durations: '' };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fullMeta(id, isTv) {
  const key = String(id || '');
  if (!key) return null;
  const c = fullCache[key];
  if (c && Date.now() - c.at < TTL) return c.data;
  let data = null;
  if (Date.now() > rexxarDetailDeadUntil) {
    const paths = isTv ? ['tv', 'movie'] : ['movie', 'tv'];
    for (const p of paths) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        const r = await fetch(`https://m.douban.com/rexxar/api/v2/${p}/${key}`, {
          headers: { 'User-Agent': UA_M, Accept: 'application/json', Referer: `https://m.douban.com/${p}/subject/${key}/` },
          signal: ctrl.signal,
        });
        clearTimeout(t);
        if (r.status === 400 || r.status === 401 || r.status === 403) {
          // 限流/登录墙：不是这部片没有简介，换移动网页版补
          rexxarDetailDeadUntil = Date.now() + 30 * 60 * 1000;
          break;
        }
        if (!r.ok) continue;
        const j = await r.json();
        data = {
          intro: String(j.intro || ''),
          aka: (j.aka || []).slice(0, 3),
          episodes: String(j.episodes_count || ''),
          countries: j.countries || '',
          durations: (j.durations || [])[0] || '',
        };
        if (data.intro) break;
      } catch (e) { /* 换下一个类型/兜底再试 */ }
    }
  }
  if (!data || !data.intro) {
    const m = await fetchMobileDetail(key);
    if (m) data = data ? { ...data, intro: m.intro } : m;
  }
  if (!data) return null;
  // 简介没拿到就别把空结果缓存 7 天，留待下次重试
  if (!data.intro) return data;
  fullCache[key] = { at: Date.now(), data };
  return data;
}


// 同系列季列表：豆瓣 TV 条目有 /tv/{id}/seasons，直接给出兄弟季。
// 详情页只拿一次，7 天缓存；电影、没有季的条目会返回空数组。
const seasonCache = {};
const CN_NUM = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function seasonNo(str) {
  const s = String(str || '');
  const cn = s.match(/第\s*([零一二三四五六七八九十\d]{1,3})\s*季/);
  if (cn) {
    if (/^\d+$/.test(cn[1])) return Number(cn[1]);
    if (cn[1] === '十') return 10;
    if (cn[1].startsWith('十')) return 10 + (CN_NUM[cn[1][1]] || 0);
    if (cn[1].endsWith('十')) return (CN_NUM[cn[1][0]] || 0) * 10;
    if (cn[1].length === 1) return CN_NUM[cn[1]] || 0;
  }
  const m = s.match(/(?:season|s)\s*(\d{1,2})/i);
  return m ? Number(m[1]) : 0;
}
function seasonBase(str) {
  const s = String(str || '').replace(/[‎‍]/g, '').trim();
  const noYear = s.replace(/[（(]\s*(19|20)\d{2}\s*[）)]\s*$/g, '').trim();
  return noYear
    .replace(/\s*第\s*[零一二三四五六七八九十\d]{1,3}\s*季.*$/g, '')
    .replace(/\s*(?:season|s)\s*\d{1,2}.*$/i, '')
    .replace(/\s*年番\s*\d+.*$/g, '')
    .split('：')[0]
    .trim();
}
function seasonTitle(base, child, current) {
  const b = String(base || '').trim();
  const c = String(child || '').trim();
  if (!c) return b || current || '';
  if (!b || c.includes(b)) return c;
  // 豆瓣兄弟季通常只给「第二季」；补上主片名，详情页看着才像一部完整作品
  return b + ' ' + c;
}
async function seasonsOf(title, id, meta) {
  let sid = String(id || '');
  const nm = String(title || '');
  const year = String((meta && meta.year) || (nm.match(/(19|20)\d{2}/) || [])[0] || '');
  if (!sid) {
    const map = await lookupMany([{ title: nm, year }]).catch(() => ({}));
    const hit = map[norm(nm) + '|' + year] || Object.values(map)[0];
    sid = String((hit && hit.id) || '');
  }
  if (!sid) return [];
  let raw = seasonCache[sid];
  if (!raw || Date.now() - raw.at > TTL) {
    try {
      raw = { at: Date.now(), list: await getJson(
        'https://m.douban.com/rexxar/api/v2/tv/' + encodeURIComponent(sid) + '/seasons',
        'https://m.douban.com/tv/subject/' + encodeURIComponent(sid) + '/',
      ) };
      if (!Array.isArray(raw.list)) raw.list = [];
      seasonCache[sid] = raw;
    } catch (e) { return []; }
  }
  const base = seasonBase(nm);
  const now = new Date().getFullYear();
  const curNo = seasonNo(nm);
  const out = [];
  (raw.list || []).forEach((x) => {
    const child = String(x.title || '').replace(/[‎‍]/g, '').trim();
    if (!child || /剧场版|电影版/.test(child)) return;
    const y = String(x.year || '');
    const yn = Number((y.match(/(19|20)\d{2}/) || [])[0] || 0);
    if (yn > now) return;
    out.push({
      id: String(x.id || ''), title: seasonTitle(base, child, nm), rawTitle: child,
      year: y, img: x.cover_url || '', season: seasonNo(child), current: false,
    });
  });
  const cur = {
    id: sid, title: nm, rawTitle: nm, year,
    img: (meta && meta.img) || '', season: curNo, current: true,
  };
  if (!out.some((x) => x.id === sid)) out.unshift(cur);
  out.sort((a, b) => {
    if (a.season && b.season && a.season !== b.season) return a.season - b.season;
    if (a.current && !b.current) return -1;
    if (b.current && !a.current) return 1;
    const ay = Number((String(a.year).match(/(19|20)\d{2}/) || [])[0] || 9999);
    const by = Number((String(b.year).match(/(19|20)\d{2}/) || [])[0] || 9999);
    return ay - by;
  });
  return out;
}

// 从片名里猜出查缓存用的键（和 lookupMany 里的 key 规则一致）
function keysOf(name) {
  const raw = String(name || '');
  const m = raw.match(/(19|20)\d{2}/);
  const year = m ? m[0] : '';
  let t = raw.split(/[(（\[【]/)[0].trim();
  t = t.replace(/\b(4K|2160p|1080p|720p|HDR|REMUX|WEB-?DL|BluRay|S\d{1,2})\b.*$/i, '').trim();
  const out = [norm(t || raw) + '|' + year];
  // 同一部片不同年份的条目也一起清掉（缓存是按片名+年份存的）
  const base = norm(t || raw);
  Object.keys(cache).forEach((k) => { if (k.split('|')[0] === base) out.push(k); });
  return [...new Set(out)];
}

// 影视库里删掉某部时，把它的刮削缓存也删掉，别白占地方
function forget(names) {
  let n = 0;
  (Array.isArray(names) ? names : [names]).forEach((name) => {
    keysOf(name).forEach((k) => { if (cache[k]) { delete cache[k]; n++; } });
  });
  if (n) save();
  return n;
}

// 同步读取某部片已有的资料（没有就返回 null，不触发联网）。AI 找片按地区/类型筛选时用。
function peek(name) {
  try {
    const keys = keysOf(name);
    for (const k of keys) {
      const hit = cache[k];
      if (hit && hit.data) return hit.data;
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

module.exports = { lookupMany, norm, forget, fullMeta, seasonsOf, peek, parseMobileIntro, size: () => Object.keys(cache).length };
