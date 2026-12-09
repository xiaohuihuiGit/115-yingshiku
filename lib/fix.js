'use strict';
// 搜索纠错：把「搜不到」变成「猜你想搜哪部」
//
// 思路不是让 AI 凭空猜，而是拿资源站自己的【作品库】当词典：
//   1. 磁力库搜不到 → 把关键词丢进作品库（type=1，那里有全站片名 + 年份）
//   2. 用「编辑距离 + 公共子串 + 长度比」给每个片名打分
//   3. 挑最像的几个拿去重搜磁力
// 实测：「给阿妈的情书」（错一个字）→ 作品库命中「给阿嬷的情书 2026」（相似度 0.94）
//       而磁力库对「给阿妈的情书」是 0 条，对「阿嬷情书」也是 0 条 —— 搜索太死，必须纠错
const site = require('./site');

const TTL = 10 * 60 * 1000;
const cache = new Map();          // 关键词 -> { at, titles:[{name,year}] }
const MAX_KW = 4;                 // 最多拿几个关键词去查作品库
const MIN_SCORE = 0.56;           // 低于这个相似度不当候选（实测无关片名在 0.53 左右）
const STOP_SCORE = 0.8;           // 已经找到这么像的，就不用再查了

// 异体字 / 常见繁简折叠（片名里高频的那些就够）
const FOLD = {
  '嬤': '嬷', '書': '书', '給': '给', '愛': '爱', '媽': '妈', '兒': '儿', '國': '国',
  '語': '语', '劇': '剧', '電': '电', '視': '视', '動': '动', '畫': '画', '聲': '声',
  '傳': '传', '們': '们', '個': '个', '這': '这', '那': '那', '時': '时', '間': '间',
  '夢': '梦', '風': '风', '雲': '云', '龍': '龙', '貓': '猫', '與': '与', '為': '为',
  '無': '无', '敵': '敌', '戰': '战', '記': '记', '憶': '忆', '頭': '头', '號': '号',
  '驚': '惊', '奇': '奇', '隊': '队', '聯': '联', '盟': '盟', '節': '节', '還': '还',
  '願': '愿', '滿': '满', '總': '总', '統': '统', '術': '术', '師': '师', '劍': '剑',
  '俠': '侠', '盜': '盗', '寶': '宝', '醫': '医', '藥': '药', '獸': '兽', '魚': '鱼',
  '鳥': '鸟', '雞': '鸡', '馬': '马', '車': '车', '機': '机', '關': '关', '開': '开',
  '閉': '闭', '門': '门', '寫': '写', '讀': '读', '聽': '听', '說': '说', '話': '话',
  '誰': '谁', '麼': '么', '樣': '样', '種': '种', '邊': '边', '裡': '里', '處': '处',
  '點': '点', '線': '线', '際': '际', '網': '网', '絡': '络', '腦': '脑', '戲': '戏',
  '樂': '乐', '團': '团', '藝': '艺', '館': '馆', '廠': '厂', '場': '场', '塵': '尘',
  '鄉': '乡', '廣': '广', '東': '东', '華': '华', '僑': '侨', '批': '批', '紙': '纸',
};
const FOLD_RE = new RegExp('[' + Object.keys(FOLD).join('') + ']', 'g');
const fold = (s) => String(s || '').replace(FOLD_RE, (c) => FOLD[c] || c);

// 去掉「电影 / 高清 / 中字」这类和片名无关的修饰
const NOISE_RE = /(电影|影片|电视剧|剧集|动漫|动画|纪录片|综艺|高清|超清|蓝光|国语|粤语|中字|中文字幕|完整版|未删减|加长版|导演剪辑版|原声|配音|版)/g;
const PUNC_RE = /[\s\-_.:：·\[\]【】()（）,，。!！?？'"“”‘’、~]/g;
const FILLER_RE = /[的之了吗呢啊呀哦]/g;

function norm(s) {
  return fold(String(s || '').toLowerCase().replace(PUNC_RE, '').replace(NOISE_RE, ''));
}

// Levenshtein：片名一般 3~20 字，直接算够快
function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[n];
}

// 最长公共子串长度（顺序敏感的部分匹配）
function commonLen(a, b) {
  const m = a.length, n = b.length;
  let best = 0;
  let prev = new Array(n + 1).fill(0);
  let cur = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a.charCodeAt(i - 1) === b.charCodeAt(j - 1)) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      } else cur[j] = 0;
    }
    const t = prev; prev = cur; cur = t;
    cur.fill(0);
  }
  return best;
}

// 字符重叠（多重集），「阿嬷情书」和「给阿嬷的情书」共享 4 个字，和「藏地情书」只共享 2 个
function overlap(a, b) {
  const cnt = new Map();
  for (const c of a) cnt.set(c, (cnt.get(c) || 0) + 1);
  let hit = 0;
  for (const c of b) {
    const v = cnt.get(c) || 0;
    if (v > 0) { hit++; cnt.set(c, v - 1); }
  }
  return hit / Math.max(a.length, b.length);
}

// 相似度 0~1
function sim(a, b) {
  const A = norm(a), B = norm(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  const mx = Math.max(A.length, B.length);
  const base = 1 - lev(A, B) / mx;                       // 整体像不像
  const lr = Math.min(A.length, B.length) / mx;          // 长度别差太多
  const common = commonLen(A, B) / mx;                   // 有一大段连在一起
  const ov = overlap(A, B);                              // 共享的字够不够多
  const head = A[0] === B[0] ? 0.05 : 0;                 // 首字相同（「给阿妈…」vs「给阿嬷…」）
  return Math.max(0, Math.min(1, base * 0.62 + lr * 0.06 + common * 0.12 + ov * 0.2 + head));
}

// 拿哪些关键词去查作品库（从最可能命中的开始）
// 短词优先：「情书」这种词在作品库里能带出一大片，再用打分挑对的那个；
// 整串反而常因为打错字而 0 命中，所以放后面。
const SEASON_RE = /第[一二三四五六七八九十\d]+季|season\s*\d+|年番\s*\d+|第[一二三四五六七八九十\d]+部/gi;

function keyWords(q) {
  const raw = String(q || '').trim();
  const out = [];
  const push = (x) => {
    x = String(x || '').trim();
    if (x.length < 2 || x.length > 30) return;
    if (!out.some((y) => y === x)) out.push(x);
  };
  const n = norm(raw);

  // 1) 按虚词切词，短的先（命中面更宽）
  const parts = String(raw)
    .split(/[的之了吗呢啊呀哦，,、·\s]+/)
    .map((x) => norm(x))
    .filter((x) => x.length >= 2);
  parts.sort((a, b) => a.length - b.length).forEach(push);

  // 2) 没有虚词可切时（「阿嬷情书」），用首 2 字 / 尾 2 字当子串去找
  if (n.length >= 4) {
    push(n.slice(0, 2));
    push(n.slice(-2));
  }

  // 2) 剥掉季数（「繁花第二季」→「繁花」）
  push(n.replace(SEASON_RE, ''));
  push(n.replace(FILLER_RE, ''));
  // 3) 整串兜底
  push(n);
  // 4) 4 字以上截前 4 字
  if (n.length >= 6) push(n.slice(0, 4));
  return out;
}

// 查作品库（带缓存，避免反复抓同一个词）
async function dbSearch(kw) {
  const k = norm(kw);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.titles;
  let titles = [];
  try {
    const r = await site.search(kw, { type: 1, mode: 3 });
    const L = (r && r.ok && r.search && r.search.l) || {};
    const names = L.title || [];
    const years = L.year || [];
    titles = names.map((name, i) => ({ name: String(name || '').trim(), year: Number(years[i]) || 0 }))
      .filter((x) => x.name);
  } catch (e) {
    titles = [];
  }
  cache.set(k, { at: Date.now(), titles });
  return titles;
}

// 主入口：给一个搜不到的词，返回 { candidates, suggest, notes }
//   candidates: 可以直接拿去重搜磁力的词（按相似度降序，最多 3 条）
//   suggest:    给界面显示的「你是不是想搜」（最多 5 条）
async function correct(q) {
  const raw = String(q || '').trim();
  if (!raw) return { candidates: [], suggest: [], notes: [] };

  const kws = keyWords(raw);
  const seen = new Set();
  const pool = [];
  const notes = [];

  for (const kw of kws) {
    const titles = await dbSearch(kw);
    for (const t of titles) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      pool.push({ ...t, via: kw, score: sim(raw, t.name) });
    }
    const top = pool.reduce((a, x) => Math.max(a, x.score), 0);
    if (top >= STOP_SCORE) break;                                  // 已经很像了
    if (titles.length && titles.length <= 8 && top >= MIN_SCORE) break;  // 关键词够独特、已经找到像的
    if (kws.indexOf(kw) < kws.length - 1) await new Promise((r) => setTimeout(r, 700));
  }

  pool.sort((a, b) => b.score - a.score);
  const good = pool.filter((x) => x.score >= MIN_SCORE);

  // 年份做一点加权：近几年的更可能是想看的（同一分时）
  const recent = (y) => (y >= 2020 ? 0.02 : 0);
  good.sort((a, b) => (b.score + recent(b.year)) - (a.score + recent(a.year)));

  const candidates = good.map((x) => ({
    q: x.name, score: Number(x.score.toFixed(3)), year: x.year, via: x.via,
  }));
  const suggest = good.map((x) => ({
    name: x.name, year: x.year, score: Number(x.score.toFixed(3)),
  }));

  if (suggest.length) notes.push(`在作品库里找到 ${suggest.length} 个相近片名`);
  return { candidates, suggest, notes };
}

module.exports = { correct, sim, norm, keyWords, lev, _dbSearch: dbSearch, _cache: cache };
