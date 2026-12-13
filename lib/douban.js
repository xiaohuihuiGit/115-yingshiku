'use strict';
// 豆瓣想看：只读公开的个人想看页，不代替用户登录、不自动点想看。
// 豆瓣对无 Cookie 的请求比较敏感，配置里的 Cookie 只在本机 data/config 下保存。
const fs = require('fs');
const PATHS = require('./paths');

const FILE = PATHS.p('config', 'douban.json');
const DEF = { userId: '', cookie: '', lastAt: 0, lastMsg: '' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

function normalize(o) {
  const c = Object.assign({}, DEF, o || {});
  c.userId = String(c.userId || '').trim();
  c.cookie = String(c.cookie || '').trim();
  c.lastAt = Number(c.lastAt) || 0;
  c.lastMsg = String(c.lastMsg || '').slice(0, 300);
  return c;
}
function load() {
  try { return normalize(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { return normalize({}); }
}
function save(patch) {
  const c = normalize(Object.assign({}, load(), patch || {}));
  fs.mkdirSync(PATHS.DIRS.config, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(c, null, 2), 'utf8');
  return c;
}
function status() {
  const c = load();
  return { ok: true, userId: c.userId, hasCookie: !!c.cookie, lastAt: c.lastAt, lastMsg: c.lastMsg };
}
function decode(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}

async function wishlist(limit) {
  const c = load();
  if (!c.userId) throw new Error('先在配置里填豆瓣用户 ID（个人主页 /people/xxx/ 里的 xxx）');
  const url = 'https://www.douban.com/people/' + encodeURIComponent(c.userId) + '/wish';
  const r = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(c.cookie ? { Cookie: c.cookie } : {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const html = await r.text();
  if (!r.ok) {
    const msg = r.status === 403 || r.status === 418 ? '豆瓣拦截了这次请求，换一个 Cookie 或稍后再试' : ('豆瓣返回 HTTP ' + r.status);
    save({ lastAt: Date.now(), lastMsg: msg });
    throw new Error(msg);
  }
  const items = [];
  const seen = new Set();
  const push = (id, title, href) => {
    const key = String(id || title || '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push({ id: String(id || ''), title: decode(title), url: href || (id ? 'https://movie.douban.com/subject/' + id + '/' : '') });
  };
  // 想看页两种常见结构：新版卡片里的 subject link，旧版 item 里的 em > a。
  const re1 = /href="https:\/\/movie\.douban\.com\/subject\/(\d+)\/"[^>]*>([\s\S]{1,120}?)<\/a>/gi;
  let m;
  while ((m = re1.exec(html))) push(m[1], m[2], 'https://movie.douban.com/subject/' + m[1] + '/');
  const re2 = /<li[^>]*class="[^"]*item[^"]*"[\s\S]{0,800}?<a[^>]+href="([^"]+)"[^>]*>([\s\S]{1,120}?)<\/a>/gi;
  while ((m = re2.exec(html))) {
    const mm = m[1].match(/subject\/(\d+)/);
    push(mm ? mm[1] : m[1], m[2], m[1]);
  }
  const out = items.slice(0, Math.max(1, Math.min(100, Number(limit) || 50)));
  save({ lastAt: Date.now(), lastMsg: '读到 ' + out.length + ' 条想看' });
  return { ok: true, at: Date.now(), total: items.length, items: out, url: url };
}

module.exports = { load, save, status, wishlist };
