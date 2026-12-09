'use strict';
/*
 * 评论口碑判定（每日热门的第二道筛子）
 *
 * 这一层只做一件事：把「排行榜上的分数」和「人看完之后的说法」分开。
 *   - 豆瓣：评分仍然拿来做发现，但不再直接当结论；短评用来判断真实口碑。
 *   - B 站：搜索相关视频，抓评论区，不看播放量当口碑。
 *   - 网页搜索：服务端直接请求公开搜索结果，拿影评/观众反馈做第三维旁证；
 *              不启动浏览器、不弹窗、不 spawn 子进程。
 *
 * 判定门槛（不是看一两条）：
 *   - 有效评论 >= 12 条，差评 >= 8 条，且差评率 >= 60%  → 口碑翻车，直接不进推荐
 *   - 有效评论 >= 12 条，好评 >= 8 条，且好评率 >= 60%  → 口碑好
 *   - 评论不够 12 条                                  → 样本不足，只标注，不封杀
 *   - 豆瓣 >= 8.5 但评论翻车                          → 额外标「评分与评论背离」
 * 网页搜索单独计数：搜索侧明显偏负而评论偏正时，只降为「口碑有争议」，
 * 不直接封杀；搜索侧样本同样要求 >= 6 条，避免一两条摘要就下结论。
 */
const fs = require('fs');
const P = require('./paths');
const WEB = require('./websearch');

const F_CACHE = P.p('cache', 'reputation-cache.json');
const TTL = 12 * 3600 * 1000;
const META_TTL = 7 * 24 * 3600 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_M = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const RULES = {
  minComments: 12,       // 最少有效评论，低于这个只标「样本不足」
  badMin: 8,             // 差评至少 8 条
  badRatio: 0.60,        // 差评率至少 60%
  goodMin: 8,            // 好评至少 8 条
  goodRatio: 0.60,       // 好评率至少 60%
  webMin: 6,             // 网页搜索至少 6 条相关结果
  webNegMin: 4,          // 搜索侧差评至少 4 条
  webNegRatio: 0.60,     // 搜索侧差评率至少 60%
  doubanHigh: 8.5,       // 豆瓣高分线，用来识别「评分与评论背离」
  maxCommentsPerSource: 40,
};

const NEG_WORDS = [
  '难看', '难看死', '烂片', '烂尾', '烂透', '垃圾', '太水', '注水', '剧情水', '水得',
  '尴尬', '无聊', '劝退', '避雷', '失望', '恶心', '诈骗', '圈钱', '骗钱', '智商税',
  '浪费', '什么玩意', '看不下去', '别去', '不推荐', '剧情稀烂', '演技差', '演技尴尬',
  '特效五毛', '配音出戏', '逻辑崩', '割裂', '强行', '狗血', '拖沓', '做作', '粗糙',
  '敷衍', '洗钱', '买分', '刷分', '刷评', '后悔', '退钱', '烂得', '一星', '差评',
  '莫名其妙', '不知所云', '毫无', '崩了', '翻车', '踩雷', '难看死了', '什么垃圾',
];
const POS_WORDS = [
  '好看', '推荐', '惊艳', '神作', '年度最佳', '必看', '感动', '上头', '很爽', '值回',
  '牛', '绝了', '喜欢', '不错', '可以', '精彩', '震撼', '细腻', '真实', '演技好',
  '剧情紧凑', '节奏好', '配乐好', '画面美', '笑死', '泪目', '燃', '封神', '宝藏',
  '惊喜', '治愈', '温暖', '有深度', '后劲大', '好片', '佳作', '五星', '太棒了',
];
const NEG_PREFIX = /(?:不|没|别|无|未)\s*$/;

const norm = (s) => String(s || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fa5]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readCache() {
  try {
    const o = JSON.parse(fs.readFileSync(F_CACHE, 'utf8'));
    return o && typeof o === 'object' && o.items && typeof o.items === 'object' ? o : { at: 0, items: {} };
  } catch (e) { return { at: 0, items: {} }; }
}
function writeCache(o) {
  try {
    const items = o.items || {};
    const ks = Object.keys(items);
    if (ks.length > 600) {
      ks.sort((a, b) => (items[a].at || 0) - (items[b].at || 0));
      ks.slice(0, ks.length - 600).forEach((k) => delete items[k]);
    }
    fs.writeFileSync(F_CACHE, JSON.stringify({ at: Date.now(), items }));
  } catch (e) { /* 缓存失败不影响推荐 */ }
}

function cleanText(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function isNoise(s) {
  if (!s || s.length < 6) return true;
  if (/^(感谢|谢谢|支持|已存|求资源|资源|链接|打卡|沙发|前排|第一|马克|mark|插眼|收藏)/i.test(s)) return true;
  if (/^(哈+|啊+|赞+|好耶|牛+|顶+)$/.test(s)) return true;
  return false;
}

function countPhrase(text, phrase) {
  let n = 0;
  let from = 0;
  while (phrase && from < text.length) {
    const i = text.indexOf(phrase, from);
    if (i < 0) break;
    n++;
    from = i + phrase.length;
  }
  return n;
}

// 一条评论的情绪：文本优先，评分只在文本没表态时补位
function classifyComment(text, rating) {
  const t = cleanText(text);
  let neg = 0, pos = 0;
  NEG_WORDS.forEach((w) => { neg += countPhrase(t, w); });
  POS_WORDS.forEach((w) => {
    let from = 0;
    while (from < t.length) {
      const i = t.indexOf(w, from);
      if (i < 0) break;
      const before = t.slice(Math.max(0, i - 2), i);
      if (NEG_PREFIX.test(before)) neg++;
      else pos++;
      from = i + w.length;
    }
  });
  const r = Number(rating) || 0;
  if (!neg && !pos) {
    if (r > 0 && r <= 2) neg += 1;
    else if (r >= 4) pos += 1;
  }
  if (neg > pos) return 'neg';
  if (pos > neg) return 'pos';
  return 'neu';
}

function addComment(bucket, text, rating, user) {
  const t = cleanText(text);
  if (isNoise(t)) return false;
  const u = String(user || '');
  if (u && bucket.users.has(u)) return false;
  if (bucket.texts.has(norm(t))) return false;
  if (u) bucket.users.add(u);
  bucket.texts.add(norm(t));
  const p = classifyComment(t, rating);
  bucket.total++;
  if (p === 'neg') bucket.neg++;
  else if (p === 'pos') bucket.pos++;
  else bucket.neu++;
  return true;
}

async function getJson(url, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', ...headers },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

function doubanKind(x) {
  return x && x.dir === '剧集' ? 'tv' : 'movie';
}
function doubanIdOf(x) {
  if (!x) return '';
  if (x.doubanId) return String(x.doubanId);
  const m = String(x.url || '').match(/subject\/(\d+)/);
  return m ? m[1] : '';
}

async function doubanMeta(x) {
  const id = doubanIdOf(x);
  if (!id) return null;
  const kind = doubanKind(x);
  const ref = `https://m.douban.com/${kind === 'tv' ? 'tv' : 'movie'}/subject/${id}/`;
  try {
    const j = await getJson(`https://m.douban.com/rexxar/api/v2/${kind}/${id}`, { 'User-Agent': UA_M, Referer: ref });
    return {
      year: Number(j.year) || 0,
      genres: Array.isArray(j.genres) ? j.genres.slice(0, 3).map(String) : [],
      rating: Number(j.rating && j.rating.value) || 0,
      ratingCount: Number(j.rating && j.rating.count) || 0,
      title: String(j.title || ''),
    };
  } catch (e) { return null; }
}

async function doubanComments(x) {
  const id = doubanIdOf(x);
  if (!id) return { total: 0, pos: 0, neg: 0, neu: 0, users: new Set(), texts: new Set() };
  const kind = doubanKind(x);
  const ref = `https://m.douban.com/${kind === 'tv' ? 'tv' : 'movie'}/subject/${id}/`;
  const bucket = { total: 0, pos: 0, neg: 0, neu: 0, users: new Set(), texts: new Set() };
  try {
    const j = await getJson(`https://m.douban.com/rexxar/api/v2/${kind}/${id}/interests?start=0&count=${RULES.maxCommentsPerSource}&status=P`,
      { 'User-Agent': UA_M, Referer: ref });
    const arr = (j && j.interests) || [];
    arr.forEach((it) => {
      const rating = Number(it.rating && it.rating.value) || 0;
      addComment(bucket, it.comment, rating, it.user && (it.user.id || it.user.uid));
    });
  } catch (e) { /* 拿不到就空着，不猜 */ }
  return bucket;
}

async function biliComments(x) {
  const bucket = { total: 0, pos: 0, neg: 0, neu: 0, videos: 0, used: 0, users: new Set(), texts: new Set() };
  if (!x || !x.name) return bucket;
  try {
    const s = await getJson('https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent(x.name),
      { Referer: 'https://search.bilibili.com/' });
    const arr = (s && s.data && s.data.result) || [];
    bucket.videos = arr.length;
    const top = arr.slice().sort((a, b) => (Number(b.play) || 0) - (Number(a.play) || 0)).slice(0, 5);
    for (const v of top) {
      const aid = String(v.aid || '');
      if (!aid) continue;
      try {
        const r = await getJson(`https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=2&ps=20&pn=1`,
          { Referer: 'https://www.bilibili.com/video/' + String(v.bvid || '') });
        const list = [].concat((r && r.data && r.data.top_replies) || [], (r && r.data && r.data.replies) || []);
        list.forEach((it) => {
          const t = (it.content && it.content.message) || it.message || '';
          addComment(bucket, t, 0, it.member && it.member.uname);
        });
      } catch (e) { /* 单个视频评论失败不影响整条 */ }
      bucket.used++;
      await sleep(180);
    }
  } catch (e) { /* 搜索失败就空着 */ }
  return bucket;
}

function bucketToObj(b) {
  return { total: b.total, pos: b.pos, neg: b.neg, neu: b.neu };
}

function verdictOf(rep) {
  const d = rep.douban, b = rep.bili, w = rep.web || {};
  const total = (d.total || 0) + (b.total || 0);
  const pos = (d.pos || 0) + (b.pos || 0);
  const neg = (d.neg || 0) + (b.neg || 0);
  const negRatio = total ? neg / total : 0;
  const posRatio = total ? pos / total : 0;
  let verdict = 'unknown';
  let label = '样本不足';
  let reason = total ? `只有 ${total} 条有效评论，不够 ${RULES.minComments} 条，先不判死` : '没拿到有效评论，先不判死';

  if (total >= RULES.minComments && neg >= RULES.badMin && negRatio >= RULES.badRatio) {
    verdict = 'bad';
    label = '口碑翻车';
    reason = `${total} 条评论里差评 ${neg} 条（${Math.round(negRatio * 100)}%），达到 ${Math.round(RULES.badRatio * 100)}% 翻车线`;
  } else if (total >= RULES.minComments && pos >= RULES.goodMin && posRatio >= RULES.goodRatio) {
    verdict = 'good';
    label = '口碑好';
    reason = `${total} 条评论里好评 ${pos} 条（${Math.round(posRatio * 100)}%），评论整体偏正面`;
  } else if (total >= RULES.minComments) {
    verdict = 'mixed';
    label = '口碑一般';
    reason = `${total} 条评论里好评 ${pos}、差评 ${neg}，争议较大但没到翻车线`;
    if (negRatio >= 0.45) {
      label = '口碑争议';
      reason = `${total} 条评论里差评 ${neg} 条（${Math.round(negRatio * 100)}%），争议明显`;
    }
  }

  const webTotal = Number(w.total) || 0;
  const webNeg = Number(w.neg) || 0;
  const webPos = Number(w.pos) || 0;
  const webNegRatio = webTotal ? webNeg / webTotal : 0;
  let webVerdict = 'unknown';
  if (w.ok && webTotal >= RULES.webMin) {
    if (webNeg >= RULES.webNegMin && webNegRatio >= RULES.webNegRatio) webVerdict = 'negative';
    else if (webPos >= RULES.webMin - 2 && webPos / webTotal >= 0.6) webVerdict = 'positive';
    else webVerdict = 'mixed';
  }

  // 搜索侧是旁证：评论好但搜索明显偏负，只降为「有争议」，不直接判死；
  // 评论样本不足时搜索也偏负，也只标争议，避免搜索摘要误杀。
  if (webVerdict === 'negative' && verdict !== 'bad') {
    if (verdict === 'good') {
      verdict = 'mixed';
      label = '口碑有争议';
      reason = `${total} 条评论好评 ${pos} 条，但 ${webTotal} 条搜索结果里差评 ${webNeg} 条（${Math.round(webNegRatio * 100)}%），两路口碑对不上`;
    } else if (verdict === 'unknown') {
      verdict = 'mixed';
      label = '搜索口碑偏负';
      reason = `评论只有 ${total} 条，${webTotal} 条搜索结果里差评 ${webNeg} 条（${Math.round(webNegRatio * 100)}%），先标争议`;
    } else if (verdict === 'mixed') {
      label = '口碑争议';
      reason = `${total} 条评论里有争议，${webTotal} 条搜索结果里差评 ${webNeg} 条，争议更明显`;
    }
  }

  const rating = Number(rep.douban.rating) || 0;
  const scoreGap = !!(verdict === 'bad' && rating >= RULES.doubanHigh);
  if (scoreGap) {
    label = '评分与评论背离';
    reason = `豆瓣 ${rating.toFixed(1)} 分，但 ${total} 条评论里差评 ${neg} 条（${Math.round(negRatio * 100)}%）；高分和评论明显对不上，疑似刷分/买评`;
  }

  return {
    verdict, label, reason, total, pos, neg, neu: (d.neu || 0) + (b.neu || 0), negRatio, posRatio,
    webVerdict, webTotal, webPos, webNeg, webRatio: webNegRatio, scoreGap,
  };
}

function adjust(rep) {
  if (!rep) return 0;
  if (rep.verdict === 'good') return 9;
  if (rep.verdict === 'bad') return -50;
  if (rep.verdict === 'mixed') return -2;
  return -1;
}

function summarize(meta, d, b, w) {
  const rep = {
    douban: { total: d.total, pos: d.pos, neg: d.neg, neu: d.neu, rating: Number(meta && meta.rating) || 0, ratingCount: Number(meta && meta.ratingCount) || 0 },
    bili: { total: b.total, pos: b.pos, neg: b.neg, neu: b.neu, videos: b.videos, used: b.used },
    web: w || { ok: false, total: 0, pos: 0, neg: 0, neu: 0, reason: '网页搜索未完成' },
  };
  Object.assign(rep, verdictOf(rep));
  return rep;
}

async function enrichOne(x, cached, webMap) {
  const id = doubanIdOf(x);
  const base = id ? `db:${id}` : `nm:${norm(x.name)}`;
  const key = base;
  const old = cached.items[key];
  const age = old ? Date.now() - (old.at || 0) : Infinity;
  const meta = (old && old.meta && age < META_TTL) ? old.meta : await doubanMeta(x);
  let d, b, w;
  if (old && old.at && age < TTL) {
    d = old.d; b = old.b;
    w = old.w && old.w.ok && old.w.version === WEB.VERSION ? old.w : (webMap[norm(x.name)] || null);
  } else {
    d = await doubanComments(x);
    b = await biliComments(x);
    w = webMap[norm(x.name)] || null;
  }
  if (!w) w = { ok: false, total: 0, pos: 0, neg: 0, neu: 0, reason: '网页搜索未完成' };
  const rep = summarize(meta, d, b, w);
  x.rep = rep;
  if (meta) {
    x.year = Number(meta.year) || x.year || 0;
    x.genres = meta.genres || x.genres || [];
    x.douban = x.douban || meta.rating || 0;
    x.doubanVoices = x.doubanVoices || meta.ratingCount || 0;
  }
  cached.items[key] = { at: Date.now(), meta, d: bucketToObj(d), b: bucketToObj(b), w };
  return rep;
}

/**
 * 给候选补口碑。只补前 max 条，避免每天几十条 × 多平台把请求打爆。
 * 返回汇总，不改动候选之外的东西。
 */
async function enrich(items, opt = {}) {
  const t0 = Date.now();
  const max = Math.max(1, Math.min(80, Number(opt.max) || 30));
  const cached = readCache();
  const top = items.slice(0, max);
  let webMap = {};
  try {
    webMap = await WEB.collect(top.map((x) => x.name), {
      kinds: top.reduce((m, x) => { m[x.name] = x.dir === '剧集' ? '剧集' : '电影'; return m; }, {}),
    });
  } catch (e) {
    webMap = { __error: e.message };
  }

  let checked = 0, good = 0, bad = 0, unknown = 0, mixed = 0, webChecked = 0;
  for (const x of top) {
    try {
      const rep = await enrichOne(x, cached, webMap);
      checked++;
      if (rep.web && rep.web.ok && rep.web.total > 0) webChecked++;
      if (rep.verdict === 'good') good++;
      else if (rep.verdict === 'bad') bad++;
      else if (rep.verdict === 'mixed') mixed++;
      else unknown++;
    } catch (e) {
      x.rep = {
        verdict: 'unknown', label: '样本不足', reason: '采集失败：' + e.message,
        total: 0, pos: 0, neg: 0,
        web: { ok: false, total: 0, pos: 0, neg: 0, neu: 0, reason: '搜索未完成' },
      };
      unknown++;
    }
    await sleep(220);
  }
  writeCache(cached);

  return {
    checked,
    good, bad, unknown, mixed,
    total: top.length,
    webChecked,
    ms: Date.now() - t0,
  };
}

module.exports = { enrich, doubanMeta, doubanComments, biliComments, classifyComment, verdictOf, adjust, RULES };
