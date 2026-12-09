'use strict';
// 去重：把片名归一成「片名 + 年份 + 季(上下部) + 画质/版本」，判断库里是不是已经有了
const C = require('./classify');
const TITLES = require('./titles');

// 标准片名缓存：只有查询名是正式标题时才做「一个拉丁字母」的容错，
// 避免把《白蛇2：青蛇缘起》这种不同汉字也并到《青蛇劫起》。
let knownTitles = { at: -1, set: new Set() };
function knownCanonical(nb) {
  let list = [];
  try { list = TITLES.all(); } catch (e) { list = []; }
  const at = list.length ? `${list.length}:${list[0] || ''}:${list[list.length - 1] || ''}` : '0';
  if (knownTitles.at !== at) {
    const set = new Set(list.map((t) => info(t, '').nb));
    set.delete('');
    knownTitles = { at, set };
  }
  return knownTitles.set.has(String(nb || ''));
}

// 入库/建文件夹前，把「一个拉丁字母写错的中文片名」对齐到标准库里的正式标题。
// 只在正式标题库里能唯一找到对应项时才改；找不到就保持原名，绝不瞎猜。
let canonicalCache = { at: '', list: [] };
function canonicalTitle(title, year) {
  const q = info(title, '', year);
  if (!q.nb || q.weak) return '';
  let list = [];
  try { list = TITLES.all(); } catch (e) { list = []; }
  const at = list.length ? `${list.length}:${list[0] || ''}:${list[list.length - 1] || ''}` : '0';
  if (canonicalCache.at !== at) {
    const rows = list.map((t) => info(t, '')).filter((x) => !x.weak && x.nb);
    canonicalCache = { at, list: rows };
  }
  const hit = canonicalCache.list.filter((x) => fuzzyTitle(q.nb, x.nb)
    && (!q.year || !x.year || String(x.year) === String(q.year)));
  return hit.length === 1 ? hit[0].base : '';
}

// 统一大小写、全半角，把「第三季/第二部」这类中文数字换成阿拉伯数字，再去掉所有分隔符和标点
const CN_NUM = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cn2num(s) {
  const t = String(s || '');
  if (/^\d+$/.test(t)) return Number(t);
  if (/^十[一二三四五六七八九]?$/.test(t)) return 10 + (t.length > 1 ? CN_NUM[t[1]] : 0);
  if (/^[一二三四五六七八九]十[一二三四五六七八九]?$/.test(t)) {
    const a = CN_NUM[t[0]] * 10;
    return a + (t.length > 2 ? CN_NUM[t[2]] : 0);
  }
  if (t.length === 1 && CN_NUM[t] !== undefined) return CN_NUM[t];
  return null;
}
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[（]/g, '(').replace(/[）]/g, ')')
    // 「第 三 季 / 第 2 部 / 第十二集」→ s3 / 2 / 12（季字保留交给 stripSeason）
    .replace(/第\s*([0-9]{1,3}|[零〇一二两三四五六七八九十]{1,3})\s*(季|部|集|话|期|章|篇)/g, (m, n, u) => {
      const v = cn2num(n);
      return v == null ? m : String(v) + (u === '季' ? '季' : (u === '集' || u === '话' ? '' : u));
    })
    // 「沙丘2部」「第2部」和「沙丘2」是同一部，去掉跟在数字后面的「部」
    .replace(/(\d)\s*部/g, '$1')
    .replace(/[\s\-_.:：·、,，!！?？'"“”‘’\[\]【】《》<>/\\|~`]/g, '');
}

// 片名里只有一个拉丁字母和中文混写时，给一次容错机会：
// 「白蛇2：青蛇j起」和「白蛇2：青蛇劫起」是同一部（j 是“劫”的误写/转写）。
// 只放过「一个拉丁字母 ↔ 一个汉字」这一种差异；两个不同汉字（劫/缘）不算，
// 避免把同系列不同作品误并成一部。
function fuzzyTitle(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length || x.length < 5) return false;
  let diff = -1;
  for (let k = 0; k < x.length; k++) {
    if (x[k] === y[k]) continue;
    if (diff >= 0) return false;
    diff = k;
  }
  if (diff < 0) return false;
  const ca = x[diff], cb = y[diff];
  const latin = /^[a-z]$/i;
  const cjk = /^[\u3400-\u9fff]$/;
  return (latin.test(ca) && cjk.test(cb)) || (cjk.test(ca) && latin.test(cb));
}

// 片名主干：去掉季数/年番标记（这些单独当成 season 比较）
function stripSeason(t) {
  return String(t || '')
    .replace(/第\s*[0-9一二三四五六七八九十]{1,3}\s*季/g, '')
    .replace(/season\s*\d{1,2}/ig, '')
    .replace(/年番\s*\d{1,2}/g, '')
    .replace(/年番/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 片名本身就是画质/格式词的（如「4K原盘.iso」「1917 4K原盘.iso」被截成「4K原盘」）——不可信，不参与比对
const TECH_ONLY = /^(4k|uhd|2160p|1080p|1080i|720p|480p|原盘|蓝光|高清|超清|bluray|bdrip|webdl|web|remux|hdr|dovi|杜比视界|iso|mkv|mp4|ts|m2ts|bdmv|合集|全集)$/i;

function seasonOf(name) {
  const s = C.seasonOf(name);
  if (s) return String(s);
  const m = String(name).match(/年番\s*(\d{1,2})/);
  if (m) return String(Number(m[1]));
  return '';
}

// 上下部：《饥饿游戏3：嘲笑鸟(上)/(下)》是两部片，不能算重复
function partOf(name) {
  const s = String(name);
  if (/[（(]\s*上\s*[)）]|上部|前篇|上集|上卷/.test(s)) return '上';
  if (/[（(]\s*下\s*[)）]|下部|后篇|下集|下卷|大结局/.test(s)) return '下';
  return '';
}

function resOf(name, p) {
  const r = (p && p.resolution) || '其他';
  return r === '其他' ? '' : r;
}

// 版本标记：高码/REMUX/加长 这些是「同一部片的不同版本」，不能当成完全相同的重复
function verOf(name) {
  const s = String(name);
  if (/remux/i.test(s)) return 'REMUX';
  if (/高码/.test(s)) return '高码';
  if (/杜比视界|dovi|dolby\s*vision/i.test(s)) return 'DV';
  if (/加长|导演剪辑|未删减|完整版|修复版|重制版|双版本/.test(s)) return '加长';
  return '';
}

// 片名末尾常粘着画质词（cleanTitle 遇到「4K原盘」这种中文+英文混写会留下），去掉
const TECH_TAIL = /\s*(?:4K原盘|原盘|4k|2160p|1080p|1080i|720p|480p|uhd|hdr10\+?|hdr|dovi|remux|高码版?|蓝光版|蓝光|高清|超清|bdrip|bluray|web-?dl|国英?双语|国语|中字|简繁)$/i;
function cleanBase(t) {
  let s = String(t || '');
  for (let i = 0; i < 4 && TECH_TAIL.test(s); i++) s = s.replace(TECH_TAIL, '');
  return s.trim();
}

function info(name, dir, yearHint) {
  const p = C.parse(name);
  let base = cleanBase(stripSeason(p.title)) || String(name || '');
  const part = partOf(name);
  if (part) base = base.replace(/[（(]\s*[上下]\s*[)）]/g, '').trim() + part;
  const res = resOf(name, p);
  const ver = verOf(name);
  const hy = String(yearHint || '').match(/(19|20)\d{2}/);
  return {
    name: String(name || ''),
    dir: dir || '',
    base,
    nb: norm(base),
    year: p.year ? String(p.year) : (hy ? hy[0] : ''),
    season: seasonOf(name),
    res,
    ver,
    tag: res + (ver ? '·' + ver : ''),
    series: !!p.isSeries || !!seasonOf(name),
    weak: !base || base.length < 2 || TECH_ONLY.test(base.replace(/\s/g, '')),
  };
}

// 严判：片名+年份+季 都一致
function strictKey(i) { return `${i.nb}|${i.year}|${i.season}`; }
// 宽判：片名+季 一致（用于「同名不同年/不同画质」的提示）
function looseKey(i) { return `${i.nb}|${i.season}`; }

function buildIndex(items) {
  const byStrict = new Map();
  const byLoose = new Map();
  const byBase = new Map();
  const all = [];
  (items || []).forEach((x) => {
    // 有些库条目本身带 year 字段（影视库缓存不一定写），能带上就别浪费
    const i = info(x.name, x.dir, x.year || x.yearHint || '');
    if (i.weak) return;
    const rec = { ...x, ...i };
    all.push(rec);
    const sk = strictKey(i);
    const lk = looseKey(i);
    if (!byStrict.has(sk)) byStrict.set(sk, []);
    byStrict.get(sk).push(rec);
    if (!byLoose.has(lk)) byLoose.set(lk, []);
    byLoose.get(lk).push(rec);
    if (!byBase.has(i.nb)) byBase.set(i.nb, []);
    byBase.get(i.nb).push(rec);
  });
  return { byStrict, byLoose, byBase, all, items: (items || []) };
}

// 查一个片名在库里有没有：{level:'same'|'version'|null, hits}
//   same    = 同一部、同画质同版本（真重复，别下）
//   version = 同一部但画质/版本不同（想洗版可以下）
// 年份处理：两边都有年份时必须相同；有一边没写年份，按「同名同画质」算重复
//（搜索时用户常常只打字幕组的标题，没有年份，不能因此漏判）
function lookup(index, name, yearHint) {
  if (!index || !index.byStrict) return { level: null, hits: [] };
  const i = info(name, '', yearHint);
  if (i.weak) return { level: null, hits: [] };
  // 年份必须对得上才算「同一部」：搜索《铠甲勇士》2021 的结果，不能拿库里 2025 的版本来播。
  // 库里没写年份时，仍按老规则不直接认定；只有下面的「拉丁字母错写」容错路径
  // 才允许年份缺失，因为那条路径已经先拿标准片名做过锚点。
  const yMatch = (x) => (i.year ? (!!x.year && String(x.year) === i.year) : (!x.year));
  const yearOk = (x) => !i.year || (!!x.year && String(x.year) === i.year);
  const fuzzyYearOk = (x) => !i.year || !x.year || String(x.year) === String(i.year);
  // 先看「同名同季」，没有的话退到「同名不同季」（剧集常见：搜的时候不带季数）
  let loose = (index.byLoose.get(looseKey(i)) || []).filter(yearOk);
  let sameSeason = true;
  if (!loose.length) {
    const base = (index.byBase.get(i.nb) || []).filter(yearOk);
    // 查询本身带了季数（第二季/S02）时，只有库里同季才算「已有」——否则会漏推新一季
    loose = i.season ? base.filter((x) => String(x.season || '') === String(i.season)) : base;
    sameSeason = false;
  }
  // 逐字比对没命中时，再给「中文里夹了一个拉丁字母」的片名一次容错：
  // 白蛇2：青蛇j起 ↔ 白蛇2：青蛇劫起（只差一个 j/劫，不是两部片）。
  // 前提：查询名本身是标准标题库里的正式名，且只差一个拉丁字母，不乱并不同汉字。
  if (!loose.length && Array.isArray(index.all) && knownCanonical(i.nb)) {
    const fuzzy = index.all.filter((x) => fuzzyTitle(i.nb, x.nb)
      && (!i.season || String(x.season || '') === String(i.season))
      && fuzzyYearOk(x));
    if (fuzzy.length) { loose = fuzzy; sameSeason = true; }
  }
  if (!loose.length) return { level: null, hits: [], exactYear: false };
  // 同名同季 + 同画质同版本 + 年份一致（或库里没写年份）→ 当成同一版
  const same = sameSeason
    ? loose.filter((x) => (x.tag || '') === (i.tag || '') && yMatch(x))
    : [];
  if (same.length) return { level: 'same', hits: same, exactYear: true };
  const others = loose;
  if (!others.length) return { level: null, hits: [], exactYear: false };
  const exactYear = !!(i.year && others.every((x) => !x.year || String(x.year) === String(i.year)));
  return { level: 'version', hits: others, exactYear };
}

// 按年份把一组片分成「年份兼容」的小簇：年份为空的可以并进唯一的那个年份
function clusterByYear(arr) {
  const years = [...new Set(arr.map((x) => x.year).filter(Boolean))];
  if (years.length <= 1) return [arr];
  const buckets = new Map();
  arr.forEach((x) => {
    const k = x.year || '?';
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(x);
  });
  return [...buckets.values()];
}

// 扫库存里的重复：strong = 同片同版本，weak = 同片不同版本
function scan(items) {
  const groups = new Map();
  (items || []).forEach((x) => {
    const i = info(x.name, x.dir);
    if (i.weak) return;
    const lk = looseKey(i);
    if (!groups.has(lk)) groups.set(lk, []);
    groups.get(lk).push({ ...x, ...i });
  });

  const out = [];
  groups.forEach((arr, lk) => {
    if (arr.length < 2) return;
    clusterByYear(arr).forEach((cl) => {
      if (cl.length < 2) return;
      // 簇内再按「画质+版本」分桶，桶内 >=2 才是真重复
      const buckets = new Map();
      cl.forEach((x) => {
        const k = x.tag || '';
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(x);
      });
      const strong = [...buckets.values()].filter((b) => b.length > 1);
      // 一簇里如果每个桶都只有一条（只是画质不同），才算「洗版候选」
      const pick = pickKeep(cl);
      const waste = cl.filter((x) => x.id !== pick.id).reduce((a, x) => a + (Number(x.size) || 0), 0);
      out.push({
        key: lk + '|' + (cl[0].year || ''),
        base: cl[0].base,
        year: cl[0].year,
        season: cl[0].season,
        level: strong.length ? 'strong' : 'weak',
        keep: pick,
        items: cl.slice().sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0)),
        waste,
        strongCount: strong.reduce((a, b) => a + b.length - 1, 0),
      });
    });
  });
  out.sort((a, b) => (b.level === 'strong' ? 1 : 0) - (a.level === 'strong' ? 1 : 0) || b.waste - a.waste);
  return out;
}

// 保留哪一条：星标优先 → 画质高优先 → 体积大优先 → 早入库优先
const RES_RANK = { 原盘: 5, '4K': 4, '1080P': 3, '720P': 2, '': 1 };
function pickKeep(arr) {
  const score = (x) => {
    let s = 0;
    if (x.star) s += 1000;
    s += (RES_RANK[x.res] || 0) * 100;
    s += Math.min(99, Math.log10((Number(x.size) || 1) + 1) * 8);
    return s;
  };
  return arr.slice().sort((a, b) => score(b) - score(a) || (Number(a.time) || 0) - (Number(b.time) || 0))[0];
}

module.exports = { norm, fuzzyTitle, canonicalTitle, info, buildIndex, lookup, scan, pickKeep, stripSeason, seasonOf, partOf, verOf };
