'use strict';
// 刮削（scrape）：按片名 + 年份去多个源取海报 / 评分 / 简介 / 类型 / 演职员，
// 结果落盘到 data/scrape.json，海报图另存 data/posters/ 本地缓存。
//
// 为什么不用单一数据源：豆瓣中文数据最好但限流狠（动辄 403 / 空数组），
// TMDB 画质和元数据最全但要 API Key，动漫在 Bangumi 最准，iTunes 和 TVmaze
// 完全免 Key。同一部片谁先给出可用字段就用谁的，缺的字段由下一个源补。
//
// 源优先级（可单独关）：
//   豆瓣    评分 / 中文简介 / 中文片名（借用 lib/meta.js，含限流保护）
//   TMDB    高清海报 / 中文简介（需要 Key，设置里填）
//   Bangumi 动漫（免 Key）
//   iTunes  海报兜底（免 Key，中英文都能搜）
//   TVmaze  美剧（免 Key）
const META = require('./meta');
const JF = require('./json-safe');

const P = require('./paths');
const FILE = P.p('cache', 'scrape.json');
const SETFILE = P.p('config', 'scrape-settings.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TTL = 30 * 24 * 3600 * 1000;      // 命中过的 30 天内不再重复查
const MISS_TTL = 3 * 24 * 3600 * 1000;  // 没查到的 3 天后允许重试
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const norm = (s) => String(s || '').toLowerCase()
  .replace(/[\s._\-·:：,，、'’"“”()（）\[\]【】]/g, '')
  .replace(/^(the|a|an)/, '');

// 从影视库的文件夹 / 文件名里拆出「片名 + 年份」
function splitName(name) {
  const raw = String(name || '');
  let t = raw.split(/[(（\[【]/)[0].trim();
  t = t.replace(/\.(mp4|mkv|avi|ts|iso|rmvb|mov|wmv|flv|m2ts|nfo|bdmv)$/i, '');
  // 先去掉开头的「4K原盘 / 原盘 / 蓝光原盘」这类类型词：它们是分类不是片名，
  // 不去掉会把「4K原盘 (2004) 原盘.iso」搜成「4K原盘」，匹配到完全无关的条目。
  t = t.replace(/^(4k|uhd|2160p|1080p|720p)?\s*(蓝光|原盘|bdmv|remux)\s*/i, '');
  t = t.replace(/\b(2160p|1080p|720p|480p|4k|uhd|hdr|dolby|dv|remux|web-?dl|webrip|bluray|bdrip|hdtv|hevc|x26[45]|aac|dts|truehd|atmos|s\d{1,2}(e\d{1,3})?|第\s*\d+\s*[集话季])\b.*$/i, '').trim();
  // 中文画质/语言/字幕标记也不会触发 \b，单独清一遍：
  // 高码版 / 国语 / 粤语 / 中字 / 无水印 / 简繁 / 杜比视界 / H265 等
  t = t.replace(/\s*(高码版?|国语|粤语|中字|无水印|简繁|简体|繁体|杜比视界|蓝光|原盘|hdr|h265|hevc|x265|10bit|60fps|imax|imax版|国配|中文字幕)\b.*$/i, '').trim();
  t = t.replace(/[-_.]+$/g, '').replace(/\s{2,}/g, ' ').trim();
  // 片名末尾跟着年份时（"Severance 2022"、"The Bear 2022"）要把年份从片名里摘掉：
  // 站点搜索是全文匹配，带着年份一起搜经常一条都搜不到（实测 TVmaze 搜 "Severance 2022" 返回 0 条，
  // 搜 "Severance" 立刻命中）。只摘「空格/括号分隔」的末尾年份，像《1917》这种整名就是数字的保持原样。
  t = t.replace(/\s+[\(（\[]?\s*(?:19|20)\d{2}\s*[\)）\]]?$/i, '').trim() || t;
  const yInName = raw.match(/(19|20)\d{2}/);
  const yInTail = raw.match(/[(（\[]\s*((19|20)\d{2})\s*[)）\]]/);
  let year = yInTail ? yInTail[1] : (yInName ? yInName[0] : '');
  // 片名本身就是年份数字时（《1917》），这个名字里的数字是片名不是年份，
  // 当成年份去匹配会把 1917 年的条目当成候选，反而搜不到；这时只按片名匹配。
  if (!yInTail && t && t.replace(/\s+/g, '') === String(year)) year = '';
  // 清洗后如果只剩分类/技术词（比如「4K原盘 (2004) 原盘.iso」），
  // 拿它去刮削只会匹配到无关条目。这种原盘直接不刮，返回空标题让上层跳过。
  if (!t || /^(原盘|蓝光|bdmv|remux|4k|uhd|2160p|1080p|国语|中字|高码版?)$/i.test(t.replace(/\s+/g, ''))) {
    return { title: '', year: String(year || '') };
  }
  return { title: t, year: String(year || '') };
}

// ---------------- 缓存 ----------------
let DB = {};
try {
  DB = JF.read(FILE, validDB) || {};
} catch (e) { console.log('[scrape] 刮削缓存读取失败：' + e.message); DB = {}; }
let dirty = 0;
function save(force) {
  dirty++;
  if (!force && dirty % 5 !== 0) return;
  try { JF.write(FILE, DB, validDB); } catch (e) { console.log('[scrape] 刮削缓存保存失败：' + e.message); }
}

function keyOf(title, year) { return norm(title) + '|' + String(year || ''); }

// 进程退出前把没写盘的一起落下去（最多攒 4 条，但别丢）
process.on('exit', () => {
  if (!dirty) return;
  try { JF.write(FILE, DB, validDB); } catch (e) { console.log('[scrape] 退出保存失败：' + e.message); }
});

// ---------------- 设置 ----------------
const DEF = { on: true, hour: 4, tmdbKey: '', autoNew: true, minGap: 1200, sources: { douban: true, tmdb: true, bangumi: false, itunes: true, tvmaze: true } };
function validDB(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function validSettings(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
let SET = { ...DEF };
try {
  const o = JF.read(SETFILE, validSettings);
  if (o) SET = { ...DEF, ...o };
} catch (e) { console.log('[scrape] 设置读取失败：' + e.message); }
SET.sources = { ...DEF.sources, ...(SET.sources || {}) };
function settings() { return { ...SET, tmdbKey: SET.tmdbKey ? '已设置' : '' }; }
function saveSettings(patch) {
  const prev = { ...SET, sources: { ...SET.sources } };
  const p = patch || {};
  if (p.on != null) SET.on = !!p.on;
  if (p.autoNew != null) SET.autoNew = !!p.autoNew;
  if (p.hour != null) SET.hour = Math.max(0, Math.min(23, Number(p.hour) || 0));
  if (p.minGap != null) SET.minGap = Math.max(200, Math.min(5000, Number(p.minGap) || 650));
  if (p.tmdbKey != null) SET.tmdbKey = String(p.tmdbKey).trim();
  if (p.sources && typeof p.sources === 'object') SET.sources = { ...SET.sources, ...p.sources };
  try { JF.write(SETFILE, SET, validSettings); } catch (e) {
    SET = prev;
    console.log('[scrape] 设置保存失败：' + e.message);
    throw e;
  }
  return settings();
}

async function getJson(url, opt = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opt.timeout || 7000);
  try {
    const r = await fetch(url, {
      method: opt.method || 'GET',
      headers: {
        'User-Agent': opt.ua || UA,
        Accept: 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
        ...(opt.headers || {}),
      },
      body: opt.body,
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; } finally { clearTimeout(t); }
}

// 片名是否算同一部（含年份容差 1 年）
function sameName(a, b, ya, yb) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  const hit = x === y || (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x)));
  if (!hit) return false;
  const A = Number(ya) || 0, B = Number(yb) || 0;
  if (A && B && Math.abs(A - B) > 1) return false;
  return true;
}
// 年份不合但名字完全一样 → 仍然收（很多片子文件夹不带年份）
function exactName(a, b) { return norm(a) && norm(a) === norm(b); }

// ---------------- 各源 ----------------

// 豆瓣移动端搜索（rexxar）：比网页版 subject_suggest 稳得多，响应也快
const UAM = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
let rexxarDead = 0;   // 豆瓣这个接口没登录会直接 403，撞一次就歇半小时，别每次都白等
async function rexxarSearch(q, type) {
  if (Date.now() < rexxarDead) return [];
  const url = `https://m.douban.com/rexxar/api/v2/search/subjects?q=${encodeURIComponent(q)}&type=${type}&count=10`;
  for (let i = 0; i < 2; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const r = await fetch(url, {
        headers: { 'User-Agent': UAM, Accept: 'application/json', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: 'https://m.douban.com/search/?query=' + encodeURIComponent(q) },
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (r.status === 403 || r.status === 401) { rexxarDead = Date.now() + 30 * 60 * 1000; return []; }
      if (!r.ok) return [];
      const j = await r.json();
      const items = (j && j.subjects && j.subjects.items) || [];
      if (items.length) return items.map((x) => x && x.target).filter(Boolean);
    } catch (e) { /* 超时/网络 */ }
    if (i === 0) await sleep(1000);
  }
  return [];
}

// 豆瓣图片：返回的 cover_url 常带签名（会过期），取 /public/pXXXX.jpg 重新拼标准大图
function bigPoster(u) {
  const s = String(u || '');
  const m = s.match(/\/public\/(p\d+)\.(jpg|webp|png)/);
  if (m) return 'https://img9.doubanio.com/view/photo/l_ratio_poster/public/' + m[1] + '.jpg';
  return s;
}

// 从 card_subtitle 解析：日本 / 动画 运动 / 井上雄彦 / 仲村宗悟 笠间淳
function parseSubtitle(t) {
  const parts = String(t || '').split('/').map((s) => s.trim()).filter(Boolean);
  const body = parts.filter((p) => !/^[\d.]+\s*分$/.test(p));
  const out = { region: '', types: [], directors: [], actors: [] };
  if (!body.length) return out;
  out.region = /中国|美国|日本|韩国|英国|法国|德国|印度|泰国|意大利|西班牙|加拿大|澳大利亚|香港|台湾|俄罗斯|巴西|丹麦|瑞典|挪威|荷兰|比利时|波兰|土耳其|伊朗|墨西哥|阿根廷/.test(body[0]) ? body[0] : '';
  const rest = out.region ? body.slice(1) : body;
  if (rest[0]) out.types = rest[0].split(/\s+/).filter(Boolean).slice(0, 4);
  if (rest[1]) out.directors = rest[1].split(/\s+/).filter(Boolean).slice(0, 3);
  if (rest[2]) out.actors = rest[2].split(/\s+/).filter(Boolean).slice(0, 8);
  return out;
}

// 在搜索结果里挑最像的一条：片名一致优先，年份越接近越好；差太远宁可不要，
// 免得给「龙之家族 2024」配上 1988 年的香港黑帮片海报
function pickBest(list, title, year) {
  const y = Number(String(year || '').slice(0, 4)) || 0;
  const n2 = norm(title);
  if (!n2) return null;
  const cands = [];
  (list || []).forEach((x) => {
    if (!x) return;
    const n1 = norm(x.title);
    if (!n1) return;
    let base = 0;
    if (n1 === n2) base = 100;
    else if (n1.length >= 2 && n2.length >= 2 && (n1.includes(n2) || n2.includes(n1))) base = 55;
    else return;
    const xy = Number(String(x.year || '').slice(0, 4)) || 0;
    cands.push({ x, base, xy, gap: (y && xy) ? Math.abs(xy - y) : null });
  });
  if (!cands.length) return null;
  // 年份最近的排前面；没有年份信息的排最后
  cands.sort((a, b) => (a.gap == null ? 999 : a.gap) - (b.gap == null ? 999 : b.gap));
  const best = cands[0];
  if (best.gap == null || best.gap <= 6) return best.x;
  // 差得比较多（片名对得上、年份对不上）：只有豆瓣里「同名就这一部」时才敢用，
  // 否则宁可没海报，也别把《龙之家族》配成 1988 年的香港黑帮片
  const exact = cands.filter((c) => norm(c.x.title) === n2);
  return exact.length === 1 ? exact[0].x : null;
}

// 豆瓣网页版搜索建议接口：免登录、当前网络下稳定可用，字段也够（评分/年份/封面/导演/主演）
const REGION_RE = /中国|美国|日本|韩国|英国|法国|德国|印度|泰国|意大利|西班牙|加拿大|澳大利亚|香港|台湾|俄罗斯|巴西|丹麦|瑞典|挪威|荷兰|比利时|波兰|土耳其|伊朗|墨西哥|阿根廷/;
async function suggestSearch(q) {
  const j = await getJson('https://www.douban.com/j/search_suggest?q=' + encodeURIComponent(q) + '&cat=1002', {
    timeout: 7000,
    headers: { Referer: 'https://www.douban.com/' },
  });
  const cards = (j && j.cards) || [];
  return cards.filter((c) => /subject\/\d+/.test(String(c.url || ''))).map((c) => {
    // card_subtitle 形如「8.7分 / 2022 / 日本 / 动画 奇幻 / 新海诚 / 原菜乃华 松村北斗」
    const parts = String(c.card_subtitle || '').split('/').map((s) => s.trim());
    const rateM = (parts.find((p) => /^[\d.]+\s*分$/.test(p)) || '').match(/([\d.]+)/);
    const yi = parts.findIndex((p) => /^(19|20)\d{2}$/.test(p));
    const rest = yi >= 0 ? parts.slice(yi + 1) : parts.filter((p) => !/^[\d.]+\s*分$/.test(p));
    const isRegion = REGION_RE.test(rest[0] || '');
    const typesStr = rest[isRegion ? 1 : 0] || '';
    const dirStr = rest[isRegion ? 2 : 1] || '';
    const actStr = rest[isRegion ? 3 : 2] || '';
    return {
      id: (String(c.url).match(/subject\/(\d+)/) || [])[1],
      title: c.title || '',
      year: String(c.year || (yi >= 0 ? parts[yi] : '') || ''),
      img: bigPoster(c.cover_url),
      rate: rateM ? rateM[1] : '',
      abstract: c.abstract || '',
      region: isRegion ? rest[0] : '',
      types: typesStr.split(/\s+/).filter(Boolean).slice(0, 4),
      directors: dirStr.split(/\s+/).filter(Boolean).slice(0, 3),
      actors: actStr.split(/\s+/).filter(Boolean).slice(0, 8),
      card_subtitle: c.card_subtitle || '',
    };
  });
}

// 豆瓣（中文评分/封面/简介）：主用网页版搜索建议，移动端搜索作为备用
async function fromDouban(title, year, opt = {}) {
  let hit = pickBest(await suggestSearch(title).catch(() => []), title, year);
  // 网页版没搜到再试移动端（有些条目只在一边有；被 403 就跳过）
  if (!hit) {
    for (const type of ['movie', 'tv']) {
      const l2 = await rexxarSearch(title, type).catch(() => []);
      if (!l2.length) continue;
      hit = pickBest(l2.map((x) => ({
        ...x,
        rate: x.rating && x.rating.value,
        img: x.cover_url || (x.pic && (x.pic.large || x.pic.normal)),
      })), title, year);
      if (hit) break;
    }
  }
  if (hit) {
    let intro = String(hit.abstract || '');
    // 搜索结果的 abstract 大多是空的，再去详情接口补一段
    if (!intro && hit.id && !opt.skipIntro) {
      const tv = /剧|tv/i.test(String(hit.type_name || hit.target_type || ''));
      const full = await META.fullMeta(hit.id, tv).catch(() => null);
      intro = (full && full.intro) || '';
    }
    const img = hit.img || bigPoster(hit.cover_url || (hit.pic && (hit.pic.large || hit.pic.normal)));
    if (img || hit.rate) {
      return {
        source: 'douban',
        title: hit.title || title,
        year: String(hit.year || year || ''),
        img,
        rate: hit.rate || '',
        intro,
        types: hit.types || [],
        directors: hit.directors || [],
        actors: hit.actors || [],
        region: hit.region || '',
        episodes: '',
        isTv: /剧|tv/i.test(String(hit.type_name || hit.target_type || '')),
      };
    }
  }

  // 最后兜底：老的 lib/meta.js（内部用的是 subject_suggest + abstract）
  try {
    const map = META.lookupMany([{ title, year }]);
    const m = map[keyOf(title, year)] || Object.values(map)[0];
    if (!m) return null;
    if (!sameName(m.title || title, title, m.year, year) && !exactName(m.title, title)) return null;
    let intro = '';
    if (m.id) {
      const full = await META.fullMeta(m.id, !!m.isTv).catch(() => null);
      intro = (full && full.intro) || '';
    }
    return {
      source: 'douban',
      title: m.title || title,
      year: String(m.year || year || ''),
      img: bigPoster(m.img),
      rate: m.rate || '',
      intro: intro || m.comment || '',
      types: m.types || [],
      directors: m.directors || [],
      actors: m.actors || [],
      region: m.region || '',
      episodes: m.episodes || '',
      isTv: !!m.isTv,
    };
  } catch (e) { return null; }
}

// TMDB（需要 Key）：海报最干净，中文简介也全
async function fromTmdb(title, year) {
  if (!SET.tmdbKey) return null;
  const q = encodeURIComponent(title);
  const url = `https://api.themoviedb.org/3/search/multi?api_key=${encodeURIComponent(SET.tmdbKey)}`
    + `&language=zh-CN&include_adult=false&query=${q}${year ? '&year=' + year : ''}`;
  const j = await getJson(url);
  const list = (j && j.results) || [];
  const hit = list.find((x) => (x.media_type === 'movie' || x.media_type === 'tv') && x.poster_path
    && sameName(x.title || x.name, title, (x.release_date || x.first_air_date || '').slice(0, 4), year))
    || list.find((x) => x.poster_path && sameName(x.title || x.name, title, '', ''));
  if (!hit) return null;
  return {
    source: 'tmdb',
    title: hit.title || hit.name || title,
    year: String((hit.release_date || hit.first_air_date || '').slice(0, 4) || year || ''),
    img: 'https://image.tmdb.org/t/p/w500' + hit.poster_path,
    rate: hit.vote_average ? Number(hit.vote_average).toFixed(1) : '',
    intro: hit.overview || '',
    types: [],
    directors: [],
    actors: [],
    region: '',
    episodes: '',
    isTv: hit.media_type === 'tv',
    _tmdbId: hit.id,
  };
}

// Bangumi（动漫）：免 Key，中文名 + 封面 + 评分都准
async function fromBangumi(title, year) {
  const j = await getJson(`https://api.bgm.tv/search/subject/${encodeURIComponent(title)}?type=2&responseGroup=large&max_results=6`,
    { ua: '115-yingshiku/1.0 (media library)' });
  const list = (j && j.results) || [];
  const hit = pickBest(list.map((x) => ({ ...x, title: x.name_cn || x.name, year: (x.air_date || '').slice(0, 4) })), title, year);
  if (!hit) return null;
  const img = (hit.images && (hit.images.large || hit.images.common || hit.images.medium)) || '';
  return {
    source: 'bangumi',
    title: hit.name_cn || hit.name || title,
    year: String((hit.air_date || '').slice(0, 4) || year || ''),
    img,
    rate: hit.rating && hit.rating.score ? Number(hit.rating.score).toFixed(1) : '',
    intro: hit.summary || '',
    types: (hit.tags || []).slice(0, 4).map((t) => t.name),
    directors: [],
    actors: [],
    region: '',
    episodes: '',
    isTv: true,
  };
}

// iTunes（免 Key）：海报兜底，artworkUrl100 换成 1000x1000
async function fromItunes(title, year) {
  for (const country of ['CN', 'US']) {
    const j = await getJson(`https://itunes.apple.com/search?term=${encodeURIComponent(title)}&entity=movie&limit=8&country=${country}&lang=zh_cn`);
    const list = (j && j.results) || [];
    const hit = list.find((x) => sameName(x.trackName, title, (x.releaseDate || '').slice(0, 4), year))
      || list.find((x) => sameName(x.trackName, title, '', ''));
    if (!hit || !hit.artworkUrl100) continue;
    return {
      source: 'itunes',
      title: hit.trackName || title,
      year: String((hit.releaseDate || '').slice(0, 4) || year || ''),
      img: String(hit.artworkUrl100).replace(/\/\d+x\d+bb\.(jpg|png)$/i, '/1000x1000bb.$1'),
      rate: '',
      intro: hit.longDescription || hit.shortDescription || '',
      types: hit.primaryGenreName ? [hit.primaryGenreName] : [],
      directors: hit.artistName && /director/i.test(String(hit.artistName)) ? [] : [],
      actors: [],
      region: country === 'CN' ? '中国大陆' : '',
      episodes: '',
      isTv: false,
    };
  }
  return null;
}

// TVmaze（免 Key）：美剧/英剧
async function fromTvmaze(title, year) {
  const j = await getJson(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`);
  const list = Array.isArray(j) ? j : [];
  const hit = list.map((x) => x.show).find((s) => s && sameName(s.name, title, (s.premiered || '').slice(0, 4), year));
  if (!hit) return null;
  return {
    source: 'tvmaze',
    title: hit.name || title,
    year: String((hit.premiered || '').slice(0, 4) || year || ''),
    img: (hit.image && (hit.image.original || hit.image.medium)) || '',
    rate: hit.rating && hit.rating.average ? String(hit.rating.average) : '',
    intro: String(hit.summary || '').replace(/<[^>]+>/g, '').slice(0, 600),
    types: hit.genres || [],
    directors: [],
    actors: [],
    region: '',
    episodes: '',
    isTv: true,
  };
}

// ---------------- 合并 ----------------
// 图片优先级：TMDB（宽幅高清）> 豆瓣 > Bangumi > iTunes > TVmaze
const IMG_ORDER = ['tmdb', 'douban', 'bangumi', 'itunes', 'tvmaze'];
const RATE_ORDER = ['douban', 'tmdb', 'bangumi', 'tvmaze'];
const INTRO_ORDER = ['douban', 'tmdb', 'itunes', 'bangumi', 'tvmaze'];

function merge(hits) {
  const by = {};
  hits.filter(Boolean).forEach((h) => { if (!by[h.source]) by[h.source] = h; });
  const pick = (order, field) => {
    for (const s of order) if (by[s] && by[s][field]) return by[s][field];
    return '';
  };
  const anyOf = (field) => {
    for (const s of ['douban', 'tmdb', 'bangumi', 'tvmaze', 'itunes']) {
      const v = by[s] && by[s][field];
      if (v && String(v).trim() && String(v) !== 'undefined') return v;
    }
    return '';
  };
  const arr = (field) => {
    for (const s of ['douban', 'tmdb', 'bangumi', 'tvmaze', 'itunes']) {
      if (by[s] && Array.isArray(by[s][field]) && by[s][field].length) return by[s][field];
    }
    return [];
  };
  const imgSrc = IMG_ORDER.find((s) => by[s] && by[s].img) || '';
  const rateSrc = RATE_ORDER.find((s) => by[s] && by[s].rate) || '';
  return {
    title: pick(INTRO_ORDER, 'title'),
    year: pick(INTRO_ORDER, 'year'),
    img: pick(IMG_ORDER, 'img'),
    imgSrc,
    rate: pick(RATE_ORDER, 'rate'),
    rateSrc,
    intro: pick(INTRO_ORDER, 'intro'),
    types: arr('types'),
    directors: arr('directors'),
    actors: arr('actors'),
    region: anyOf('region') || '',
    episodes: anyOf('episodes') || '',
    isTv: !!(by.douban ? by.douban.isTv : (by.tvmaze || by.tmdb || {}).isTv),
    sources: Object.keys(by),
    at: Date.now(),
  };
}

// 单条刮削：先查缓存，再逐源补齐，缺什么补什么
async function resolve(name, opt = {}) {
  const { title, year } = splitName(name);
  // 原盘镜像这类没有有效片名的，不送出去搜：免得把「4K原盘」刮成无关条目。
  if (!title) return { key: keyOf(String(name), year), data: null, cached: false, skipped: true };
  const key = keyOf(title, year);
  const c = DB[key];
  const fresh = c && (c.data ? Date.now() - c.at < TTL : Date.now() - c.at < MISS_TTL);
  // 缓存里只有海报/评分、没有简介时，别当成「已经刮全了」直接返回；单条刮削补一次简介。
  if (!opt.force && fresh && (opt.skipIntro || !c.data || c.data.intro)) return { key, data: c.data || null, cached: true };
  // 有海报也有评分（且简介不缺）就别再打了（除非强制重刮）
  if (!opt.force && c && c.data && c.data.img && c.data.rate && (opt.skipIntro || c.data.intro)) return { key, data: c.data, cached: true };

  const hits = [];
  const S = SET.sources || {};
  // 纯英文片名去豆瓣搜不到中文条目，先问 TVmaze / iTunes；中文片名反过来
  const ascii = (/[a-zA-Z]{3,}/.test(title)) && !/[\u4e00-\u9fa5]/.test(title);
  if (ascii && S.tvmaze !== false) { hits.push(await fromTvmaze(title, year)); await sleep(120); }
  if (ascii && S.itunes !== false && !hits.some((h) => h && h.img)) { hits.push(await fromItunes(title, year)); await sleep(120); }
  if (S.douban !== false && !hits.some((h) => h && h.img && h.rate)) { hits.push(await fromDouban(title, year, opt)); await sleep(250); }
  const enough = hits.some((h) => h && h.img && h.rate);
  if (!enough) {
    if (S.tmdb !== false && SET.tmdbKey) { hits.push(await fromTmdb(title, year)); await sleep(120); }
    if (S.bangumi !== false && !hits.some((h) => h && h.img)) { hits.push(await fromBangumi(title, year)); await sleep(120); }
    if (S.itunes !== false && !ascii && !hits.some((h) => h && h.img)) { hits.push(await fromItunes(title, year)); await sleep(120); }
    if (S.tvmaze !== false && !ascii && !hits.some((h) => h && h.img)) { hits.push(await fromTvmaze(title, year)); }
  }

  const data = merge(hits.filter(Boolean));
  const ok = !!(data.img || data.rate || data.intro);
  DB[key] = ok ? { at: Date.now(), data } : { at: Date.now(), miss: true, tried: (c && c.tried || 0) + 1 };
  save();
  return { key, data: ok ? data : null, cached: false };
}

// .nfo / .txt / .jpg 这类是原盘旁边带的说明、字幕、小图，不是一部片子，不用拿去刮
function isSidecar(name) {
  return /\.(nfo|txt|jpg|jpeg|png|srt|ass|ssa|sup|log|cue|url|dat)$/i.test(String(name || ''));
}

// 最近搜过、确认几个源都没有的（3 天内）：先别再搜，免得每 8 分钟空转一轮
function missedRecently(name) {
  const { title, year } = splitName(name);
  if (!title) return true;
  const c = DB[keyOf(title, year)];
  return !!(c && c.miss && Date.now() - c.at < MISS_TTL);
}

// ---------------- 批量任务 ----------------
const JOB = {
  running: false, stop: false, mode: 'missing', total: 0, done: 0, success: 0, miss: 0, skip: 0,
  started: 0, ended: 0, current: '', log: [], errors: 0,
};
function status() {
  return { ...JOB, ok: true, log: JOB.log.slice(-40), cached: Object.keys(DB).filter((k) => DB[k].data).length };
}

function stop() { if (JOB.running) { JOB.stop = true; JOB.log.push('收到停止请求，正在收尾…'); } return { ok: true }; }

// list: [{ name, names? }]；mode: 'missing' 只补缺的 / 'all' 全部重刮
async function runBatch(list, opt = {}) {
  if (JOB.running) return { ok: false, msg: '刮削任务正在跑，等它结束' };
  const items = (Array.isArray(list) ? list : []).filter((x) => x && x.name);
  Object.assign(JOB, {
    running: true, stop: false, mode: opt.mode || 'missing', total: items.length, done: 0, success: 0, miss: 0, skip: 0,
    started: Date.now(), ended: 0, current: '', log: [], errors: 0,
  });
  JOB.log.push(`开始刮削 ${items.length} 部（${JOB.mode === 'all' ? '全部重刮' : '只补缺的'}）`);

  try {
    for (const it of items) {
      if (JOB.stop) break;
      // 说明文件不是片子；没有有效片名的原盘刮了也是垃圾：都直接跳过
      if (isSidecar(it.name) || !splitName(it.name).title) { JOB.skip++; JOB.done++; continue; }
      const { title, year } = splitName(it.name);
      const key = keyOf(title, year);
      // 「只补缺的」：已经有海报就跳过，省时间也少打扰数据源
      if (JOB.mode !== 'all') {
        const c = DB[key];
        if (c && c.data && c.data.img) { JOB.skip++; JOB.done++; continue; }
        // 最近刚确认搜不到的，等 3 天过期再搜；以前每轮都把它们算成「没找到」，
        // 触发「连续没找到歇 15 秒」，一轮白等四五十秒，日志里还全是 ✗
        if (c && c.miss && Date.now() - c.at < MISS_TTL) { JOB.skip++; JOB.done++; continue; }
      }
      JOB.current = it.name;
      try {
        const r = await resolve(it.name, { force: JOB.mode === 'all', skipIntro: true });
        if (r.data) {
          JOB.success++;
          if (JOB.success <= 6 || JOB.done % 25 === 0) JOB.log.push(`✓ ${it.name}${r.data.rate ? ' · ★' + r.data.rate : ''}${r.data.imgSrc ? ' · ' + r.data.imgSrc : ''}`);
        } else {
          JOB.miss++;
          if (JOB.miss <= 6) JOB.log.push(`✗ ${it.name}（几个源都没找到）`);
        }
      } catch (e) {
        JOB.errors++;
        if (JOB.errors <= 5) JOB.log.push(`! ${it.name}：${e.message}`);
      }
      JOB.done++;
      save();
      // 每 50 部歇半分钟，别把豆瓣惹毛了（惹毛了后面全是「没找到」）
      if (JOB.done % 50 === 0) {
        JOB.log.push('跑完 ' + JOB.done + ' 部，歇 30 秒再继续');
        await sleep(30000);
      } else if (JOB.miss >= 4 && JOB.miss % 4 === 0) {
        JOB.log.push('连续没找到，歇 15 秒（数据源可能在限流）');
        await sleep(15000);
      } else {
        await sleep(Number(SET.minGap) || 1200);
      }
    }
  } finally {
    JOB.running = false;
    JOB.ended = Date.now();
    JOB.current = '';
    JOB.log.push(`结束：成功 ${JOB.success}，没找到 ${JOB.miss}，跳过 ${JOB.skip}`);
    save(true);
  }
  return { ok: true, ...status() };
}

// 给影视库条目附上海报/评分（服务端一次算完，前端不用自己查）
function decorate(items) {
  return (items || []).map((x) => {
    const { title, year } = splitName(x.name);
    const c = DB[keyOf(title, year)];
    const d = c && c.data;
    if (!d) return x;
    return {
      ...x,
      poster: d.img || '',
      rate: d.rate || '',
      year: d.year || year || '',
      genre: (d.types || []).slice(0, 3),
      intro: (d.intro || '').slice(0, 200),
    };
  });
}

function get(name) {
  const { title, year } = splitName(name);
  const c = DB[keyOf(title, year)];
  return (c && c.data) || null;
}

// 删片时同步清掉刮削缓存
function forget(names) {
  let n = 0;
  (Array.isArray(names) ? names : [names]).forEach((name) => {
    const { title, year } = splitName(name);
    const base = norm(title);
    Object.keys(DB).forEach((k) => {
      if (k.split('|')[0] === base) { delete DB[k]; n++; }
    });
    META.forget(name);
  });
  if (n) save(true);
  return n;
}

module.exports = {
  resolve, runBatch, status, stop, settings, saveSettings, decorate, get, forget, splitName, keyOf, norm, isSidecar, missedRecently,
  size: () => Object.keys(DB).filter((k) => DB[k].data).length,
};
