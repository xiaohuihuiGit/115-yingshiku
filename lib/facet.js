'use strict';
// 搜索结果分面：把一堆磁力按「类型 / 年份 / 具体作品」归堆
//
// 靠什么判断？资源站每条磁力其实自带两个字段：
//   zd = 所属作品目录（mv 电影 / tv 剧集 / ac 动漫）
//   zi = 所属作品 id
// 所以「凡人修仙传」真人版和动画版，磁力条目上就是两个不同的 zi，天然能分开。
// 再拿作品库（type=1/2/3）反查 zi → 片名 + 年份，就有了「凡人修仙传 (2025) 剧集」
// 和「凡人修仙传：风起天南 (2020) 动画」这种精确分组。
const site = require('./site');
const C = require('./classify');

const TTL = 10 * 60 * 1000;
const cache = new Map();                 // 关键词 -> { at, map }

const TYPE_LABEL = { mv: '电影', tv: '剧集', ac: '动画', na: '其他' };
const TYPE_ORDER = ['mv', 'tv', 'ac', 'na'];

// 作品库反查：一次并发查 电影/剧集/动漫 三张表，拿 id -> {title, year, d}
async function worksOf(q) {
  const key = String(q || '').trim().toLowerCase();
  if (!key) return {};
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.map;

  const map = {};
  const jobs = [[1, 'mv'], [2, 'tv'], [3, 'ac']].map(([t, d]) =>
    site.search(q, { type: t, mode: 3 }).then((r) => ({ r, d })).catch(() => null)
  );
  const rs = await Promise.all(jobs);
  rs.forEach((x) => {
    if (!x || !x.r || !x.r.ok) return;
    const L = (x.r.search && x.r.search.l) || {};
    const ids = L.i || [], titles = L.title || [], years = L.year || [], ds = L.d || [];
    for (let k = 0; k < ids.length; k++) {
      const id = String(ids[k] || '');
      if (!id) continue;
      map[id] = {
        title: String(titles[k] || '').trim(),
        year: Number(years[k]) || 0,
        d: TYPE_LABEL[ds[k]] ? ds[k] : x.d,
      };
    }
  });
  cache.set(key, { at: Date.now(), map });
  return map;
}

function pickType(item, work, parsed) {
  if (work && TYPE_LABEL[work.d] && work.d !== 'na') return work.d;
  if (item.workDir && TYPE_LABEL[item.workDir] && item.workDir !== 'na') return item.workDir;
  if (parsed.isAnime) return 'ac';
  if (parsed.isSeries) return 'tv';
  return 'mv';
}

// 给每条结果补上：类型、年份、所属作品名、分组 key
async function annotate(items, q) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { types: [], years: [], groups: [], unYear: 0 };

  let works = {};
  // 有作品 id 才值得去查作品库
  if (list.some((x) => x.workId)) {
    try { works = await worksOf(q); } catch (e) { works = {}; }
  }

  const groups = new Map();
  const typeCount = {};
  const yearCount = {};
  let unYear = 0;

  list.forEach((x) => {
    const p = C.parse(x.title);
    const work = x.workId ? works[x.workId] : null;
    const type = pickType(x, work, p);
    // 作品页补来的磁力自带中文作品名/年份（title 是英文发布名），作品库没反查到时要保留，
    // 否则会被 C.parse 解析成 "Avengers Doomsday" 分错组。
    const year = (work && work.year) || x.workYear || p.year || null;
    const name = (work && work.title) || x.workTitle || p.title || '';

    x.typeKey = type;
    x.typeName = TYPE_LABEL[type] || '其他';
    x.year = year;
    x.workTitle = name;
    x.groupKey = (x.workId && type) ? `${type}:${x.workId}` : `${type}:${name}:${year || ''}`;

    typeCount[type] = (typeCount[type] || 0) + 1;
    if (year) yearCount[year] = (yearCount[year] || 0) + 1;
    else unYear++;

    if (!groups.has(x.groupKey)) {
      groups.set(x.groupKey, { key: x.groupKey, label: name, year, type, typeName: x.typeName, n: 0 });
    }
    groups.get(x.groupKey).n++;
  });

  // 同名同年的不同作品（不同 id）加序号区分，避免看起来像重复
  const seen = {};
  groups.forEach((g) => {
    const k = `${g.label}|${g.year || ''}`;
    seen[k] = (seen[k] || 0) + 1;
    if (seen[k] > 1 && g.label) g.label += ` 之${seen[k]}`;
  });

  const types = TYPE_ORDER.filter((k) => typeCount[k]).map((k) => ({ k, label: TYPE_LABEL[k], n: typeCount[k] }));
  const years = Object.keys(yearCount).map(Number).sort((a, b) => b - a).map((y) => ({ y, n: yearCount[y] }));
  const gs = [...groups.values()].sort((a, b) => (b.n - a.n) || ((b.year || 0) - (a.year || 0)));

  return { types, years, groups: gs, unYear };
}

module.exports = { annotate, worksOf, TYPE_LABEL };
