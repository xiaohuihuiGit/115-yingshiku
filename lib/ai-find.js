'use strict';
/*
 * AI 找片：把一句人话拆成「片名 / 演员作品 / 角色描述 / 类型氛围」四类意图，
 * 先翻自家片库，再按需查豆瓣作品和公开网页确认是哪一部，整个过程通过步骤回调
 * 实时推给前端（/api/v3/ai-find/stream）。
 *
 * 这里的定位是「片库播放入口」：只把片库里能直接播的条目端给用户；
 * 片库没有的，只做豆瓣认片并引导「加入想看」，由每日推荐去自动找片入库。
 * 不在对话里列资源站磁力，也不把用户跳去 115 下载。
 */
const WEB = require('./websearch');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TTL = 30 * 60 * 1000;
const MB = 1024 * 1024;

const TYPE_WORDS = [
  ['科幻', ['科幻片', '科幻电影', '科幻剧', '科幻', '太空片', '外星片', '赛博']],
  ['喜剧', ['喜剧片', '喜剧电影', '喜剧剧', '喜剧', '搞笑片', '搞笑', '好笑', '幽默']],
  ['恐怖', ['恐怖片', '恐怖电影', '恐怖剧', '恐怖', '惊悚片', '惊悚', '吓人', '鬼片', '灵异']],
  ['动作', ['动作片', '动作电影', '动作剧', '动作', '武打片', '武打剧', '武打', '功夫片', '功夫电影', '功夫剧', '打戏', '打斗', '枪战片', '枪战', '武侠片', '武侠剧', '武侠', '格斗片', '格斗', '搏击', '肉搏', '硬汉片', '硬汉']],
  ['悬疑', ['悬疑片', '悬疑剧', '悬疑电影', '悬疑', '推理片', '推理', '烧脑片', '烧脑', '反转']],
  ['爱情', ['爱情片', '爱情电影', '爱情剧', '爱情', '恋爱片', '恋爱', '浪漫', '甜宠']],
  ['犯罪', ['犯罪片', '犯罪电影', '犯罪剧', '犯罪', '警匪片', '警匪', '黑帮片', '黑帮', '缉毒', '卧底片', '卧底']],
  ['动画', ['动画片', '动画电影', '动画剧', '动画', '动漫', '卡通', '番剧', '国漫', '日漫']],
  ['纪录片', ['纪录片', '纪实片', '纪实']],
  ['家庭', ['家庭片', '家庭剧', '家庭', '亲子', '儿童片', '儿童', '小孩']],
  ['冒险', ['冒险片', '冒险电影', '冒险剧', '冒险', '探险片', '探险']],
  ['奇幻', ['奇幻片', '奇幻电影', '奇幻剧', '奇幻', '魔法', '神话']],
  ['战争', ['战争片', '战争电影', '战争剧', '战争', '二战', '抗战']],
  ['剧情', ['剧情片', '剧情电影', '剧情剧', '剧情', '文艺片', '文艺']],
];
const REGION_WORDS = [
  ['国产', ['国产片', '国产剧', '国产电影', '国产', '中国大陆', '中国内地', '内地', '大陆', '中国']],
  ['香港', ['香港电影', '香港片', '香港剧', '港产片', '港片', '港剧', '香港']],
  ['台湾', ['台湾电影', '台湾片', '台湾剧', '台剧', '台湾']],
  ['日本', ['日本电影', '日本片', '日本剧', '日剧', '日影', '日漫', '日本']],
  ['韩国', ['韩国电影', '韩国片', '韩国剧', '韩剧', '韩影', '韩国']],
  ['美国', ['美国电影', '美国片', '美国剧', '美剧', '好莱坞', '欧美片', '欧美', '美国']],
  ['英国', ['英国电影', '英国片', '英国剧', '英剧', '英国']],
  ['法国', ['法国电影', '法国片', '法国剧', '法剧', '法国']],
  ['泰国', ['泰国电影', '泰国片', '泰国剧', '泰剧', '泰国']],
  ['印度', ['印度电影', '印度片', '印度剧', '宝莱坞', '印度']],
];
const MOODS = [
  ['轻松', ['轻松一点', '轻松点', '轻松', '下饭', '解压', '不用动脑', '不费脑', '合家欢']],
  ['烧脑', ['很烧脑', '太烧脑', '烧脑', '费脑', '反转多']],
  ['刺激', ['刺激一点', '刺激点', '刺激', '爽片', '爽', '紧张', '高能', '激烈', '超燃', '热燃', '炸裂', '热血', '硬核', '过瘾', '大场面']],
  ['治愈', ['治愈', '温暖', '暖心']],
  ['感动', ['感动', '好哭', '催泪']],
  ['适合孩子', ['适合孩子', '小孩看', '儿童看', '亲子看', '儿童', '亲子']],
  ['全家', ['全家', '一家人', '家庭一起']],
];
const FORM_LABEL = { movie: '电影', tv: '电视剧', anime: '动画' };
const BAD_WORK_RE = /达人秀|脱口秀|晚会|演唱会|直播|访谈|真人秀|纪录片|颁奖|盛典|春晚/;

// 人物「按类型分类 / 片名资料」都需要问豆瓣 suggest；缓存 30 分钟，避免连续查询打爆接口。
const subjectCache = new Map();
const personCache = new Map();
const seriesCache = new Map(); // 角色/系列名 → 系列片单，缓存 6 小时，避免重复打外部搜索
const SERIES_TTL = 6 * 60 * 60 * 1000;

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
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
function getText(url, referer, timeoutMs, ua) {
  return fetch(url, {
    headers: { 'User-Agent': ua || UA, Referer: referer || 'https://m.douban.com/', Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(timeoutMs || 5000),
  }).then((r) => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  });
}
function decodeEnt(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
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

function subjectHitToValue(it, fallbackTitle) {
  const tg = (it && it.target) || {};
  const typ = String((it && it.target_type) || (String(tg.uri || '').includes('/tv/') ? 'tv' : 'movie')).toLowerCase();
  return {
    id: String(tg.id || (it && it.target_id) || ''),
    title: String(tg.title || fallbackTitle || ''),
    year: String(tg.year || ''),
    type: typ === 'tv' ? 'tv' : (typ === 'movie' ? 'movie' : typ),
    isTv: typ === 'tv',
    rating: Number(tg.rating && tg.rating.value) || 0,
    cover: String(tg.cover_url || ''),
    cardSubtitle: String(tg.card_subtitle || ''),
  };
}
// 同名作品可能有好几部（比如《英雄》有 2002 电影、2001 电视剧）：按类型/年份/主创打分挑对的。
function subjectHitScore(it, t, o) {
  if (!it || !it.target || norm(it.target.title) !== norm(t)) return -1;
  const typ = String(it.target_type || (String(it.target.uri || '').includes('/tv/') ? 'tv' : 'movie')).toLowerCase();
  if (typ !== 'movie' && typ !== 'tv') return -1;
  if (o.form === 'tv' && typ !== 'tv') return -1;
  if (o.form === 'movie' && typ !== 'movie') return -1;
  let score = 60;
  const yr = Number(it.target.year) || 0;
  if (o.year && yr) {
    if (yr === Number(o.year)) score += 25;
    else if (Math.abs(yr - Number(o.year)) <= 1) score += 10;
    else score -= 15;
  }
  const sub = String(it.target.card_subtitle || '');
  const people = Array.isArray(o.people) ? o.people.filter(Boolean) : [];
  let hits = 0;
  if (people.length) {
    hits = people.filter((p) => sub.includes(p)).length;
    score += hits * 25;
    if (o.strictPeople) {
      if (!hits) return -1;
      // 公开摘要里常混进一条错误答案（比如把燕双鹰说成别的剧）：至少要对上两位主创才算同一系列
      if (people.length >= 2 && hits < 2) return -1;
    }
  }
  if (typ === 'tv' || typ === 'movie') score += 10;
  score += Number((it.target.rating && it.target.rating.value) || 0);
  return score;
}
// 豆瓣搜索接口被限流（need_login / 空数组）时，改读移动版搜索页的公开 HTML：
// 页面「电影」模块里直接有 /movie/subject/{id}/、片名、海报、评分，不登录也能用。
// 只认片名完全一致的条目；没打年份/演员的短词（如「哪吒」）才允许用「哪吒之魔童闹海」这类同名前缀条目兜底。
async function lookupTitleFromHtml(title, opts) {
  const t = String(title || '').trim();
  const o = opts && typeof opts === 'object' ? opts : {};
  const form = o.form === 'tv' || o.form === 'movie' ? o.form : '';
  const year = Number(o.year) || 0;
  const people = Array.isArray(o.people) ? o.people.map(String).filter(Boolean) : [];
  let html = '';
  try {
    html = await getText('https://m.douban.com/search/?query=' + encodeURIComponent(t), 'https://m.douban.com/', 5000, MOBILE_UA);
  } catch (e) { return null; }
  const mods = String(html).split('<li class="search-module">').slice(1);
  const film = mods.find((m) => /search-results-modules-name">电影</.test(m));
  if (!film) return null;
  const re = /<a href="(\/movie\/subject\/(\d+)\/)"[^>]*>\s*<img src="([^"]*)"[^>]*>[\s\S]*?<span class="subject-title">([\s\S]*?)<\/span>([\s\S]*?)(?=<\/a>\s*<\/li>)/g;
  const a = norm(t);
  const cands = [];
  let m;
  while ((m = re.exec(film))) {
    const ctitle = decodeEnt(String(m[4] || '').replace(/<[^>]+>/g, '')).trim();
    const b = norm(ctitle);
    if (!b) continue;
    let ts = -1;
    let seasonTv = false;
    let prefixMatch = false;
    if (b === a) ts = 100;
    else {
      const sm = ctitle.match(/^(.*?)[\s·:：\-]*(?:第[一二三四五六七八九十百\d]+季|Season\s*\d+)\s*$/i);
      if (sm && norm(sm[1]) === a) { ts = 80; seasonTv = true; }
      else if (!form && !year && !people.length && a.length >= 2 && b.startsWith(a)) { ts = 55; prefixMatch = true; }
    }
    if (ts < 0) continue;
    const rr = Number((m[5].match(/data-rating="(\d+(?:\.\d+)?)"/) || [])[1] || 0);
    cands.push({ id: String(m[2]), title: ctitle, cover: decodeEnt(m[3] || ''), rating: rr > 10 ? rr / 10 : rr, ts, seasonTv, prefixMatch });
  }
  if (!cands.length) return null;
  cands.sort((x, y) => y.ts - x.ts || y.rating - x.rating);
  let best = null;
  for (const c of cands.slice(0, 4)) {
    const d = await withTimeout(subjectDetail(c.id), 3500, null);
    if (c.prefixMatch && d && d.isTv) continue; // 「哪吒」这类短词兜底优先电影，别拿一部剧集当整词答案
    if (form === 'tv' && d && !d.isTv) continue;
    if (form === 'movie' && d && d.isTv) continue;
    let sc = c.ts + (d ? 10 : 0);
    if (year && d && d.year) {
      if (Number(d.year) === year) sc += 25;
      else if (Math.abs(Number(d.year) - year) <= 1) sc += 8;
      else sc -= 15;
    }
    if (people.length) {
      if (!d) { if (o.strictPeople) continue; }
      else {
        const names = (d.actors || []).concat(String(d.cardSub || '').split(/\s+/));
        const hits = people.filter((p) => names.some((n) => String(n || '').includes(p))).length;
        if (o.strictPeople) {
          if (people.length >= 2 && hits < 2) continue;
          if (people.length === 1 && hits < 1) continue;
        }
        sc += hits * 25;
      }
    }
    sc += Number((d && d.rating) || c.rating) || 0;
    if (!best || sc > best.sc) best = { sc, c, d };
  }
  if (!best) return null;
  const c = best.c;
  const d = best.d;
  const outTitle = c.seasonTv && !/第[一二三四五六七八九十百\d]+季|Season\s*\d+/i.test(t) ? t : c.title;
  return {
    id: String(c.id),
    title: String(outTitle || t),
    year: String((d && d.year) || ''),
    type: d ? d.type : (c.seasonTv || form === 'tv' ? 'tv' : 'movie'),
    isTv: d ? d.isTv : !!(c.seasonTv || form === 'tv'),
    episode: Number((d && d.episode) || 0),
    rating: Number((d && d.rating) || c.rating) || 0,
    cover: String((d && d.cover) || c.cover || ''),
    cardSubtitle: String((d && (d.cardSub || (d.actors || []).join(' '))) || ''),
    genres: (d && d.genres) || [],
    actors: (d && d.actors) || [],
    intro: (d && d.intro) || '',
    fromHtmlSearch: true,
  };
}
// 片名 → 豆瓣条目（带 id / 类型 / 年份 / 封面）。用搜索接口，不依赖已限流的 subject_suggest。
// opts: { form:'tv'|'movie', year, people:[主创名], strictPeople:true }，用来区分同名作品。
async function lookupTitle(title, opts) {
  const t = String(title || '').trim();
  const o = opts && typeof opts === 'object' ? opts : {};
  if (!t) return null;
  const form = o.form === 'tv' || o.form === 'movie' ? o.form : '';
  const year = Number(o.year) || 0;
  const people = Array.isArray(o.people) ? o.people.map(String).filter(Boolean) : [];
  const key = 'lookup:' + norm(t) + '|' + form + '|' + year + '|' + people.slice(0, 4).join(',') + '|' + (o.strictPeople ? '1' : '0');
  const hit = subjectCache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;

  const formWord = form === 'tv' ? '电视剧' : (form === 'movie' ? '电影' : '');
  const queries = [];
  if (year) queries.push([t, year, formWord].filter(Boolean).join(' '));
  if (people.length) queries.push([t, people[0], formWord].filter(Boolean).join(' '));
  queries.push(t);
  const seenQ = new Set();
  let best = null;
  for (const q of queries) {
    if (seenQ.has(q)) continue;
    seenQ.add(q);
    let items = [];
    try {
      const j = await getJson('https://m.douban.com/rexxar/api/v2/search/subjects?q=' + encodeURIComponent(q), 'https://m.douban.com/', 4000);
      items = (((j || {}).subjects || {}).items || []).filter((x) => x && x.target);
    } catch (e) { items = []; }
    for (const it of items) {
      const sc = subjectHitScore(it, t, { form, year, people, strictPeople: !!o.strictPeople });
      if (sc < 0) continue;
      if (!best || sc > best.score) best = { score: sc, value: subjectHitToValue(it, t) };
    }
    // 已经精准命中（类型/年份/主创都对上）就不用再打后面的备用查询，省时间也少挨豆瓣限流
    if (best && best.score >= 95) break;
  }
  if (best) {
    subjectCache.set(key, { at: Date.now(), value: best.value });
    return best.value;
  }
  // 备用 0：豆瓣移动搜索页（HTML，不登录；rexxar 被风控/搜索返回空时最可靠）
  try {
    const htmlHit = await lookupTitleFromHtml(t, { form, year, people, strictPeople: !!o.strictPeople });
    if (htmlHit) {
      subjectCache.set(key, { at: Date.now(), value: htmlHit });
      return htmlHit;
    }
  } catch (e) { /* 继续换备用 */ }
  // 备用 1：豆瓣「按标签搜作品」接口；它不带演员信息，需要主创校验时跳过
  if (!o.strictPeople) try {
    const types = form ? [form] : ['movie', 'tv'];
    for (const tp of types) {
      const j = await getJson('https://movie.douban.com/j/search_subjects?type=' + tp + '&tag=' + encodeURIComponent(t) + '&sort=recommend&page_limit=10&page_start=0', 'https://movie.douban.com/', 3500);
      const list = ((j && j.subjects) || []).filter((x) => x && norm(x.title) === norm(t));
      const pick = list[0];
      if (pick) {
        const value = {
          id: String(pick.id || ''),
          title: String(pick.title || t),
          year: year ? String(year) : '',
          type: tp,
          isTv: tp === 'tv',
          rating: Number(pick.rate) || 0,
          cover: String(pick.cover || ''),
          cardSubtitle: '',
          fromTag: true,
        };
        subjectCache.set(key, { at: Date.now(), value });
        return value;
      }
    }
  } catch (e) { /* 继续换备用 */ }
  // 备用 2：旧的 suggest 接口；被限流时返回 []，有结果就照用。
// suggest 把所有剧集都标成 type=movie，只能靠 episode 是否为空 + 详情接口复核来区分电影/剧集。
  try {
    const arr = await getJson('https://movie.douban.com/j/subject_suggest?q=' + encodeURIComponent(t), 'https://movie.douban.com/', 3500);
    let list = (Array.isArray(arr) ? arr : []).filter((x) => x && x.title && norm(x.title) === norm(t));
    if (list.length) {
      const ranked = list.map((x, idx) => {
        const hasEp = !!String(x.episode || '').trim();
        let sc = 0;
        if (form === 'tv' && hasEp) sc += 30;
        if (form === 'movie' && !hasEp) sc += 30;
        if (year && String(x.year || '') === String(year)) sc += 20;
        if (o.people && o.people.length && o.people.some((p) => String(x.sub_title || '').includes(p))) sc += 20;
        return { x, sc: sc - idx };
      }).sort((a, b) => b.sc - a.sc);
      // 同一片名可能有电影/电视剧两版，取前两个候选分别用详情复核
      for (const cand of ranked.slice(0, 2)) {
        const pick = cand.x;
        const d = await withTimeout(subjectDetail(pick.id), 4000, null);
        const isTv = d ? d.isTv : !!String(pick.episode || '').trim();
        if (form === 'tv' && !isTv) continue;
        if (form === 'movie' && isTv) continue;
        if (o.strictPeople && people.length) {
          const dNames = ((d && d.actors) || []).concat(String((d && d.cardSub) || '').split(/\s+/));
          const hits = people.filter((p) => dNames.some((n) => String(n || '').includes(p))).length;
          if (people.length >= 2 && hits < 2) continue;
          if (people.length === 1 && hits < 1) continue;
        }
        const value = {
          id: String(pick.id || ''),
          title: String(pick.title || t),
          year: String((d && d.year) || pick.year || ''),
          type: isTv ? 'tv' : 'movie',
          isTv,
          episode: (d && d.episode) || Number(pick.episode) || 0,
          rating: Number((d && d.rating) || 0) || 0,
          cover: String((d && d.cover) || pick.img || ''),
          cardSubtitle: String((d && (d.cardSub || (d.actors || []).join(' '))) || ''),
        };
        subjectCache.set(key, { at: Date.now(), value });
        return value;
      }
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

async function subjectInfo(title, opts) {
  const t = String(title || '').trim();
  const found = await lookupTitle(t, opts);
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
    cardSubtitle: found.cardSubtitle || '',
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

// 自然口语外包装：把「嗯，那神兵小将呢？」「那个 神兵小将 怎么样」还原成核心找片词。
// 只削掉句首/句尾的口头语、请求套话和疑问尾巴，不碰中间片名；
// 带书名号/引号的片名不会被削，且「那山那人那狗」「那个男人来自地球」「那些年我们一起追的女孩」这类片名默认保留开头。
function spokenCore(rawInput) {
  let s = String(rawInput || '').trim().slice(0, 120);
  if (!s) return '';
  const EDGE = /^[\s，,。.!！？?、~～…:：；;]+|[\s，,。.!！？?、~～…:：；;]+$/g;
  let questiony = /[?？]\s*$/.test(s)
    || /(?:呢|吗|嘛|呀|啊|啦|吧|怎么样|咋样|如何|好看吗|好看么|好看不|行吗|行不行|可以吗|能看吗|在哪看|哪里看|来着)\s*[?？!！。.~～…]*$/.test(s)
    || /(?:有没有|有什么|是不是|哪部|哪一个|哪个|叫什么)/.test(s);
  let explicitAsk = false;
  s = s.replace(EDGE, '');
  for (let i = 0; i < 12 && s; i++) {
    const before = s;
    let m = s.match(/^(?:嗯+|呃+|唔+|哦+|噢+|诶+|哎+|唉+|嘿+|喂+)(?!！|!)[\s，,。.、~～…:：；;]*/);
    if (m && m[0].length < s.length) { s = s.slice(m[0].length).replace(EDGE, ''); continue; }
    m = s.match(/^啊[\s，,、]+/);
    if (m && m[0].length < s.length) { s = s.slice(m[0].length).replace(EDGE, ''); continue; }
    m = s.match(/^(?:我想问一下|我想问下|我想问|问一下|问下|请问|麻烦你|麻烦|可不可以|能不能|帮我看看|帮我找一下|帮我找|帮我查一下|帮我查|帮我|帮忙|给我找一下|给我找|给我|你帮我|你帮忙|有没有|有什么|有啥|推荐一下|推荐|看看|看下|找找|找一下|找下|搜一下|搜下|查一下|查下)[\s，,。.!！？?、~～…:：；;]*/);
    if (m && m[0].length < s.length) { explicitAsk = true; s = s.slice(m[0].length).replace(EDGE, ''); continue; }
    m = s.match(/^(?:我|俺)?(?:现在|今晚|今天|这会儿|有点|突然|其实|还是|就)+(?=(?:想|要|希望)(?:看|找|搜))/);
    if (m && m[0].length < s.length) { s = s.slice(m[0].length).replace(EDGE, ''); continue; }
    m = s.match(/^(?:那(?:个|部|啥|么|就是)?|这个|那啥|就是|其实|对了|然后|所以|话说|另外|还有就是|还有|好的?|行)(?=[\s，,。.、~～…:：；;]|[《<「『“"'])[\s，,。.、~～…:：；;]*/);
    if (m && m[0].length < s.length) { s = s.slice(m[0].length).replace(EDGE, ''); continue; }
    if ((questiony || explicitAsk) && /^那[\u4e00-\u9fa5A-Za-z0-9《<「『“"]/.test(s) && s.length >= 3) {
      const rest = s.slice(1);
      if (!/^[个部]/.test(rest) && rest.indexOf('那') < 0 && (rest.length <= 10 || /^\d/.test(rest))) {
        s = rest.replace(EDGE, '');
        continue;
      }
    }
    if (s === before) break;
  }
  s = s.replace(EDGE, '');
  for (let i = 0; i < 3 && s; i++) {
    const before = s;
    const m = s.match(/(?:好看不好看|好不好看|哪个好看|怎么样|咋样|如何|好看吗|好看么|好看不|有人看过吗|有人看过没|行不行|行吗|可以吗|能看吗|在哪看|哪里看|哪看|有没有|有吗|来着)$/);
    if (m && s.length - m[0].length >= 2) { s = s.slice(0, -m[0].length).replace(EDGE, ''); continue; }
    const p = s.match(/[呢吗嘛呀啊啦咯呗哦呐]+$/);
    if (p && s.length - p[0].length >= 2) { s = s.slice(0, -p[0].length).replace(EDGE, ''); continue; }
    if (s === before) break;
  }
  return s.trim();
}

// 旧版按词删减的解析器保留作对照；实际调用走下面的口语意图解析器。
function parseQueryLegacy(rawInput) {
  const raw0 = String(rawInput || '').trim().slice(0, 120);
  const raw = spokenCore(raw0) || raw0;
  const kinds = { raw: raw0, quoted: /[《》]/.test(raw), types: [], regions: [], moods: [], yearMin: 0, yearMax: 0, ratingMin: 0 };
  // 「2046」「1917 电影」「《2046》」这类片名本身就是四位年份，不能当成年份筛选条件剥掉。
  const yearAsTitle = /^\s*[《“"「]?\s*(?:19|20)\d{2}\s*[》”"」]?\s*(?:电影|影片|电视剧|剧集|动画片|动漫|番剧|卡通|剧|片)?\s*$/.test(raw);

  // 1) 角色描述型：「《铠甲勇士》里面有个“新男”的那部叫什么」
  const bookM = raw.match(/《([^》]{1,24})》/);
  const quotes = [...raw.matchAll(/[“"「『‘']([^”"」』’']{1,12})[”"」』’']/g)].map((m) => m[1].trim()).filter(Boolean);
  const rawForm = /电视剧|连续剧|剧集|电视版|美剧|日剧|韩剧|港剧|台剧|国产剧|泰剧/.test(raw) ? 'tv'
    : (/动画片|动漫|番剧|卡通/.test(raw) && !/电影/.test(raw) ? 'anime' : (/电影|影片|院线片/.test(raw) ? 'movie' : ''));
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
        title: bookM[1].trim(), personHint: '', form: rawForm,
      };
    }
  }
  // 「铠甲勇士里面有个炘南的那部叫什么」：没打书名号也能认出“剧名 + 角色线索”。
  const looseClue = raw.match(/^(.{1,18}?)(?:里面|其中)(?:有个叫?|有一个叫?|有个饰演?|有个人叫)([\u4e00-\u9fa5A-Za-z0-9·]{1,10}?)(?:的)?(?:那部|那一部|那个|的人)?(?:叫什么|叫啥|名字|是哪部|是哪|是谁|是什么)?$/);
  if (looseClue && looseClue[1].trim() && looseClue[2].trim()) {
    return {
      ...kinds, kind: 'character', seriesTitle: looseClue[1].trim(), clue: looseClue[2].trim(),
      askName: /叫什么|叫啥|名字|是哪|哪部|是谁|是什么/.test(raw),
      title: looseClue[1].trim(), personHint: '', form: rawForm,
    };
  }
  // 「那个演燕双鹰的电视剧」：只知道角色名，先查这个角色出自哪部/哪些剧。
  const actClue = raw.match(/^(?:那个|有一个|一个)?(?:演|饰演|扮演)([\u4e00-\u9fa5A-Za-z·]{2,10}?)的?(?:那部|那个)?(?:电视剧|电影|剧|片)?(?:叫什么|是谁|演员)?$/);
  if (actClue && actClue[1]) {
    return {
      ...kinds, kind: 'character', seriesTitle: '', clue: actClue[1].trim(),
      askName: /叫什么|是谁|演员/.test(raw), title: actClue[1].trim(), personHint: '', form: rawForm,
    };
  }

  const s = raw.toLowerCase();
  for (const [name, words] of TYPE_WORDS) if (words.some((w) => s.includes(w))) kinds.types.push(name);
  for (const [name, words] of REGION_WORDS) if (words.some((w) => s.includes(w))) kinds.regions.push(name);
  for (const [name, words] of MOODS) if (words.some((w) => s.includes(w))) kinds.moods.push(name);

  // 年份过滤：只认「2024年 / 2024 科幻 / 2024以后」这种年份条件。
  // 「猎鹰1949」「请回答1988」「2046」里贴着片名的年份是片名的一部分，不能剥掉当成筛选条件。
  const ys = [];
  if (!yearAsTitle) for (const m of raw.matchAll(/(19|20)\d{2}/g)) {
    const before = raw[m.index - 1] || '';
    const after = raw[m.index + m[0].length] || '';
    const tail = raw.slice(m.index + m[0].length);
    if (after === '年') { ys.push(Number(m[0])); continue; }
    if (/[\u4e00-\u9fa5]/.test(before)) continue;
    if (!before && !after) continue;
    if (!before && /^\s*(?:以后|之后|后|起|以来|前|之前|科幻|悬疑|喜剧|动作|爱情|恐怖|剧情|战争|犯罪|动画|纪录|电影|电视剧|剧|片)/.test(tail)) { ys.push(Number(m[0])); continue; }
    if (!after || after === ' ') ys.push(Number(m[0]));
  }
  if (ys.length) {
    const decade = raw.match(/((?:19|20)\d0)\s*年代/);
    const y = Math.min(...ys);
    kinds.yearMin = y; kinds.yearMax = decade && Number(decade[1]) === y ? y + 9 : y;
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
  if (!form && /港片|港产片/.test(raw)) form = 'movie';

  // 去掉开头“我想看 / 帮我找一下”等，再拆「XX的YY」
  let body = raw.replace(/^\s*(?:我|俺|本人)?\s*(?:想|要|希望|想找)?\s*(?:看|找|搜|要)\s*(?:一下|点|部|个)?\s*/, '');
  body = body.replace(/^\s*(?:帮我|给我|帮忙|请)?\s*(?:找|搜|推荐|来)\s*(?:一下|点|部|个)?\s*/, '');
  if (!body) body = raw;
  let personHint = '';
  let rest = body;
  const dm = body.match(/^([\u4e00-\u9fa5A-Za-z·]{2,12})的(.+)$/);
  // 「XX的YY」只有当 XX 像人名时才算演员/导演线索；「下雨天适合看的悬疑电影」这种描述句不能把前六个字当人名。
  const dmName = dm ? dm[1] : '';
  const dmBad = /^(?:适合|全家|一家|小孩|儿童|高分|好看|最新|今年|最近|国产|港|日|韩|美|动画|科幻|悬疑|恐怖|喜剧|动作|爱情|犯罪|剧情|战争|纪录)/.test(dmName)
    || /适合|看的|看好|必看|爱看|喜欢|想看|热门|经典|高分|最新|老片|新片|系列|合集|片单/.test(dmName)
    || (dmName.length > 4 && !/[·A-Za-z]/.test(dmName));
  if (dm && !dmBad) {
    personHint = dmName.trim();
    rest = dm[2];
  } else if (!personHint) {
    // 「成龙《警察故事》」这种演员名和书名号直接连着的，也把片名拆出来按片名查
    const pq = body.match(/^([\u4e00-\u9fa5A-Za-z·]{2,4})\s*[《<「『“"]([^》>」』”"]{1,24})[》>」』”"]/);
    if (pq && pq[1].trim() && pq[2].trim()) {
      personHint = pq[1].trim();
      rest = pq[2].trim();
    }
  }
  const FORM_WORDS = ['电视剧', '连续剧', '动画片', '电影', '影片', '动漫', '番剧', '卡通', '作品', '片子', '剧集', '剧'];
  const FILLERS = [
    '我想看', '想看', '我要看', '想找', '帮我找', '帮我', '给我', '推荐', '有没有', '有什么',
    '那种', '类似', '好看', '高分', '以上', '左右', '最好看', '最好', '片名', '一下', '什么',
    '那部', '里面', '其中', '有个', '来点', '一部', '几部', '适合', '叫',
  ];
  const cleanBits = (s) => String(s || '').replace(/[，。！？、,.!?：:；;]/g, ' ').replace(/\s+/g, ' ').trim()
    .split(' ').filter((x) => x && !/^(?:的|看的|看的?片|片|看|一下|它)$/.test(x) && x.length >= 2).join(' ').trim();
  // 带「XX的YY」时单独留一份 YY 原词：像「周星驰的功夫」「成龙的警察故事」要拿去对具体片名，
  // 不能因为「功夫」也属于动作类型词就被当过滤词删光。
  const rawRest = rest.replace(/[《》<>「」『』“”"‘’']/g, ' ');
  let restBase = rawRest;
  for (const w of FORM_WORDS) restBase = restBase.split(w).join(' ');
  for (const w of FILLERS) restBase = restBase.split(w).join(' ');
  const workHint = personHint ? cleanBits(restBase) : '';
  let title = rawRest;
  // 去掉类型/地区/情绪词（只去完整词，不删单字，避免把「看不见的客人」削成「不见的客人」）
  for (const [, words] of TYPE_WORDS) for (const w of words) title = title.split(w).join(' ');
  for (const [, words] of REGION_WORDS) for (const w of words) title = title.split(w).join(' ');
  for (const [, words] of MOODS) for (const w of words) title = title.split(w).join(' ');
  for (const w of FORM_WORDS) title = title.split(w).join(' ');
  for (const w of FILLERS) title = title.split(w).join(' ');
  title = title.replace(/(?:19|20)\d{2}\s*年\s*(?:以后|之后|后|起|以来|前|之前)?/g, ' ');
  if (!yearAsTitle) title = title.replace(/(^|\s)(?:19|20)\d{2}(?:\s*(?:以后|之后|后|起|以来|前|之前))?(?=\s|$)/g, ' ');
  title = title.replace(/\d+(?:\.\d+)?\s*分(?:以上|以下的?|左右|的)?/g, ' ');
  // 剩下的纯语气尾巴（比如「适合全家看的科幻片」清理后只剩「看的」）
  title = cleanBits(title);
  if (!kinds.types.length && !kinds.regions.length && !kinds.moods.length && !title && !form) {
    // 全被过滤掉时回退原句主干，交给本地模糊包含
    title = cleanTitle(raw);
  }
  return {
    ...kinds,
    kind: personHint ? 'person' : 'search',
    personHint,
    workHint,
    form,
    title,
    seriesTitle: '',
    clue: '',
    askName: false,
  };
}

const AI_QUERY = require('./ai-find-query');
let _aiQueryParser = null;
function aiQueryParser() {
  if (!_aiQueryParser) {
    _aiQueryParser = AI_QUERY.createParser({ spokenCore, TYPE_WORDS, REGION_WORDS, MOODS, FORM_LABEL });
  }
  return _aiQueryParser;
}
function parseQuery(rawInput) { return aiQueryParser().parseQuery(rawInput); }
function describeIntent(intent) { return aiQueryParser().describeIntent(intent); }

function metaOf(SCRAPE, name) {
  try { return (SCRAPE && SCRAPE.get && SCRAPE.get(name)) || {}; } catch (e) { return {}; }
}
// 地区匹配：资料里常写成「中国香港」「中国大陆 中国香港」这种多地区串，不能只做全等比较。
function regionHit(wanted, region) {
  if (!wanted || !wanted.length || !region) return false;
  const parts = String(region).split(/[\s/、,，]+/).map((x) => x.trim()).filter(Boolean);
  const toks = parts.slice();
  parts.forEach((p) => { const q = p.replace(/^中国/, ''); if (q && q !== p) toks.push(q); });
  return wanted.some((w) => toks.some((t) => t === w || t.includes(w) || w.includes(t)));
}
function reasonOf(it, meta, intent, profile) {
  const parts = [];
  if (intent.similarTo) parts.push('像《' + intent.similarTo + '》');
  if (intent.types.length && meta.types && meta.types.some((t) => intent.types.includes(t))) parts.push(intent.types.filter((t) => meta.types.includes(t)).join('、'));
  if (intent.tags && intent.tags.includes('武侠') && meta.types && (meta.types.includes('武侠') || meta.types.includes('古装'))) parts.push('武侠');
  if (intent.regions.length && regionHit(intent.regions, meta.region)) parts.push(meta.region);
  if (intent.moods.length) parts.push(intent.moods.join('、'));
  if (meta.rate) parts.push('豆瓣 ' + meta.rate);
  if (profile && profile.dirWeights && profile.dirWeights[it.dir]) parts.push('你常看' + it.dir);
  if (!parts.length) parts.push(meta.types && meta.types.length ? meta.types.slice(0, 2).join('、') : (it.dir || '影视库'));
  return uniq(parts).join(' · ');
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

// ---------- 角色 / 系列名认片 ----------
// 像「燕双鹰」这种不是演员也不是单部片名的词，直接当片名去豆瓣查会查空。
// 这里改成：先在公开网页确认它是不是某个系列的角色，再拿网页里提到的片名/年份/主创
// 去豆瓣逐部核对（同名作品如《英雄》靠年份+张子健/钱雁秋区分），最后再认本地片库。
function splitPeople(seg) {
  const out = [];
  String(seg || '')
    .replace(/等?主演.*$/g, '')
    .replace(/^[，,、\s]+/, '')
    .split(/[、，,\s]+/)
    .forEach((x) => {
      const n = String(x || '').replace(/[等和与及]$/g, '').trim();
      if (/^[\u4e00-\u9fa5·]{2,4}$/.test(n)) out.push(n);
    });
  return out;
}
function extractClueEvidence(results, clue) {
  const seenRow = new Set();
  const rows = (results || []).map((x) => ({ text: (((x && x.title) || '') + ' ' + ((x && x.snippet) || '')).trim() }))
    .filter((x) => {
      if (!x.text || /^AI正在分析/.test(x.text) || !x.text.includes(clue)) return false;
      // 同一个网页可能被三个搜索词重复搜出来，按正文去重，避免一篇 SEO 垃圾文被算成多份证据
      const k = norm(x.text);
      if (!k || seenRow.has(k)) return false;
      seenRow.add(k);
      return true;
    });
  const people = new Set();
  const clueEsc = String(clue || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 第一遍先收集主创（导演 + 主演），第二遍再用主创给每条片名证据打分。
  // 只从「明确列片单/多部作品」的资料里收主创；单条问答卡片里常混着错误的「最佳答案」，不能让它污染主创名单。
  for (const row of rows) {
    const text = row.text;
    const bc = (text.match(/《[^》]{1,30}》/g) || []).length;
    const ls = /分别是|一共[六七八九\d]+部|系列电视剧|系列共有|第[一二三四五六七八九十\d]+部/.test(text);
    if (!ls) continue;
    for (const m of text.matchAll(/由?\s*([\u4e00-\u9fa5·]{2,4})\s*执导/g)) people.add(m[1]);
    for (const m of text.matchAll(/执导[：:，,、\s]*([^。；\n]{2,80}?)(?:等)?主演/g)) splitPeople(m[1]).forEach((n) => people.add(n));
    for (const m of text.matchAll(/主演[：:]\s*([^。；\n]{2,60})/g)) splitPeople(m[1]).forEach((n) => people.add(n));
    try {
      const reAct = new RegExp('([\\u4e00-\\u9fa5·]{2,4})\\s*(?:领衔)?(?:饰|饰演|扮演)\\s*' + clueEsc, 'g');
      for (const m of text.matchAll(reAct)) people.add(m[1]);
    } catch (e) { /* 忽略 */ }
  }
  const peopleArr = [...people];
  const titles = new Map();
  let order = 0;
  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const text = row.text;
    const hits = peopleArr.filter((p) => text.includes(p)).length;
    const bookCount = (text.match(/《[^》]{1,30}》/g) || []).length;
    const listSignal = /分别是|一共[六七八九\d]+部|系列电视剧|系列共有|第[一二三四五六七八九十\d]+部/.test(text);
    let cred = 0;
    // 明确列片单的句子（“一共六部，分别是《…》《…》”），或同一条资料里对上≥2 位主创，才算可信证据
    if (listSignal && bookCount >= 2) cred = 2;
    else if (peopleArr.length >= 2) cred = hits >= 2 ? 2 : 0;
    else if (peopleArr.length === 1) cred = hits >= 1 ? 2 : 0;
    else cred = listSignal ? 1 : 0;
    const addTitle = (raw, idx) => {
      if (!raw) return;
      let title = String(raw).replace(/[（(].*$/, '').replace(/系列$/g, '').trim();
      if (!title || title.length < 2 || title.length > 14) return;
      if (title === clue || title.includes(clue)) return; // 网页常把角色名本身写成《燕双鹰》，不是真片名
      if (/电视剧|电影|系列|作品|合集|全集|哪几部|几部|最佳答案|详情/.test(title)) return;
      const after = text.slice(idx, idx + 48);
      const closeAt = after.indexOf('》');
      const tail = closeAt >= 0 ? after.slice(closeAt + 1) : after;
      const ym = tail.match(/(?:[（(]\s*)?((?:19|20)\d{2})\s*年?/);
      const year = ym ? ym[1] : '';
      const key = titleKey(title);
      const old = titles.get(key);
      if (old) {
        old.count++;
        old.cred = Math.max(old.cred, cred);
        old.rows.add(rowIdx);
        if (!old.year && year) old.year = year;
      } else {
        titles.set(key, { title, year, count: 1, cred, order: order++, rows: new Set([rowIdx]) });
      }
    };
    // 完整的《片名》以及网页摘要截断的《片名...
    const reBook = /《([^》]{1,30}?)(?:》|\.\.\.|…)/g;
    let m;
    while ((m = reBook.exec(text))) addTitle(m[1], m.index);
    // 没打书名号的列举：第一部英雄(2001年),第二部猎鹰1949
    const reOrd = /第[一二三四五六七八九十\d]+部\s*([\u4e00-\u9fa5A-Za-z0-9·]{2,8})/g;
    while ((m = reOrd.exec(text))) addTitle(m[1], m.index);
  }
  return {
    titles: [...titles.values()].map((t) => ({ title: t.title, year: t.year, count: t.count, cred: t.cred, order: t.order, srcCount: t.rows.size }))
      .sort((a, b) => a.order - b.order),
    people: peopleArr.slice(0, 10),
  };
}

// 搜索引擎被验证码风控时（360 常按 IP 弹验证码）的兜底：读百度百科移动词条。
// 只在词条确实在讲「角色/系列」且「登场作品」列了片单时采用，普通词条（词典、单部作品）一律不认。
function htmlToPlainText(html) {
  return decodeEnt(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}
async function baikeClueSeries(clue, wantForm) {
  const name = String(clue || '').trim();
  if (!name) return [];
  try {
    const html = await withTimeout(getText('https://wapbaike.baidu.com/item/' + encodeURIComponent(name), 'https://baike.baidu.com/', 6500, MOBILE_UA), 7500, '');
    if (!html || /百度安全验证/.test(String(html).slice(0, 1500))) return [];
    const text = htmlToPlainText(html);
    if (!text || !text.includes(name)) return [];
    // 必须是角色/系列词条：有「登场作品」「饰演」「主人公」等硬信号，词典释义或单部作品页不算
    if (!/登场作品|饰演|扮演|主人公|系列电视剧|系列电影/.test(text)) return [];
    if (wantForm === 'tv' && !/登场作品|电视剧|剧集/.test(text)) return [];
    if (wantForm === 'movie' && !/登场作品|系列电影/.test(text)) return [];
    const out = [];
    const add = (raw) => {
      const t = String(raw || '').replace(/[（(].*$/, '').replace(/系列$/g, '').trim();
      if (!t || t.length < 2 || t.length > 14) return;
      if (t === name || t.includes(name)) return;
      if (/电视剧|电影|系列|作品|合集|全集|百科|角色|主人公/.test(t)) return;
      if (!out.some((x) => titleKey(x) === titleKey(t))) out.push(t);
    };
    // 只认信息栏「登场作品」直接列出的片单（例：燕双鹰 → 英雄 / 猎鹰1949 / 飞虎神鹰 / 孤岛飞鹰 / 大漠枪神 / 津门飞鹰）。
    // 不抓正文里所有《书名号》：角色词条里常顺带提演员的其他代表作（白眉大侠、甘十九妹），会混进系列片单。
    const dep = text.match(/登场作品\s+([\s\S]{2,160}?)\s+(?:主要成就|饰演者|配音|出生|性别|职业|毕业院校|代表作品|身高|体重|国籍|民族|经纪公司|主要荣誉|主要作品|别名)/);
    if (!dep) return [];
    dep[1].split(/[\s、，,；;\/]+/).forEach((s) => add(s));
    return out.slice(0, 10);
  } catch (e) { return []; }
}

async function resolveClueSeriesOnline(clue, form) {
  const name = String(clue || '').trim();
  if (!name || name.length < 2 || name.length > 12) return null;
  const wantForm = form === 'movie' ? 'movie' : 'tv';
  const cacheKey = norm(name) + '|' + wantForm;
  const cached = seriesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SERIES_TTL) return cached.value;
  const kindWord = wantForm === 'movie' ? '电影' : '电视剧';
  const qs = [
    `${name} ${kindWord} 哪几部`,
    `${name} ${kindWord} 系列`,
    `${name} 角色 演员 ${kindWord}`,
  ];
  const pages = await Promise.all(qs.map((q) => withTimeout(WEB.searchRaw(q, { timeoutMs: 8000, limit: 8 }), 9000, { results: [] })));
  const all = [];
  pages.forEach((p) => ((p && p.results) || []).forEach((x) => all.push(x)));
  // 网页已经明确把「《X》」当一部剧/电影来介绍（有导演/主演/播出信息，且没说是系列/角色），
  // 就别再把它往「系列角色」上认，否则一篇标题党 SEO 文（如硬说庆余年有四部神探狄仁杰）会带偏。
  try {
    const clueEsc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const selfRe = new RegExp('《\\s*' + clueEsc + '\\s*》');
    const selfWork = all.some((x) => {
      const text = ((x && x.title) || '') + ' ' + ((x && x.snippet) || '');
      return selfRe.test(text) && /执导|导演|主演|播出|开播|电视剧|电影/.test(text) && !/系列|饰演|扮演|几部|分别是|一共有/.test(text);
    });
    if (selfWork) return null;
  } catch (e) { /* 正则失败不影响原流程 */ }
  const ev = extractClueEvidence(all, name);
  const verified = await mapLimit(ev.titles.slice(0, 8), 4, async (c) => {
    const opts = { form: wantForm, year: c.year, people: ev.people, strictPeople: ev.people.length > 0 };
    const v = await withTimeout(lookupTitle(c.title, opts), 5200, null);
    if (v) {
      return {
        title: String(v.title || c.title),
        year: String(v.year || c.year || ''),
        rating: Number(v.rating) || 0,
        type: String(v.type || wantForm),
        cover: String(v.cover || ''),
        id: String(v.id || ''),
        isTv: String(v.type || wantForm) === 'tv',
        cardSubtitle: String(v.cardSubtitle || ''),
      };
    }
    // 豆瓣被限流时，退一步用公开网页里的证据：同一条资料里至少对上两位主创（或本身就明确是系列片单），
    // 且至少两份不同网页都提到这部片名；只有一篇孤证（常是 SEO 垃圾文）宁可不认，也不能乱推别的剧。
    const enough = (Number(c.srcCount) || 1) >= 2 && (ev.people.length ? c.cred >= 2 : c.cred >= 1);
    if (!enough) return null;
    return {
      title: c.title, year: c.year || '', rating: 0, type: wantForm,
      cover: '', id: '', isTv: wantForm === 'tv', cardSubtitle: '', fromWeb: true,
    };
  });
  const seen = new Set();
  const titles = verified.filter((x) => {
    if (!x || !x.title) return false;
    const k = titleKey(x.title) + '|' + (x.year || '');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // 360 搜索被验证码拦截或证据不足（不足 2 部）时，用百科「登场作品」补全；每部仍逐条拿豆瓣核对类型/年份
  if (titles.length < 2) {
    const have = new Set(titles.map((x) => titleKey(x.title)));
    const baike = (await baikeClueSeries(name, wantForm)).filter((t) => !have.has(titleKey(t)));
    if (baike.length) {
      const extra = await mapLimit(baike.slice(0, 8), 4, async (t) => {
        const v = await withTimeout(lookupTitle(t, { form: wantForm }), 5200, null);
        if (!v) return null;
        const typ = String(v.type || wantForm);
        if (wantForm === 'tv' && typ !== 'tv') return null;
        if (wantForm === 'movie' && typ !== 'movie') return null;
        return {
          title: String(v.title || t),
          year: String(v.year || ''),
          rating: Number(v.rating) || 0,
          type: typ,
          cover: String(v.cover || ''),
          id: String(v.id || ''),
          isTv: typ === 'tv',
          cardSubtitle: String(v.cardSubtitle || ''),
          fromBaike: true,
        };
      });
      extra.forEach((x) => {
        if (!x || !x.title) return;
        const k = titleKey(x.title) + '|' + (x.year || '');
        if (seen.has(k) || have.has(titleKey(x.title))) return;
        seen.add(k);
        have.add(titleKey(x.title));
        titles.push(x);
      });
    }
  }
  if (!titles.length) return null;
  // 系列作品按年份从早到晚排，避免多个搜索来源先后不同导致顺序忽前忽后
  titles.sort((a, b) => (Number(a.year) || 9999) - (Number(b.year) || 9999));
  const value = { clue: name, form: wantForm, titles, people: ev.people.slice(0, 4) };
  seriesCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

function localItemsForSeries(series, items, metaOfFn, clue) {
  const byKey = new Map();
  for (const it of items || []) {
    const k = titleKey(it && it.name);
    if (!k) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(it);
  }
  const out = [];
  const seen = new Set();
  for (const w of (series && series.titles) || []) {
    const hits = byKey.get(titleKey(w.title)) || [];
    for (const it of hits) {
      if (seen.has(String(it.id || it.name))) continue;
      seen.add(String(it.id || it.name));
      const meta = metaOfFn(it.name);
      const itYear = Number(meta.year) || yearOfName(it.name) || 0;
      if (w.year && itYear && Math.abs(Number(w.year) - itYear) > 1) continue;
      out.push(decorateItem(it, meta, {
        score: 100,
        watched: false,
        reason: uniq([
          `${clue}系列角色`,
          w.year ? w.year + ' 年' : '',
          w.rating ? '豆瓣 ' + w.rating : '',
          '对应作品',
        ]).join(' · '),
      }));
    }
  }
  return out;
}

// ── 非找片意图识别 ──────────────────────────────────────────────
// 「你好」「谢谢」「今天天气怎么样」这类话不能当成片名/人名去豆瓣乱查，
// 更不能把「天气」当成人名推 5 部无关作品。这里先做一层整句匹配的意图闸门：
// 只有整句确实就是寒暄/查天气/闲聊才拦，带片名、演员、「电影/电视剧」等找片线索的一律放行。
const CHAT_FILM_CUE = /[《》]|电影|电视剧|剧集|动画片|动漫|纪录片|综艺|美剧|韩剧|日剧|港剧|台剧|英剧|泰剧|国产剧|主演|导演|大结局/;
const CHAT_GREET_CORE = ['你好呀', '您好呀', '你好', '您好', '嗨嗨', '嗨', '哈喽', 'hello', 'hey', 'hi', '在吗', '在不在', '在么', '在嘛', '有人吗', '有人没', '早上好', '上午好', '中午好', '下午好', '晚上好', '早安'];
const CHAT_SOFT = ['呀', '啊', '哈', '呢', '哦', '嘛', '哟', '啦', '鸭', '哇', '吗', '呗', '咯', '喽', '哒'];
const CHAT_ACK_WORDS = ['好的', '好吧', '好滴', '好嘞', '行', '可以', '嗯', '嗯嗯', '哦', '哦哦', 'ok', 'okay'];
function chatStrip(s) {
  return String(s || '').trim().toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?~～…:：;；'"“”‘’（）()【】\[\]—\-]/g, '');
}
function chatConsumeAll(str, words, opts) {
  let x = str;
  let core = 0;
  for (let i = 0; i < 16 && x; i++) {
    const all = opts && opts.mods ? words.concat(opts.mods) : words;
    const hit = all.find((w) => x.startsWith(w) || x.endsWith(w));
    if (!hit) return false;
    if (words.indexOf(hit) >= 0) core++;
    x = x.startsWith(hit) ? x.slice(hit.length) : x.slice(0, -hit.length);
  }
  return !x && core > 0;
}
function chatIsThanks(t) {
  return /^(谢谢|谢谢你|谢谢您|谢谢啦|谢啦|谢了|多谢|多谢你|感谢|感谢你|辛苦了|辛苦啦|thanks|thankyou|thx|3q)(啦|了|哈|呀|啊|哦|你|您)*$/.test(t);
}
function chatIsBye(t) {
  return /^(再见|再见了|拜拜|拜拜了|下次见|走了|我走了|goodbye|byebye|bye)(啦|了|哈|呀|啊|哦|你|您)*$/.test(t);
}
function chatIsIdentity(t) {
  const x = t.replace(/^(请问|问一下|问下|我想问一下|我想问下)/, '');
  return /^(你是谁|你是谁呀|你叫什么|你叫什么名字|你是什么|你是干嘛的|你是干什么的|你是做什么的|你能做什么|你能帮我做什么|你能干嘛|你能干什么|你会什么|你会做什么|你怎么用|怎么用|如何使用|使用帮助|有什么功能|有啥功能|help)$/.test(x);
}
function detectChatIntent(raw) {
  const q = String(raw || '').trim();
  if (!q) return null;
  const t = chatStrip(q);
  if (!t) return null;
  const filmCue = CHAT_FILM_CUE.test(q);
  // 1) 寒暄/感谢/身份/告别：整句只能由这些词和语气词组成，避免误伤《你好，李焕英》《谢谢》《你是谁》这类真片名
  if (!filmCue) {
    if (chatConsumeAll(t, ['晚安'], { mods: CHAT_SOFT })) return { type: 'goodnight', label: '道晚安，不用找片' };
    if (chatConsumeAll(t, CHAT_GREET_CORE, { mods: CHAT_SOFT })) return { type: 'greeting', label: '先打个招呼' };
    if (chatIsThanks(t)) return { type: 'thanks', label: '道谢，不用找片' };
    if (chatIsIdentity(t)) return { type: 'identity', label: '问我是谁/能干嘛' };
    if (chatIsBye(t)) return { type: 'bye', label: '道别，不用找片' };
    if (chatConsumeAll(t, CHAT_ACK_WORDS, { mods: CHAT_SOFT })) return { type: 'ack', label: '应一声，不用找片' };
  }
  // 2) 查天气：带「电影/电视剧/书名号」的不拦（比如“下雨天适合看的悬疑电影”是真找片），《天气之子》这类片名也不拦
  if (!filmCue && !/天气之子|天气预爆/.test(t)) {
    const wWord = /天气|气温|温度|下雨|下雪|下冰雹|刮风|台风|雾霾|空气质量|冷不冷|热不热|带伞|紫外线|穿什么/;
    const wAsk = /怎么样|如何|多少|几度|会不会|要带伞|冷不冷|热不热|查一?下|查查|今天|明天|后天|现在|预报|吗|呢|穿什么|适合穿|有没有雨/;
    if (wWord.test(t) && wAsk.test(t)) return { type: 'weather', label: '查天气，不在找片范围' };
  }
  // 3) 其他明显不是找片的短请求
  if (!filmCue) {
    if (/^(讲|说|来|整|逗)(个|一个|段|一段)?笑话|逗我笑|讲笑话/.test(t)) return { type: 'joke', label: '要听笑话，不在找片范围' };
    if (/^(现在几点|现在什么时间|今天几号|今天星期几|今天周几|明天几号|明天星期几|今天是什么日子)/.test(t)) return { type: 'general', label: '问时间日期，不在找片范围' };
    if (/^(今天|中午|晚上|早上|早饭|午饭|晚饭)?吃什么/.test(t)) return { type: 'general', label: '问吃什么，不在找片范围' };
    if (/^(帮我)?(写|翻译|算|查)(一下|个)?(文案|文章|代码|翻译|股票|基金|汇率|机票|火车票|快递)/.test(t)) return { type: 'general', label: '不是找片请求' };
  }
  return null;
}
function chatReply(chat) {
  const chips = (arr) => arr.map((x) => ({ type: 'ask', q: x[0], label: x[1] || x[0] }));
  const pic = [['燕双鹰的电视剧'], ['周星驰的电影'], ['2024年科幻电影', '2024 年科幻片']];
  switch (chat.type) {
    case 'greeting':
      return { title: '你好，我在', text: '我是影视库的 AI 找片助手，专门帮你找片、认片。直接说片名、演员、角色或类型就行，比如“燕双鹰的电视剧”“周星驰的电影”“2024 年科幻片”。', actions: chips(pic) };
    case 'thanks':
      return { title: '不客气', text: '想看什么直接说片名、演员名或角色线索就行；刚才没找到的，可以点“加入想看”或“立即入库观看”。', actions: chips(pic.slice(0, 2)) };
    case 'identity':
      return { title: '我是影视库的 AI 找片助手', text: '我只负责帮你找片、认片：说片名、演员、角色、类型或年份都行，比如“燕双鹰的电视剧”“杨幂的电影”“2024 年科幻片”。', actions: chips(pic) };
    case 'bye':
      return { title: '好，想看片随时回来', text: '直接说片名、演员名或角色线索就行。', actions: [] };
    case 'goodnight':
      return { title: '晚安', text: '早点休息，想看片明天再来找我，说片名、演员名或角色线索就行。', actions: [] };
    case 'ack':
      return { title: '好', text: '想看什么直接说片名、演员名或角色线索就行。', actions: chips(pic.slice(0, 2)) };
    case 'weather':
      return { title: '我是找片助手，查不了天气', text: '天气可以看手机自带天气或浏览器搜索；我只负责在影视库里找片、认片，直接说片名、演员、角色或类型就行，比如“下雨天适合看的悬疑电影”。', actions: chips(pic.slice(0, 2)) };
    case 'joke':
      return { title: '我不会讲笑话，但会找好笑的片', text: '想轻松一下，可以试试“喜剧电影”或“周星驰的电影”；直接说片名、演员名也行。', actions: chips([['周星驰的电影'], ['喜剧电影']]) };
    default:
      return { title: '这个不在我的范围里', text: '我只负责在影视库里找片、认片；直接说片名、演员、角色或类型就行，比如“燕双鹰的电视剧”“2024 年科幻片”。', actions: chips(pic) };
  }
}

function createEngine(ctx) {
  const { SCRAPE, META, REL, findWithFix, WATCH } = ctx || {};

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
      // 「哪吒」这种不是人名：标签结果里一堆片名都以它开头（哪吒闹海 / 哪吒传奇 / 哪吒之魔童降世），
      // 不能因为 celebrityOf 被限流就把它当演员去挑一堆无关作品。
      const prefixHits = tag.slice(0, 8).filter((w) => { const tk = titleKey(w.title); return tk && tk !== key && tk.startsWith(key); }).length;
      if (prefixHits >= 2) return null;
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

  function baseTitleOf(name) {
    let t = '';
    try { if (SCRAPE && typeof SCRAPE.splitName === 'function') t = (SCRAPE.splitName(name).title || '').trim(); } catch (e) { t = ''; }
    if (!t) t = cleanTitle(name);
    t = String(t || '').replace(/^(?:4K原盘|4K|蓝光原盘|原盘|1080P|2160P)\s*/i, '');
    t = t.replace(/[._\-]+$/g, '').trim();
    return t || cleanTitle(name);
  }
  function itemFormOf(it, meta) {
    const dir = String((it && it.dir) || '');
    if (/动画/.test(dir)) return 'anime';
    if (/剧集|电视剧|短剧|番剧/.test(dir)) return 'tv';
    if (/电影|原盘/.test(dir)) return 'movie';
    if (!meta) return '';
    if (meta.isTv === true) return 'tv';
    if (meta.isTv === false) return 'movie';
    if (Array.isArray(meta.types) && meta.types.includes('动画')) return /电影/.test(dir) ? 'movie' : 'anime';
    return '';
  }
  function formHit(wanted, actual, meta) {
    if (!wanted) return true;
    if (!actual) return true; // 没有目录信息时不硬拦
    if (wanted === 'anime') return actual === 'anime' || !!(meta && Array.isArray(meta.types) && meta.types.includes('动画'));
    return actual === wanted;
  }
  function splitRegionList(region) {
    return String(region || '').split(/[\s/、,，]+/).map((x) => x.trim()).filter(Boolean);
  }
  async function resolveSeed(intent, items) {
    const want = String(intent.similarTo || '').trim();
    if (!want) return null;
    const key = titleKey(want);
    let localMeta = null;
    let localYear = '';
    for (const it of items) {
      if (!it || !it.name) continue;
      const baseKey = titleKey(baseTitleOf(it.name));
      if (baseKey === key || titleKey(cleanTitle(it.name)) === key) {
        const m = metaOfFn(it.name);
        if (m && ((Array.isArray(m.types) && m.types.length) || m.year)) {
          localMeta = m;
          localYear = String(m.year || yearOfName(it.name) || '');
          break;
        }
      }
    }
    let info = null;
    if (!localMeta || !Array.isArray(localMeta.types) || !localMeta.types.length) {
      info = await withTimeout(subjectInfo(want, { form: intent.form || '' }), 6500, null);
    }
    const genres = uniq([
      ...(Array.isArray(info && info.genres) ? info.genres : []),
      ...(localMeta && Array.isArray(localMeta.types) ? localMeta.types : []),
    ]);
    let region = (localMeta && localMeta.region) || '';
    if (!region && info && info.cardSubtitle) region = String(info.cardSubtitle).split('/')[0].trim();
    const year = (info && info.year) || localYear || (localMeta && localMeta.year) || 0;
    return {
      title: want,
      canonicalTitle: String((info && info.title) || want),
      genres, region, year, online: !!info,
    };
  }

  function scoreLocal(q, intent, items, profile, watched, opts) {
    const o = opts || {};
    const seed = o.seed || null;
    const descriptive = !!intent.descriptive;
    const qn = norm(o.qn !== undefined ? o.qn : (descriptive ? '' : intent.title));
    const seedGenres = seed && Array.isArray(seed.genres) ? seed.genres.filter(Boolean) : [];
    const seedTitle = seed ? String(seed.canonicalTitle || seed.title || '') : '';
    const seedMartial = !!(seed && (/^(?:功夫|叶问|黄飞鸿|霍元甲|少林|咏春|太极|一代宗师|精武门|杀破狼|导火线|龙虎门|功夫之王)/.test(seedTitle)
      || seedGenres.includes('武侠') || seedGenres.includes('古装')));
    const wantMartial = (Array.isArray(intent.tags) && intent.tags.includes('武侠')) || seedMartial;
    const moodHits = {
      '轻松': ['喜剧', '动画', '家庭'], '烧脑': ['悬疑', '科幻', '犯罪'],
      '刺激': ['动作', '犯罪', '惊悚', '冒险', '战争'], '治愈': ['动画', '家庭', '剧情'],
      '感动': ['爱情', '剧情'], '适合孩子': ['动画', '家庭', '儿童'],
      '全家': ['动画', '家庭', '喜剧'],
    };
    const needStrong = !!(qn || intent.types.length || intent.regions.length || intent.moods.length || seedGenres.length || wantMartial);
    const excludeTitles = (intent.excludeTitles || []).map((x) => norm(x)).filter(Boolean);
    const onlySimilar = !intent.types.length && !intent.moods.length && !intent.regions.length && !qn;
    const scored = [];
    for (const it of items) {
      if (!it || !it.name) continue;
      const meta = metaOfFn(it.name);
      const types = Array.isArray(meta.types) ? meta.types : [];
      const year = Number(meta.year) || yearOfName(it.name);
      const rateNum = Number(meta.rate) || 0;
      const baseKey = titleKey(baseTitleOf(it.name));
      if (excludeTitles.some((x) => baseKey === x)) continue;
      if ((intent.excludeTypes || []).some((t) => types.includes(t) || it.dir === t)) continue;
      if ((intent.excludeRegions || []).some((r) => meta.region && regionHit([r], meta.region))) continue;
      if ((intent.excludeMoods || []).some((m) => (moodHits[m] || []).some((t) => types.includes(t)))) continue;
      if ((intent.moods.includes('全家') || intent.moods.includes('适合孩子'))
        && (types.includes('恐怖') || types.includes('犯罪') || types.includes('战争') || types.includes('惊悚'))) continue;
      if (intent.ratingMin && rateNum < intent.ratingMin) continue;
      if (year && ((intent.yearMin && year < intent.yearMin) || (intent.yearMax && year > intent.yearMax))) continue;
      if (!formHit(intent.form || '', itemFormOf(it, meta), meta)) continue;
      let score = 0;
      let strong = false;
      const nameKey = norm(it.name);
      if (qn) {
        const titleHit = nameKey.includes(qn) || !!(meta.title && norm(meta.title).includes(qn));
        if (!descriptive && !titleHit) continue;
        if (titleHit) { score += 60; strong = true; if (nameKey === qn || titleKey(baseTitleOf(it.name)) === qn) score += 25; }
      }
      if (intent.types.length) {
        const hit = types.filter((t) => intent.types.includes(t));
        if (!hit.length) continue;
        // 口语描述同时要两个类型（如“警匪枪战”=动作+犯罪）时，描述型推荐要求都沾边，避免只沾一个就混进来
        if (descriptive && intent.types.length >= 2 && hit.length < intent.types.length) continue;
        score += 14 * hit.length; strong = true;
      }
      if (intent.regions.length) {
        if (!meta.region || !regionHit(intent.regions, meta.region)) continue;
        // 点明港片/台片/韩片等地区时，要求第一出品地区对得上，排除美国主导的合拍片
        const specific = intent.regions.filter((r) => ['香港', '台湾', '澳门', '韩国', '日本', '美国', '英国', '泰国', '印度', '法国', '德国'].includes(r));
        if (specific.length) {
          const lead = splitRegionList(meta.region)[0].replace(/^中国/, '');
          if (!specific.some((r) => lead === r)) continue;
        }
        score += 10; strong = true;
      }
      if (wantMartial) {
        if (!types.includes('动作') && !types.includes('武侠') && !types.includes('古装') && !types.includes('犯罪')) continue;
        if (!types.includes('武侠') && !types.includes('古装') && (types.includes('奇幻') || types.includes('科幻'))) continue; // 纯超英/奇幻大片不算武打片
        if (!intent.types.includes('动画') && !seedGenres.includes('动画') && (types.includes('动画') || types.includes('儿童'))) continue;
        strong = true;
        if (types.includes('武侠')) score += 14;
        if (types.includes('古装')) score += 5;
        if (meta.region && regionHit(['国产', '中国大陆', '中国香港', '台湾'], meta.region)) score += 6;
        if (meta.region && /^(?:中国|港|台)/.test(splitRegionList(meta.region)[0] || '')) score += 5;
        if (!intent.types.includes('动画') && !seedGenres.includes('动画') && types.includes('动画')) score -= 18;
        if (types.includes('儿童') || types.includes('家庭')) score -= 14;
        if (types.includes('奇幻') || types.includes('科幻')) score -= 5;
        if (types.includes('惊悚') || types.includes('犯罪') || types.includes('喜剧')) score += 3;
      }
      if (seedGenres.length) {
        const simHit = types.filter((t) => seedGenres.includes(t));
        if (simHit.length) { score += 9 * Math.min(3, simHit.length); strong = true; }
        else if (onlySimilar) continue;
        if (seed.region && meta.region && regionHit(splitRegionList(seed.region), meta.region)) {
          const sList = splitRegionList(seed.region);
          const mLead = splitRegionList(meta.region)[0] || '';
          const leadSame = mLead && sList.some((x) => x && x.replace(/^中国/, '') === mLead.replace(/^中国/, ''));
          score += leadSame ? 6 : 2;
        }
      }
      if (intent.yearMin || intent.yearMax) { if (year) score += 3; }
      if (intent.ratingMin && rateNum >= intent.ratingMin) score += 12;
      if (intent.moods.length) {
        let moodMatched = false;
        for (const m of intent.moods) {
          if ((moodHits[m] || []).some((t) => types.includes(t) || it.dir === t)) {
            score += 7; strong = true; moodMatched = true;
          }
        }
        if (!moodMatched && !intent.types.length && !qn && !seedGenres.length && !wantMartial) continue;
        if (intent.moods.includes('全家') || intent.moods.includes('适合孩子')) {
          if (types.includes('恐怖') || types.includes('犯罪') || types.includes('战争') || types.includes('惊悚')) score -= 20;
          if (types.includes('动作')) score -= 12; // 纯爽片/暴力动作不适合“全家/小孩”场景
          if (types.includes('动画') || types.includes('家庭')) score += 6;
        }
      }
      if (profile) {
        const key = WATCH && WATCH.keyOf ? WATCH.keyOf(it.name) : norm(it.name);
        if (watched.has(key)) score -= 12;
        if (profile.dirWeights && profile.dirWeights[it.dir]) score += Math.min(8, profile.dirWeights[it.dir]);
      }
      if (rateNum) score += rateNum * 1.8;
      if (rateNum && rateNum < 6) score -= 10;
      if (!needStrong && !score) score += 1;
      if (score > 0 && (!needStrong || strong)) {
        scored.push(decorateItem(it, meta, { score, reason: reasonOf(it, { ...meta, types }, intent, profile) }));
      }
    }
    scored.sort((a, b) => b.score - a.score || (Number(b.rate) || 0) - (Number(a.rate) || 0));
    const used = new Set();
    const unique = [];
    for (const it of scored) {
      const k = titleKey(baseTitleOf(it.name)) || norm(it.name);
      if (!k || used.has(k)) continue;
      used.add(k);
      unique.push(it);
    }
    return unique;
  }
  function metaOfFn(name) {
    const m = metaOf(SCRAPE, name) || {};
    let extra = null;
    try { extra = META && META.peek ? META.peek(name) : null; } catch (e) { extra = null; }
    if (!extra) return m;
    const merge = { ...extra, ...m };
    if (!m.region && extra.region) merge.region = extra.region;
    if ((!Array.isArray(m.types) || !m.types.length) && Array.isArray(extra.types) && extra.types.length) merge.types = extra.types;
    if (!m.rate && extra.rate) merge.rate = extra.rate;
    return merge;
  }

  // 角色名/系列名（如「燕双鹰」）→ 认成系列里的多部作品，而不是硬当成一部片名。
  async function runClueSeries({ intent, clue, form, items, mark }) {
    const name = String(clue || intent.title || '').trim();
    const wantForm = form || intent.form || '';
    mark('clue', `查“${name}”是哪部/哪些剧`, 'active', '先确认是不是角色名或系列名');
    const series = await withTimeout(resolveClueSeriesOnline(name, wantForm), 18000, null);
    if (!series) {
      mark('clue', `查“${name}”是哪部/哪些剧`, 'fail', '公开资料里没对出这个角色或系列');
      return null;
    }
    const local = localItemsForSeries(series, items, metaOfFn, name);
    const formWord = series.form === 'movie' ? '电影' : '电视剧';
    const brief = series.titles.slice(0, 4).map((x) => `《${x.title}》`).join('、') + (series.titles.length > 4 ? ' 等' : '');
    mark('clue', `查“${name}”是哪部/哪些剧`, 'done', `不是单部片名，是系列角色，共 ${series.titles.length} 部${formWord}：${brief}`);
    mark('library', '翻自家片库', 'done', local.length ? `找到 ${local.length} 部，可直接播` : '库里暂时没有这个系列');

    const localSet = new Set(local.map((x) => titleKey(cleanTitle(x.name))));
    const shortlist = series.titles
      .filter((w) => !localSet.has(titleKey(w.title)))
      .slice(0, 8)
      .map((w) => ({ title: w.title, year: w.year || '', rating: w.rating || 0, type: w.type || series.form, cover: w.cover || '' }));
    const names = series.titles.map((w) => `《${w.title}》`).join('、');
    const who = series.people.length ? `（公开资料提到的导演/主演：${series.people.slice(0, 3).join('、')}）` : '';
    const answerTitle = `“${name}”不是一部${formWord}，是 ${series.titles.length} 部${formWord}里的系列角色`;
    let answerSub = `你说的“${name}”不是单部片名${who}，跟它相关的${formWord}一共 ${series.titles.length} 部：${names}。`;
    if (local.length) {
      answerSub += `你库里已经有 ${local.length} 部，点一下直接播；` + (shortlist.length ? '其余的在下面，可点「立即入库观看」或「加入想看」。' : '');
    } else {
      answerSub += `你库里暂时没有，点下面「立即入库观看」马上找片入库播放，或点「加入想看」让每日推荐自动找。`;
    }
    return {
      ok: true,
      kind: 'series',
      intent: { ...intent, kind: 'series', title: name, form: series.form, seriesTitle: '' },
      person: null,
      series: { name, form: series.form, people: series.people, titles: series.titles.map((w) => ({ title: w.title, year: w.year || '', rating: w.rating || 0, type: w.type || '' })) },
      answer: { title: answerTitle, text: answerSub },
      items: local.slice(0, 8),
      shortlist,
      web: [], webTitle: '', webTimeout: false, webTried: true,
      miss: null,
      actions: [],
      msg: answerSub,
    };
  }

  async function runCharacterClue({ intent, items, mark }) {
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
    // 找片只作为播放入口：不在对话里拉资源站磁力；本地没有的引导加入想看，交给每日推荐自动找。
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
        answerSub = `“${clue}”对应的是${charName}${actorName ? '（' + actorName + ' 饰）' : ''}，出自${yr ? yr + ' 年' : ''}《${canonicalSeries}》${alias && alias !== canonicalSeries ? '（也叫《' + alias + '》）' : ''}。你库里已有这一部，点一下就能直接播。`;
      } else {
        answerSub = `“${clue}”对应角色是${charName}${actorName ? '，' + actorName + ' 饰演' : ''}，出自《${canonicalSeries}》${alias && alias !== canonicalSeries ? '（也叫《' + alias + '》）' : ''}。你库里暂时没有这一部，点下面「立即入库观看」马上找片入库播放，或点「加入想看」让每日推荐接着找。`;
      }
    } else {
      answerSub = `没能在公开资料里直接对出“${clue}”的角色名；先列出《${canonicalSeries}》相关条目，你也可以换个角色特征再问一次。`;
    }
    const actions = [];
    if (!matched.length) {
      actions.push({ type: 'now', title: canonicalSeries, label: '立即入库观看' });
      actions.push({ type: 'want', title: canonicalSeries, label: '加入想看，每天自动找' });
    }
    return {
      ok: true, kind: 'character',
      intent: { ...intent, types: [], regions: [], moods: [] },
      person: null,
      answer: { title: answerTitle, text: answerSub },
      items: matched,
      shortlist: [],
      web, webTitle, webTimeout, webTried: false,
      miss: null,
      actions,
      msg: answerSub,
    };
  }

  async function runPerson({ intent, person, items, profile, watched, mark }) {
    const form = intent.form || '';
    const formLabel = FORM_LABEL[form] || '';
    const wantTitle = String(intent.workHint || '').trim();
    let specific = false;
    mark('person', `查${person.name}的作品`, 'active', '正在整理口碑靠前的作品');
    let candidates = await classifyPersonWorks(person, form, items, 10);
    if (wantTitle) {
      // 「成龙的警察故事」「周星驰的功夫」这种明确带了片名的，只在本人作品里找这一部；
      // 若这个词只是类型/地区词（如「周星驰的喜剧」）就继续按全部代表作推；否则交回普通片名查找兜底。
      const wk = norm(wantTitle);
      const exact = candidates.filter((w) => w.key === wk || norm(w.title) === wk);
      const near = candidates.filter((w) => norm(w.title).includes(wk) || wk.includes(norm(w.title)));
      if (exact.length || near.length) {
        candidates = exact.length ? exact : near;
        specific = true;
      } else if (!intent.types.length && !intent.moods.length && !intent.regions.length) {
        return null;
      }
    }
    const localItems = matchLocalByWorks(candidates, items, person, metaOfFn, form);
    const localKeys = new Set(localItems.map((x) => titleKey(x.name)));
    const shortlistAll = candidates.filter((w) => !localKeys.has(w.key) && w.key);
    const shortlist = shortlistAll.slice(0, 6).map((w) => ({
      title: w.title, year: w.year || '', rating: w.rating || 0, type: w.resolvedType || '',
    }));
    mark('person', `查${person.name}的作品`, 'done',
      `${candidates.length} 部${formLabel || '作品'}${localItems.length ? '，库里已有 ' + localItems.length + ' 部' : ''}`);
    mark('library', '翻自家片库', 'done', localItems.length ? `找到 ${localItems.length} 部` : `库里没有${formLabel || '相关作品'}`);

    // 短名单只展示豆瓣资料，不拉磁力；库里能直接播的放 items，库里没有的让用户加入想看。
    const web = [];
    const webTimeout = false;
    const webTitle = '';
    const formWord = formLabel || '作品';
    let titleText = specific ? `${person.name}《${wantTitle}》` : `${person.name}的${formWord}`;
    let answerSub = '';
    if (localItems.length) {
      const names = localItems.slice(0, 3).map((x) => `《${cleanTitle(x.name)}》`).join('、');
      answerSub = `你库里已经有${names}，点一下直接播。`;
      if (shortlist.length) answerSub += `另外《${shortlist.slice(0, 3).map((x) => x.title).join('》《')}》等库里没有，可点「立即入库观看」马上找片入库，或点「加入想看」让每日推荐接着找。`;
    } else if (shortlist.length) {
      answerSub = `库里暂时没有${person.name}的${formWord}，下面按口碑挑了 ${shortlist.length} 部，可点「立即入库观看」马上找片入库播放，或点「加入想看」让每日推荐接着找片。`;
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
      web, webTitle, webTimeout, webTried: false,
      miss: null, actions,
      msg: answerSub,
    };
  }

  async function runSearch({ intent, items, profile, watched, mark }) {
    const descriptive = !!intent.descriptive;
    const desc = describeIntent(intent);
    const hasAny = !!(intent.title || intent.similarTo || intent.types.length || intent.regions.length || intent.moods.length
      || (intent.tags && intent.tags.length) || intent.form || intent.yearMin || intent.yearMax || intent.ratingMin
      || (intent.excludeTitles && intent.excludeTitles.length) || (intent.excludeTypes && intent.excludeTypes.length)
      || (intent.excludeRegions && intent.excludeRegions.length) || (intent.excludeMoods && intent.excludeMoods.length));
    if (!hasAny) {
      mark('library', '翻自家片库', 'skip', '这句话里没听出具体要找什么片');
      const msg = '直接说片名、演员名，或者说“武打片，刺激一点”“像《功夫》那样，但不要《功夫》”。';
      return {
        ok: true, kind: 'search', intent, person: null,
        answer: { title: '我还没听出你想找什么', text: msg },
        items: [], shortlist: [], web: [], webTitle: '', webTimeout: false, webTried: false,
        miss: null, actions: [], msg,
      };
    }

    let seed = null;
    if (intent.similarTo) {
      mark('similar', `拿《${intent.similarTo}》当参照`, 'active', '看看它是什么类型、什么地区的片');
      seed = await resolveSeed(intent, items);
      const seedBits = seed ? uniq([
        ...(seed.genres || []).slice(0, 3),
        ...splitRegionList(seed.region).slice(0, 2),
        seed.year ? seed.year + ' 年' : '',
      ]).slice(0, 5) : [];
      if (seed && seedBits.length) mark('similar', `拿《${intent.similarTo}》当参照`, 'done', seedBits.join(' · '));
      else mark('similar', `拿《${intent.similarTo}》当参照`, 'skip', '没查到这部参照片的资料，先按你说的类型/氛围找');
    }
    const qn = norm(descriptive ? '' : intent.title);
    const scored = scoreLocal(intent.q, intent, items, profile, watched, { qn, seed });
    const local = scored.slice(0, descriptive ? 8 : 12);
    mark('library', '翻自家片库', 'done', local.length ? `按条件挑了 ${local.length} 部` : (intent.title ? `没找到「${intent.title}」` : (desc ? '没有完全符合的' : '没有特别贴的条目')));

    let web = [];
    let webTimeout = false;
    let webTitle = '';
    let miss = null;
    const webTried = false;
    const hasTitle = !descriptive && !!String(intent.title || '').trim();
    if (hasTitle && !local.length) {
      mark('title', '核对片名资料', 'active', `确认《${intent.title}》是什么作品`);
      const info = await withTimeout(subjectInfo(intent.title, { form: intent.form || '' }), 9000, null);
      // 豆瓣查不到单部片名时，这个词很可能是角色名/系列名（如「燕双鹰」），再走一次在线系列认片
      if (!info && !intent.types.length && !intent.regions.length && !intent.moods.length && String(intent.title).length <= 10) {
        mark('title', '核对片名资料', 'skip', '豆瓣没有这个名字，换个方向查角色/系列');
        const seriesResult = await runClueSeries({ intent, clue: intent.title, form: intent.form || '', items, mark });
        if (seriesResult) return seriesResult;
      } else {
        const metaKind = info ? (info.genres && info.genres.includes('动画') ? '动画' : (info.episode ? '剧集' : '电影')) : '';
        mark('title', '核对片名资料', info ? 'done' : 'skip', info
          ? `${info.year || '年份未知'}${info.episode ? ' · ' + info.episode + ' 集' : ''}${metaKind ? ' · ' + metaKind : ''}`
          : '豆瓣也没查到这个名字');
        if (info) {
          miss = {
            title: info.title || intent.title,
            year: info.year || '',
            episode: info.episode || '',
            genres: info.genres || [],
            kind: metaKind,
            poster: info.cover || info.img || '',
          };
        }
      }
    }

    let answerTitle = '';
    let answerSub = '';
    if (local.length) {
      if (descriptive) {
        const exBits = [];
        if (intent.excludeTitles && intent.excludeTitles.length) exBits.push(`避开了《${intent.excludeTitles.join('》《')}》`);
        if (intent.excludeTypes && intent.excludeTypes.length) exBits.push(`避开了${intent.excludeTypes.join('/')}`);
        if (intent.excludeMoods && intent.excludeMoods.length) exBits.push(`避开了${intent.excludeMoods.join('、')}`);
        const seedGenres = seed && Array.isArray(seed.genres) ? seed.genres : [];
        const seedTitle = seed ? String(seed.canonicalTitle || '') : '';
        const wantMartial = (intent.tags || []).includes('武侠') || /^(?:功夫|叶问|黄飞鸿|霍元甲|少林|咏春|太极|一代宗师|精武门|杀破狼|导火线|龙虎门)/.test(seedTitle)
          || seedGenres.includes('武侠') || seedGenres.includes('古装');
        const hasWuxia = local.some((x) => (x.types || []).some((t) => t === '武侠' || t === '古装'));
        let how = desc ? `照“${desc}”挑的` : '按你的描述挑的';
        if (exBits.length) how += '，' + exBits.join('，');
        if (wantMartial && !hasWuxia && intent.form === 'movie') how += '；你库里没有纯功夫片，先挑了打斗多、偏硬核的动作片';
        answerTitle = `照这个口味挑了 ${local.length} 部`;
        answerSub = `${how}，按贴合度和口碑排了前 ${local.length} 部，点一下就能直接播。`;
      } else {
        answerTitle = `从你库里找到 ${local.length} 部`;
        answerSub = desc ? `按“${desc}”找的，点一下就能直接播放。` : '按你的说法，从你库里挑了这些，点一下就能直接播放。';
      }
    } else if (miss) {
      answerTitle = `库里没有《${miss.title}》`;
      answerSub = `《${miss.title}》${miss.year ? '（' + miss.year + ' 年' + (miss.episode ? '，' + miss.episode + ' 集' : '') + (miss.kind ? miss.kind : '') + '）' : ''}不在你库里，点下面「立即入库观看」马上找片入库播放，或点「加入想看」让每日推荐接着找。`;
    } else if (hasTitle) {
      answerTitle = `没查到《${intent.title}》这部作品`;
      answerSub = `豆瓣和公开片名库里都没对上这个片名，可能名字不准确或还没收录，所以先不乱给你推别的片。换个准确片名、演员名或角色线索再试试。`;
    } else if (descriptive) {
      answerTitle = '库里没找到很贴的';
      answerSub = `按“${desc || '你的描述'}”翻了一遍，你库里暂时没有能直接播的；可以少说一个条件，或者换个说法再找。`;
    } else {
      answerTitle = '库里没找到很贴的';
      answerSub = '可以再说具体一点，比如带片名、演员名，或者说“科幻 / 悬疑 / 适合全家看”。';
    }

    const actions = [];
    if (miss) {
      actions.push({ type: 'now', title: miss.title, label: '立即入库观看' });
      actions.push({ type: 'want', title: miss.title, label: '加入想看，每天自动找' });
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
    const chat = detectChatIntent(q);
    if (chat) {
      const cr = chatReply(chat);
      mark('understand', '听懂你的话', 'done', chat.label || '不是找片请求');
      return {
        ok: true,
        kind: 'chat',
        chat: chat.type,
        intent: { q, kind: 'chat', rawForm: q, form: '', title: '', personHint: '', types: [], regions: [], moods: [] },
        answer: { title: cr.title, text: cr.text },
        items: [],
        shortlist: [],
        web: [],
        webTitle: '',
        webTimeout: false,
        webTried: false,
        miss: null,
        actions: cr.actions,
        msg: cr.text,
        steps,
      };
    }
    const intent = parseQuery(q);
    intent.q = q;
    let kindLabel = '';
    if (intent.kind === 'character') {
      kindLabel = intent.seriesTitle
        ? `找《${intent.seriesTitle}》里“${intent.clue}”那部`
        : `找“${intent.clue}”演的角色出自哪部剧`;
    } else if (intent.descriptive) {
      const desc = describeIntent(intent);
      kindLabel = desc ? '找 ' + desc : '按你的描述从库里挑';
    } else {
      const bits = [intent.title || '', intent.personHint || '', FORM_LABEL[intent.form] || '', intent.types.join('、')].filter(Boolean);
      kindLabel = bits.length ? '找 ' + uniq(bits).join(' · ') : '按你的描述从库里挑';
    }
    mark('understand', '听懂你的话', 'done', kindLabel);

    let result;
    if (intent.kind === 'character') {
      if (!intent.seriesTitle) {
        // 「那个演燕双鹰的电视剧」：先按角色名查系列
        result = await runClueSeries({ intent, clue: intent.clue, form: intent.form || '', items, mark });
        if (!result) {
          const answerSub = `没查到“${intent.clue}”这个角色出自哪部${FORM_LABEL[intent.form] || '影视剧'}；可以换个演员名或直接说片名试试。`;
          result = { ok: true, kind: 'character', intent, person: null, answer: { title: `没认出“${intent.clue}”这个角色`, text: answerSub }, items: [], shortlist: [], web: [], webTitle: '', webTimeout: false, webTried: true, miss: null, actions: [], msg: answerSub };
        }
      } else {
        result = await runCharacterClue({ intent, items, mark });
      }
    } else {
      // 2) 演员/导演？显式「XX的」或短名字才去豆瓣确认，避免每个片名都多等一次
      let personName = intent.personHint || '';
      let tryPerson = !intent.quoted && (!!personName || (!!intent.title && intent.title.length <= 4 && !/^\d{4}$/.test(intent.title) && !intent.types.length && !intent.regions.length && !intent.moods.length));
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
          mark('person', `查${n}的作品`, 'skip', '不是演员/导演，继续确认是不是角色或系列名');
        }
      }
      if (person) {
        result = await runPerson({ intent, person, items, profile, watched, mark });
        if (!result) {
          // 名字对上了人，但明确要的那部片不在前 10 部代表作里：按片名重新查，不硬塞别的作品。
          const wanted = { ...intent, kind: 'search', title: intent.workHint || intent.title, workHint: '', personHint: '' };
          result = await runSearch({ intent: wanted, items, profile, watched, mark });
        }
      } else if (personName && !intent.quoted) {
        // 「燕双鹰的电视剧」：X 不是演员，先查 X 是不是系列角色；查不到再按普通片名兜底
        result = await runClueSeries({ intent, clue: personName, form: intent.form || '', items, mark });
        if (!result) result = await runSearch({ intent: { ...intent, title: personName, personHint: '' }, items, profile, watched, mark });
      } else {
        // 如果刚才把「XX的YY」里的 XX 当成了人名但没查到，title 可能只剩 YY；用原句里拆出来的完整线索补一下
        result = await runSearch({ intent, items, profile, watched, mark });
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

module.exports = { createEngine, parseQuery, subjectInfo, _internal: { extractClueEvidence, resolveClueSeriesOnline, lookupTitle, detectChatIntent } };