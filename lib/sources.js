'use strict';
// 第二片源：用户自己配置的「需要登录的站点 / PT」
// 在搜索兜底链（资源站 → 纠错 → 模式降级 → TPB）都落空时，来这些源再找一遍
// 配置存 data/sources.json：name / url(含 {q}) / cookie / parser(magnet|json) / jsonFields
const fs = require('fs');
const path = require('path');
const JF = require('./json-safe');

const DATA = require('./paths').DIRS.config;
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'sources.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 源健康记录成功/空/失败和耗时，供设置页查看。
// 连续失败 3 次就临时降级一段时间（默认 5 分钟），到点自动恢复再试——
// 避免某个源持续超时把每次搜索都拖到 6 秒，又不会因为一次抖动就永久少搜一个源。
const FAIL_STREAK_LIMIT = 3;
const COOLDOWN_MS = 5 * 60 * 1000;
const HEALTH = new Map();
function healthOf(name) {
  let h = HEALTH.get(name);
  if (!h) {
    h = { name, ok: 0, empty: 0, fail: 0, lastMs: 0, lastAt: 0, lastOk: null, lastErr: '', streak: 0, coolUntil: 0 };
    HEALTH.set(name, h);
  }
  return h;
}
function noteSourceResult(name, started, ok, got) {
  const h = healthOf(name);
  const ms = Math.max(0, Date.now() - started);
  h.lastMs = ms;
  h.lastAt = Date.now();
  if (!ok) {
    h.fail++; h.lastOk = false; h.lastErr = '请求失败或超时';
    h.streak++;
    if (h.streak >= FAIL_STREAK_LIMIT) { h.coolUntil = Date.now() + COOLDOWN_MS; h.lastErr = '连续失败，已临时降级 5 分钟'; }
    return;
  }
  h.lastOk = true;
  h.lastErr = '';
  h.streak = 0;
  h.coolUntil = 0;
  if (got > 0) h.ok++; else h.empty++;
}
// 本轮可用来搜索的源：启用且不在冷却期。冷却只影响搜索，不改用户的启用配置，
// 设置页仍能看到该源和它的降级状态。
function available() {
  const now = Date.now();
  const out = enabled().filter((x) => {
    const h = HEALTH.get(x.name);
    if (!h || !h.coolUntil) return true;
    if (h.coolUntil > now) return false;   // 冷却中，本轮跳过
    h.coolUntil = 0; h.streak = 0;          // 到点自动恢复，给一次重试机会
    return true;
  });
  return out;
}
function health() {
  const now = Date.now();
  return [...HEALTH.values()].map((h) => ({ ...h, cooling: h.coolUntil > now, coolSec: Math.max(0, Math.ceil((h.coolUntil - now) / 1000)) }));
}

function valid(o) { return Array.isArray(o); }
function read() {
  const j = JF.read(FILE, valid);
  return Array.isArray(j) ? j : [];
}
function write(a) {
  try { JF.write(FILE, a, valid); } catch (e) { console.log('[sources] 保存失败', e.message); }
}

function list() { return read(); }
// 启用条件只看「有搜索地址」——{q} 占位符在 url 里，不另存 q
function enabled() { return read().filter((x) => x.enabled !== false && x.url); }

// 局部更新：只覆盖调用方显式传了的字段，避免「切换启用」把整条配置清空
function save(src) {
  const db = read();
  const id = src.id || ('src_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
  const i = db.findIndex((x) => x.id === id);
  if (i >= 0) {
    const cur = db[i];
    db[i] = {
      ...cur,
      name: src.name != null && src.name !== '' ? src.name : cur.name,
      url: src.url != null ? src.url : cur.url,
      cookie: src.cookie != null ? src.cookie : cur.cookie,
      parser: src.parser ? (src.parser === 'json' ? 'json' : 'magnet') : cur.parser,
      jsonFields: src.jsonFields != null ? src.jsonFields : (cur.jsonFields || {}),
      enabled: src.enabled != null ? src.enabled !== false : cur.enabled !== false,
      note: src.note != null ? src.note : (cur.note || ''),
    };
  } else {
    db.push({
      id,
      name: src.name || '未命名源',
      url: src.url || '',
      cookie: src.cookie || '',
      parser: src.parser === 'json' ? 'json' : 'magnet',
      jsonFields: src.jsonFields || {},
      enabled: src.enabled !== false,
      note: src.note || '',
    });
  }
  write(db);
  return db.find((x) => x.id === id);
}
function remove(id) {
  const db = read();
  const before = db.length;
  write(db.filter((x) => x.id !== id));
  return before - db.filter((x) => x.id !== id).length;
}

function toBytes(num, unit) {
  const n = parseFloat(num) || 0;
  const u = String(unit || 'GB').toUpperCase();
  let f = 1;
  if (u.startsWith('G') || u === 'GI') f = 1024 ** 3;
  else if (u.startsWith('M') || u === 'MI') f = 1024 ** 2;
  else if (u.startsWith('T') || u === 'TI') f = 1024 ** 4;
  else if (u.startsWith('K') || u === 'KI') f = 1024;
  return Math.round(n * f);
}

function getField(obj, p) {
  if (!p) return undefined;
  return String(p).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

// 从 HTML 里抓 magnet 链接，并尽力提取标题 / 大小
function parseMagnet(html, name) {
  const items = [];
  const re = /magnet:\?xt=urn:btih:([A-Za-z0-9]+)/gi;
  let m;
  while ((m = re.exec(html))) {
    const hash = m[1].toUpperCase();
    const win = html.slice(Math.max(0, m.index - 1400), m.index + 600);
    let title = '';
    const aTitle = win.match(/<a[^>]+class="[^"]*name[^"]*"[^>]*>([^<>]{4,200})<\/a>/i)
      || win.match(/<a[^>]+>([^<>]{4,200})<\/a>\s*<a[^>]+href="[^"]*magnet/i)
      || win.match(/>([^<>]{4,200})<\/a>\s*<a[^>]+href="[^"]*magnet/i);
    if (aTitle) title = aTitle[1].trim();
    if (!title) {
      const ts = win.match(/title="([^"]{4,200})"/gi);
      if (ts) title = ts[ts.length - 1].replace(/title="|"/g, '').trim();
    }
    if (!title) title = name + ' #' + (items.length + 1);
    let size = 0;
    const sz = win.match(/([\d.]+)\s*(?:GB|GiB|MB|MiB|T|TB)/i);
    if (sz) size = toBytes(sz[1], sz[2]);
    items.push({
      title, hash, magnet: 'magnet:?xt=urn:btih:' + hash, size,
      sizeText: fmtSize(size), source: name, kind: 'torrent',
    });
  }
  return items;
}

// ---------- 磁力站列表页解析（cilifan / cilixingqiu 这类：列表里只有详情链接，磁力在详情页）----------
// 它们的详情地址里直接带 info hash（/magnet_link/<40位hex>.html、/detail/<40位hex>.html），
// 所以不用点进去也能拿到 hash；标题在链接文字或 title 属性里，大小在紧跟的「大小：xx GB」里。
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
function unesc(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&[a-zA-Z#0-9]+;/g, (m) => ENT[m.toLowerCase()] || m)
    .replace(/\s+/g, ' ')
    .trim();
}

// 站点要求把关键词转成 UTF-8 十六进制（汉字直接放路径会被拒）
function hexOfUtf8(s) {
  return Buffer.from(String(s || ''), 'utf8').toString('hex');
}

// 前端列表按 sizeText 显示，这里补一份（没抓到大小时留空，不硬编造）
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u[i];
}

function titleBefore(html, idx, isMagnet) {
  if (!isMagnet) {
    // 详情链接：锚标签本身带 title 属性，或锚文字就是标题
    const openStart = html.lastIndexOf('<a', idx);
    const openEnd = html.indexOf('>', idx);
    if (openStart >= 0 && openEnd > idx) {
      const tag = html.slice(openStart, openEnd);
      const t = tag.match(/title="([^"]{3,300})"/i);
      if (t) return unesc(t[1]);
      const closeA = html.indexOf('</a>', openEnd + 1);
      const inner = html.slice(openEnd + 1, closeA > 0 ? closeA : openEnd + 260);
      const txt = unesc(inner);
      if (txt) return txt;
    }
  }
  const back = html.slice(Math.max(0, idx - 1200), idx);
  const anchors = [...back.matchAll(/<a[^>]*>([\s\S]{2,300}?)<\/a>/gi)];
  for (let i = anchors.length - 1; i >= 0; i--) {
    const txt = unesc(anchors[i][1]);
    if (txt && !/^[\[\(【]?磁力|下载|复制|详情|洗板/.test(txt)) return txt;
  }
  return '';
}

// 有的站 title 属性里本身带 `">` 或长属性，抓出来会带上属性尾巴，这里把尾巴切掉
function cleanTitle(s) {
  let t = unesc(s);
  const i = t.lastIndexOf('">');
  if (i >= 0) t = t.slice(i + 2);
  return t.replace(/^["'>\s]+/, '').trim();
}

function parseHtmlList(html, name) {
  const items = [];
  const byHash = new Map();
  // 三种列表页的 hash 出处：裸 magnet、/neirong/<hash>、/detail/<hash>、/magnet_link/<hash>
  // 同一条目常出现两次（标题里的详情链接 + 后面的磁力链接），后者才带「大小」，所以重复命中时要补字段
  const hit = /magnet:\?xt=urn:btih:([0-9a-fA-F]{40})|\/(?:neirong|detail|magnet_link|info|torrent|show)\/([0-9a-fA-F]{40})\.html/gi;
  let m;
  while ((m = hit.exec(html)) && items.length < 300) {
    const hash = (m[1] || m[2]).toLowerCase();
    const isMagnet = !!m[1];
    const title = cleanTitle(titleBefore(html, m.index, isMagnet));
    // 大小：紧跟这条目的「大小：xx GB」；标题里的详情链接要跳过整段锚文字再找
    const closeA = isMagnet ? -1 : html.indexOf('</a>', m.index);
    const from = closeA > 0 ? closeA : m.index;
    const after = html.slice(from, from + 600);
    let size = 0;
    const sz = after.match(/大小[：:]\s*(?:<[^>]{1,60}>|&nbsp;|[\s])*\s*([\d.]+)\s*(GB|GiB|MB|MiB|TB|T)/i);
    if (sz) size = toBytes(sz[1], sz[2]);
    const cur = byHash.get(hash);
    if (cur) {
      if (!cur.size && size) { cur.size = size; cur.sizeText = fmtSize(size); }
      if (/^.+ #\d+$/.test(cur.title) && title) cur.title = title;
      continue;
    }
    const it = {
      title: title || name + ' #' + (items.length + 1), hash,
      magnet: 'magnet:?xt=urn:btih:' + hash, size, sizeText: fmtSize(size),
      source: name, kind: 'torrent',
    };
    byHash.set(hash, it);
    items.push(it);
  }
  return items;
}

function parseJson(text, fields, name) {
  const items = [];
  let j;
  try { j = JSON.parse(text); } catch (e) { return items; }
  let arr = Array.isArray(j) ? j : getField(j, fields.root || '');
  if (!Array.isArray(arr)) arr = [];
  arr.forEach((row) => {
    const title = getField(row, fields.title || 'title');
    let magnet = getField(row, fields.magnet || 'magnet');
    let hash = getField(row, fields.hash || 'hash');
    if (!magnet && hash) magnet = 'magnet:?xt=urn:btih:' + hash;
    if (!hash && magnet) { const hm = String(magnet).match(/btih:([A-Za-z0-9]+)/i); if (hm) hash = hm[1].toUpperCase(); }
    if (!title || !hash) return;
    let size = 0;
    const sizeField = fields.size || 'size';
    const sz = getField(row, sizeField);
    if (typeof sz === 'number') {
      // 字段名带 gb/mb 的按对应单位换算；否则当作字节
      if (/(^|_)gb$/i.test(sizeField) || /gib$/i.test(sizeField)) size = Math.round(sz * 1024 ** 3);
      else if (/(^|_)mb$/i.test(sizeField) || /mib$/i.test(sizeField)) size = Math.round(sz * 1024 ** 2);
      else size = Math.round(sz);
    } else if (sz) size = toBytes(String(sz).replace(/[^\d.]/g, ''), (String(sz).match(/[A-Za-z]+/) || ['GB'])[0]);
    items.push({ title: String(title), hash: hash.toUpperCase(), magnet, size, sizeText: fmtSize(size), source: name, kind: 'torrent' });
  });
  return items;
}

async function withTimeout(p, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await p(ctrl.signal); } finally { clearTimeout(t); }
}

async function searchOneOnce(src, q, timeoutMs, page = 1) {
  // 第二页规则：这类站列表是 `{qh}_1_id.html`，翻页就是 `_2_id.html`
  let url = src.url
    .replace('{qh}', hexOfUtf8(q))
    .replace('{q}', encodeURIComponent(q));
  if (page > 1) {
    if (/_1_requests\.html/.test(url)) url = url.replace(/_1_requests\.html/, '_' + page + '_requests.html');
    else url = url.replace(/_\d+_id\.html/, '_' + page + '_id.html');
  }
  const headers = { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9' };
  if (src.cookie) headers.Cookie = src.cookie;
  if (src.url.startsWith('http')) headers.Referer = src.url.split('/').slice(0, 3).join('/') + '/';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(timeoutMs) || 15000);
  const started = Date.now();
  let ok = false, got = 0;
  try {
    const r = await fetch(url, { headers, redirect: 'follow', signal: ctrl.signal });
    // 超时必须覆盖到 body 读完：只等响应头会在 body 上被吊住十几秒，
    // 快线（1 秒）和首屏都会被这种源拖死。
    const text = await r.text();
    ok = true;
    if (src.parser === 'json') {
      const out = parseJson(text, src.jsonFields || {}, src.name);
      got = (out || []).length;
      return { items: out || [], err: '' };
    }
    const magnets = parseHtmlList(text, src.name);
    if (magnets.length) { got = magnets.length; return { items: magnets, err: '' }; }
    const out = parseMagnet(text, src.name);
    got = (out || []).length;
    return { items: out || [], err: '' };
  } catch (e) {
    // 请求本身挂了（连接池首连失败、连接被重置、超时）：把原因带出去，交给上面决定要不要重试。
    // 以前这里直接吞成空数组，页面上看起来就是「这个源没货」，分不清是没货还是没连上。
    return { items: [], err: (e && e.name === 'AbortError') ? 'timeout' : ((e && e.message) || 'fetch-failed') };
  } finally {
    clearTimeout(timer);
    noteSourceResult(src.name, started, ok, got);
  }
}

async function searchOne(src, q, timeoutMs, page = 1) {
  const limit = Math.max(1500, Number(timeoutMs) || 15000);
  const started = Date.now();
  const first = await searchOneOnce(src, q, limit, page);
  if (first.items.length || !first.err) return first.items;
  // 偶发的整条源 0 条：首连被重置、或者站点这次慢了半拍。隔 300ms 补一次。
  // 每个源的总耗时封顶 14 秒：慢站第二次多给点时间（实测有源首连要 8~9 秒），
  // 但绝不会让它无限拖住整轮搜索——快源的结果早就推给前端了。
  const spent = Date.now() - started;
  // 快线（1~2 秒那档）只负责首屏先有东西，不重试；完整搜索那轮会补
  if (limit <= 2500) return [];
  const room = 14000 - spent - 300;
  if (room < 2000) return [];
  await new Promise((r) => setTimeout(r, 300));
  const secondMs = first.err === 'timeout' ? Math.min(room, 9000) : Math.min(room, limit);
  const second = await searchOneOnce(src, q, secondMs, page);
  return second.items;
}

// 对所有启用的源「并行」搜索，返回统一 item 列表 + 各源命中数。
// 逐源即时上报，谁先回先画；但整体有时间预算：到点就用已收到的结果返回，
// 绝不让某个慢源把「搜不到」的查询拖到二三十秒。
async function searchAll(q, opt = {}) {
  const srcs = available();
  const report = typeof opt.progress === 'function' ? opt.progress : () => {};
  const out = [];
  const used = {};
  const seen = new Set();
  const stopped = new Set();   // 已经出现「整页重复/空」的源，不再翻它的后续页
  const add = (items, s) => {
    const fresh = [];
    for (const x of items || []) {
      const k = x.magnet || (x.hash || '') + '|' + x.title;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
      fresh.push(x);
    }
    if (fresh.length) used[s.name] = (used[s.name] || 0) + fresh.length;
    return fresh;
  };
  const fromPage = Math.max(1, Number(opt.fromPage) || 1);
  const pageCount = Math.max(1, Number(opt.pages) || (opt.page2 === false ? 1 : 2));
  // 不再用一个大总预算把所有源一起砍掉。每个源每一页有自己的请求超时，
  // 慢源只会自己超时，不会连累已经回了 80% 的源；需要收紧时调用方仍可传 budgetMs。
  const budgetRaw = Number(opt.budgetMs) || 0;
  const budgetMs = budgetRaw > 0 ? Math.max(3000, Math.min(20000, budgetRaw)) : 0;
  const perFetchMs = budgetMs
    ? Math.min(8000, Math.max(2000, budgetMs - 1000))
    : Math.max(2000, Math.min(8000, Number(opt.timeoutMs) || 6000));
  const deadline = budgetMs ? Date.now() + budgetMs : Infinity;
  report({ phase: 'wave', page: fromPage, names: srcs.map((s) => s.name) });

  // 逐源即时上报：每个源一拿到一条就立刻 report，谁先回前端就先画谁。
  // 每个源自己串行翻页：某一页全是重复（或空）就停，不继续翻假分页。
  const perSource = srcs.map(async (s) => {
    for (let i = 0; i < pageCount; i++) {
      if (stopped.has(s.name) || Date.now() >= deadline) break;
      const page = fromPage + i;
      report({ phase: 'begin', page, src: s.name });
      const items = await searchOne(s, q, perFetchMs, page).catch(() => []);
      const fresh = add(items, s);
      // 有结果就立刻推给前端，不等别的源、不等别的页
      report({
        phase: 'done', page, src: s.name,
        got: (items || []).length, fresh: fresh.length, items: fresh,
      });
      // 重复即停：这一页有内容却一条新的都没有 → 后面多半是同一页假分页，别再请求
      if (!fresh.length) stopped.add(s.name);
    }
  });
  // 有显式总预算时到点返回；没有时等每个源自己结束（每个请求仍有超时），
  // 这样不会因为某一个慢源而把其他源已经拿到的结果丢掉。
  if (budgetMs) {
    await Promise.race([
      Promise.all(perSource),
      new Promise((resolve) => setTimeout(resolve, budgetMs)),
    ]);
  } else {
    await Promise.all(perSource);
  }
  return { items: out, used, timedOut: !!budgetMs && Date.now() >= deadline };
}

async function searchFast(q, opt = {}) {
  const srcs = available();
  const timeout = Math.max(300, Math.min(2500, Number(opt.timeoutMs) || 1000));
  if (!srcs.length) return { items: [], used: {} };
  return new Promise((resolve) => {
    let done = false;
    const items = [];
    const used = {};
    const seen = new Set();
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ items, used });
    };
    const timer = setTimeout(finish, timeout);
    // 不等所有源到齐：哪个源先回条目就先返回，首屏只负责“先有结果”。
    // 完整搜索仍走 searchAll，后续会把更多结果补进来。
    const tasks = srcs.map(async (s) => {
      const got = await searchOne(s, q, timeout, 1).catch(() => []);
      if (done) return;
      for (const x of got) {
        const k = x.magnet || (x.hash || '') + '|' + x.title;
        if (!k || seen.has(k)) continue;
        seen.add(k);
        items.push(x);
        used[s.name] = (used[s.name] || 0) + 1;
        if (items.length >= 2) { finish(); return; }
      }
    });
    Promise.all(tasks).then(finish).catch(finish);
  });
}

module.exports = { list, save, remove, enabled, available, searchAll, searchFast, health };
