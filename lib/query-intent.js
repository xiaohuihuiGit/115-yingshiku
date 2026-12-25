'use strict';
// 搜索词理解：别名、角色名、演员名。
// 不靠猜片名：先问豆瓣「这个词是不是演员」，是演员就取他的作品名，
// 再由搜索层逐部去找资源；普通片名的错别字仍交给 lib/fix.js。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TTL = 30 * 60 * 1000;
const cache = new Map();

// 只处理明确的结构差别，不做无边界的“联想”
const ALIASES = [
  [/^仙剑奇侠(?!传)/, '仙剑奇侠传'],
  [/^古剑奇(?!谭)/, '古剑奇谭'],
  [/^亮剑(?!$)/, '亮剑'],
  [/^喜羊羊(?!与灰太狼)/, '喜羊羊与灰太狼'],
  // 只把「光头强/熊大/熊二」这类角色名补成系列名；不能把「熊出没·重启未来」等
  // 带副标题的正片名截成「熊出没」，否则原片名会被悄悄换掉、搜出一堆系列旧片。
  [/(光头强|熊大|熊二)/, '熊出没'],
];

function aliasOf(q) {
  const raw = String(q || '').trim();
  // 别名和目标同名等于没改名：原词照常搜，别走「按别名补全」把资源站主搜跳过，
  // 也别弹出「没搜到『X』，已按『X』找到 N 条」这种自己纠正自己的提示。
  const norm = (s) => String(s || '').replace(/[\s《》<>“”"'‘’·:：!！?？]/g, '').toLowerCase();
  for (const [re, to] of ALIASES) {
    if (!re.test(raw)) continue;
    return norm(to) === norm(raw) ? '' : to;
  }
  return '';
}

function cleanPerson(q) {
  return String(q || '')
    .replace(/(主演|出演|演的|的电影|电视剧|作品|相关|合集|全部)/g, '')
    .replace(/[《》<>"“”「」『』'‘’]/g, '')
    .trim();
}

async function getJson(url, referer) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: referer, Accept: 'application/json' },
    signal: AbortSignal.timeout(7000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function celebrityOf(name) {
  const q = cleanPerson(name);
  if (!q) return null;
  const arr = await getJson('https://movie.douban.com/j/subject_suggest?q=' + encodeURIComponent(q), 'https://movie.douban.com/');
  const hit = Array.isArray(arr) ? arr.find((x) => x && x.type === 'celebrity' && String(x.title || '').trim() === q) : null;
  return hit && hit.id ? { id: String(hit.id), name: hit.title || q } : null;
}

async function worksOf(celeb) {
  const j = await getJson(
    `https://m.douban.com/rexxar/api/v2/celebrity/${encodeURIComponent(celeb.id)}/works?start=0&count=24`,
    `https://m.douban.com/celebrity/${encodeURIComponent(celeb.id)}/`
  );
  const list = (j && Array.isArray(j.works) ? j.works : []).map((x) => {
    const w = (x && x.work) || {};
    const sub = String(w.card_subtitle || '');
    const year = String((sub.split('/')[0] || '')).trim();
    return {
      title: String(w.title || '').trim(),
      year: /^(19|20)\d{2}$/.test(year) ? year : '',
      type: String(w.type || ''),
      rating: Number(w.rating && w.rating.value) || 0,
      sub,
    };
  }).filter((x) => x.title);
  // 豆瓣这个列表按评分排，先取口碑作品；不再按类型筛选、不再限制部数
  list.sort((a, b) => b.rating - a.rating);
  return list;
}

// 豆瓣「按标签找作品」：人物页 works 接口对部分老演员（如成龙）会返回空数组，
// 这里用公开的标签检索补一份待选作品，后面再由 AI 找片按电影/电视剧分类。
async function tagWorks(name) {
  const q = cleanPerson(name);
  if (!q) return [];
  const key = 'tag:' + q;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  try {
    const j = await getJson(
      'https://movie.douban.com/j/search_subjects?type=movie&tag=' + encodeURIComponent(q) + '&sort=recommend&page_limit=50&page_start=0',
      'https://movie.douban.com/'
    );
    const list = (j && Array.isArray(j.subjects) ? j.subjects : [])
      .map((x) => ({
        title: String((x && x.title) || '').trim(),
        year: '',
        type: '',
        rating: Number(x && x.rate) || 0,
        sub: '',
        id: String((x && x.id) || ''),
      }))
      .filter((x) => x.title);
    cache.set(key, { at: Date.now(), value: list });
    return list;
  } catch (e) {
    return [];
  }
}

// resolve(q) -> { kind: 'alias'|'celebrity', query?, name?, works? }
async function resolve(q) {
  const raw = String(q || '').trim();
  if (!raw) return null;
  const alias = aliasOf(raw);
  if (alias && alias !== raw) return { kind: 'alias', query: alias, name: alias };
  if (raw.length > 12) return null;

  const key = 'c:' + cleanPerson(raw);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  try {
    const celeb = await celebrityOf(raw);
    if (!celeb) {
      cache.set(key, { at: Date.now(), value: null });
      return null;
    }
    const works = await worksOf(celeb);
    const fallback = works.length ? [] : await tagWorks(celeb.name);
    const allWorks = works.length ? works : fallback;
    const value = allWorks.length ? { kind: 'celebrity', name: celeb.name, id: celeb.id, works: allWorks } : null;
    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    return null;
  }
}

module.exports = { resolve, aliasOf, celebrityOf, worksOf, tagWorks };
