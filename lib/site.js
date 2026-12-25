'use strict';
// 资源站会话：自动过 VDF 验证、登录、保持 cookie
const fs = require('fs');
const JF = require('./json-safe');

const BASE = 'https://www.xn--wcv59z.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAVE = require('./paths').p('secrets', 'site-cookie.json');

let jar = {};
let verified = false;

try {
  jar = JF.read(SAVE, valid) || {};
} catch (e) { console.log('[site] cookie 读取失败：' + e.message); jar = {}; }

function valid(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function save() {
  try { JF.write(SAVE, jar, valid); } catch (e) { console.log('[site] cookie 保存失败：' + e.message); }
}
function cookieHeader() {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}
function absorb(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  raw.forEach((c) => {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  });
  save();
}

// req() 的定时器要留到正文读完：只覆盖到响应头的话，r.text() 卡住就没人管。
// 用 WeakMap 把 controller/定时器挂在响应对象上，readText() 负责收尾。
const R_META = new WeakMap();

async function req(p, opt = {}) {
  const headers = {
    'User-Agent': UA,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: BASE + '/',
    ...(opt.headers || {}),
  };
  const ck = cookieHeader();
  if (ck) headers.Cookie = ck;
  // 资源站偶尔会「吊着不回」，以前没有超时，一次搜索能被拖到 7~9 秒；
  // 给个上限，超时就当这次没货，立刻走兜底源。
  // 关键：超时必须覆盖到响应体读完为止。只在 fetch 返回响应头时 clearTimeout，
  // 会让 r.text() 卡住十几秒，快线也会被拖死。
  const ms = Number(opt.timeoutMs) || 2500;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  let r;
  try {
    r = await fetch(BASE + p, {
      method: opt.method || 'GET',
      body: opt.body,
      headers,
      redirect: 'manual',
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
  R_META.set(r, { ctrl, timer, deadline: Date.now() + ms });
  absorb(r);
  return r;
}

// 响应体读取也必须有上限，而且到点要真的把底层流停掉：
// 只让调用方停止等待、不 abort，r.text() 还在后台读，连接和内存一直占着。
function readText(r, ms) {
  const timeout = Math.max(100, Number(ms) || 2500);
  const meta = R_META.get(r) || {};
  // req() 从发请求起就在计时，这里不能重新给满额，否则总时长会翻倍
  const left = meta.deadline ? Math.max(100, meta.deadline - Date.now()) : timeout;
  const wait = Math.min(timeout, left);
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (meta.timer) clearTimeout(meta.timer);
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      try { if (meta.ctrl) meta.ctrl.abort(); } catch (e) { /* 已经结束 */ }
      try { if (r.body && r.body.cancel) Promise.resolve(r.body.cancel()).catch(() => {}); } catch (e) { /* 已经结束 */ }
      resolve('');
    }, wait);
    r.text().then((t) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(t);
    }).catch((e) => {
      if (done) return;
      done = true;
      cleanup();
      reject(e);
    });
  });
}

async function readJson(r, ms) {
  const t = await readText(r, ms);
  try { return JSON.parse(t); } catch (e) { return null; }
}

// 解 VDF：GET /res/pow -> {N,x,t}，算 x^(2^t) mod N，POST 回去
async function solvePow(force) {
  if (!force && (jar.browser_verified === '1' || jar.browser_verified === 1)) { verified = true; return true; }
  try {
    const r = await req('/res/pow');
    if (r.status !== 200) return false;
    const txt = await readText(r, 4000);
    let c = null;
    try { c = JSON.parse(txt); } catch (e) { return false; }
    if (!c || !c.N) return false;
    const N = BigInt('0x' + c.N);
    let y = BigInt('0x' + c.x);
    const t = c.t | 0;
    for (let i = 0; i < t; i++) y = (y * y) % N;
    const r2 = await req('/res/pow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'y=' + y.toString(16),
    });
    const j = (await readJson(r2, 4000)) || {};
    verified = !!(j && j.success);
    return verified;
  } catch (e) { return false; }
}

async function ensure() {
  if (verified) return true;
  return solvePow();
}

// 带 419 自动续期的请求
async function reqVerified(p, opt = {}) {
  // 首屏快线绝不在这里做 POW 验证：验证一次要 2~3 秒，快线等不起；
  // 会话失效就让它快速失败，完整搜索再走验证/重试。
  if (opt.fast) return req(p, opt);
  await ensure();
  let r = await req(p, opt);
  if (r.status === 419 || r.status === 403) {
    // 这一份响应不要了，先把流关掉再重试，避免连接悬着
    try { if (r.body && r.body.cancel) Promise.resolve(r.body.cancel()).catch(() => {}); } catch (e) { /* 已经结束 */ }
    verified = false;
    const ok = await solvePow(true);
    if (ok) r = await req(p, opt);
  }
  return r;
}

// 取验证码：返回 {type, img(底图base64), chars(3个字符图base64)}
async function captcha() {
  await ensure();
  const form = new URLSearchParams();
  form.set('webp', '1');
  const r = await req('/res/captcha/2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
    body: form.toString(),
  });
  const j = await readJson(r, 4000);
  if (!j || !j.img) throw new Error('取验证码失败');
  return { type: j.type || 'jpeg', img: j.img, chars: j.text_img || [] };
}

// 校验点选坐标：info 形如 "12,34-98,56-200,120;350;200"
async function checkCaptcha(info) {
  const form = new URLSearchParams();
  form.set('do', 'check');
  form.set('info', info);
  const r = await req('/res/captcha/2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
    body: form.toString(),
  });
  const j = (await readJson(r, 4000)) || {};
  return j && j.code === 200;
}

// 登录：首次不带验证码，服务器要求时再带
async function login(username, password, code) {
  try {
    await ensure();
    const form = new URLSearchParams();
    form.set('username', username);
    form.set('password', password);
    form.set('siteid', '1');
    form.set('dosubmit', '1');
    form.set('cookietime', '1');
    if (code) form.set('code', code);
    const r = await req('/user/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
      body: form.toString(),
    });
    const txt = await readText(r, 5000);
    let j = null;
    try { j = JSON.parse(txt); } catch (e) { j = null; }
    if (j && j.code === 200) { save(); return { ok: true }; }
    if (j && j.captcha) return { ok: false, needCaptcha: true, msg: j.msg || '需要验证码' };
    if (j) return { ok: false, msg: j.msg || '登录失败' };

    // 资源站 502/维护时会回 nginx 的 HTML 错误页；不要把整段 HTML 甩给用户，
    // 也不要把「官网挂了」误报成账号或密码错误。
    const html = String(txt || '').trim();
    if (r.status >= 500 || /^<!doctype|^<html/i.test(html.slice(0, 40)) || /502 Bad Gateway/i.test(html)) {
      return {
        ok: false,
        upstreamDown: true,
        msg: '资源站官网现在返回 502/维护页，不是你的账号密码问题。等它恢复后再登录；已入库影片播放不受影响。',
      };
    }
    return { ok: false, msg: '资源站返回了网页而不是登录结果，可能站点在维护或地址变了' };
  } catch (e) {
    return {
      ok: false,
      upstreamDown: true,
      msg: '暂时连不上资源站（' + (e && e.name === 'AbortError' ? '请求超时' : (e.message || '网络错误')) + '）。已入库影片播放不受影响，等站点恢复再试。',
    };
  }
}

async function isLoggedIn() {
  try {
    await ensure();
    const r = await req('/res/historys');
    const t = await readText(r, 3000);
    return t.trim().startsWith('{') || t.trim().startsWith('[');
  } catch (e) { return false; }
}

async function page(p) {
  const r = await reqVerified(p);
  return { status: r.status, text: await readText(r, 6000), type: r.headers.get('content-type') || '' };
}

// 从页面里抠出 `_obj.xxx=` 后面的 JSON（括号平衡扫描）
function extractObj(html, key) {
  const tag = `_obj.${key}=`;
  const i = html.indexOf(tag);
  if (i < 0) return null;
  const start = i + tag.length;
  let j = start, depth = 0, inStr = false, esc = false;
  for (; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) { j++; break; } }
  }
  try { return JSON.parse(html.slice(start, j)); } catch (e) { return null; }
}

// 搜索。type: 1电影 2剧集 3动漫 4磁力 5网盘；mode: 1模糊 2适中 3精准
async function search(keyword, opt = {}) {
  const type = opt.type == null ? 4 : opt.type;
  const mode = opt.mode || 1;
  const pageNo = Number(opt.page) || 1;
  let p = `/search?q=${encodeURIComponent(keyword)}&type=${type}&mode=${mode}`;
  if (pageNo > 1) p += `&page=${pageNo}`;
  if (opt.zy) p += `&ziyuan=${encodeURIComponent(opt.zy)}`;
  if (opt.tj) p += `&tj=${encodeURIComponent(opt.tj)}`;
  // 完整搜索给资源站留足 4.5 秒；首屏快线只等 0.9 秒，到点就交给磁力源/完整搜索。
  const reqOpt = { ...opt, timeoutMs: Number(opt.timeoutMs) || (opt.fast ? 900 : 4500) };

  let r;
  try {
    r = await reqVerified(p, reqOpt);
  } catch (e) {
    if (opt.fast) return { ok: false, fastTimeout: true, needLogin: false, html: '' };
    throw e;
  }
  let html = await readText(r, reqOpt.timeoutMs);
  let head = extractObj(html, 'header');
  let data = extractObj(html, 'search');
  if (data) return { ok: true, header: head, search: data, page: extractObj(html, 'page') };
  if (opt.fast) {
    return { ok: false, needLogin: !head || !head.u, html: html.slice(0, 200), fastTimeout: !html };
  }

  // 会话可能被别处刷新（登录页换发了 cookie）：重读磁盘再试一次，别让整个搜索直接判死刑
  if (reloadJar()) {
    r = await reqVerified(p, reqOpt);
    html = await readText(r, reqOpt.timeoutMs);
    head = extractObj(html, 'header');
    data = extractObj(html, 'search');
    if (data) return { ok: true, header: head, search: data, page: extractObj(html, 'page') };
  }
  // 未登录时会被踢回登录壳
  return { ok: false, needLogin: !head || !head.u, html: html.slice(0, 200) };
}

// 从磁盘重读 cookie（登录页 / 别的进程刷新过会话时自愈）
function reloadJar() {
  try {
    const fresh = JSON.parse(fs.readFileSync(SAVE, 'utf8')) || {};
    if (!Object.keys(fresh).length) return false;
    jar = fresh;
    verified = jar.browser_verified === '1' || jar.browser_verified === 1;
    return true;
  } catch (e) { return false; }
}

// 解析磁力资源详情页（/bt/xxx）：拿到干净片名、完整文件清单
// 返回 { ok, id, title, pText, size, files:[{name,size}], magnet, hash }
function parseFileLine(s) {
  const t = String(s || '').trim();
  const m = t.match(/^(.*?)\s*[\(（]([\d.]+)\s*([KMGT]B)[\)）]\s*$/i);
  if (!m) return { name: t, size: 0 };
  const mul = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[m[3].toUpperCase()] || 1;
  return { name: m[1].trim(), size: Math.round(parseFloat(m[2]) * mul) };
}

// 资源站现在把列表里的磁力 hash 藏起来了（list.m 常为空/走按需接口）。
// 真正能拿到 hash 的官方入口是 GET /res/magnet/{bt站点id}，每 IP 约 1 秒 1 次。
// 这里做两件事：按站点 id 串行排队取磁力（不并发轰炸），并把拿到的结果缓存住。
const _magnetCache = new Map();
let _magnetLastAt = 0;
let _magnetChain = Promise.resolve();
async function resMagnet(id, opt = {}) {
  id = String(id || '').trim();
  if (!id) return { ok: false, msg: '缺少磁力ID' };
  const cached = _magnetCache.get(id);
  if (cached && Date.now() - cached.t < 6 * 3600 * 1000) {
    return { ok: true, hash: cached.hash, magnet: cached.magnet };
  }
  const run = async () => {
    const callOnce = async () => {
      const wait = Math.max(0, 1050 - (Date.now() - _magnetLastAt));
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        const j = await api('/res/magnet/' + encodeURIComponent(id), { timeoutMs: Number(opt.timeoutMs) || 5000 });
        _magnetLastAt = Date.now();
        return j;
      } catch (e) {
        _magnetLastAt = Date.now();
        return { error: e };
      }
    };
    let j = await callOnce();
    if (j && Number(j.code) === 429) {
      await new Promise((r) => setTimeout(r, 1100));
      j = await callOnce();
    }
    if (!j || (j.code != null && Number(j.code) !== 200)) {
      return { ok: false, msg: (j && j.msg) || '获取磁力失败' };
    }
    let hash = String(j.hash || '').toLowerCase();
    let magnet = String(j.magnet || '');
    if (!/^[0-9a-f]{40}$/.test(hash)) {
      const mm = magnet.match(/btih:([0-9a-f]{40})/i);
      if (mm) hash = mm[1].toLowerCase();
    }
    if (!/^[0-9a-f]{40}$/.test(hash) && !magnet) return { ok: false, msg: '磁力返回为空' };
    if (!magnet && hash) magnet = `magnet:?xt=urn:btih:${hash}`;
    const val = { hash, magnet };
    _magnetCache.set(id, { t: Date.now(), ...val });
    if (_magnetCache.size > 3000) _magnetCache.delete(_magnetCache.keys().next().value);
    return { ok: true, ...val };
  };
  const p = _magnetChain.then(run, run);
  _magnetChain = p.then(() => {}, () => {});
  return p;
}

async function btDetail(id) {
  const cleanId = String(id || '').replace(/^\/bt\//, '');
  const p = String(id || '').startsWith('/') ? String(id) : `/bt/${id}`;
  const r = await page(p);
  if (r.status !== 200) return { ok: false, status: r.status };
  const d = extractObj(r.text, 'd');
  if (!d || !d.title) return { ok: false, status: r.status, msg: '详情解析失败' };
  let hash = '';
  let magnet = String(d.magnet || '');
  const hm = magnet.match(/btih:([0-9a-f]{40})/i);
  if (hm) hash = hm[1].toLowerCase();
  // 详情页里的磁力被站点隐藏时，走官方按需接口补，不再把「详情页没 magnet」当成没资源。
  if (!hash || !magnet) {
    const rm = await resMagnet(cleanId).catch(() => null);
    if (rm && rm.ok) {
      if (!hash && rm.hash) hash = rm.hash;
      if (!magnet && rm.magnet) magnet = rm.magnet;
    }
  }
  if (!magnet && hash) magnet = `magnet:?xt=urn:btih:${hash}`;
  const files = (d.filelist || []).map(parseFileLine).filter((x) => x.name);
  return {
    ok: true,
    id: d.i || String(id),
    title: d.title,
    pText: d.pText || '',
    sizeText: d.s || '',
    files,
    magnet,
    hash,
    torrent: d.torrent || '',
  };
}

// 作品详情（/mv/xxx）：拿资源列表
async function detail(dir, id) {
  const r = await page(`/${dir}/${id}`);
  const html = r.text;
  return {
    ok: r.status === 200,
    status: r.status,
    header: extractObj(html, 'header'),
    data: extractObj(html, 'info') || extractObj(html, 'detail') || extractObj(html, 'vod'),
    raw: html,
  };
}

async function api(p, opt) {
  await ensure();
  const r = await req(p, opt);
  const t = await readText(r, (opt && opt.timeoutMs) || 4000);
  try { return JSON.parse(t); } catch (e) { return { __raw: t.slice(0, 300), __status: r.status }; }
}

function status() {
  return { hasCookie: Object.keys(jar).length > 0, verified, names: Object.keys(jar) };
}

function reset() {
  jar = {}; verified = false;
  try { fs.unlinkSync(SAVE); } catch (e) {}
}

// ---------- 作品页磁力（/res/downurl/{dir}/{id}）----------
// 资源站「磁力」搜索(type=4)只查磁力索引；新片/预告常只挂在作品页的磁力 tab 里，
// 所以作品页的 1 条磁力不会出现在 type=4 的搜索结果里，但用户手动打开作品页能看到。
// 这里按作品卡补拉作品页磁力，和 type=4 结果合并，避免「站里有、我们搜不到」。
const _workDownCache = new Map();
const _workCardCache = new Map();

function normWorkName(s) {
  return String(s || '').toLowerCase()
    .replace(/[\s·:：\-_—–.,，。!！?？'"“”‘’()（）[\]【】/\\|+]+/g, '');
}

const _CN_WORK_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function workCnNum(s) {
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 1) return _CN_WORK_NUM[s] || 0;
  const i = s.indexOf('十');
  if (i < 0) return 0;
  const hi = i === 0 ? 1 : (_CN_WORK_NUM[s[0]] || 0);
  const lo = i === s.length - 1 ? 0 : (_CN_WORK_NUM[s[i + 1]] || 0);
  return hi * 10 + lo;
}
// 「鱿鱼游戏 第二季」/「第2季」都归成数字季号，用户搜「鱿鱼游戏2」也能命中作品卡
function compactWorkSeason(s) {
  return String(s || '').replace(/第([一二三四五六七八九十\d]+)(季|部)/g, (m, num, unit) => {
    const n = workCnNum(num);
    return n ? String(n) : m;
  });
}

function queryWorkCores(q) {
  const raw = String(q || '').trim();
  const cores = [];
  const push = (s) => {
    const n = normWorkName(s);
    if (n && !cores.includes(n)) cores.push(n);
  };
  push(raw);
  // 去掉年份、画质、常见后缀再比一次（"复仇者联盟5 2026" → "复仇者联盟5"）
  const stripped = raw
    .replace(/[（(]?\s*(19|20)\d{2}\s*[）)]?/g, ' ')
    .replace(/4K|2160P|1080P|720P|HDR|REMUX|磁力|下载|电影|完整版|预告/gi, ' ');
  push(stripped);
  // 中文片名 + 英文名/年份拼在一起的查询：取开头连续的中文/数字段
  // （"复仇者联盟5 Avengers: Doomsday (2026)" → "复仇者联盟5"）
  const seg = raw.match(/^[\u4e00-\u9fff0-9：:·\-]+/);
  if (seg && /[\u4e00-\u9fff]/.test(seg[0])) push(seg[0]);
  for (const c of cores.slice()) {
    const compact = compactWorkSeason(c);
    if (compact !== c) push(compact);
  }
  return cores;
}

function workNameSegments(s) {
  const out = [];
  const parts = String(s || '').toLowerCase().split(/[：:·\-_—–,，.。!！?？'"“”‘’()（）[\]【】/\\|+\s]+/);
  for (const part of parts) {
    const n = normWorkName(part);
    if (!n) continue;
    // 英文/数字短段（the、of、part、2 等）容易误配，只接受至少 3 位且非停用词的段
    if (/^[a-z0-9]+$/.test(n) && (n.length < 3 || /^(the|and|part|of|to|in|for|from|with|a|an)$/.test(n))) continue;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function cardMatchScore(card, q) {
  const cores = queryWorkCores(q);
  if (!cores.length || !card) return 0;
  const t = normWorkName(card.title);
  const name = normWorkName(card.name);
  const rawAliases = String(card.ename || '').split('/');
  const aliases = rawAliases.map(normWorkName).filter(Boolean);
  const titleCompact = compactWorkSeason(card.title) !== String(card.title || '')
    ? normWorkName(compactWorkSeason(card.title)) : '';
  const aliasCompact = rawAliases.map((a) => compactWorkSeason(a) !== String(a || '') ? normWorkName(compactWorkSeason(a)) : '');
  const nameCompact = compactWorkSeason(card.name) !== String(card.name || '')
    ? normWorkName(compactWorkSeason(card.name)) : '';
  const titleSegs = workNameSegments(card.title);
  const aliasSegs = rawAliases.flatMap(workNameSegments);
  const nameSegs = workNameSegments(card.name);
  let best = 0;
  for (const core of cores) {
    if (t && core === t) best = Math.max(best, 120);
    else if (aliases.includes(core)) best = Math.max(best, 110);
    else if (name && core === name) best = Math.max(best, 100);
    else if (titleCompact && core === titleCompact) best = Math.max(best, 118);
    else if (aliasCompact.includes(core)) best = Math.max(best, 108);
    else if (nameCompact && core === nameCompact) best = Math.max(best, 98);
    // 「雷神2」对「雷神2：黑暗世界」：只认按分隔符切出的完整片名段，
    // 不认纯前缀，避免「雷神」把「雷神2」当成同一部。
    else if (titleSegs.includes(core)) best = Math.max(best, 96);
    else if (aliasSegs.includes(core)) best = Math.max(best, 94);
    else if (nameSegs.includes(core)) best = Math.max(best, 90);
  }
  return best;
}

function parseWorkSizeBytes(s) {
  const m = String(s || '').match(/([\d.]+)\s*([KMGT])/i);
  if (!m) return 0;
  const mul = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()];
  return Math.round(parseFloat(m[1]) * mul);
}

function workQualityOf(t, size) {
  const s = String(t || '');
  if (/remux/i.test(s)) return 'REMUX';
  if (/bdmv|原盘|iso\b/i.test(s)) return '原盘';
  if (/2160p|4k|uhd/i.test(s)) return '4K';
  if (/1080p|1080i/i.test(s)) return '1080P';
  if (/720p/i.test(s)) return '720P';
  if (size > 15 * 1024 ** 3) return '4K';
  return '其他';
}

function workMagnetItem(card, row, dir, id) {
  let hash = String(row.m || '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hash)) hash = '';
  const title = String(row.t || '').trim();
  const siteId = String(row.u || '');
  // 站点把 list.m 藏起来时（m 为空），条目本身仍要保留；点入库/播放时再按 siteId 取真实磁力。
  if (!hash && !siteId) return null;
  if (!title) return null;
  const size = parseWorkSizeBytes(row.s);
  const workTitle = card.title || '';
  const aliases = [card.name, ...(String(card.ename || '').split('/'))].map((s) => String(s || '').trim()).filter(Boolean).join(' / ');
  const magnet = hash ? `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(title)}` : '';
  const sub = /预告/.test(String(card.info || '')) ? '预告' : '';
  return {
    source: '资源站',
    title,
    hash,
    magnet,
    siteId,
    pendingMagnet: !hash,
    workDir: dir || card.dir || '',
    workId: id || card.id || '',
    workTitle,
    workYear: Number(card.year) || 0,
    workAliases: aliases,
    size,
    sizeText: String(row.s || '') || '',
    seeders: Number(row.e) || 0,
    leechers: Number(row.d) || 0,
    completed: Number(row.c) || 0,
    quality: workQualityOf(title, size),
    sub,
    timeText: String(row.n || ''),
    poster: (dir || card.dir) && (id || card.id) ? `https://s.tutu.pm/img/${dir || card.dir}/${id || card.id}/256.webp` : '',
    kind: 'video',
    fromWork: true,
  };
}

async function fetchWorkDownlist(dir, id, opt = {}) {
  dir = String(dir || '').trim();
  id = String(id || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(dir) || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const key = dir + '/' + id;
  const hit = _workDownCache.get(key);
  if (!opt.refresh && hit && Date.now() - hit.t < 5 * 60 * 1000) return hit.v;
  let j;
  try {
    j = await api(`/res/downurl/${dir}/${id}`, { timeoutMs: Number(opt.timeoutMs) || 4000 });
  } catch (e) { return null; }
  if (!j || (j.code != null && Number(j.code) !== 200) || !j.downlist) return null;
  const v = { downlist: j.downlist, playlist: j.playlist || {}, panlist: j.panlist || {} };
  _workDownCache.set(key, { t: Date.now(), v });
  return v;
}

// 已知作品 dir/id 时直接拿作品页磁力（作品卡可选，用于补中文名/别名/预告标记）
async function workMagnetsByCard(dir, id, card, opt = {}) {
  const down = await fetchWorkDownlist(dir, id, opt);
  if (!down) return { ok: false, card: card || null, items: [] };
  const c = card || {};
  const L = (down.downlist && down.downlist.list) || {};
  // 接口 list 是列式对象 {m:[],t:[],s:[],e:[],d:[],c:[],u:[],n:[]}；兼容数组形态
  const list = Array.isArray(L)
    ? L
    : (L.t || []).map((_, i) => ({
      m: (L.m || [])[i], t: (L.t || [])[i], s: (L.s || [])[i],
      e: (L.e || [])[i], d: (L.d || [])[i], c: (L.c || [])[i],
      u: (L.u || [])[i], n: (L.n || [])[i],
    }));
  const items = list.map((row) => workMagnetItem(c, row, dir, id)).filter(Boolean);
  return { ok: true, card: { dir, id, title: c.title || '', name: c.name || '', ename: c.ename || '', year: Number(c.year) || 0, info: c.info || '' }, items };
}

// 按关键词先找最贴切的作品卡（type=8），再补它的作品页磁力；找不到同名作品卡就不硬凑。
async function workMagnets(q, opt = {}) {
  const query = String(q || '').trim();
  if (!query) return { ok: true, card: null, items: [] };
  let card = opt.card || null;
  if (!card) {
    const ck = 'q:' + query;
    const hitC = _workCardCache.get(ck);
    if (hitC && Date.now() - hitC.t < 5 * 60 * 1000) {
      card = hitC.v;
    } else {
      let r;
      try {
        r = await search(query, { type: 8, mode: 1, timeoutMs: Number(opt.timeoutMs) || 4500 });
      } catch (e) { return { ok: false, card: null, items: [] }; }
      const L = (r && r.ok && r.search && r.search.l) || {};
      const n = (L.title || []).length;
      let best = null, bestScore = 0;
      for (let i = 0; i < n; i++) {
        const c = {
          dir: (L.d || [])[i] || '',
          id: (L.i || [])[i] || '',
          title: (L.title || [])[i] || '',
          name: (L.name || [])[i] || '',
          ename: (L.ename || [])[i] || '',
          year: Number((L.year || [])[i]) || 0,
          info: (L.info || [])[i] || '',
        };
        const sc = cardMatchScore(c, query);
        if (!sc) continue;
        if (sc > bestScore || (sc === bestScore && best && c.year > best.year)) { best = c; bestScore = sc; }
      }
      card = best;
      // 只缓存命中的作品卡：资源站偶发软限流/超时会让 type=8 回空，
      // 如果把 null 也缓存 5 分钟，后面重试也会一直拿 null，作品页磁力直接全漏。
      if (card) _workCardCache.set(ck, { t: Date.now(), v: card });
    }
  }
  if (!card || !card.dir || !card.id) return { ok: true, card: null, items: [] };
  return workMagnetsByCard(card.dir, card.id, card, opt);
}

module.exports = { captcha, checkCaptcha, login, isLoggedIn, page, search, detail, btDetail, resMagnet, api, status, reset, ensure, reloadJar, workMagnets, workMagnetsByCard, fetchWorkDownlist };
