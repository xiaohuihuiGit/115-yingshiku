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
    // 资源站偶发把正常请求踢成登录壳（会话瞬时抖动/限流），以前只回一句「资源站未登录」
    // 就直接把这次搜索交出去：磁力源有货时整个结果就只剩几条磁力，作品页全漏。
    // 完整搜索等 700ms 再问一次，仍失败才对外报未登录/无响应；快线保持不等。
    if (!opt.fast && !opt.siteAuthRetried) {
      await new Promise((r) => setTimeout(r, 700));
      return searchSite(q, {
        ...opt,
        siteAuthRetried: true,
        siteRetried: true,
        timeoutMs: Math.max(4500, Number(opt.timeoutMs) || 0),
      });
    }
    return {
      items: [],
      note: first.needLogin ? '资源站未登录' : (first.fastTimeout ? '资源站快线到点未回' : '资源站无响应'),
      totalPages: 0,
      siteFailed: !first.needLogin,
    };
  }

  const d = first.search;
  const items = [];
  // 站点现在常把列表里的 magnet/hash 隐藏起来，只留站点 id。
  // 这些条目仍然必须展示（不能因为拿不到 hash 就整条丢掉），点入库/播放时再按 siteId 取磁力。
  const mkItem = (hash, t, L, i) => {
    const h = /^[0-9a-f]{40}$/i.test(String(hash || '')) ? String(hash).toLowerCase() : '';
    const size = parseSize((L.size || [])[i]);
    const posterDir = (L.zd || [])[i], posterId = (L.zi || [])[i];
    return {
      source: '资源站',
      title: t,
      hash: h,
      magnet: h ? magnetOf(h, t) : '',
      pendingMagnet: !h,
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
        // 有站点 id 就保留：标题/大小照常展示，磁力在入库时按需取
        items.push(mkItem('', t, L, i));
      }
    }
  };

  take(d.l || {});

  // 第一页一解析完就先回调，让前端先把资源站结果画出来，不等后续页/磁力源。
  if (typeof opt.onFirstPage === 'function') {
    try { opt.onFirstPage(items.slice(), q); } catch (e) { /* 回调失败不影响搜索 */ }
  }

  // 首屏快线：只取第一页，不等后续页/磁力源（列表条目已在上面直接保留，包括待补磁力的）。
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

  // 作品页磁力和后续页并行取：命中同名作品卡就把该作品的磁力全量并入。
  // 以前只在「type=4 没有贴近条目」时才补，结果只要 type=4 随便回一条同名/近名，
  // 作品页里 100~200 条磁力（含各种清晰度/外语版本/预告）就全被漏掉。
  // 现在无条件补，和资源站作品页本身看到的资源保持一致；不按标题做任何过滤。
  const wantWork = fromPage === 1 && !opt.fast && !opt.skipWorkMagnets;
  const workPromise = wantWork
    ? (async () => {
      let wm = await site.workMagnets(q, { timeoutMs: siteTimeout }).catch(() => null);
      // 作品详情接口偶发超时/限流会回 ok:false；隔 600ms 再取一次，别让整页磁力静默消失。
      if (wm && wm.ok === false) {
        await new Promise((r) => setTimeout(r, 600));
        wm = await site.workMagnets(q, { timeoutMs: siteTimeout }).catch(() => null);
      }
      return wm;
    })()
    : Promise.resolve(null);

  // 后续页并行抓，不阻塞"资源站先出"的首页回调。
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
  await pageJob;

  // 资源站 type=4 磁力索引经常只回一部分（有时甚至只有 25 条），而同一部作品的
  // 作品页「磁力」tab 里还有大量资源。无条件合并同名作品页的全量磁力，
  // 不再用“已有贴近条目就跳过”的旧判断——那个判断会让 37/50 部近期院线片漏掉作品页磁力。
  // 首屏快线不等这一步，避免拖慢首屏。
  let addedWork = 0;
  if (wantWork) {
    try {
      const wm = await workPromise;
      // 去重键：资源站条目按站点 id（同一资源站条目可能在 type=4 和作品页各出现一次，且 hash 可能被藏）；
      // 没有站点 id 的旧条目仍按 hash。
      const keyOf = (x) => x && (x.siteId ? 's:' + x.siteId : (x.hash ? 'h:' + x.hash : ''));
      const have = new Set(items.map(keyOf).filter(Boolean));
      for (const it of ((wm && wm.items) || [])) {
        const k = keyOf(it);
        if (!k || have.has(k)) continue;
        have.add(k);
        items.push({ ...it });
        addedWork++;
      }
      if (addedWork && typeof opt.onFirstPage === 'function') {
        try { opt.onFirstPage(items.slice(), q); } catch (e) { /* 忽略 */ }
      }
    } catch (e) { /* 作品页补拉失败就当没有，不影响主结果 */ }
  }

  const total = Math.max(nsTotal || 0, items.length);
  const zyMap = d.zy && Object.keys(d.zy).length ? Object.keys(d.zy) : [];
  const note = `磁力 ${items.length} 条 / 共 ${total}` + (addedWork ? `（含作品页磁力 ${addedWork} 条）` : '');
  return {
    items,
    note,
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

  // 去重（不做任何标题过滤）：资源站条目按站点 id 去重（站点可能把 hash 藏起来），其它源按 hash 去重。
  const seen = new Set();
  const uniqKey = (x) => (x && (x.siteId ? 's:' + x.siteId : (x.hash ? 'h:' + x.hash : (x.magnet ? 'm:' + x.magnet : '')))) || '';
  items = items.filter((x) => {
    const k = uniqKey(x);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // 排序：片名对得上的优先，再看画质档、做种、大小
  const C = require('./classify');
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_.:：·\[\]【】()（）/\\]/g, '');
  const qn = norm(q);
  const qKeys = [qn, norm(C.parse(q).title)].filter(Boolean);
  const nameRank = (x) => {
    const names = [x.title, x.workTitle, ...(String(x.workAliases || '').split('/'))];
    let best = 0;
    for (const s of names) {
      if (!s) continue;
      for (const m of [norm(C.parse(s).title), norm(s)]) {
        if (!m) continue;
        for (const qk of qKeys) {
          if (!qk) continue;
          if (m === qk) best = Math.max(best, 2);
          // 同样不做 qk.includes(m)：搜「沙丘3」时不能把「沙丘」当成同名结果排在前面
          else if (qk.length >= 2 && (m.startsWith(qk) || m.includes(qk))) best = Math.max(best, 1);
        }
      }
    }
    return best;
  };
  items.sort((x, y) => {
    const dn = nameRank(y) - nameRank(x);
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
