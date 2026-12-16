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

async function btDetail(id) {
  const p = String(id || '').startsWith('/') ? String(id) : `/bt/${id}`;
  const r = await page(p);
  if (r.status !== 200) return { ok: false, status: r.status };
  const d = extractObj(r.text, 'd');
  if (!d || !d.title) return { ok: false, status: r.status, msg: '详情解析失败' };
  let hash = '';
  const hm = String(d.magnet || '').match(/btih:([0-9a-f]{40})/i);
  if (hm) hash = hm[1].toLowerCase();
  const files = (d.filelist || []).map(parseFileLine).filter((x) => x.name);
  return {
    ok: true,
    id: d.i || String(id),
    title: d.title,
    pText: d.pText || '',
    sizeText: d.s || '',
    files,
    magnet: d.magnet || '',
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

module.exports = { captcha, checkCaptcha, login, isLoggedIn, page, search, detail, btDetail, api, status, reset, ensure, reloadJar };
