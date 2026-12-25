'use strict';
/*
 * AI 找片：把一句人话拆成「片名 / 演员作品 / 角色描述 / 类型氛围」四类意图，
 * 先翻自家片库，再按需查豆瓣作品、360 公开网页和资源站，整个过程通过步骤回调
 * 实时推给前端（/api/v3/ai-find/stream），不再让用户猜「要不要点连同网上」。
 *
 * 这里只做检索与推荐，不自动下载、不把片名和观看记录发给大模型。
 */
const WEB = require('./websearch');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TTL = 30 * 60 * 1000;
const MB = 1024 * 1024;

const TYPE_WORDS = [
  ['科幻', ['科幻', '太空', '外星', '未来', '赛博']],
  ['喜剧', ['喜剧', '搞笑', '好笑', '幽默']],
  ['恐怖', ['恐怖', '吓人', '惊悚', '鬼片', '灵异']],
  ['动作', ['动作', '打斗', '枪战', '武侠', '功夫']],
  ['悬疑', ['悬疑', '推理', '烧脑', '反转']],
  ['爱情', ['爱情', '恋爱', '浪漫', '甜']],
  ['犯罪', ['犯罪', '警匪', '黑帮', '缉毒']],
  ['动画', ['动画', '动漫', '卡通', '番剧']],
  ['纪录片', ['纪录片', '纪实']],
  ['家庭', ['家庭', '亲子', '儿童', '小孩']],
  ['冒险', ['冒险', '探险']],
  ['奇幻', ['奇幻', '魔法', '神话']],
  ['战争', ['战争', '二战', '抗战']],
  ['剧情', ['剧情', '文艺']],
];
const REGION_WORDS = [
  ['国产', ['国产', '中国', '内地', '大陆']],
  ['香港', ['香港', '港片', '港剧']],
  ['台湾', ['台湾', '台剧']],
  ['日本', ['日本', '日剧', '日漫', '日影']],
  ['韩国', ['韩国', '韩剧', '韩影']],
  ['美国', ['美国', '美剧', '好莱坞']],
  ['英国', ['英国', '英剧']],
  ['法国', ['法国', '法剧']],
  ['泰国', ['泰国', '泰剧']],
  ['印度', ['印度', '宝莱坞']],
];
const MOODS = [
  ['轻松', ['轻松', '下饭', '解压', '不用动脑', '合家欢']],
  ['烧脑', ['烧脑', '费脑', '反转多']],
  ['刺激', ['刺激', '爽', '紧张', '高能']],
  ['治愈', ['治愈', '温暖', '暖心']],
  ['感动', ['感动', '好哭', '催泪']],
  ['适合孩子', ['适合孩子', '小孩看', '儿童', '亲子']],
  ['全家', ['全家', '一家人', '家庭一起']],
];
const FORM_LABEL = { movie: '电影', tv: '电视剧', anime: '动画' };
const BAD_WORK_RE = /达人秀|脱口秀|晚会|演唱会|直播|访谈|真人秀|纪录片|颁奖|盛典|春晚/;

// 人物「按类型分类 / 片名资料」都需要问豆瓣 suggest；缓存 30 分钟，避免连续查询打爆接口。
const subjectCache = new Map();
const personCache = new Map();

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function withTimeout(p, ms, fallback) {
  return Promise.race([
    Promise.resolve(p).catch(() => fallback),
    sleep(ms).then(() => fallback),
  ]);
}
function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】《》<>“”"'‘’「」『』!！?？]/g, '');
}
function cleanTitle(s) {
  let x = String(s || '').replace(/\.(mkv|mp4|ts|iso|avi|mov|rmvb|m2ts)$/i, '');
  x = x.replace(/[\(\[【（]\s*(?:19|20)\d{2}\s*[\)\]】）]/g, ' ');
  x = x.replace(/\b(?:4K|2160p|1080p|720p|480p|REMUX|BluRay|WEB-DL|HDR|DV|HEVC|x265|x264|AAC|DTS|HD|BD|iso)\b/gi, ' ');
  x = x.replace(/\bS\d{1,2}(?:E\d{1,3})?\b/gi, ' ');
  x = x.replace(/全\s*\d+\s*集|第[一二三四五六七八九十\d]+季|Season\s*\d+/gi, ' ');
  x = x.replace(/[._\-]/g, ' ');
  return x.replace(/\s+/g, ' ').trim();
}
function titleKey(s) { return norm(cleanTitle(s)); }
function yearOfName(name) {
  const m = String(name || '').match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : 0;
}
function fmtSize(b) {
  const n = Number(b) || 0;
  if (n >= 1024 * MB) return (n / (1024 * MB)).toFixed(1) + ' GB';
  return Math.max(0, Math.round(n / MB)) + ' MB';
}
function uniq(a) { return [...new Set(a.filter(Boolean))]; }

function getJson(url, referer, timeoutMs) {
  return fetch(url, {
    headers: { 'User-Agent': UA, Referer: referer || 'https://movie.douban.com/', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs || 4500),
  }).then((r) => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  });
}

// 豆瓣公开条目的详情：/movie/{id} 对电影和剧集都生效，type/is_tv/episodes_count 能可靠区分。
// 之前只看 subject_suggest 的 type，会把剧集错认成电影；而且它被限流时会整段返回空数组。
async function subjectDetail(id) {
  const key = 'detail:' + String(id || '');
  if (!id) return null;
  const hit = subjectCache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  try {
    const j = await getJson('https://m.douban.com/rexxar/api/v2/movie/' + encodeURIComponent(String(id)), 'https://m.douban.com/', 4000);
    const type = String((j && (j.type || j.subtype)) || '').toLowerCase();
    const isTv = !!(j && (j.is_tv === true || type === 'tv'));
    const value = {
      id: String((j && j.id) || id),
      title: String((j && j.title) || ''),
      year: String((j && j.year) || ''),
      type: type || (isTv ? 'tv' : 'movie'),
      isTv,
      episode: Number(j && j.episodes_count) || 0,
      rating: Number(j && j.rating && j.rating.value) || 0,
      cover: String((j && ((j.pic && j.pic.normal) || j.cover_url)) || ''),
      genres: Array.isArray(j && j.genres) ? j.genres.slice(0, 4) : [],
      actors: Array.isArray(j && j.actors) ? j.actors.map((a) => String((a && a.name) || '')).filter(Boolean).slice(0, 8) : [],
      aka: Array.isArray(j && j.aka) ? j.aka.map(String).slice(0, 4) : [],
      intro: String((j && j.intro) || '').slice(0, 160),
      cardSub: String((j && j.card_subtitle) || ''),
    };
    subjectCache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    // rexxar 被风控（subject_ip_rate_limit / need_login）时改用公开的摘要接口
    try {
      const ab = await getJson('https://movie.douban.com/j/subject_abstract?subject_id=' + encodeURIComponent(String(id)), 'https://movie.douban.com/', 3500);
      const s = ab && ab.subject;
      if (!s || !s.id) return null;
      const isTv = !!(s.is_tv === true || String(s.subtype || '').toUpperCase() === 'TV');
      const value = {
        id: String(s.id),
        title: String(s.title || '').replace(/[\u200e\u200f]\s*\([^)]*\)\s*$/, '').trim(),
        year: String(s.release_year || ''),
        type: isTv ? 'tv' : 'movie',
        isTv,
        episode: Number(s.episodes_count) || 0,
        rating: Number(s.rate) || 0,
        cover: '',
        genres: Array.isArray(s.types) ? s.types.slice(0, 4) : [],
        actors: Array.isArray(s.actors) ? s.actors.map(String).slice(0, 8) : [],
        aka: [],
        intro: '',
        cardSub: '',
        region: String(s.region || ''),
      };
      subjectCache.set(key, { at: Date.now(), value });
      return value;
    } catch (e2) {
      return null;
    }
  }
}

// 片名 → 豆瓣条目（带 id / 类型 / 年份 / 封面）。用搜索接口，不依赖已限流的 subject_suggest。
async function lookupTitle(title) {
  const t = String(title || '').trim();
  if (!t) return null;
  const key = 'lookup:' + norm(t);
  const hit = subjectCache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  try {
    const j = await getJson('https://m.douban.com/rexxar/api/v2/search/subjects?q=' + encodeURIComponent(t), 'https://m.douban.com/', 4500);
    const items = (((j || {}).subjects || {}).items || []).filter((x) => x && x.target);
    const exact = items.find((x) => norm(x.target.title) === norm(t));
    if (exact) {
      const tg = exact.target;
      const type = String(exact.target_type || (String(tg.uri || '').includes('/tv/') ? 'tv' : 'movie')).toLowerCase();
      const value = {
        id: String(tg.id || exact.target_id || ''),
        title: String(tg.title || t),
        year: String(tg.year || ''),
        type,
        isTv: type === 'tv',
        rating: Number(tg.rating && tg.rating.value) || 0,
        cover: String(tg.cover_url || ''),
        cardSub: String(tg.card_subtitle || ''),
      };
      subjectCache.set(key, { at: Date.now(), value });
      return value;
    }
  } catch (e) { /* 换备用接口 */ }
  // 备用 1：豆瓣「按标签搜作品」接口；search/subjects 被风控（need_login）时它仍然可用
  try {
    for (const tp of ['movie', 'tv']) {
      const j = await getJson('https://movie.douban.com/j/search_subjects?type=' + tp + '&tag=' + encodeURIComponent(t) + '&sort=recommend&page_limit=10&page_start=0', 'https://movie.douban.com/', 3500);
      const list = ((j && j.subjects) || []).filter((x) => x && norm(x.title) === norm(t));
      const pick = list[0];
      if (pick) {
        // search_subjects 的 type 只是入口类型（要查详情才知道是不是剧集），先按入口类型存
        const value = {
          id: String(pick.id || ''),
          title: String(pick.title || t),
          year: '',
          type: tp,
          isTv: tp === 'tv',
          rating: Number(pick.rate) || 0,
          cover: String(pick.cover || ''),
          cardSub: '',
          fromTag: true,
        };
        subjectCache.set(key, { at: Date.now(), value });
        return value;
      }
    }
  } catch (e) { /* 继续换备用 */ }
  // 备用 2：旧的 suggest 接口；它偶尔会限流返回 []，有结果就照用
  try {
    const arr = await getJson('https://movie.douban.com/j/subject_suggest?q=' + encodeURIComponent(t), 'https://movie.douban.com/', 3500);
    const list = (Array.isArray(arr) ? arr : []).filter((x) => x && (x.type === 'movie' || x.type === 'tv') && x.title && norm(x.title) === norm(t));
    const pick = list[0];
    if (pick) {
      const isTv = !!String(pick.episode || '').trim();
      const value = {
        id: String(pick.id || ''),
        title: String(pick.title || t),
        year: String(pick.year || ''),
        type: isTv ? 'tv' : 'movie',
        isTv,
        episode: Number(pick.episode) || 0,
        rating: 0,
        cover: String(pick.img || ''),
        cardSub: '',
      };
      subjectCache.set(key, { at: Date.now(), value });
      return value;
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

async function subjectInfo(title) {
  const t = String(title || '').trim();
  const found = await lookupTitle(t);
  if (!found) return null;
  const d = found.id ? await subjectDetail(found.id) : null;
  return {
    ...found,
    type: (d && d.type) || found.type,
    isTv: d ? d.isTv : found.isTv,
    year: found.year || (d && d.year) || '',
    rating: found.rating || (d && d.rating) || 0,
    episode: (d && d.episode) || found.episode || 0,
    genres: (d && d.genres) || [],
    cover: found.cover || (d && d.cover) || '',
  };
}

// 给人物作品补「电影 / 电视剧」类型；已有详情 type 的不再请求，有豆瓣 id 的直接查详情。
async function workTypeInfo(w) {
  const dt = String(w.doubanType || '').toLowerCase();
  if (dt === 'tv' || dt === 'movie') return { isTv: dt === 'tv', year: w.year || '', detail: null };
  if (w.id) {
    const d = await subjectDetail(w.id);
    if (d) return { isTv: d.isTv, year: w.year || d.year || '', detail: d };
  }
  const l = await lookupTitle(w.title);
  if (l) {
    const d = l.id ? await subjectDetail(l.id) : null;
    return { isTv: l.isTv, year: w.year || l.year || '', detail: d || l };
  }
  return null;
}

async function mapLimit(list, limit, fn) {
  const arr = Array.isArray(list) ? list : [];
  const out = new Array(arr.length);
  let i = 0;
  async function worker() {
    while (i < arr.length) {
      const idx = i++;
      try { out[idx] = await fn(arr[idx], idx); } catch (e) { out[idx] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit || 4, arr.length)) }, worker));
  return out;
}

function parseQuery(rawInput) {
  const raw = String(rawInput || '').trim().slice(0, 120);
  const kinds = { raw, types: [], regions: [], moods: [], yearMin: 0, yearMax: 0, ratingMin: 0 };

  // 1) 角色描述型：「《铠甲勇士》里面有个“新男”的那部叫什么」
  const bookM = raw.match(/《([^》]{1,24})》/);
  const quotes = [...raw.matchAll(/[“"「『‘']([^”"」』’']{1,12})[”"」』’']/g)].map((m) => m[1].trim()).filter(Boolean);
  if (bookM && /里面|其中|有个|那部|叫什么|叫啥|名字|是谁|哪部/.test(raw)) {
    let clue = quotes[0] || '';
    if (!clue) {
      const mm = raw.match(/(?:有个叫?|里面有个|其中有个|一个叫|其中叫)([\u4e00-\u9fa5A-Za-z0-9]{1,8}?)(?:的|那一|那部|，|,|$|你)/);
      if (mm) clue = mm[1].trim();
    }
    if (clue) {
      return {
        ...kinds, kind: 'character', seriesTitle: bookM[1].trim(), clue,
        askName: /叫什么|叫啥|名字|是哪|哪部|是谁|是什么/.test(raw),
        title: bookM[1].trim(), personHint: '', form: '',
      };
    }
  }

  const s = raw.toLowerCase();
  for (const [name, words] of TYPE_WORDS) if (words.some((w) => s.includes(w))) kinds.types.push(name);
  for (const [name, words] of REGION_WORDS) if (words.some((w) => s.includes(w))) kinds.regions.push(name);
  for (const [name, words] of MOODS) if (words.some((w) => s.includes(w))) kinds.moods.push(name);

  const ys = [...raw.matchAll(/(19|20)\d{2}/g)].map((m) => Number(m[0])).filter((y) => y >= 1900 && y <= 2035);
  if (ys.length) {
    const y = Math.min(...ys);
    kinds.yearMin = y; kinds.yearMax = y;
    if (/以后|之后|年后|起|以来/.test(raw)) kinds.yearMax = 0;
  } else if (/90\s*年代|九十年代/.test(raw)) { kinds.yearMin = 1990; kinds.yearMax = 1999; }
  else if (/80\s*年代|八十年代/.test(raw)) { kinds.yearMin = 1980; kinds.yearMax = 1989; }
  else if (/老片|经典老片/.test(raw)) kinds.yearMax = 2005;
  else if (/新片|最近|今年|这两年|近期/.test(raw)) kinds.yearMin = 2024;
  const rm = raw.match(/(\d(?:\.\d)?)\s*分(?:以上|以上?的)?/);
  if (rm) kinds.ratingMin = Math.min(10, Math.max(0, Number(rm[1]) || 0));
  else if (/高分|口碑好|评分高|好评/.test(raw)) kinds.ratingMin = 8;

  // 2) 形式：电影 / 电视剧 / 动画
  let form = '';
  if (/电视剧|连续剧|剧集|电视版|美剧|日剧|韩剧|港剧|台剧|国产剧|泰剧/.test(raw)) form = 'tv';
  else if (/动画片|动漫|番剧|卡通/.test(raw) && !/电影/.test(raw)) form = 'anime';
  if (/电影|影片|院线片|大银幕/.test(raw) && form !== 'tv') form = 'movie';

  // 去掉开头“我想看 / 帮我找一下”等，再拆「XX的YY」
  let body = raw.replace(/^\s*(?:我|俺|本人)?\s*(?:想|要|希望|想找)?\s*(?:看|找|搜|要)\s*(?:一下|点|部|个)?\s*/, '');
  body = body.replace(/^\s*(?:帮我|给我|帮忙|请)?\s*(?:找|搜|推荐|来)\s*(?:一下|点|部|个)?\s*/, '');
  if (!body) body = raw;
  let personHint = '';
  let rest = body;
  const dm = body.match(/^([\u4e00-\u9fa5A-Za-z·]{2,12})的(.+)$/);
  if (dm && !/^(适合|全家|一家|小孩|儿童|高分|好看|最新|今年|最近|国产|港|日|韩|美|动画|科幻|悬疑|恐怖|喜剧|动作|爱情|犯罪|剧情|战争|纪录)/.test(dm[1])) {
    personHint = dm[1].trim();
    rest = dm[2];
  }
  let title = rest.replace(/[《》<>「」『』“”"‘’']/g, ' ');
  // 去掉类型/地区/情绪词（只去完整词，不删单字，避免把「看不见的客人」削成「不见的客人」）
  for (const [, words] of TYPE_WORDS) for (const w of words) title = title.split(w).join(' ');
  for (const [, words] of REGION_WORDS) for (const w of words) title = title.split(w).join(' ');
  for (const [, words] of MOODS) for (const w of words) title = title.split(w).join(' ');
  const FORM_WORDS = ['电视剧', '连续剧', '动画片', '电影', '影片', '动漫', '番剧', '卡通', '作品', '片子', '剧集', '剧'];
  for (const w of FORM_WORDS) title = title.split(w).join(' ');
  const FILLERS = [
    '我想看', '想看', '我要看', '想找', '帮我找', '帮我', '给我', '推荐', '有没有', '有什么',
    '那种', '类似', '好看', '高分', '以上', '左右', '最好看', '最好', '片名', '一下', '什么',
    '那部', '里面', '其中', '有个', '来点', '一部', '几部', '适合', '叫',
  ];
  for (const w of FILLERS) title = title.split(w).join(' ');
  title = title.replace(/(?:19|20)\d{2}\s*年?\s*(?:以后|之后|后|起|以来|前|之前)?/g, ' ')
    .replace(/\d+(?:\.\d+)?\s*分(?:以上|以下的?|左右|的)?/g, ' ')
    .replace(/[，。！？、,.!?：:；;]/g, ' ').replace(/\s+/g, ' ').trim();
  // 剩下的纯语气尾巴（比如「适合全家看的科幻片」清理后只剩「看的」）
  const bits = title.split(' ').filter((x) => x && !/^(?:的|看的|看的?片|片|看|一下|它)$/.test(x) && x.length >= 2);
  title = bits.join(' ').trim();
  if (personHint) title = personHint;
  if (!kinds.types.length && !kinds.regions.length && !kinds.moods.length && !title && !form) {
    // 全被过滤掉时回退原句主干，交给本地模糊包含
    title = cleanTitle(raw);
  }
  return {
    ...kinds,
    kind: personHint ? 'person' : 'search',
    personHint,
    form,
    title,
    seriesTitle: '',
    clue: '',
    askName: false,
  };
}

function metaOf(SCRAPE, name) {
  try { return (SCRAPE && SCRAPE.get && SCRAPE.get(name)) || {}; } catch (e) { return {}; }
}
function reasonOf(it, meta, intent, profile) {
  const parts = [];
  if (intent.types.length && meta.types && meta.types.some((t) => intent.types.includes(t))) parts.push(intent.types.filter((t) => meta.types.includes(t)).join('、'));
  if (intent.regions.length && meta.region && intent.regions.includes(meta.region)) parts.push(meta.region);
  if (intent.moods.length) parts.push(intent.moods.join('、'));
  if (meta.rate) parts.push('豆瓣 ' + meta.rate);
  if (profile && profile.dirWeights && profile.dirWeights[it.dir]) parts.push('你常看' + it.dir);
  if (!parts.length) parts.push(meta.types && meta.types.length ? meta.types.slice(0, 2).join('、') : (it.dir || '影视库'));
  return parts.join(' · ');
}

function decorateItem(it, meta, extra) {
  const year = Number(meta.year) || yearOfName(it.name) || '';
  return {
    ...it,
    year,
    rate: meta.rate || '',
    types: Array.isArray(meta.types) ? meta.types.slice(0, 4) : [],
    region: meta.region || '',
    intro: String(meta.intro || '').slice(0, 120),
    ...(extra || {}),
  };
}

function webRowsFrom(result, targetTitle, limit) {
  const raw = (result && result.items) || [];
  const rows = [];
  const seen = new Set();
  const bad = /预告|花絮|解说|影评|彩蛋|片段/;
  const good = raw.filter((x) => x && (x.magnet || x.title) && !bad.test(String(x.title || '')));
  const use = good.length ? good : raw;
  for (const x of use) {
    const key = String(x.magnet || x.title || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push({
      title: x.title || x.name || targetTitle || '网上资源',
      size: Number(x.size) || 0,
      sizeText: x.sizeText || fmtSize(x.size),
      quality: x.quality || '',
      magnet: x.magnet || '',
      source: x.source || '网络',
      // 资源站常把磁力藏在列表外，只给一个 siteId；前端点「取磁力」时再按 siteId 现取
      siteId: x.siteId || '',
      hash: x.hash || '',
      pendingMagnet: !x.magnet && !!x.siteId,
    });
    if (rows.length >= (limit || 6)) break;
  }
  return rows;
}

// 把人物作品按「电影 / 电视剧」分类：优先用详情里的 type，没有的按豆瓣 id 查条目详情。
async function classifyPersonWorks(person, form, localItems, limitNeed) {
  const works = person.works || [];
  const localKeys = new Set(localItems.map((it) => titleKey(it.name)));
  const pre = works.map((w, i) => ({
    title: String(w.title || '').trim(),
    year: String(w.year || ''),
    rating: Number(w.rating) || 0,
    doubanType: String(w.type || '').toLowerCase(),
    id: String(w.id || ''),
    order: Number.isFinite(Number(w.order)) ? Number(w.order) : i,
    key: titleKey(w.title),
  })).filter((w) => w.title);
  const cache = new Map(pre.map((w) => [w.key, w]));
  for (const w of cache.values()) w.fromDetail = w.doubanType === 'movie' || w.doubanType === 'tv';

  // 片库里已经有的作品优先确认类型，避免它排在 50 名后被截断漏掉
  const mustCheck = pre.filter((w) => localKeys.has(w.key) && !w.fromDetail);
  const mustInfos = await mapLimit(mustCheck, 6, (w) => workTypeInfo(w));
  mustCheck.forEach((w, i) => {
    const inf = mustInfos[i];
    if (inf) {
      w.year = w.year || inf.year || '';
      w.isTv = inf.isTv;
      w.fromDetail = true;
      if (inf.detail) {
        if (Number(inf.detail.rating) > 0) w.rating = Number(inf.detail.rating);
        if (inf.detail.year) w.year = w.year || inf.detail.year;
        w.cover = inf.detail.cover || '';
      }
    }
  });

  const candidates = [];
  const pending = pre.filter((w) => !mustCheck.includes(w));
  let checked = 0;
  while (pending.length && candidates.length < (limitNeed || 10)) {
    const batch = pending.splice(0, 8);
    const infos = await mapLimit(batch, 6, async (w) => {
      if (w.fromDetail) return { isTv: w.doubanType === 'tv', year: w.year, detail: null };
      return workTypeInfo(w);
    });
    batch.forEach((w, i) => {
      const inf = infos[i];
      if (!w.isTv && inf) {
        w.isTv = !!inf.isTv;
        w.year = w.year || inf.year || '';
        w.fromDetail = true;
        if (inf.detail) {
          if (Number(inf.detail.rating) > 0) w.rating = Number(inf.detail.rating);
          if (inf.detail.year) w.year = w.year || inf.detail.year;
          w.cover = inf.detail.cover || '';
        }
      }
      w.resolvedType = w.doubanType ? w.doubanType : (inf ? (w.isTv ? 'tv' : 'movie') : '');
      if (inf && inf.detail && Array.isArray(inf.detail.genres)) w.genres = inf.detail.genres;
      if (form === 'movie') { if (w.resolvedType !== 'movie') return; }
      else if (form === 'tv') { if (w.resolvedType !== 'tv') return; }
      else if (form === 'anime') { if (!w.isTv && w.resolvedType !== 'movie') return; }
      if (BAD_WORK_RE.test(w.title)) return;
      if (Array.isArray(w.genres) && w.genres.some((g) => /真人秀|脱口秀|综艺/.test(String(g)))) return;
      candidates.push(w);
    });
    checked += batch.length;
    if (checked > 40) break;
  }

  // mustCheck 里属于目标形式的也要进入候选（例如仙剑三）
  for (const w of mustCheck) {
    if (w.isTv === undefined && !w.doubanType) continue;
    const rt = w.doubanType || (w.isTv ? 'tv' : 'movie');
    if (form === 'movie' && rt !== 'movie') continue;
    if (form === 'tv' && rt !== 'tv') continue;
    if (BAD_WORK_RE.test(w.title)) continue;
    w.resolvedType = rt;
    if (!candidates.some((x) => x.key === w.key)) candidates.push(w);
  }
  // 去重 + 按「口碑 + 热度」排序，避免最新低分片排在前面
  const seen = new Set();
  const list = candidates.filter((w) => {
    if (!w.key || seen.has(w.key)) return false;
    seen.add(w.key);
    return true;
  });
  const rankOf = new Map(pre.map((w, i) => [w.key, i]));
  list.forEach((w) => {
    const rank = rankOf.has(w.key) ? rankOf.get(w.key) : 40;
    w.hot = Math.max(0, 30 - rank) * 0.03;
    w.sortScore = (w.rating || 0) + w.hot;
  });
  list.sort((a, b) => b.sortScore - a.sortScore || b.rating - a.rating || rankOf.get(a.key) - rankOf.get(b.key));
  return list;
}

function matchLocalByWorks(list, items, person, metaOfFn, form) {
  const byKey = new Map();
  for (const it of items) {
    const k = titleKey(it.name);
    if (!k) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(it);
  }
  const out = [];
  const seenItems = new Set();
  for (const w of list) {
    const hits = byKey.get(w.key) || [];
    for (const it of hits) {
      if (seenItems.has(String(it.id || it.name))) continue;
      seenItems.add(String(it.id || it.name));
      const meta = metaOfFn(it.name);
      // 同名不同片（比如《传说》电影/剧版）用年份护栏；不知道年份时不拦
      const itYear = Number(meta.year) || yearOfName(it.name) || 0;
      if (w.year && itYear && Math.abs(Number(w.year) - itYear) > 1) continue;
      out.push(decorateItem(it, meta, {
        score: 90,
        watched: false,
        reason: uniq([
          `${person.name}作品`,
          w.rating ? `豆瓣 ${w.rating}` : '',
          FORM_LABEL[form] || '',
        ]).join(' · '),
      }));
    }
  }
  return out;
}

function createEngine(ctx) {
  const { SCRAPE, REL, findWithFix, WATCH } = ctx || {};

  async function resolvePerson(name) {
    const key = norm(name);
    if (!key) return null;
    const hit = personCache.get(key);
    if (hit && Date.now() - hit.at < TTL) return hit.value;
    let celeb = null;
    try { celeb = await withTimeout(REL.celebrityOf(name), 3000, null); } catch (e) { celeb = null; }
    let detail = [];
    let tag = [];
    if (celeb) {
      [detail, tag] = await Promise.all([
        withTimeout(REL.worksOf(celeb), 5000, []),
        withTimeout(REL.tagWorks(celeb.name || name), 5000, []),
      ]);
    } else {
      // 豆瓣 suggest 限流时 celebrityOf 会返回空；用「标签作品」接口兜底，
      // 但只对短人名生效，并排除「搜索词本身就是一部片名」的情况。
      if (String(name).length > 6) return null;
      tag = await withTimeout(REL.tagWorks(name), 5000, []);
      if (!tag || tag.length < 4) return null;
      if (tag.slice(0, 5).some((w) => titleKey(w.title) === titleKey(name))) return null;
    }
    const map = new Map();
    (tag || []).forEach((w, i) => {
      const k = titleKey(w.title);
      if (!k) return;
      map.set(k, {
        title: String(w.title || '').trim(), year: String(w.year || ''),
        rating: Number(w.rating) || 0, type: String(w.type || '').toLowerCase(), id: String(w.id || ''), order: i,
      });
    });
    (detail || []).forEach((w, i) => {
      const k = titleKey(w.title);
      if (!k) return;
      const old = map.get(k);
      if (old) {
        old.year = old.year || String(w.year || '');
        old.type = old.type || String(w.type || '').toLowerCase();
        if (Number(w.rating) > 0) old.rating = Number(w.rating);
        if (!Number.isFinite(old.order)) old.order = i;
      } else {
        map.set(k, {
          title: String(w.title || '').trim(), year: String(w.year || ''),
          rating: Number(w.rating) || 0, type: String(w.type || '').toLowerCase(), id: String(w.id || ''), order: 100 + i,
        });
      }
    });
    const value = map.size ? { id: (celeb && celeb.id) || '', name: String((celeb && celeb.name) || name), works: [...map.values()] } : null;
    personCache.set(key, { at: Date.now(), value });
    return value;
  }

  function scoreLocal(q, intent, items, profile, watched, opts) {
    const qn = norm(opts && opts.qn !== undefined ? opts.qn : intent.title);
    const needStrong = !!(qn || intent.types.length || intent.regions.length || intent.moods.length);
    const scored = [];
    for (const it of items) {
      if (!it || !it.name) continue;
      const meta = metaOfFn(it.name);
      const types = Array.isArray(meta.types) ? meta.types : [];
      const year = Number(meta.year) || yearOfName(it.name);
      const rateNum = Number(meta.rate) || 0;
      if (intent.ratingMin && rateNum < intent.ratingMin) continue;
      if (year && ((intent.yearMin && year < intent.yearMin) || (intent.yearMax && year > intent.yearMax))) continue;
      let score = 0;
      let strong = false;
      if (qn && norm(it.name).includes(qn)) { score += 60; strong = true; }
      if (qn && norm(it.name) === qn) score += 25;
      if (intent.types.length) {
        const hit = types.filter((t) => intent.types.includes(t));
        if (hit.length) { score += 14 * hit.length; strong = true; }
        else if (types.length) score -= 4;
      }
      if (intent.regions.length && meta.region) {
        if (intent.regions.includes(meta.region)) { score += 10; strong = true; }
        else score -= 3;
      }
      if (intent.yearMin || intent.yearMax) { if (year) score += 3; }
      if (intent.ratingMin && rateNum >= intent.ratingMin) score += 12;
      if (intent.moods.length) {
        const moodHits = {
          '轻松': ['喜剧', '动画', '家庭'], '烧脑': ['悬疑', '科幻', '犯罪'],
          '刺激': ['动作', '犯罪', '冒险'], '治愈': ['动画', '家庭', '剧情'],
          '感动': ['爱情', '剧情'], '适合孩子': ['动画', '家庭', '儿童'],
          '全家': ['动画', '家庭', '喜剧'],
        };
        for (const m of intent.moods) {
          if ((moodHits[m] || []).some((t) => types.includes(t) || it.dir === t)) { score += 7; strong = true; }
        }
      }
      if (profile) {
        const key = WATCH && WATCH.keyOf ? WATCH.keyOf(it.name) : norm(it.name);
        if (watched.has(key)) score -= 12;
        if (profile.dirWeights && profile.dirWeights[it.dir]) score += Math.min(8, profile.dirWeights[it.dir]);
      }
      if (rateNum >= 8) score += 2;
      if (!score && !qn && !intent.types.length && !intent.regions.length && !intent.moods.length) score += 1;
      if (score > 0 && (!needStrong || strong)) {
        scored.push(decorateItem(it, meta, { score, reason: reasonOf(it, { ...meta, types }, intent, profile) }));
      }
    }
    scored.sort((a, b) => b.score - a.score || (Number(b.rate) || 0) - (Number(a.rate) || 0));
    return scored;
  }
  function metaOfFn(name) { return metaOf(SCRAPE, name); }

  async function runCharacterClue({ intent, items, autoWeb, mark }) {
    const seriesTitle = intent.seriesTitle;
    const clue = intent.clue;
    const seriesKey = titleKey(seriesTitle);
    const cand = items.filter((it) => {
      const k = titleKey(it.name);
      const m = metaOfFn(it.name);
      return k === seriesKey || k.startsWith(seriesKey) || norm(m.title || '').includes(norm(seriesTitle));
    });
    mark('library', '翻自家片库', 'done', cand.length ? `找到 ${cand.length} 部「${seriesTitle}」相关条目` : `库里没有「${seriesTitle}」相关条目`);

    let charName = '';
    let actorName = '';
    let source = '';
    let alias = '';
    let matched = [];
    // 1) 本地简介/演员表直接含线索词（例如用户写对了「炘南」）
    for (const it of cand) {
      const m = metaOfFn(it.name);
      const text = [m.intro, Array.isArray(m.actors) ? m.actors.join(' ') : ''].join(' ');
      if (clue && text.includes(clue)) {
        charName = clue;
        matched.push(it);
        source = 'local';
        break;
      }
    }
    if (!charName) {
      mark('character', `核对“${clue}”是谁`, 'active', `去公开网页查《${seriesTitle}》的角色资料`);
      const q = `${seriesTitle} ${clue} 演员 角色`;
      const r = await withTimeout(WEB.searchRaw(q, { timeoutMs: 8000, limit: 10 }), 9000, { ok: false, results: [] });
      const results = (r && r.results) || [];
      const allText = results.map((x) => (x.title || '') + ' ' + (x.snippet || '')).join('\n');
      // 从「吴建飞(饰演炘南)」「饰演：炘南」这类摘要里取角色名；按结果排序优先
      const found = [];
      for (const x of results) {
        const t = (x.title || '') + ' ' + (x.snippet || '');
        const ms = [...t.matchAll(/(?:饰演|扮演|出演)\s*[：:]?\s*([\u4e00-\u9fa5·]{2,6})/g)];
        for (const mm of ms) {
          const name = mm[1].replace(/[，。；、）/].*$/, '').trim();
          if (name && name.length >= 2 && name.length <= 5 && !/角色|演员|主角|配角/.test(name) && !found.includes(name)) found.push(name);
        }
        if (found.length >= 6) break;
      }
      charName = found[0] || '';
      if (charName) {
        charName = charName.replace(/(?:的|等|和|与|版|中)$/g, '').trim();
        const escChar = charName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // 从「吴建飞(饰演炘南)」里取演员时用惰性匹配 + 强制括号，
        // 避免把「主演吴建飞」的前缀「演」吞进名字里。
        const actorM = allText.match(new RegExp('(?:主演|由|演员)?\\s*([\\u4e00-\\u9fa5]{2,4}?)\\s*[（(]\\s*(?:饰演|扮演|出演)\\s*[：:]?\\s*' + escChar))
          || allText.match(new RegExp('由?\\s*([\\u4e00-\\u9fa5]{2,3})\\s*饰\\s*[：:]?\\s*' + escChar));
        actorName = actorM ? actorM[1] : '';
        actorName = actorName.replace(/^(?:主演|演员|由|演)/, '');
        if (allText.includes(seriesTitle + '之光影传奇')) alias = seriesTitle + '之光影传奇';
        else if (seriesTitle.includes('铠甲勇士') && allText.includes('光影传奇')) alias = '铠甲勇士之光影传奇';
        source = 'web';
        // 用角色/演员回查本地哪些条目是这一部
        for (const it of cand) {
          const m = metaOfFn(it.name);
          const exact = titleKey(it.name) === seriesKey;
          const actorHit = actorName && Array.isArray(m.actors) && m.actors.includes(actorName);
          const charHit = m.intro && String(m.intro).includes(charName);
          // 同名但刮削标题是另一部（如 2016 条目的刮削结果其实是《刑天》）不能当对应作品
          const titleOk = norm(m.title || '') === norm(seriesTitle) || !m.title;
          if (actorHit || (exact && titleOk && charHit)) {
            matched.push({ ...it, score: actorHit ? 120 : 100, reason: uniq(['对应作品', m.year ? m.year + ' 年' : '', m.rate ? '豆瓣 ' + m.rate : '']).join(' · ') });
          }
        }
      }
      mark('character', `核对“${clue}”是谁`, charName ? 'done' : 'fail',
        charName ? `${charName}${actorName ? '（' + actorName + ' 饰）' : ''}${alias ? ' · 别名《' + alias + '》' : ''}` : '公开资料里没直接对出角色名');
    } else {
      mark('character', `核对“${clue}”是谁`, 'done', `${charName} · 本地资料命中`);
    }

    // 本地条目按匹配质量排，只保留对应作品；其余同系列放候选
    if (cand.length && !matched.length) {
      // 没对出角色名时至少把同名条目给用户，不能白跑
      for (const it of cand) {
        if (titleKey(it.name) === seriesKey) matched.push({ ...it, score: 60, reason: '同名条目，先看看是不是这部' });
      }
    }
    matched.sort((a, b) => (b.score || 0) - (a.score || 0));
    if (matched.length) {
      const m0 = metaOfFn(matched[0].name);
      matched = matched.map((it, i) => {
        const m = metaOfFn(it.name);
        return decorateItem(it, m, {
          score: it.score || 50,
          reason: it.reason || uniq([i === 0 ? '对应作品' : '同系列', m.year ? m.year + ' 年' : '', m.rate ? '豆瓣 ' + m.rate : '']).join(' · '),
        });
      }).slice(0, 6);
    }

    let web = [];
    let webTimeout = false;
    let webTitle = '';
    // 本地没有对应作品时，自动去资源站找这一部；本地有就不再多拉一堆磁力
    if (autoWeb && !matched.length && seriesTitle) {
      const target = alias || seriesTitle;
      mark('web', '去网上补搜', 'active', `搜《${target}》的可用资源`);
      const wr = await withTimeout(findWithFix(target, { pages: 1 }), 18000, null);
      if (!wr) webTimeout = true;
      const candWeb = (wr && wr.items) || [];
      // 只保留标题跟系列名沾边的结果，避免「洛洛」搜出无关片
      const okWeb = candWeb.filter((x) => norm(x.title || x.name || '').includes(norm(seriesTitle)) || norm(x.title || x.name || '').includes(norm(alias || seriesTitle)));
      web = webRowsFrom({ items: okWeb.length ? okWeb : candWeb }, target, 6);
      webTitle = target;
      mark('web', '去网上补搜', 'done', web.length ? `《${target}》找到 ${web.length} 条` : (webTimeout ? '资源站响应超时' : `《${target}》没搜到可用资源`));
    }

    const canonicalSeries = seriesTitle;
    let titleText = `《${canonicalSeries}》`;
    if (alias && alias !== seriesTitle) titleText += `（也叫《${alias}》）`;
    let answerTitle = charName ? `你说的应该是${titleText}` : `找到${titleText}相关条目`;
    let answerSub = '';
    if (charName) {
      if (matched.length) {
        const m0 = metaOfFn(matched[0].name);
        const yr = m0.year || yearOfName(matched[0].name);
        if (alias) answerTitle = `你说的是《${canonicalSeries}》`;
        answerSub = `“${clue}”对应的是${charName}${actorName ? '（' + actorName + ' 饰）' : ''}，出自${yr ? yr + ' 年' : ''}《${canonicalSeries}》${alias && alias !== canonicalSeries ? '（也叫《' + alias + '》）' : ''}。你库里已有这一部，直接点开就能看。`;
      } else {
        answerSub = `“${clue}”对应角色是${charName}${actorName ? '，' + actorName + ' 饰演' : ''}，出自《${canonicalSeries}》${alias && alias !== canonicalSeries ? '（也叫《' + alias + '》）' : ''}。${web.length ? '网上找到可用资源，点下面就能打开。' : '库里和网上暂时没找到可用资源，可以点下面加入想看。'}`;
      }
    } else {
      answerSub = `没能在公开资料里直接对出“${clue}”的角色名；先列出《${canonicalSeries}》相关条目，你也可以换个角色特征再问一次。`;
    }
    const actions = [];
    if (!matched.length && !web.length) actions.push({ type: 'want', title: canonicalSeries, label: '加入想看，每天自动找' });
    return {
      ok: true, kind: 'character',
      intent: { ...intent, types: [], regions: [], moods: [] },
      person: null,
      answer: { title: answerTitle, text: answerSub },
      items: matched,
      shortlist: [],
      web, webTitle, webTimeout, webTried: !!webTitle,
      miss: null,
      actions,
      msg: answerSub,
    };
  }

  async function runPerson({ intent, person, items, profile, watched, autoWeb, mark }) {
    const form = intent.form || '';
    const formLabel = FORM_LABEL[form] || '';
    mark('person', `查${person.name}的作品`, 'active', '正在整理口碑靠前的作品');
    const candidates = await classifyPersonWorks(person, form, items, 10);
    const localItems = matchLocalByWorks(candidates, items, person, metaOfFn, form);
    const localKeys = new Set(localItems.map((x) => titleKey(x.name)));
    const shortlistAll = candidates.filter((w) => !localKeys.has(w.key) && w.key);
    const shortlist = shortlistAll.slice(0, 6).map((w) => ({
      title: w.title, year: w.year || '', rating: w.rating || 0, type: w.resolvedType || '',
    }));
    mark('person', `查${person.name}的作品`, 'done',
      `${candidates.length} 部${formLabel || '作品'}${localItems.length ? '，库里已有 ' + localItems.length + ' 部' : ''}`);
    mark('library', '翻自家片库', 'done', localItems.length ? `找到 ${localItems.length} 部` : `库里没有${formLabel || '相关作品'}`);

    // 短名单也放一份本地匹配的作品（带封面/类型信息）
    let web = [];
    let webTimeout = false;
    let webTitle = '';
    if (autoWeb && localItems.length < 2 && shortlistAll.length) {
      const target = shortlistAll[0].title;
      webTitle = target;
      mark('web', '去网上补搜', 'active', `搜《${target}》的可用资源`);
      const wr = await withTimeout(findWithFix(target, { pages: 1 }), 18000, null);
      if (!wr) webTimeout = true;
      web = webRowsFrom(wr, target, 6);
      mark('web', '去网上补搜', 'done', web.length ? `《${target}》找到 ${web.length} 条` : (webTimeout ? '资源站响应超时' : `《${target}》没搜到可用磁力`));
    }

    const formWord = formLabel || '作品';
    let titleText = `${person.name}的${formWord}`;
    let answerSub = '';
    if (localItems.length) {
      const names = localItems.slice(0, 3).map((x) => `《${cleanTitle(x.name)}》`).join('、');
      answerSub = `你库里已经有${names}。`;
      if (web.length) answerSub += `我又在网上找了《${webTitle}》，点下面就能挑版本。`;
      else if (shortlist.length) answerSub += `另外还有《${shortlist.slice(0, 3).map((x) => x.title).join('》《')}》等作品，点一下就能去搜。`;
    } else if (shortlist.length) {
      answerSub = `库里暂时没有${person.name}的${formWord}，我从豆瓣口碑靠前的作品里挑了 ${shortlist.length} 部，并先帮你去网上找了《${webTitle || shortlist[0].title}》${web.length ? '（找到 ' + web.length + ' 条）' : '（这轮没搜到可用资源）'}。`;
    } else {
      answerSub = `没查到${person.name}的${formWord}作品，换个名字或直接说片名试试。`;
    }
    const actions = [];
    if (shortlist.length) {
      actions.push({ type: 'ask', label: `换看${person.name}的${form === 'movie' ? '电视剧' : '电影'}`, q: `我想看${person.name}的${form === 'movie' ? '电视剧' : '电影'}` });
    }
    return {
      ok: true, kind: 'person',
      intent,
      person: { name: person.name, works: candidates.slice(0, 12).map((w) => w.title) },
      answer: { title: titleText, text: answerSub },
      items: localItems.slice(0, 8),
      shortlist,
      web, webTitle, webTimeout, webTried: !!webTitle,
      miss: null, actions,
      msg: answerSub,
    };
  }

  async function runSearch({ intent, items, profile, watched, autoWeb, mark }) {
    const qn = norm(intent.title);
    const scored = scoreLocal(intent.q, intent, items, profile, watched, { qn });
    const local = scored.slice(0, 12);
    mark('library', '翻自家片库', 'done', local.length ? `找到 ${local.length} 部` : (intent.title ? `没找到「${intent.title}」` : '没有特别贴的条目'));

    let web = [];
    let webTimeout = false;
    let webTitle = '';
    let miss = null;
    let webTried = false;
    const hasTitle = !!String(intent.title || '').trim();
    const shouldWeb = autoWeb && hasTitle && local.length < 2;
    if (shouldWeb) {
      webTitle = intent.title;
      webTried = true;
      mark('web', '去网上补搜', 'active', `搜《${intent.title}》的可用资源`);
      const wr = await withTimeout(findWithFix(intent.title, { pages: 1 }), 18000, null);
      if (!wr) webTimeout = true;
      const rawItems = (wr && wr.items) || [];
      const key = norm(intent.title);
      // 必须真包含所问片名才算对上；不许拿「星际穿越」冒充不存在的「星际穿越前传」
      const filtered = rawItems.filter((x) => {
        const t = norm((x && (x.title || x.name)) || '');
        return !!t && t.includes(key);
      });
      web = webRowsFrom({ items: filtered }, intent.title, 6);
      mark('web', '去网上补搜', 'done', web.length ? `找到 ${web.length} 条` : (webTimeout ? '资源站响应超时' : '没搜到可用资源'));
    } else if (!hasTitle) {
      mark('web', '去网上补搜', 'skip', '这句没点名具体片名，先在库里挑');
    }

    if (hasTitle && !local.length && !web.length) {
      mark('title', '核对片名资料', 'active', `确认《${intent.title}》是什么作品`);
      const info = await withTimeout(subjectInfo(intent.title), 4500, null);
      const metaKind = info ? (info.genres && info.genres.includes('动画') ? '动画' : (info.episode ? '剧集' : '电影')) : '';
      mark('title', '核对片名资料', info ? 'done' : 'skip', info
        ? `${info.year || '年份未知'}${info.episode ? ' · ' + info.episode + ' 集' : ''}${metaKind ? ' · ' + metaKind : ''}`
        : '豆瓣也没查到这个名字');
      miss = {
        title: (info && info.title) || intent.title,
        year: (info && info.year) || '',
        episode: (info && info.episode) || '',
        genres: (info && info.genres) || [],
        kind: metaKind,
        poster: (info && (info.cover || info.img)) || '',
      };
    }

    let answerTitle = '';
    let answerSub = '';
    if (local.length) {
      answerTitle = `从你库里找到 ${local.length} 部`;
      answerSub = web.length
        ? `库里先挑了最贴的 ${local.length} 部；网上又补了《${webTitle}》的 ${web.length} 条资源，点开右边磁力自己挑版本。`
        : `按你的说法，从你库里挑了 ${local.length} 部，点一下就能看详情。`;
    } else if (web.length) {
      answerTitle = `库里没有，网上找到 ${web.length} 条`;
      answerSub = `《${webTitle}》在你库里没有，我去网上找到了 ${web.length} 条可用磁力，点右边「打开磁力」挑版本。`;
    } else if (miss) {
      answerTitle = `没找到《${miss.title}》的可用片源`;
      answerSub = `库里没有《${miss.title}》${miss.year ? '（' + miss.year + ' 年' + (miss.episode ? '，' + miss.episode + ' 集' : '') + (miss.kind ? miss.kind : '') + '）' : ''}，${webTimeout ? '资源站这轮响应超时了' : '资源站当前也没搜到可用磁力'}。点下面「加入想看」，每日推荐会继续自动接着找。`;
    } else if (hasTitle) {
      answerTitle = `库里和网上都暂时没找到`;
      answerSub = `《${intent.title}》这轮没搜到可用结果，可以换个说法或稍后再试。`;
    } else {
      answerTitle = local.length ? '' : '库里没找到很贴的';
      answerSub = local.length ? '' : '可以再说具体一点，比如带片名、演员名，或者说“科幻 / 悬疑 / 适合全家看”。';
    }

    const actions = [];
    if (miss) actions.push({ type: 'want', title: miss.title, label: '加入想看，每天自动找' });
    if (!local.length && !web.length && hasTitle) {
      actions.push({ type: 'ask', label: '去掉书名号再搜一次', q: intent.title });
    }
    return {
      ok: true, kind: 'search',
      intent,
      person: null,
      answer: { title: answerTitle, text: answerSub },
      items: local,
      shortlist: [],
      web, webTitle, webTimeout, webTried,
      miss, actions,
      msg: answerSub || answerTitle,
    };
  }

  async function run(opts) {
    const o = opts || {};
    const q = String(o.q || '').trim().slice(0, 120);
    const items = Array.isArray(o.items) ? o.items : [];
    const profile = o.profile || null;
    const watched = o.watched instanceof Set ? o.watched : new Set();
    const autoWeb = o.autoWeb !== false; // 默认自动去网上补搜
    const steps = [];
    const stepMap = new Map();
    const emit = typeof o.onStep === 'function' ? o.onStep : null;
    const mark = (key, label, state, detail) => {
      let s = stepMap.get(key);
      if (!s) {
        s = { key, label, state: state || 'active', detail: detail || '' };
        stepMap.set(key, s);
        steps.push(s);
      } else {
        s.state = state || s.state;
        if (detail !== undefined) s.detail = detail || '';
        if (label) s.label = label;
      }
      if (emit) { try { emit({ ...s }); } catch (e) { /* 客户端断开不影响检索 */ } }
    };
    if (!q) return { ok: false, msg: '说说你想看什么，比如“杨幂的电视剧”或“成龙电影”' };

    mark('understand', '听懂你的话', 'active', '');
    const intent = parseQuery(q);
    intent.q = q;
    let kindLabel = '';
    if (intent.kind === 'character') kindLabel = `找《${intent.seriesTitle}》里“${intent.clue}”那部`;
    else {
      const bits = [intent.title || '', intent.personHint || '', FORM_LABEL[intent.form] || '', intent.types.join('、')].filter(Boolean);
      kindLabel = bits.length ? '找 ' + uniq(bits).join(' · ') : '按你的描述从库里挑';
    }
    mark('understand', '听懂你的话', 'done', kindLabel);

    let result;
    if (intent.kind === 'character') {
      result = await runCharacterClue({ intent, items, autoWeb, mark });
    } else {
      // 2) 演员/导演？显式「XX的」或短名字才去豆瓣确认，避免每个片名都多等一次
      let personName = intent.personHint || '';
      let tryPerson = !!personName || (!!intent.title && intent.title.length <= 4 && !intent.types.length && !intent.regions.length && !intent.moods.length);
      let person = null;
      if (tryPerson) {
        const n = personName || intent.title;
        mark('person', `查${n}的作品`, 'active', '看看是不是演员/导演');
        person = await resolvePerson(n);
        if (person) {
          intent.kind = 'person';
          intent.personHint = n;
          if (personName) intent.title = personName;
        } else {
          mark('person', `查${n}的作品`, 'skip', '不是演员/导演，继续按片名找');
        }
      }
      if (person) {
        result = await runPerson({ intent, person, items, profile, watched, autoWeb, mark });
      } else {
        // 如果刚才把「XX的YY」里的 XX 当成了人名但没查到，title 可能只剩 YY；用原句里拆出来的完整线索补一下
        result = await runSearch({ intent, items, profile, watched, autoWeb, mark });
      }
    }
    const out = {
      ...result,
      ok: true,
      q,
      steps,
    };
    return out;
  }

  return { run, parseQuery, subjectInfo, resolvePerson };
}

module.exports = { createEngine, parseQuery, subjectInfo };