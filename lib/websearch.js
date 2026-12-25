'use strict';
/*
 * 服务端口碑搜索（不启动浏览器、不弹窗、不 spawn 子进程）
 *
 * 只做两件事：
 *   1) 用 360 搜索的公开结果页，拿「片名 + 口碑/评价」的标题和摘要；
 *   2) 按摘要里真实出现的褒贬词，统计搜索侧的好评/差评样本。
 *
 * 这里的结果只作为豆瓣短评、B 站评论之外的第三维旁证，不冒充评论，
 * 也不把搜索结果条数当成播放量或热榜热度。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 360 对连续请求的桌面 UA 容易返回「访问异常页面」，手机 UA 的结果页更稳定（仍是同一套 res-list 结构）。
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const VERSION = '20261117-1';

const NEG_WORDS = [
  '难看', '烂片', '烂尾', '垃圾', '太水', '注水', '剧情水', '尴尬', '无聊', '劝退',
  '避雷', '失望', '恶心', '诈骗', '圈钱', '骗钱', '智商税', '浪费', '看不下去',
  '不推荐', '剧情稀烂', '演技差', '演技尴尬', '特效五毛', '配音出戏', '逻辑崩',
  '割裂', '强行', '狗血', '拖沓', '做作', '粗糙', '敷衍', '洗钱', '买分', '刷分',
  '刷评', '后悔', '退钱', '一星', '差评', '莫名其妙', '不知所云', '崩了', '翻车',
  '踩雷', '什么玩意', '别去', '难看死', '不协调', '不客观', '不推荐看',
];
const POS_WORDS = [
  '好看', '推荐', '惊艳', '神作', '年度最佳', '必看', '感动', '上头', '很爽', '值回',
  '牛', '绝了', '喜欢', '不错', '可以', '精彩', '震撼', '细腻', '真实', '演技好',
  '剧情紧凑', '节奏好', '配乐好', '画面美', '笑死', '泪目', '燃', '封神', '宝藏',
  '惊喜', '治愈', '温暖', '有深度', '后劲大', '好片', '佳作', '五星', '太棒了',
  '无可挑剔', '值得看', '渐入佳境',
];
const NEG_PREFIX = /(?:不|没|别|无|未)\s*$/;

const norm = (s) => String(s || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fa5]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function strip(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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

function classify(text) {
  const t = strip(text);
  let neg = 0;
  let pos = 0;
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
  if (neg > pos) return 'neg';
  if (pos > neg) return 'pos';
  return 'neu';
}

function parse360(html) {
  const out = [];
  const src = String(html || '');
  // 电脑版是 <li class="res-list">…</li>，手机版是 <div class="g-card res-list …">…</div>；
  // 用每个结果块的开头切片到下一个结果块，兼容两种结构，也不怕里面嵌套 div。
  const starts = [...src.matchAll(/<(?:li|div)[^>]*class=["'][^"']*res-list[^"']*["'][^>]*>/gi)];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i].index;
    const to = i + 1 < starts.length ? starts[i + 1].index : Math.min(src.length, from + 6000);
    const b = src.slice(from, Math.min(to, from + 6000));
    const title = strip((b.match(/<h3[^>]*>[\s\S]*?<\/h3>/i) || [''])[0]);
    let desc = strip((b.match(/<(?:p|div)[^>]*class=["'][^"']*(?:res-desc|summary)[^"']*["'][^>]*>[\s\S]*?<\/(?:p|div)>/i) || [''])[0]);
    if (!desc) desc = strip(b).replace(/反馈\s*/g, ' ').replace(/你可能感兴趣[\s\S]*$/, ' ').trim();
    const href = (b.match(/<a[^>]+href=["']([^"']+)["']/i) || [])[1] || '';
    if (title || desc) out.push({ title, snippet: desc, url: href, engine: '360' });
  }
  return out;
}

async function fetchRaw(url, ua, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 9000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': ua, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      redirect: 'follow',
      signal: ctl.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally {
    clearTimeout(timer);
  }
}
async function fetchText(url, timeoutMs) {
  let html = await fetchRaw(url, MOBILE_UA, timeoutMs);
  const blocked = (h) => /访问异常页面|请输入验证码|安全验证|访问过于频繁/.test(String(h || '')) && !/res-list/.test(String(h || ''));
  if (blocked(html)) {
    try {
      const alt = await fetchRaw(url, UA, timeoutMs);
      if (!blocked(alt) && /res-list/.test(alt)) html = alt;
    } catch (e) { /* 保留原结果，让上层按无结果处理 */ }
  }
  return html;
}

async function searchOne(name, opt = {}) {
  const title = String(name || '').trim();
  const kind = String(opt.kind || '').trim();
  if (!title) return { ok: false, engine: '360', total: 0, pos: 0, neg: 0, neu: 0, reason: '片名为空' };
  const query = `"${title}"${kind ? ' ' + kind : ''} 影评 口碑`;
  const url = 'https://www.so.com/s?q=' + encodeURIComponent(query);
  try {
    const html = await fetchText(url);
    const rows = parse360(html)
      .filter((x) => {
        const all = norm(x.title + ' ' + x.snippet);
        return all.includes(norm(title));
      })
      .filter((x) => !/百度百科|汉语字典|汉典|字体|拼音|笔画|组词|壁纸|屏幕测试|360图片/.test(x.title + ' ' + x.snippet))
      // 片名和汽车重名时（比如「奥德赛」），不能把车主评价算成电影口碑
      .filter((x) => !/汽车|车主|MPV|本田|车系|购车|SUV|4S店|太平洋汽车|汽车之家|有驾/.test(x.title + ' ' + x.snippet))
      // 官方通稿、定档、预售、票房、评分榜、收视战报不算观众口碑
      .filter((x) => !/豆瓣评分|评分分布|开分|战报|收视|票房|热度|数据|占比|差评合计|差评仅|好评率|分布|首播|获好评|口碑井喷|360文库|央视剧评/.test(x.title))
      .filter((x) => !/官方微博|官宣|定档|预售|票房|微博认证|好评如潮|口碑爆了|点映口碑爆发|点映口碑|预测票房|猫眼9\.|淘票票9\./.test(x.title + ' ' + x.snippet));
    const seen = new Set();
    const results = [];
    rows.forEach((x) => {
      const key = norm(x.url || (x.title + '|' + x.snippet)).slice(0, 180);
      if (seen.has(key)) return;
      seen.add(key);
      const tone = classify(x.title + ' ' + x.snippet);
      results.push({ title: x.title.slice(0, 160), snippet: x.snippet.slice(0, 220), tone, url: x.url });
    });
    const pos = results.filter((x) => x.tone === 'pos').length;
    const neg = results.filter((x) => x.tone === 'neg').length;
    const neu = results.filter((x) => x.tone === 'neu').length;
    return {
      ok: true,
      engine: '360',
      version: VERSION,
      query,
      total: results.length,
      pos,
      neg,
      neu,
      results: results.slice(0, 12),
      reason: results.length ? '服务端网页搜索' : '无相关搜索结果',
    };
  } catch (e) {
    return { ok: false, engine: '360', version: VERSION, total: 0, pos: 0, neg: 0, neu: 0, reason: '搜索失败：' + e.message };
  }
}

// 通用网页检索：只返回 360 公开结果页的标题/摘要/链接，不做好评差评判断。
// 给 AI 找片补「角色描述 → 官方角色/作品」这类片名库里查不到的线索用。
async function searchRaw(query, opt = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, results: [], reason: '搜索词为空' };
  try {
    const html = await fetchText('https://www.so.com/s?q=' + encodeURIComponent(q), opt.timeoutMs || 9000);
    const results = parse360(html).slice(0, Math.max(1, Math.min(20, Number(opt.limit) || 10)));
    // 360 按 IP 弹验证码时页面不是“没有结果”，要如实标成被拦截，避免上层误判成查无此片
    if (!results.length && /访问异常页面|访问异常出错|请输入验证码|安全验证|访问过于频繁/.test(String(html || ''))) {
      return { ok: false, query: q, results: [], blocked: true, reason: '360 搜索触发验证码' };
    }
    return { ok: true, query: q, results, reason: results.length ? '' : '无相关搜索结果' };
  } catch (e) {
    return { ok: false, query: q, results: [], reason: '搜索失败：' + e.message };
  }
}

async function collect(names, opts = {}) {
  const list = (names || []).map((x) => String(x || '').trim()).filter(Boolean);
  const kinds = opts.kinds || {};
  const out = {};
  for (let i = 0; i < list.length; i++) {
    out[norm(list[i])] = await searchOne(list[i], { kind: kinds[list[i]] || '' });
    if (i < list.length - 1) await sleep(700 + Math.floor(Math.random() * 500));
  }
  return out;
}

module.exports = { searchOne, searchRaw, collect, classify, VERSION };
