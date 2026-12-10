'use strict';
// 搜索层：资源站（教父）为主源，TPB 兜底
const site = require('./site');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// 服务启动后预热资源站会话：重启后的第一次搜索不再先花 2~3 秒算 POW，
// 否则首屏快线会因为没有 verified 直接被资源站打回空结果。
setTimeout(() => { try { site.ensure().catch(() => {}); } catch (e) { /* 预热失败不影响搜索 */ } }, 800);

const SUB = ['', '简体', '繁体', '简繁', '中文'];

function magnetOf(hash, name) {
  const h = String(hash).toLowerCase();
  return `magnet:?xt=urn:btih:${h}&dn=${encodeURIComponent(name || h)}`;
}

function sizeText(bytes) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = Number(bytes) || 0, i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(n >= 100 ? 0 : 2) + ' ' + u[i];
}

// "35.66G" -> 字节
function parseSize(s) {
  const m = String(s || '').match(/([\d.]+)\s*([KMGT])/i);
  if (!m) return 0;
  const mul = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()];
  return Math.round(parseFloat(m[1]) * mul);
}

function qualityOf(name, sizeBytes) {
  const s = String(name || '');
  if (/remux/i.test(s)) return 'REMUX';
  if (/bdmv|原盘|iso\b/i.test(s)) return '原盘';
  if (/2160p|4k|uhd/i.test(s)) return '4K';
  if (/1080p|1080i/i.test(s)) return '1080P';
  if (/720p/i.test(s)) return '720P';
  if (sizeBytes > 15 * 1024 ** 3) return '4K';
  return '其他';
}

// ---------- 源 1：资源站（磁力，type=4）----------
const QUALITY_FILTERS = {
  '4K': ['4K'],
  '中字4K': ['中字4K'],
  '1080P': ['1080P'],
  '中字1080P': ['中字1080P'],
};

async function searchSite(q, opt = {}) {
  // 资源站按 page 翻页；前端一次要 1~2 批，这里必须把 fromPage/pages 真正带给站点，
  // 否则第 2 页永远还是第 1 页，前端只能判断“没有更多了”。
  const fromPage = Math.max(1, Number(opt.fromPage) || 1);
  const pageCount = Math.max(1, Number(opt.pages) || (opt.page2 === false ? 1 : 10));
  const siteTimeout = Number(opt.timeoutMs) || (opt.fast ? 900 : 4500);
  const isAbort = (e) => !!(e && (e.name === 'AbortError' || e.name === 'TimeoutError'
    || /abort|timed? ?out/i.test(String(e.message || ''))));
  let first;
  try {
    first = await site.search(q, { type: 4, mode: opt.mode || 1, page: fromPage, zy: opt.zy || '', fast: !!opt.fast, timeoutMs: siteTimeout });
  } catch (e) {
    // 资源站偶尔「吊着不回」被超时打断。这不是没货：隔 200ms 用更长的超时再试一次。
    // 以前直接把 e.message（英文 "This operation was aborted"）当提示发给前端，
    // 手机上就变成「This operation was aborted · 没找到相关资源」，看着像被人屏蔽了。
    if (isAbort(e) && !opt.siteRetried) {
      await new Promise((r) => setTimeout(r, 200));
      const retryMs = Math.max(siteTimeout + 1500, Math.min(8000, siteTimeout * 2));
      return searchSite(q, { ...opt, timeoutMs: retryMs, siteRetried: true });
    }
    return {
      items: [],
      note: isAbort(e) ? '资源站这次没回应（超时，不是你搜错了），稍等一下再点一次搜索'
        : ('资源站出错：' + String((e && e.message) || e).slice(0, 60)),
      totalPages: 0,
      siteFailed: true,
    };
  }
  if (!first.ok) {
    return {
      items: [],
      note: first.needLogin ? '资源站未登录' : (first.fastTimeout ? '资源站快线到点未回' : '资源站无响应'),
      totalPages: 0,
      siteFailed: !first.needLogin,
    };
  }

  const d = first.search;
  const items = [];
  // 资源站把新番/连载条目的 magnet 留空，真实 hash 藏在详情页 /bt/{id}。
  // 这些条目不能丢：先记下来，列表抓完后并行回详情页补全。
  const pending = [];
  const mkItem = (hash, t, L, i) => {
    const size = parseSize((L.size || [])[i]);
    const posterDir = (L.zd || [])[i], posterId = (L.zi || [])[i];
    return {
      source: '资源站',
      title: t,
      hash: hash.toLowerCase(),
      magnet: magnetOf(hash, t),
      siteId: (L.i || [])[i] || '',
      workDir: posterDir || '',      // mv 电影 / tv 剧集 / ac 动漫
      workId: posterId || '',        // 所属作品 id，用来归堆 + 查年份
      size,
      sizeText: (L.size || [])[i] || sizeText(size),
      seeders: Number((L.seeds || [])[i]) || 0,
      leechers: 0,
      quality: qualityOf(t, size),
      sub: SUB[Number((L.z || [])[i]) || 0] || '',
      timeText: (L.time || [])[i] || '',
      poster: posterDir && posterId ? `https://s.tutu.pm/img/${posterDir}/${posterId}/256.webp` : '',
      kind: 'video',
    };
  };
  const take = (L) => {
    const n = (L.title || []).length;
    for (let i = 0; i < n; i++) {
      const t = L.title[i];
      const hash = L.magnet && L.magnet[i];
      const siteId = (L.i || [])[i] || '';
      if (hash && /^[0-9a-f]{40}$/i.test(hash)) {
        items.push(mkItem(hash, t, L, i));
      } else if (siteId) {
        // magnet 空但有站点 id → 回详情页拿真实 hash
        pending.push({ t, L, i, siteId });
      }
    }
  };

  take(d.l || {});

  // 第一页一解析完就先回调，让前端先把资源站结果画出来，不等后续页/磁力源。
  if (typeof opt.onFirstPage === 'function') {
    try { opt.onFirstPage(items.slice(), q); } catch (e) { /* 回调失败不影响搜索 */ }
  }

  // 首屏快线：只取第一页已经带 hash 的条目，绝不回详情页补空磁链。
  // 这里如果等 fillPending，一个词就能再拖 5~15 秒，快线就失去意义了；
  // 完整搜索仍走下面的 fillPending，结果不会少。
  if (opt.fast) {
    const totalFast = Number((d.ns || [])[d.ty]) || items.length;
    return {
      items,
      note: `磁力 ${items.length} 条 / 共 ${totalFast}`,
      total: totalFast,
      totalPages: 1,
      zy: d.zy && Object.keys(d.zy).length ? Object.keys(d.zy) : [],
      fast: true,
    };
  }

  // 总页数兜底：站点 page.pages 字段名/结构会变，取不到时用 ns[ty] 总数除以每页条数推算，
  // 再取不到就按当前已抓页数算，绝不因为解析失败把结果砍成 1 页。
  const nsTotal = Number((d.ns || [])[d.ty]) || 0;
  const perPage = ((d.l && d.l.title) || []).length || 20;
  const reported = Math.max(1, Number(first.page && first.page.pages) || 0);
  const estimated = nsTotal > 0 ? Math.ceil(nsTotal / perPage) : 0;
  const sourcePages = Math.max(reported, estimated, fromPage + pageCount - 1);
  const lastPage = Math.min(sourcePages, fromPage + pageCount - 1);

  // 空磁链条目回详情页补真实 hash：分批并行 + 兜底超时，某条详情页卡住也不拖死整次搜索。
  const fillPending = async () => {
    if (!pending.length) return 0;
    const batch = pending.splice(0, pending.length);  // 取走并清空，避免后续页追加后重复补
    const BATCH = 8;
    let added = 0;
    for (let k = 0; k < batch.length; k += BATCH) {
      await Promise.all(batch.slice(k, k + BATCH).map(async (p) => {
        try {
          const det = await Promise.race([
            site.btDetail(p.siteId),
            new Promise((res) => setTimeout(() => res(null), 5000)),
          ]);
          if (det && det.ok && det.hash && /^[0-9a-f]{40}$/i.test(det.hash)) {
            items.push(mkItem(det.hash, p.t, p.L, p.i));
            added++;
          }
        } catch (e) { /* 单条补全失败跳过，不影响其它条目 */ }
      }));
    }
    return added;
  };

  // 后续页并行抓 + 首屏空磁链补全并行跑：都不阻塞"资源站先出"的首页回调。
  let pageJob = Promise.resolve();
  if (lastPage > fromPage) {
    const jobs = [];
    for (let p = fromPage + 1; p <= lastPage; p++) {
      jobs.push(site.search(q, { type: 4, mode: opt.mode || 1, page: p, zy: opt.zy || '' })
        .then((r) => { if (r.ok && r.search.l) take(r.search.l); })
        .catch(() => { /* 忽略单页失败 */ }));
    }
    pageJob = Promise.all(jobs);
  }
  // 先补第一页已经收集到的空磁链（后续页可能还会追加，等 pageJob 完成后再补一轮）
  const firstAdded = await fillPending();
  if (firstAdded && typeof opt.onFirstPage === 'function' && items.length) {
    try { opt.onFirstPage(items.slice(), q); } catch (e) { /* 忽略 */ }
  }
  await pageJob;
  // 后续页新追加的空磁链条目再补一轮
  if (pending.length) {
    const more = await fillPending();
    if (more && typeof opt.onFirstPage === 'function' && items.length) {
      try { opt.onFirstPage(items.slice(), q); } catch (e) { /* 忽略 */ }
    }
  }

  const total = nsTotal || items.length;
  const zyMap = d.zy && Object.keys(d.zy).length ? Object.keys(d.zy) : [];
  return {
    items,
    note: `磁力 ${items.length} 条 / 共 ${total}`,
    total,
    totalPages: sourcePages,
    zy: zyMap,
  };
}

// ---------- 源 2：资源站网盘（type=5）----------
// 原站给什么就显示什么：115 的可直接转存，夸克/百度/迅雷/天翼只做展示，
// 只保留能转存到 115 的网盘直链。夸克/百度/迅雷/天翼这类链接本站无法代转存，
// 显示出来只是「需自行打开」的噪音（还会混进搜索结果占位置），一律不进结果。
function panPlatform(u) {
  const s = String(u || '');
  if (/115(cdn)?\.com\/s\//i.test(s)) return '115';
  if (/pan\.quark\.cn/i.test(s)) return '夸克网盘';
  if (/pan\.baidu\.com/i.test(s)) return '百度网盘';
  if (/pan\.xunlei\.com/i.test(s)) return '迅雷网盘';
  if (/cloud\.189\.cn/i.test(s)) return '天翼云盘';
  return '网盘';
}
async function searchSitePan(q, opt = {}) {
  try {
    const fromPage = Math.max(1, Number(opt.fromPage) || 1);
    const pages = Math.max(1, Number(opt.pages) || 1);
    const out = [];
    for (let p = fromPage; p < fromPage + pages; p++) {
      const r = await site.search(q, { type: 5, mode: 1, page: p });
      if (!r.ok || !r.search || !r.search.l) continue;
      const L = r.search.l;
      (L.url || []).forEach((u, i) => {
        const plat = panPlatform(u);
        if (plat !== '115') return;   // 非 115 网盘无法转存，不进结果
        out.push({
          source: '115分享',
          panPlatform: plat,
          canSave: true,
          title: L.title[i],
          hash: 'pan_' + p + '_' + i + '_' + String(u).replace(/\W/g, '').slice(-14),
          magnet: '',
          panUrl: u,
          size: 0,
          sizeText: plat,
          seeders: 0,
          quality: qualityOf(L.title[i], 0),
          kind: 'pan',
        });
      });
      if (!(L.url || []).length) break;
    }
    return out;
  } catch (e) { return []; }
}

// ---------- 源 3：TPB 兜底 ----------
async function searchApibay(q) {
  const url = `https://apibay.org/q.php?q=${encodeURIComponent(q)}&cat=0`;
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('apibay HTTP ' + r.status);
  const arr = await r.json();
  if (!Array.isArray(arr)) return [];
  if (arr.length === 1 && String(arr[0].id) === '0') return [];
  return arr
    .filter((x) => /^[0-9a-fA-F]{40}$/.test(String(x.info_hash || '')))
    .map((x) => ({
      source: 'TPB',
      title: x.name,
      hash: String(x.info_hash).toLowerCase(),
      magnet: magnetOf(x.info_hash, x.name),
      size: Number(x.size) || 0,
      sizeText: sizeText(x.size),
      seeders: Number(x.seeders) || 0,
      leechers: Number(x.leechers) || 0,
      files: Number(x.num_files) || 0,
      quality: qualityOf(x.name, Number(x.size) || 0),
      kind: 'video',
    }))
    .filter((x) => x.kind === 'video');
}

// ---------- 聚合 ----------
const Q_RANK = { '原盘': 6, 'REMUX': 5, '4K': 4, '1080P': 3, '720P': 2, '其他': 1 };

async function search(keyword, opt = {}) {
  const q = String(keyword || '').trim();
  if (!q) return { items: [], notes: ['关键词为空'] };

  const notes = [];
  // 把 onSite 转成 searchSite 的 onFirstPage：第一页一解析完就回调，
  // 不等后续页抓完、更不等 115/TPB，前端能最早把资源站结果画出来。
  const siteOpt = Object.assign({}, opt);
  if (typeof opt.onSite === 'function') {
    siteOpt.onFirstPage = (firstItems, qq) => {
      if (!Array.isArray(firstItems) || !firstItems.length) return;
      try { opt.onSite({ items: firstItems, query: qq }); } catch (e) { /* 进度回调失败不影响搜索 */ }
    };
  }
  // 网盘分享链接一律不进搜索结果：115 离线只认磁力/BT种子/电驴/HTTP 直链，
  // 夸克/百度/天翼/迅雷这类分享页本站既转存不了、用户也用不上，整条链路摘掉。
  const siteTask = searchSite(q, siteOpt);
  const tasks = [siteTask];
  if (opt.withTpb) tasks.push(searchApibay(q).catch((e) => { notes.push('TPB：' + e.message.slice(0, 60)); return []; }));

  const res = await Promise.allSettled(tasks);
  let items = [], zy = [], total = 0, totalPages = 0, siteFailed = false;
  const a = res[0];
  if (a.status === 'fulfilled') {
    items = items.concat(a.value.items || []);
    if (a.value.note) notes.push(a.value.note);
    siteFailed = !!a.value.siteFailed;
    zy = a.value.zy || [];
    total = a.value.total || 0;
    totalPages = a.value.totalPages || 0;
  } else {
    siteFailed = true;
    notes.push('资源站出错，稍等一下再点一次搜索');
  }

  if (res[1] && res[1].status === 'fulfilled') items = items.concat(res[1].value);

  // 去重（不做任何标题过滤）
  const seen = new Set();
  items = items.filter((x) => {
    if (!x) return false;
    if (!x.hash || seen.has(x.hash)) return false;
    seen.add(x.hash);
    return true;
  });

  // 排序：片名对得上的优先，再看画质档、做种、大小
  const C = require('./classify');
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_.:：·\[\]【】()（）]/g, '');
  const qn = norm(q);
  const nameRank = (title) => {
    const m = norm(C.parse(title).title);
    if (m === qn) return 2;
    if (m.startsWith(qn)) return 1;
    return m.includes(qn) ? 1 : 0;
  };
  items.sort((x, y) => {
    const dn = nameRank(y.title) - nameRank(x.title);
    if (dn) return dn;
    const dq = (Q_RANK[y.quality] || 0) - (Q_RANK[x.quality] || 0);
    if (dq) return dq;
    if (y.seeders !== x.seeders) return y.seeders - x.seeders;
    return y.size - x.size;
  });

  return { items, notes, zy, total, totalPages, siteFailed, query: q };
}

// 从资源站作品库反查上映年份（用于资源名里没有年份的情况）
async function yearOf(title) {
  const t = String(title || '').trim();
  if (!t) return null;
  try {
    const r = await site.search(t, { type: 1, mode: 3 });
    if (!r.ok || !r.search || !r.search.l) return null;
    const L = r.search.l;
    const key = (s) => String(s || '').replace(/\s/g, '').toLowerCase();
    const i = (L.title || []).findIndex((x) => key(x) === key(t));
    if (i < 0) return null;   // 必须是同名作品，避免张冠李戴
    const y = Number((L.year || [])[i]);
    return y >= 1900 && y <= 2035 ? y : null;
  } catch (e) { return null; }
}

module.exports = { search, searchSite, searchSitePan, yearOf, magnetOf, sizeText, parseSize, qualityOf };
