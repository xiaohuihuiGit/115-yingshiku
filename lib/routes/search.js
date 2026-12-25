'use strict';
/*
 * 找片源系统 —— 按系统拆路由的第五批（设置 / 账号 / 追更 / 台账 之后）
 *
 * 范围：搜索 + 搜索进度 + 片源配置（sources）。
 * 一键入库（grab / grab-best / grab-pan）不在这里，它属于「离线下载」那一块，留到下一批。
 *
 * 只搬家、不改逻辑。需要取值函数的两个运行时状态：
 *   - getProg：原来直接读模块级 let SEARCH_PROG，这里改成取当前值，避免拿到搬家瞬间的快照。
 *   - SEARCH_CACHE：Map 本身，传引用，缓存清理逻辑不动。
 */
module.exports = function searchRoutes(ctx) {
  const { getProg, SEARCH_CACHE, FAST_CACHE, LIVE, S, findWithFix, DAY, FACET, DUP, libIndex, SRC, audit, actorOf, ipOf, WC, PRIVATE, META } = ctx;
  const FAST_LIVE_MS = 1600;       // 冷查询只等资源站这么久，超时就先把本地/缓存画出来
  const fastInflight = new Map();  // 同一个词预取和回车同时到达时只发一次站点请求
  const fullInflight = new Map();  // 同一个词的后台完整搜索只跑一次，跑完写缓存给下一拉
  const RESULT_TTL = 10 * 60 * 1000;
  const EMPTY_TTL = 45 * 1000;
  const CACHE_MAX = 600;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  // 搜索结果里带「库里已有」命中项，owner 的私人片不能靠公共缓存漏给家人。
  // 缓存按访问者分桶：owner 一桶，每个账号一桶，未登录访客共用 guest 桶。
  const viewerKey = (req) => {
    try {
      const v = PRIVATE && typeof PRIVATE.viewer === 'function' ? PRIVATE.viewer(req) : null;
      if (v && v.owner) return 'owner';
      return 'u:' + ((v && v.uid) || 'guest');
    } catch (e) { return 'guest'; }
  };
  const cacheKey = (kind, q, opt, req) => kind + ':' + q + '|' + (Number(opt.fromPage) || 1) + '|'
    + (Number(opt.pages) || 1) + '|' + (Number(opt.mode) || 1) + '|' + (opt.zy || '') + '|' + (opt.withTpb ? 1 : 0)
    + '|v:' + viewerKey(req);

  function cacheGet(key) {
    const hit = SEARCH_CACHE.get(key);
    if (!hit || !hit.data) return null;
    const ttl = Number(hit.ttl) || RESULT_TTL;
    if (Date.now() - (Number(hit.at) || 0) > ttl) { SEARCH_CACHE.delete(key); return null; }
    return clone(hit.data);
  }
  function cachePut(key, data, ttl) {
    try {
      SEARCH_CACHE.set(key, { at: Date.now(), ttl: Number(ttl) || RESULT_TTL, data: clone(data) });
      if (SEARCH_CACHE.size > CACHE_MAX) {
        const ours = [...SEARCH_CACHE.entries()].filter(([k]) => k.startsWith('s:') || k.startsWith('sf:'))
          .sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
        ours.slice(0, Math.max(1, ours.length - CACHE_MAX / 2)).forEach(([k]) => SEARCH_CACHE.delete(k));
      }
    } catch (e) { /* 缓存失败不影响搜索 */ }
  }

  // 资源站作品卡自带的海报域名 s.tutu.pm 已失效（DNS 无解析/证书不匹配），
  // 直接用会让所有作品卡只剩占位块。优先用豆瓣海报代理补齐；都拿不到时留空，
  // 让前端画中性占位，不去请求失效域名。
  const DEAD_POSTER_HOST = /^https?:\/\/s\.tutu\.pm(\/|$)/i;
  async function fillCardPoster(card, fallbackTitle) {
    if (!card || typeof card !== 'object') return card;
    let metaImg = '';
    try {
      const title = card.title || fallbackTitle || '';
      const year = card.year ? String(card.year) : '';
      if (title && META && typeof META.lookupMany === 'function') {
        const map = await Promise.race([
          META.lookupMany([{ title, year }]),
          new Promise((resolve) => setTimeout(() => resolve(null), 2200)),
        ]);
        const hit = map && typeof map === 'object'
          ? Object.values(map).find((x) => x && x.img)
          : null;
        if (hit) metaImg = hit.img;
      }
    } catch (e) { /* 豆瓣没查到就继续走占位 */ }
    if (metaImg) card.poster = metaImg;
    else if (!card.poster || DEAD_POSTER_HOST.test(String(card.poster))) card.poster = '';
    return card;
  }

  // 本地影视库命中：只读内存，不发任何外部请求，保证首屏一定有东西可先画。
  // 私人片库先过滤：普通成员/普通管理员不能从搜索里看到 owner 没共享的条目。
  function libraryItems(q, req) {
    const keys = String(q || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');
    if (keys.length < 2 || !(LIVE && LIVE.cache && LIVE.cache.items)) return [];
    const source = PRIVATE && typeof PRIVATE.visibleItems === 'function' ? PRIVATE.visibleItems(req, LIVE.cache.items) : LIVE.cache.items;
    return source
      .filter((x) => {
        const n = String(x.name || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');
        return n && n.includes(keys);
      })
      .slice(0, 40)
      .map((x) => ({
        title: x.name, kind: 'video', size: Number(x.size) || 0,
        quality: x.quality || '', source: '影视库', dir: x.dir || '',
        private: !!x.private,
        dup: { level: 'same', exactYear: true, hits: [{ id: x.id, name: x.name, dir: x.dir || '', res: x.quality || '', size: Number(x.size) || 0 }] },
      }));
  }

  // 这套搜索后处理原在 GET /api/search 里；SSE 也要用同一套，避免“流式结果”和
  // “普通结果”两套口径。withFacets=false 时只返回原始结果，分面在 SSE 里另发。
  async function runSearch(q, opt, withFacets, req) {
    const key = cacheKey(withFacets ? 'sf' : 's', q, opt, req);
    const hitFull = cacheGet(key);
    if (hitFull) return hitFull;

    let r;
    if (withFacets) {
      // SSE 先写过的原始缓存可以直接复用，避免用户点分页/刷新时又跑一遍完整搜索。
      const rawKey = cacheKey('s', q, opt, req);
      const rawHit = cacheGet(rawKey);
      r = rawHit || await findWithFix(q, opt);
    } else {
      r = await findWithFix(q, opt);
    }
    r = r || {};
    r.page = Number(opt.fromPage) || 1;
    r.pages = Number(opt.pages) || 1;

    const learned = r.corrected ? r.corrected.to : q;
    if (learned && (r.items || []).length) DAY.learnTerm(learned);

    if (withFacets && (r.items || []).length) {
      try {
        r.facets = await FACET.annotate(r.items, learned || q);
        const g = r.facets.groups || [];
        if (g.length > 1) {
          const t = (r.facets.types || []).map((x) => `${x.label} ${x.n}`).join(' / ');
          if (t) r.notes = [...(r.notes || []), `已分类：${t}`];
        }
      } catch (e) { /* 分面失败不影响搜索 */ }
    }

    // 去重必须放在分面之后：这时每条结果才有准确年份（x.year），
    // 否则《铠甲勇士》2021 的结果会被库里 2025 的版本误判成「已有」并给出播放按钮。
    // 用当前访问者能看到的条目建索引：私人片库不能把「库里已有」的提示泄露给家人。
    const idx = PRIVATE && typeof PRIVATE.libIndexFor === 'function'
      ? PRIVATE.libIndexFor(req, DUP, libIndex)
      : libIndex();
    let dupCount = 0;
    (r.items || []).forEach((x) => {
      const l = DUP.lookup(idx, x.title, x.year ? String(x.year) : '');
      if (!l.level) return;
      if (l.level === 'same') dupCount++;
      x.dup = {
        level: l.level,
        exactYear: !!l.exactYear,
        hits: l.hits.slice(0, 3).map((h) => ({ id: h.id, name: h.name, dir: h.dir, res: h.res, year: h.year, size: h.size || 0 })),
      };
    });
    if (dupCount) r.notes = [...(r.notes || []), `${dupCount} 条库里已有同版本，已标注`];

    // 只加提示，不删任何结果：像「去你的鸟2026」这种源站没有完全同名条目时，
    // 避免用户把相近片名的结果误认为已经找到了正片；结果集合本身仍然全部保留。
    const cnNumMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    const compactTitleSeason = (s) => String(s || '').replace(/第([一二三四五六七八九十\d]+)(季|部)/g, (m, num) => {
      let n = 0;
      if (/^\d+$/.test(num)) n = Number(num);
      else if (num === '十') n = 10;
      else if (num.length === 1) n = cnNumMap[num] || 0;
      else {
        const i = num.indexOf('十');
        if (i >= 0) n = (i === 0 ? 1 : (cnNumMap[num[0]] || 0)) * 10 + (i === num.length - 1 ? 0 : (cnNumMap[num[i + 1]] || 0));
      }
      return n ? String(n) : m;
    });
    const normTitle = (s) => compactTitleSeason(s).toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】/\\]/g, '');
    const core = normTitle(String(q || '').replace(/20\d{2}/g, ''));
    const workNames = (x) => [x.title, x.workTitle, ...(String(x.workAliases || '').split('/'))].filter(Boolean);
    if (core.length >= 2 && (r.items || []).length
      && !(r.items || []).some((x) => workNames(x).some((s) => normTitle(s).includes(core)))) {
      r.notes = [...(r.notes || []), `没有找到与「${q}」完全同名的条目，下面是按相近片名找到的`];
    }

    if (q && r.page === 1) {
      try { audit(ipOf(req), 'search', q + ' · ' + ((r.items || []).length) + ' 条', actorOf(req)); }
      catch (e) { /* 日志失败不影响搜索 */ }
    }

    // 资源站超时/没回应这种「假空结果」不写缓存：写进去之后几分钟内谁搜都直接拿到空，
    // 看起来就像这个词被屏蔽了。真·没货（站点正常回了 0 条）才缓存。
    if (!r.siteFailed) {
      const ttl = (r.items || []).length ? RESULT_TTL : EMPTY_TTL;
      cachePut(cacheKey('s', q, opt, req), r, ttl);
      if (withFacets) cachePut(key, r, ttl);
    }
    return r;
  }


  // 快线只问资源站第一页。它比完整搜索轻得多，磁力站留给后台的 /api/search。
  function liveResource(q) {
    if (!S || typeof S.searchSite !== 'function') return Promise.resolve({ items: [], notes: [] });
    if (fastInflight.has(q)) return fastInflight.get(q);
    const p = new Promise((resolve) => {
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r || { items: [], notes: [] });
      };
      const timer = setTimeout(() => finish({ items: [], notes: ['资源站还在返回，完整搜索继续补'] }), FAST_LIVE_MS);
      Promise.resolve()
        .then(() => S.searchSite(q, { mode: 1, fromPage: 1, pages: 1, page2: false, fast: true, timeoutMs: FAST_LIVE_MS - 50 }))
        .then((r) => finish(r || { items: [], notes: [] }))
        .catch(() => finish({ items: [], notes: ['资源站快线请求失败，完整搜索继续'] }));
    });
    fastInflight.set(q, p);
    p.finally(() => fastInflight.delete(q));
    return p;
  }

  // 完整搜索放后台跑：同一个词并发只跑一次，完成后 runSearch 会把合并了磁力的
  // 结果写进缓存，前端下一拉就能拿到完整结果。
  function fullSearch(q, opt, withFacets, req) {
    const key = cacheKey(withFacets ? 'sf' : 's', q, opt, req);
    if (fullInflight.has(key)) return fullInflight.get(key);
    const p = Promise.resolve()
      .then(() => runSearch(q, opt, withFacets, req))
      .catch((e) => ({ ok: false, items: [], notes: ['搜索失败：' + (e && e.message || e)] }))
      .finally(() => { fullInflight.delete(key); });
    fullInflight.set(key, p);
    return p;
  }

  return {
    // 首屏快线：先看快线缓存，再看完整搜索缓存，再看本地影视库；
    // 都没有时才只问资源站第一页（最多等 950ms），磁力站留给完整搜索。
    // 前端输入停顿时会带 prefetch=1 先调一次，把资源站结果放进快线缓存。
    'GET /api/search/fast': async (req, u) => {
      const q = (u.searchParams.get('q') || '').trim();
      const live = u.searchParams.get('live') !== '0';
      if (!q) return { ok: true, fast: true, cached: false, items: [] };

      // 先翻本地影视库：片名直接命中就秒出，入库/播放都是现成的。
      const rows = libraryItems(q, req);
      if (rows.length) {
        return {
          ok: true, fast: true, cached: false, source: 'library', query: q,
          items: rows,
          notes: ['快速预览：影视库里已有这些，正在搜更多资源'],
        };
      }

      if (!live) return { ok: true, fast: true, cached: false, items: [] };
      // 首屏快线：资源站和磁力源并行问，谁先回就先用谁。两条线都压在 1 秒左右，
      // 用户要的是「搜到一条就马上显示」，不能让磁力源等完整搜索那几秒。
      // 资源站 950ms 上限（liveResource 内部已设），磁力 1000ms 上限（searchFast 内部已设）。
      const magFast = (SRC && typeof SRC.searchFast === 'function')
        ? SRC.searchFast(q, { timeoutMs: 1800 }).catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] });
      const [lr, mr] = await Promise.all([liveResource(q), magFast]);
      const siteItems = lr.items || [];
      const magItems = mr.items || [];
      const seen = new Set();
      const items = [];
      for (const x of [...siteItems, ...magItems]) {
        const k = x && (x.siteId || x.magnet || (x.hash || '') + '|' + x.title);
        if (!k || seen.has(k)) continue;
        seen.add(k); items.push(x);
      }
      const srcTxt = [siteItems.length ? '资源站' : '', magItems.length ? '磁力' : ''].filter(Boolean).join('+');
      if (items.length) {
        return {
          ok: true, fast: true, cached: false, live: true,
          source: srcTxt || '资源站', query: q,
          items, notes: [`快速预览：${srcTxt}已回这些，完整搜索继续补`],
        };
      }
      return {
        ok: true, fast: true, cached: false, live: true, source: '资源站', query: q,
        items: [], notes: (lr.notes || ['资源站没有快线结果，完整搜索继续']),
      };
    },

    // 置顶作品卡：资源站 type=8 综合搜索挑最匹配的一张作品（海报/评分/季数）。
    // 和磁力列表并行取，前端拿到就画卡片，解决「只有散装文件名、没有作品维度」的问题。
    'GET /api/workcard': async (req, u) => {
      const q = (u.searchParams.get('q') || '').trim();
      if (!q || !WC) return { ok: true, card: null, seasons: [] };
      const ck = 'wc:' + q;
      const hit = SEARCH_CACHE.get(ck);
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) return { ok: true, ...hit.data };
      const data = await WC.workcard(q);
      if (data && data.card) await fillCardPoster(data.card, q);
      try { SEARCH_CACHE.set(ck, { at: Date.now(), data }); } catch (e) { /* 忽略 */ }
      return { ok: true, ...data };
    },

    // 点某一季：按季名取这一季的磁力+网盘资源，前端在当前页局部替换，不跳走。
    // 传 dir/id 时一并取这一季自己的作品卡信息（标题/海报/评分），让置顶卡跟着切换。
    'GET /api/season-resources': async (req, u) => {
      const name = (u.searchParams.get('name') || '').trim();
      const dir = (u.searchParams.get('dir') || '').trim();
      const id = (u.searchParams.get('id') || '').trim();
      if ((!name && !(dir && id)) || !WC) return { ok: false, items: [] };
      const card = dir && id ? await WC.cardById(dir, id).catch(() => null) : null;
      if (card) await fillCardPoster(card, name);
      const data = await WC.seasonResources(name, { dir, id, card });
      return { ok: true, ...data, card };
    },

    // 搜索进行中的实时进度：哪个源已经回话、已经拿到几条，前端拿它刷新提示文字
    'GET /api/search/progress': async (req, u) => {
      const SEARCH_PROG = getProg();
      const q = (u.searchParams.get('q') || '').trim();
      if (!SEARCH_PROG || (q && SEARCH_PROG.q !== q)) return { ok: true, active: false };
      // done 标记：主搜索已返回，立即停掉前端读秒；时间窗口只作异常兜底。
      const done = !!SEARCH_PROG.done;
      return {
        ok: true,
        active: !done && (Date.now() - SEARCH_PROG.at < 40000),
        done,
        age: Math.round((Date.now() - SEARCH_PROG.at) / 1000),
        note: SEARCH_PROG.note,
        srcs: SEARCH_PROG.srcs,
        items: SEARCH_PROG.items,
      };
    },

    // 首屏 SSE：先同步把本地影视库命中推过去，再把资源站/磁力源逐条推过来。
    // 完整结果仍走 runSearch，和 GET /api/search 共用同一套后处理，结果口径一致。
    'GET /api/search/stream': async (req, u, body, res) => {
      const q = (u.searchParams.get('q') || '').trim();
      const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
      const pages = Math.max(1, Number(u.searchParams.get('pages')) || 1);
      const opt = { zy: u.searchParams.get('zy') || '', mode: Number(u.searchParams.get('mode')) || 1, fromPage: page, pages };
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      let closed = false;
      let timer = null;
      const write = (event, data) => {
        if (closed) return;
        try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
        catch (e) { closed = true; }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        try { res.end(); } catch (e) { /* 已断开 */ }
      };
      req.on('close', () => { closed = true; if (timer) clearInterval(timer); });
      req.on('aborted', () => { closed = true; if (timer) clearInterval(timer); });
      write('hello', { ok: true, q, at: Date.now() });
      if (!q) { write('done', { ok: true, items: [], notes: [] }); return close(); }

      const keyOf = (x) => String((x && (x.siteId || x.hash || x.magnet || x.title)) || '');
      const sent = new Set();
      const local = libraryItems(q, req);
      if (local.length) {
        local.forEach((x) => sent.add(keyOf(x)));
        write('partial', { items: local, source: 'library', note: `影视库里已有 ${local.length} 条，正在搜更多资源` });
      }
      let lastNote = '';
      timer = setInterval(() => {
        if (closed) return;
        const p = getProg();
        if (!p || p.q !== q) return;
        const fresh = [];
        for (const x of (p.items || [])) {
          const k = keyOf(x);
          if (!k || sent.has(k)) continue;
          sent.add(k); fresh.push(x);
        }
        if (p.note !== lastNote) {
          lastNote = p.note;
          write('status', { note: p.note, count: p.items ? p.items.length : 0 });
        }
        if (fresh.length) write('partial', { items: fresh, source: 'live', note: p.note || '先到先看' });
      }, 200);

      try {
        const r = await runSearch(q, opt, false, req);
        write('done', r);
        // 分面（作品分组）比结果慢，单独再发一次；拿不到分面也已经有完整条目了。
        if ((r.items || []).length && FACET) {
          let f = null;
          try {
            f = await Promise.race([
              FACET.annotate(r.items, r.corrected ? r.corrected.to : q),
              new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
            ]);
          } catch (e) { /* 分面失败不影响结果 */ }
          if (f) write('facets', { facets: f });
        }
      } catch (e) {
        write('error', { ok: false, msg: e.message });
      } finally {
        close();
      }
    },

    'GET /api/search/source-health': async () => ({
      ok: true,
      at: Date.now(),
      items: (SRC && typeof SRC.health === 'function') ? SRC.health() : [],
    }),

    'GET /api/search': async (req, u) => {
      const q = (u.searchParams.get('q') || '').trim();
      const zy = u.searchParams.get('zy') || '';
      const mode = Number(u.searchParams.get('mode')) || 1;
      const withTpb = u.searchParams.get('tpb') === '1';
      const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
      // 一页 = 源站的一页。默认 1，不再把源站两批塞进前端一页——
      // 否则「第 2 页」其实是源站第 3 页，磁力站第 3 页是第 1 页的重复，直接判成没更多。
      const pages = Math.max(1, Number(u.searchParams.get('pages')) || 1);
      const opt = { zy, mode, withTpb, fromPage: page, pages };
      // 只有第 1 页需要作品分面；第 2 页以后只需要条目，跳过 FACET 注释，
      // 少等最多 2.5 秒，翻页更快。
      const withFacets = page === 1;

      if (!q) return await S.search(q, opt);
      // 完整结果：runSearch 内含成功/空结果缓存（空结果只留 45 秒，避免长期把“没货”钉死）。
      const hit = cacheGet(cacheKey(withFacets ? 'sf' : 's', q, opt, req));
      if (hit) return hit;

      // 冷查询不再等齐磁力源：先拿资源站快线（最多 1.6 秒）画出来，
      // 完整搜索不管快线有没有命中都放后台补，跑完写缓存，前端下一拉就是完整结果。
      // 快线为空时也不能原地等磁力——那正是冷查询 6~7 秒的来源。
      if (page === 1) {
        const fast = await liveResource(q);
        fullSearch(q, opt, withFacets, req);   // 后台补，不 await
        const early = fast.items || [];
        return {
          ok: true, fast: true, pending: true, query: q,
          items: early, source: fast.source || '资源站',
          notes: [...(fast.notes || []), '正在补更多资源'],
          note: early.length ? '资源站已回这些，正在补磁力' : '正在搜更多资源',
          page: 1, pages: 1, totalPages: 1,
        };
      }
      return await fullSearch(q, opt, withFacets, req);
    },

    /* ---------- 片源配置（找片页那几个站点） ---------- */
    'GET /api/sources': async () => { return { ok: true, items: SRC.list() }; },
    'POST /api/sources': async (req, u, body) => {
      if (!body || (!body.url && !body.id)) return { ok: false, msg: '缺少必要参数' };
      const item = SRC.save(body || {});
      return { ok: true, item };
    },
    'POST /api/sources/remove': async (req, u, body) => {
      SRC.remove(body.id);
      return { ok: true };
    },
  };
};
