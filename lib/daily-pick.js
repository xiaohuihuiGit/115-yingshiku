'use strict';
// 每日推荐挑种：和找片搜索共用同一条链路（搜索层返回资源站 siteId，缺 hash 时按需取磁力）。
// 以前这里只认带 magnet 的结果，资源站把列表 hash 藏起来后，所有等待影片都会被当成“没搜到种子”。
const S = require('./search');
const site = require('./site');
const C = require('./classify');
const HOT = require('./hot');

const MIN_DAILY_BYTES = 100 * 1024 ** 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 资源站列表偶尔不返回体积（size 为空/0），不能因为缺大小就把整条结果当没种子；
// 已知体积太大的样片/字幕包才挡掉，大小留到下载前/归档时再卡。健康探针也用这同一套判断。
function usable(x) {
  if (!x || x.kind === 'pan' || x.sub === '预告') return false;
  if (!(x.magnet || x.siteId)) return false;
  const sz = Number(x.size) || 0;
  return !(sz > 0 && sz < MIN_DAILY_BYTES);
}

// 搜种子的候选片名写法：原名 → 去副标题 → 简称（复仇者联盟5 → 复联5）→ 去季数主干
function torrentQueries(name) {
  const raw = String(name || '').trim();
  if (!raw) return [];
  const out = [];
  const add = (s) => {
    const v = String(s || '').replace(/[：:·\-—]+$/g, '').replace(/\s+/g, ' ').trim();
    if (v.length >= 2 && !out.includes(v)) out.push(v);
  };
  const base = raw
    .replace(/第\s*[一二三四五六七八九十\d]+\s*季/g, '')
    .replace(/年番\s*\d+/g, '')
    .replace(/特别篇|剧场版|番外篇?/g, '')
    .trim();
  const mainOnly = (s) => String(s || '').split(/\s*[：:]\s*|\s+[-—–]\s+/)[0].trim();
  const short = (s) => String(s || '').replace(/复仇者联盟/g, '复联');
  add(raw);
  add(mainOnly(raw));
  add(base);
  add(mainOnly(base));
  add(short(mainOnly(base)));
  add(short(base));
  return out.slice(0, 5);
}

function normName(s, clean) {
  const v = String(s || '').trim();
  if (!v) return '';
  return HOT.norm(clean ? C.cleanTitle(v) : v);
}

// 资源站作品页补来的磁力，标题常是英文发布名（Dune: Part Three…），
// 中文片名 / 别名在 workTitle / workAliases；挑种比对必须一起认，否则会把正确资源挡掉。
function itemNameNorms(x) {
  const out = [];
  const add = (s) => {
    const raw = String(s || '').trim();
    if (!raw) return;
    [normName(raw, true), normName(raw, false)].forEach((v) => {
      if (v && !out.includes(v)) out.push(v);
    });
  };
  add(x && x.title);
  if (x && x.title) add((C.parse(String(x.title)) || {}).title);
  add(x && x.workTitle);
  String((x && x.workAliases) || '').split('/').forEach(add);
  return out;
}

function itemYear(x) {
  const y = Number((C.parse(String((x && x.title) || '')) || {}).year) || 0;
  return y >= 1900 && y <= 2035 ? y : 0;
}

// 拿一个片名去搜，挑综合最优的种子；结果只带 siteId 时按需取一次磁力
async function bestTorrent(name, want4k, yearHint, opt = {}) {
  const raw = String(name || '').trim();
  const base = raw
    .replace(/第\s*[一二三四五六七八九十\d]+\s*季/g, '')
    .replace(/年番\s*\d+/g, '')
    .replace(/特别篇|剧场版|番外篇?/g, '')
    .trim();
  const tries = torrentQueries(name);
  if (!tries.length) return null;
  const primary = new Set([normName(raw, true), normName(base || raw, true)].filter(Boolean));
  const allNorms = new Set([...primary, ...tries.map((q) => normName(q, true)).filter(Boolean)]);
  const wantYear = Number(yearHint) || 0;
  const seasonTag = (String(name).match(/第\s*([一二三四五六七八九十\d]+)\s*季|年番\s*(\d+)|S(?:eason)?\s*(\d{1,2})/i) || [])
    .slice(1).find(Boolean) || '';

  const matchOf = (x) => {
    let matched = false, score = -45;
    itemNameNorms(x).forEach((m) => {
      if (!m) return;
      allNorms.forEach((n) => {
        if (!n) return;
        if (m === n) {
          matched = true;
          score = Math.max(score, primary.has(n) ? 100 : 75);
        } else if (m.startsWith(n) || n.startsWith(m)) {
          // 续集护栏：要「沙丘3 / 复仇者联盟5」不能把「沙丘 / 复仇者联盟」当命中；
          // 反过来要第一部也不能把「沙丘2」当命中（多出来的部分以数字开头就拒绝）。
          const short = m.length <= n.length ? m : n;
          const long = m.length <= n.length ? n : m;
          if (!/^\d/.test(long.slice(short.length))) {
            matched = true;
            score = Math.max(score, 40);
          }
        }
      });
    });
    return { matched, score };
  };

  const rate = (x) => {
    let s = matchOf(x).score;
    const rawTitle = HOT.norm(x.title);
    if (seasonTag && rawTitle.includes(HOT.norm(seasonTag))) s += 30;
    if (x.sub) s += 25;
    if (want4k && (x.quality === '4K' || x.quality === 'REMUX')) s += 40;
    else if (x.quality === '1080P') s += 18;
    // 同名片按年份避坑：要 2026 版就别把 2019/2024 老版当新版下
    if (wantYear) {
      const ry = itemYear(x);
      if (ry && ry === wantYear) s += 20;
      else if (ry && ry !== wantYear) s -= 120;
    }
    // 集数越全越好（「全76集」比「更新到12集」划算）
    const epm = String(x.title).match(/全\s*(\d{1,4})\s*[集话]/);
    if (epm) s += Math.min(20, Number(epm[1]) / 4);
    if (/国语|国配|国英|简繁|中字/.test(String(x.title || '') + ' ' + String(x.workTitle || ''))) s += 8;
    s += Math.min(Number(x.seeders) || 0, 15);
    return s;
  };
  // 护栏：只认片名（含作品中文名/别名）能对上的结果，避免「谷雨」被下成「倾世锦鳞谷雨来」这种误匹配
  const accept = (x) => {
    if (!matchOf(x).matched) return false;
    if (wantYear) {
      const ry = itemYear(x);
      if (ry && ry !== wantYear) return false;
    }
    return true;
  };

  const maxResolve = Math.max(1, Math.min(5, Number(opt.maxResolve) || 3));
  const dbg = typeof opt.debug === 'function' ? opt.debug : null;
  let resolvedTotal = 0;
  // 先搜原名；原名搜不到或结果对不上，再试副标题/简称，不额外增加正常片的搜索次数
  for (const q of tries) {
    // 和手动找片一致：1 页 type=4 + 同名作品页磁力；不再默认翻 10 页拖慢每日任务
    const r = await S.search(q, { limit: 80, pages: 1 }).catch(() => null);
    const all = (r && r.items || []);
    const got = all.filter(usable);
    if (dbg) dbg('query', q, 'all', all.length, 'got', got.length, 'notes', (r && r.notes) || []);
    if (got.length) {
      got.sort((a, b) => rate(b) - rate(a));
      const hits = got.filter(accept);
      if (dbg) dbg('hits', hits.length, hits.slice(0, 3).map((x) => ({ t: String(x.title || '').slice(0, 40), s: x.siteId, m: !!x.magnet, r: rate(x) })));
      for (const cand of hits) {
        if (cand.magnet) {
          const hm = String(cand.magnet).match(/btih:([0-9a-f]{40})/i);
          return { ...cand, hash: String(cand.hash || (hm && hm[1]) || '').toLowerCase() };
        }
        if (!cand.siteId || resolvedTotal >= maxResolve) continue;
        resolvedTotal++;
        const rm = await site.resMagnet(cand.siteId, { timeoutMs: 6000 }).catch((e) => ({ ok: false, msg: e.message }));
        if (dbg) dbg('resolve', cand.siteId, rm && rm.ok, (rm && rm.msg) || '');
        if (rm && rm.ok && rm.magnet) {
          const hm = String(rm.magnet).match(/btih:([0-9a-f]{40})/i);
          const hash = String(rm.hash || (hm && hm[1]) || '').toLowerCase();
          return { ...cand, hash, magnet: rm.magnet, pendingMagnet: false };
        }
        await sleep(300);
      }
    }
    await sleep(500);
  }
  return null;
}

module.exports = { bestTorrent, torrentQueries, itemNameNorms, usable, MIN_DAILY_BYTES };