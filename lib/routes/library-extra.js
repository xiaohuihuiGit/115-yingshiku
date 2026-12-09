'use strict';
/*
 * 台账周边 —— 相似片推荐、自动片头扫描、重复片扫描与清理、体积统计重建
 * 都是「数据库系统」派生的动作：读台账、算结果、必要时动 115 文件。
 */
module.exports = function libraryExtraRoutes(ctx) {
  const {
    LIVE, loadLive, PATHS, nmKey, PORT,
    INTRO, INTRO_JOBS, INTRO_CACHE, saveIntroCache,
    ST, playhouse, DUP, SEC, preciseDelete,
  } = ctx;

  return {
  'GET /api/similar': async (req, u) => {
    const name = String(u.searchParams.get('name') || '').trim();
    const dir = String(u.searchParams.get('dir') || '').trim();
    const lim = Math.max(1, Math.min(20, Number(u.searchParams.get('limit')) || 10));
    const c = LIVE.cache || loadLive();
    const lib = (c && c.items) || [];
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
    return { ok: true, items: picked.map((s) => s.x) };
  },

  // ---- 自动片头 / 片尾 ----
  // 第一次播放某部剧时，前端把前/中/后三集的 pc 发过来，后台抽音频做对比；
  // 结果按作品缓存，后续每集打开直接读，不再重复分析。
  'GET /api/intro': async (req, u) => {
    const key = String(u.searchParams.get('key') || '').trim();
    if (!key) return { ok: false, msg: '缺少 key' };
    if (INTRO_JOBS[key]) return { ok: true, status: 'running', data: null };
    const rec = INTRO_CACHE[key];
    if (rec) return { ok: true, status: 'ready', data: rec };
    return { ok: true, status: 'none', data: null };
  },
  'POST /api/intro/scan': async (req, u, body) => {
    const key = String((body && body.key) || '').trim();
    const pcs = Array.isArray(body && body.pcs) ? body.pcs.map(String).filter(Boolean).slice(0, 6) : [];
    if (!key) return { ok: false, msg: '缺少 key' };
    if (pcs.length < 2) return { ok: false, msg: '至少要两集才能对比' };
    const old = INTRO_CACHE[key];
    if (old && Date.now() - Number(old.at || 0) < 7 * 24 * 3600 * 1000) {
      return { ok: true, status: 'ready', data: old };
    }
    if (INTRO_JOBS[key]) return { ok: true, status: 'running' };
    INTRO_JOBS[key] = { at: Date.now() };
    const self = 'http://127.0.0.1:' + PORT;
    INTRO.analyze(self, pcs)
      .then((r) => {
        if (r && r.ok) {
          INTRO_CACHE[key] = r;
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

  'POST /api/stats/rebuild': async () => {
    ST.clear();
    playhouse().then((ph) => ST.build(ph, true)).catch(() => {});
    return { ok: true, msg: '正在重新统计影视库体积' };
  },

  'GET /api/dup/scan': async () => {
    const c = LIVE.cache || loadLive() || { items: [] };
    const items = c.items || [];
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
          size: Number(i.size) || 0, star: !!i.star, time: Number(i.time) || 0,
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
      if (it.star) { skipped.push({ id, name: it.name, why: '星标，跳过' }); return; }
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
