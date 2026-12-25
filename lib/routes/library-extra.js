'use strict';
/*
 * 台账周边 —— 相似片推荐、自动片头扫描、重复片扫描与清理、体积统计重建
 * 都是「数据库系统」派生的动作：读台账、算结果、必要时动 115 文件。
 */
module.exports = function libraryExtraRoutes(ctx) {
  const {
    LIVE, loadLive, PATHS, nmKey, PORT,
    INTRO, INTRO_JOBS, INTRO_CACHE, saveIntroCache, INTRO_PRE,
    ST, playhouse, DUP, SEC, preciseDelete, PRIVATE,
    isOwnerReq, favs, accountUid,
  } = ctx;
  const uidOf = (req) => {
    try { if (typeof accountUid === 'function') return String(accountUid(req) || 'local'); } catch (e) { /* 忽略 */ }
    return 'local';
  };
  const starOf = (req, id, fallback) => {
    try {
      if (favs && typeof favs.hasFor === 'function') return favs.hasFor(uidOf(req), id);
    } catch (e) { /* 忽略 */ }
    return !!fallback;
  };

  const isOwner = (req) => {
    try { return !!(isOwnerReq && isOwnerReq(req)); } catch (e) { return false; }
  };
  const canKey = (req, key) => {
    if (isOwner(req)) return true;
    const id = String(key || '').split('|')[0].trim();
    if (!id || !PRIVATE || typeof PRIVATE.canAccessId !== 'function') return false;
    try { return !!PRIVATE.canAccessId(req, id); } catch (e) { return false; }
  };
  const canPc = (req, pc) => {
    if (!pc) return false;
    if (!PRIVATE || typeof PRIVATE.canAccessPc !== 'function') return true;
    try { return !!PRIVATE.canAccessPc(req, pc); } catch (e) { return false; }
  };
  const FAIL_TTL = 10 * 60 * 1000;
  const usable = (rec) => !!(rec && rec.ok !== false);
  // 旧缓存里的 byPc 是两两对比的原始值，没有 auto。读的时候统一补齐：
  // 整剧投票通过、且本集区间跟整剧同一段时，可以继承 auto；单集自己的高置信结果也保留。
  const nearHead = (h, top) => !!(h && top
    && Math.abs(Number(h.from) - Number(top.from)) <= 8
    && Math.abs(Number(h.to) - Number(top.to)) <= 8);
  const nearTail = (t, top) => !!(t && top
    && Math.abs(Number(t.outLen) - Number(top.outLen)) <= Math.max(10, Number(top.outLen) * 0.2));
  const introView = (rec) => {
    if (!rec || !rec.byPc || typeof rec.byPc !== 'object') return rec;
    const isMovie = !!(rec.pc || rec.duration);
    const topHead = rec.head || null;
    const topTail = rec.tail ? Object.assign({}, rec.tail, isMovie ? { auto: false } : {}) : null;
    const byPc = {};
    for (const [pc, v] of Object.entries(rec.byPc)) {
      const one = Object.assign({}, v || {});
      if (one.head) {
        const conf = Number(one.head.conf) || 0;
        const ownAuto = !isMovie && one.head.auto === true && !one.head.fromTop && conf >= 0.6;
        const topAuto = !isMovie && !!(topHead && topHead.auto && conf >= 0.6 && nearHead(one.head, topHead));
        one.head = Object.assign({}, one.head, { auto: !!(ownAuto || topAuto) });
      }
      if (one.tail) {
        const conf = Number(one.tail.conf) || 0;
        const ownAuto = !isMovie && one.tail.auto === true && !one.tail.fromTop && conf >= 0.46;
        const topAuto = !isMovie && !!(topTail && topTail.auto && conf >= 0.46 && nearTail(one.tail, topTail));
        one.tail = Object.assign({}, one.tail, { auto: !!(ownAuto || topAuto) });
      }
      byPc[pc] = one;
    }
    return Object.assign({}, rec, { tail: topTail, byPc });
  };

  return {
  'GET /api/similar': async (req, u) => {
    const name = String(u.searchParams.get('name') || '').trim();
    const dir = String(u.searchParams.get('dir') || '').trim();
    const lim = Math.max(1, Math.min(20, Number(u.searchParams.get('limit')) || 10));
    const c = LIVE.cache || loadLive();
    let lib = (c && c.items) || [];
    if (PRIVATE && typeof PRIVATE.visibleItems === 'function') lib = PRIVATE.visibleItems(req, lib);
    if (!lib.length || !name) return { ok: true, items: [] };
    let cache = {};
    try { cache = JSON.parse(fs.readFileSync(PATHS.p('cache', 'meta-cache.json'), 'utf8')) || {}; } catch (e) { cache = {}; }
    const keys = Object.keys(cache);
    const metaOf = (nm) => {
      const base = String(nm || '').replace(/\s*[(（\[【].*$/, '').trim();
      const k = keys.find((x) => nmKey(String(x).split('|')[0]) === nmKey(base));
      return k ? (cache[k].data || {}) : null;
    };
    const cur = metaOf(name);
    const curTypes = new Set((cur && cur.types) || []);
    const curRegion = (cur && cur.region) || '';
    const curDirs = new Set((cur && cur.directors) || []);
    const scored = [];
    // 同一部片的不同版本（1080P / 4K原盘.iso）要能认出来，别拿自己推荐自己
    const baseOf = (s) => {
      const n = String(s || '')
        .replace(/\.(iso|mkv|mp4|ts|m2ts|avi|mov|rmvb)$/i, '')
        .replace(/\s*[(（\[【][^)）\]】]*[)）\]】]/g, '')
        .replace(/\b(2160p|1080p|720p|4k|8k|uhd|bluray|web-?dl|hdrip|remux|hdr|dovi|x264|x265|hevc)\b/gi, '')
        .replace(/(原盘|蓝光|高清|超清|国语|国粤|中字|简繁|内封|内嵌|完整版)/g, '');
      // 中文名是主键：同一个片的中文名一样、英文名写不写算同一部
      const cjk = (n.match(/[\u4e00-\u9fa5]+/g) || []).join('');
      return cjk.length >= 2 ? cjk : nmKey(n);
    };
    const curBase = baseOf(name);
    for (const x of lib) {
      if (String(x.name) === name) continue;
      if (curBase && baseOf(x.name) === curBase) continue;
      const m = metaOf(x.name);
      let sc = 0;
      if (m) {
        sc += ((m.types || []).filter((t) => curTypes.has(t)).length) * 2;
        if (curRegion && m.region === curRegion) sc += 1;
        if ((m.directors || []).some((d) => curDirs.has(d))) sc += 1.5;
        if (cur && m.year && String(m.year) === String(cur.year)) sc += 0.5;
        sc += (Number(m.rate) || 0) / 20;
      }
      // 没资料的条目同目录给一点点底分，保证不至于空手
      if (sc <= 0) sc = (x.dir === dir ? 0.05 : 0);
      if (sc > 0) scored.push({ x, sc });
    }
    scored.sort((a, b) => b.sc - a.sc);
    // 推荐里去重：同一部片的 4K / 1080P 两个版本只留分数高的那一个
    const seenBase = new Set();
    const picked = [];
    for (const s of scored) {
      const k = baseOf(s.x.name);
      if (k && seenBase.has(k)) continue;
      if (k) seenBase.add(k);
      picked.push(s);
      if (picked.length >= lim) break;
    }
    return {
      ok: true,
      items: favs && typeof favs.withStars === 'function'
        ? favs.withStars(uidOf(req), picked.map((s) => s.x))
        : picked.map((s) => s.x),
    };
  },

  // ---- 自动片头 / 片尾 ----
  // 第一次播放某部剧时，前端把前/中/后三集的 pc 发过来，后台抽音频做对比；
  // 结果按作品缓存，后续每集打开直接读，不再重复分析。
  'GET /api/intro': async (req, u) => {
    const key = String(u.searchParams.get('key') || '').trim();
    if (!key) return { ok: false, msg: '缺少 key' };
    if (!canKey(req, key)) return { ok: false, msg: '没有权限' };
    if (INTRO_JOBS[key]) return { ok: true, status: 'running', data: null };
    const rec = INTRO_CACHE[key];
    // 旧版缓存没有“本集自己的证据”标记，不能直接拿来自动跳；返回 none 让前端重扫一次。
    if (rec && Number(rec.ver) !== Number(INTRO.VERSION)) return { ok: true, status: 'none', data: null };
    // 失败不是“ready”：让前端可以重新扫描，别把一次临时取流失败锁七天。
    if (rec) return { ok: true, status: usable(rec) ? 'ready' : 'none', data: introView(rec), failed: !usable(rec) };
    return { ok: true, status: 'none', data: null };
  },
  // 全库片头/片尾预热状态：看排队多少、刚扫完哪部、有没有失败
  'GET /api/intro/prewarm': async () => (INTRO_PRE ? INTRO_PRE.status() : { ok: false, msg: '片头预热未启用' }),
  'POST /api/intro/prewarm': async (req) => {
    if (!isOwner(req)) return { ok: false, msg: '只有所有者可以操作片头预热' };
    if (!INTRO_PRE) return { ok: false, msg: '片头预热未启用' };
    const r = INTRO_PRE.kick();
    return Object.assign({ status: INTRO_PRE.status() }, r);
  },
  'POST /api/intro/scan': async (req, u, body) => {
    const key = String((body && body.key) || '').trim();
    const pcs = Array.isArray(body && body.pcs) ? body.pcs.map(String).filter(Boolean).slice(0, 8) : [];
    const deep = !!(body && body.deep);
    const force = !!(body && body.force);
    if (!key) return { ok: false, msg: '缺少 key' };
    if (!canKey(req, key)) return { ok: false, msg: '没有权限' };
    if (pcs.length < 2) return { ok: false, msg: '至少要两集才能对比' };
    if (!pcs.every((pc) => canPc(req, pc))) return { ok: false, msg: '没有权限' };
    const old = INTRO_CACHE[key];
    // 旧版算法缓存不带 ver，直接作废；同版本成功结果 7 天内复用。
    // 失败结果只压 10 分钟，避免一次网络抖动让这部剧长期不自动识别。
    if (!force && old && Number(old.ver) === Number(INTRO.VERSION)) {
      const age = Date.now() - Number(old.at || 0);
      if (usable(old) && age < 7 * 24 * 3600 * 1000) return { ok: true, status: 'ready', data: introView(old) };
      if (!usable(old) && age < FAIL_TTL) return { ok: true, status: 'none', data: introView(old), failed: true };
    }
    if (INTRO_JOBS[key]) return { ok: true, status: 'running' };
    INTRO_JOBS[key] = { at: Date.now() };
    const self = 'http://127.0.0.1:' + PORT;
    INTRO.analyze(self, pcs, { maxSamples: deep ? 5 : 3 })
      .then((r) => {
        if (r) {
          INTRO_CACHE[key] = r.ok ? r : {
            ok: false, ver: INTRO.VERSION, at: Date.now(), eps: pcs.slice(0, 5),
            head: null, tail: null, byPc: {}, msg: r.msg || '没有识别出片头/片尾',
          };
          saveIntroCache();
        }
        delete INTRO_JOBS[key];
      })
      .catch((e) => {
        console.error('[intro] 分析失败:', e && e.message);
        delete INTRO_JOBS[key];
      });
    return { ok: true, status: 'running' };
  },
  // 电影片尾：单文件没有集间对比，只找最后 10 分钟的长黑场，不猜片头。
  'POST /api/intro/movie': async (req, u, body) => {
    const key = String((body && body.key) || '').trim();
    const pc = String((body && body.pc) || '').trim();
    const duration = Number(body && body.duration) || 0;
    if (!key || !pc) return { ok: false, msg: '缺少 key / pc' };
    if (!canKey(req, key) || !canPc(req, pc)) return { ok: false, msg: '没有权限' };
    if (duration < 60) return { ok: false, msg: '电影时长不够，无法识别片尾' };
    const old = INTRO_CACHE[key];
    if (old && usable(old) && Number(old.ver) === Number(INTRO.VERSION)
        && Date.now() - Number(old.at || 0) < 7 * 24 * 3600 * 1000) {
      return { ok: true, status: 'ready', data: introView(old) };
    }
    if (old && !usable(old) && Number(old.ver) === Number(INTRO.VERSION)
        && Date.now() - Number(old.at || 0) < FAIL_TTL) {
      return { ok: true, status: 'none', data: introView(old), failed: true };
    }
    if (INTRO_JOBS[key]) return { ok: true, status: 'running' };
    INTRO_JOBS[key] = { at: Date.now() };
    const self = 'http://127.0.0.1:' + PORT;
    INTRO.analyzeMovie(self, pc, duration)
      .then((r) => {
        INTRO_CACHE[key] = r && r.ok ? r : {
          ok: false, ver: INTRO.VERSION, at: Date.now(), eps: [pc],
          head: null, tail: null, byPc: {}, msg: (r && r.msg) || '没有找到明显的片尾黑场',
        };
        saveIntroCache();
        delete INTRO_JOBS[key];
      })
      .catch((e) => {
        console.error('[intro] 电影片尾识别失败:', e && e.message);
        delete INTRO_JOBS[key];
      });
    return { ok: true, status: 'running' };
  },
  // 单集校准：只补当前集，不重扫整部剧。片头长度每集不同时用这个。
  'POST /api/intro/episode': async (req, u, body) => {
    const key = String((body && body.key) || '').trim();
    const pc = String((body && body.pc) || '').trim();
    const refPc = String((body && body.refPc) || '').trim();
    if (!key || !pc || !refPc) return { ok: false, msg: '缺少 key / pc / refPc' };
    if (!canKey(req, key) || !canPc(req, pc) || !canPc(req, refPc)) return { ok: false, msg: '没有权限' };
    const rec = INTRO_CACHE[key];
    if (!rec) return { ok: false, msg: '这部剧还没扫过，先扫整部' };
    const self = 'http://127.0.0.1:' + PORT;
    const r = await INTRO.analyzeEpisode(self, pc, refPc).catch((e) => ({ ok: false, msg: e.message }));
    if (!r || !r.ok) return r || { ok: false, msg: '校准失败' };
    // 单集这一对比较出来了，但置信度略低：如果整剧已经投票通过、且位置就在整剧同一段，
    // 允许继承整剧结论，别让一次校准把本来能自动跳的集降级成只能点按钮。
    const topH = rec.head, topT = rec.tail;
    if (r.head) {
      const conf = Number(r.head.conf) || 0;
      const topOk = !!(topH && topH.auto && conf >= 0.6 && nearHead(r.head, topH));
      r.head = Object.assign({}, r.head, { auto: !!(r.head.auto === true || topOk) });
    }
    if (r.tail) {
      const conf = Number(r.tail.conf) || 0;
      const topOk = !!(topT && topT.auto && conf >= 0.46 && nearTail(r.tail, topT));
      r.tail = Object.assign({}, r.tail, { auto: !!(r.tail.auto === true || topOk) });
    }
    rec.byPc = rec.byPc || {};
    rec.byPc[pc] = rec.byPc[pc] || {};
    if (r.head) rec.byPc[pc].head = r.head;
    if (r.tail) rec.byPc[pc].tail = r.tail;
    rec.at = Date.now();
    INTRO_CACHE[key] = rec;
    saveIntroCache();
    return { ok: true, data: rec.byPc[pc] };
  },
  // 手动校准：自动识别不准时，用户/测试脚本可以写死一段，之后以手动为准
  'POST /api/intro/manual': async (req, u, body) => {
    const key = String((body && body.key) || '').trim();
    const pc = String((body && body.pc) || '').trim();
    if (!key) return { ok: false, msg: '缺少 key' };
    // 手动校准会写死全剧/某集的跳过点，只允许 owner，普通家人不能改别人的缓存。
    if (!isOwner(req)) return { ok: false, msg: '只有超级管理员能手动校准' };
    if (pc && !canPc(req, pc)) return { ok: false, msg: '没有权限' };
    const num = (v) => Math.max(0, Math.min(3600, Number(v) || 0));
    const rec = INTRO_CACHE[key] || { ok: true, ver: INTRO.VERSION, at: Date.now(), eps: [], byPc: {} };
    rec.ver = INTRO.VERSION;
    rec.byPc = rec.byPc || {};
    if (pc) rec.byPc[pc] = rec.byPc[pc] || {};
    const target = pc ? rec.byPc[pc] : rec;
    if (body && body.head === null) delete target.head;
    else if (body && body.head) {
      const from = num(body.head.from), to = num(body.head.to);
      if (to - from >= 5) target.head = { from, to, conf: 1, votes: 99, source: 'manual', auto: true };
    }
    if (body && body.tail === null) delete target.tail;
    else if (body && body.tail) {
      const outLen = num(body.tail.outLen);
      if (outLen >= 5) target.tail = { outLen, conf: 1, votes: 99, endGap: num(body.tail.endGap), source: 'manual', auto: true };
    }
    rec.at = Date.now();
    INTRO_CACHE[key] = rec;
    saveIntroCache();
    return { ok: true, status: 'ready', data: rec };
  },

  'POST /api/stats/rebuild': async () => {
    ST.clear();
    playhouse().then((ph) => ST.build(ph, true)).catch(() => {});
    return { ok: true, msg: '正在重新统计影视库体积' };
  },

  'GET /api/dup/scan': async (req) => {
    const c = LIVE.cache || loadLive() || { items: [] };
    let items = c.items || [];
    if (PRIVATE && typeof PRIVATE.visibleItems === 'function') items = PRIVATE.visibleItems(req, items);
    const groups = DUP.scan(items);
    const waste = groups.reduce((a, g) => a + (g.level === 'strong' ? g.waste : 0), 0);
    return {
      ok: true,
      at: Date.now(),
      total: items.length,
      groups: groups.slice(0, 200).map((g) => ({
        key: g.key,
        base: g.base,
        year: g.year,
        season: g.season,
        level: g.level,
        keep: g.keep.id,
        waste: g.waste,
        items: g.items.map((i) => ({
          id: i.id, name: i.name, dir: i.dir, res: i.res,
          size: Number(i.size) || 0, star: starOf(req, i.id, i.star), time: Number(i.time) || 0,
        })),
      })),
      summary: {
        groups: groups.length,
        strong: groups.filter((g) => g.level === 'strong').length,
        weak: groups.filter((g) => g.level === 'weak').length,
        waste,
      },
    };
  },

  // 删掉选中的重复件（按 id 精确删除，星标不动）
  'POST /api/dup/clean': async (req, u, body) => {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean).slice(0, 100);
    if (!ids.length) return { ok: false, msg: '没选要删的条目' };
    if (body.ack !== true) return { ok: false, msg: '需要确认后才动手' };
    const c = LIVE.cache || loadLive() || { items: [] };
    const map = new Map((c.items || []).map((x) => [String(x.id), x]));
    const list = [];
    const skipped = [];
    ids.forEach((id) => {
      const it = map.get(id);
      if (!it) { skipped.push({ id, why: '库里找不到这条' }); return; }
      if (favs && typeof favs.has === 'function' ? favs.has(it.id) : !!it.star) { skipped.push({ id, name: it.name, why: '星标，跳过' }); return; }
      list.push({ id: it.id, name: it.name, dir: it.dir, size: Number(it.size) || 0 });
    });
    if (!list.length) return { ok: false, msg: '没有可删的（都被跳过了）', skipped };
    // 只校验不删除：用来排查「点了删不掉」到底卡在哪一步
    if (body.dryRun === true) {
      return { ok: true, dryRun: true, wouldDelete: list, skipped, hasPass: !!SEC.getPass() };
    }
    const res = await preciseDelete(list);
    const done = res.filter((x) => x.ok);
    // 一条都没删成：直接当失败返回，让前端把原因显示出来（而不是含糊的「删掉 0 条」）
    if (!done.length && res.some((x) => !x.ok)) {
      const why = (res.find((x) => !x.ok && x.why) || {}).why || '删除没生效';
      return { ok: false, msg: why, count: 0, freed: 0, items: res, skipped, hasPass: !!SEC.getPass() };
    }
    return {
      ok: true,
      count: done.length,
      freed: done.reduce((a, x) => a + (Number(x.size) || 0), 0),
      items: res,
      skipped,
      hasPass: !!SEC.getPass(),
    };
  },
  };
};
