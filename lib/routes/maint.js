'use strict';
/*
 * 设置 / 容量 / 回收站 / 收藏 —— 属于「设置页系统」的服务端接口
 *
 * 这个文件是「按系统拆路由」的第一个样板：
 *   server.js  只负责起服务、装配路由、跑后台任务（编排）
 *   lib/routes/*.js  每个文件负责一个系统的接口，不碰全局状态
 *
 * 约定：
 *   1. 每个模块导出一个工厂函数，入参 ctx 是依赖包（服务端把函数/对象显式传进来），
 *      不 require server.js，避免循环依赖。
 *   2. 返回一个「路由表对象」，键名与原来完全一致（'GET /api/settings' 这种）。
 *   3. 业务逻辑本身不改，只搬家。搬完必须跑：node --check + 逐个接口冒烟。
 */
module.exports = function maintRoutes(ctx) {
  const {
    getSettings, saveSettings, ST, favs, accountUid, LIVE, nmKey,
    playhouse, runHeavy, cleanPlan, cleanRun, trashPlan, trashRun, pushLog, autoLibSet,
    MAINT,
    isAdminReq, isOwnerReq, readLogs, PRIVATE,
    audit, actorOf, ipOf,
  } = ctx;
  const uidOf = (req) => {
    try {
      if (typeof accountUid === 'function') return String(accountUid(req) || 'local');
    } catch (e) { /* 退回 local */ }
    return 'local';
  };

  // 回收站预览/清理也要按账号过滤：私人影片只有超级管理员本人能看到，
  // 管理员、普通成员以及用旧公用访问密码登录的人都不能从「看谁到期了」里看到片名。
  function canSeeTrash(req, x) {
    try {
      if (PRIVATE && typeof PRIVATE.canSeeTrashItem === 'function') return PRIVATE.canSeeTrashItem(req, x);
    } catch (e) { return false; }
    return true;
  }
  function trashPlanFor(req, p) {
    if (!p || !Array.isArray(p.items)) return p;
    const items = p.items.filter((x) => canSeeTrash(req, x));
    return { ...p, items, total: items.length, expireCount: items.filter((x) => x.expire).length };
  }

  // 回收站预览要挨个列 115 的子目录，115 慢的时候 9 秒才回来。
  // 设置页只是「看一眼有多少到期」，没必要每次都重扫：45 秒内复用上一次结果，
  // 真要立刻重扫就带 ?fresh=1。清理动作（POST）不走缓存。
  let trashPlanCache = { at: 0, key: '', data: null };
  let trashRefreshing = null;
  async function refreshTrashPlan(keep) {
    if (trashRefreshing) return trashRefreshing;   // 并发进来只跑一遍，别把 115 打到限流
    trashRefreshing = (async () => {
      const ph = await playhouse();
      const p = await trashPlan(ph);
      trashPlanCache = { at: Date.now(), key: String(keep), data: p };
      return p;
    })();
    try { return await trashRefreshing; } finally { trashRefreshing = null; }
  }

  return {
    // ---------------- 规则设置 ----------------
    'GET /api/settings': async (req) => {
      const st = getSettings();
      return {
        ok: true,
        quotaTB: st.quotaTB,
        autoClean: st.autoClean,
        trashKeepMin: st.trashKeepMin,
        trashKeepDays: Math.ceil(st.trashKeepMin / 1440),
        autoTrash: st.autoTrash,
        autoDupClean: st.autoDupClean,
        // 注册总开关：默认关闭，关闭时申请页和 /api/register 都不收新申请
        registrationOpen: !!st.registrationOpen,
        // 追更检查间隔：控制台和设置页都要读它，别只在 POST 的返回里给
        subIntervalH: Number(st.subIntervalH) || 6,
        log: st.cleanLog || [],
        snap: (() => {
          const s = ST.snapshot();
          const auto = autoLibSet();
          const ai = (ST.data && Array.isArray(ST.data.items)) ? ST.data.items : [];
          const autoTotal = ai
            .filter((x) => auto.ids.has(String(x.id)) || auto.names.has(nmKey(x.name)))
            .reduce((a, x) => a + (Number(x.size) || 0), 0);
          return { ...s, autoTotal, manualTotal: Math.max(0, (s.total || 0) - autoTotal) };
        })(),
        favCount: favs.all(uidOf(req)).length,
        dirs: ['电影', '剧集', '动画', '4K原盘电影'],
      };
    },

    'POST /api/settings': async (req, u, body) => {
      const patch = {};
      if (body.quotaTB != null) patch.quotaTB = Math.max(0.01, Math.min(200, Number(body.quotaTB) || 20));
      if (body.autoClean != null) patch.autoClean = !!body.autoClean;
      if (body.trashKeepMin != null) patch.trashKeepMin = Math.max(1, Math.min(525600, Number(body.trashKeepMin) || 1440));
      else if (body.trashKeepDays != null) patch.trashKeepMin = Math.max(1, Math.min(525600, (Number(body.trashKeepDays) || 3) * 1440));
      if (body.autoTrash != null) patch.autoTrash = !!body.autoTrash;
      if (body.autoDupClean != null) patch.autoDupClean = !!body.autoDupClean;
      if (body.registrationOpen != null) patch.registrationOpen = !!body.registrationOpen;
      if (body.subIntervalH != null) patch.subIntervalH = Math.max(1, Math.min(72, Number(body.subIntervalH) || 6));
      const st = saveSettings(patch);
      try { audit(ipOf(req), 'settings', Object.keys(patch).join('、'), actorOf(req)); } catch (e) { /* 忽略 */ }
      return { ok: true, quotaTB: st.quotaTB, autoClean: st.autoClean, trashKeepMin: st.trashKeepMin, trashKeepDays: Math.ceil(st.trashKeepMin / 1440), autoTrash: st.autoTrash, autoDupClean: st.autoDupClean, registrationOpen: !!st.registrationOpen, subIntervalH: st.subIntervalH };
    },

    // 网页控制台：日志尾部。系统日志只给超级管理员；普通管理员改用账号日志。
    'GET /api/logs': async (req, u) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能看系统日志' };
      return { ok: true, ...readLogs(u.searchParams.get('lines') || 60) };
    },

    // 星标（按当前账号分开；自动清理保护仍看所有账号的并集，见 server.js）
    'GET /api/favs': async (req) => ({ ok: true, items: favs.all(uidOf(req)) }),
    'POST /api/star': async (req, u, body) => {
      const id = String(body.id || '');
      if (!id) return { ok: false, msg: '缺少 id' };
      const on = body.on !== false;
      const uid = uidOf(req);
      favs.set(uid, id, on, { name: body.name, dir: body.dir });
      if (LIVE.cache) {
        // 共享缓存里只留「任一账号收藏过」的并集，给容量清理和片头预热做保护；
        // 各账号自己的星标在接口返回前按 uid 重算，前端不会看到别人的星标。
        LIVE.cache.items.forEach((x) => { if (String(x.id) === id) x.star = favs.has(id); });
      }
      try { audit(ipOf(req), on ? 'star:add' : 'star:remove', body.name || id, actorOf(req)); } catch (e) { /* 忽略 */ }
      return {
        ok: true, star: on, favCount: favs.all(uid).length,
        msg: on ? '已加入收藏夹，不会被自动清理' : '已取消星标',
      };
    },

    // 容量守则
    'GET /api/clean/plan': async () => {
      const ph = await playhouse();
      if (!ST.data.items) {
        runHeavy(() => ST.build(ph)).catch(() => {});
        return { ok: true, building: true, snap: ST.snapshot() };
      }
      const p = await runHeavy(() => cleanPlan(ph));
      return { ok: true, ...p };
    },

    'POST /api/clean/run': async (req, u, body) => {
      const b = body || {};
      const ph = await playhouse();
      if (b.dry !== false) {
        const p = await runHeavy(() => cleanPlan(ph, b.quotaTB));
        return { ok: true, dry: true, ...p };
      }
      const lock = MAINT.enter('容量清理');
      if (!lock) return { ok: false, msg: '回收站清理或容量清理正在运行，稍后再试' };
      try {
        const p = await runHeavy(() => cleanPlan(ph, b.quotaTB));
        if (!p.plan.length) return { ok: true, done: 0, msg: '没有需要清理的条目' };
        const out = await cleanRun(ph, p.plan);
        const freed = out.filter((x) => x.ok).reduce((a, x) => a + (x.size || 0), 0);
        pushLog({ type: 'quota', limit: p.limit, before: p.total, after: p.after, freed, items: out.filter((x) => x.ok).map((x) => x.name).slice(0, 20) });
        return { ok: true, done: out.filter((x) => x.ok).length, freed, before: p.total, after: p.after, items: out };
      } finally {
        lock.release();
      }
    },

    // 回收站
    'GET /api/trash/plan': async (req, u) => {
      const keep = Number(getSettings().trashKeepMin) || 1440;
      const fresh = !!(u && u.searchParams && u.searchParams.get('fresh') === '1');
      const now = Date.now();
      const same = trashPlanCache.data && trashPlanCache.key === String(keep);
      const age = same ? now - trashPlanCache.at : Infinity;
      // 45 秒内直接用上次结果；新鲜度过了也不让页面干等——先把旧结果给它，
      // 后台再去 115 重扫一遍（下次进来就是新的）。?fresh=1 才同步重扫。
      if (!fresh && same && age < 45 * 1000) return { ok: true, ...trashPlanFor(req, trashPlanCache.data), cachedAt: trashPlanCache.at };
      if (!fresh && same) {
        refreshTrashPlan(keep).catch(() => {});
        return { ok: true, ...trashPlanFor(req, trashPlanCache.data), cachedAt: trashPlanCache.at, stale: true, refreshing: true };
      }
      const p = await refreshTrashPlan(keep);
      return { ok: true, ...trashPlanFor(req, p), cachedAt: trashPlanCache.at };
    },

    'POST /api/trash/run': async (req, u, body) => {
      const b = body || {};
      const ph = await playhouse();
      const keepMin = b.minutes != null ? Number(b.minutes) : (b.days != null ? Number(b.days) * 1440 : undefined);
      const only = (x) => canSeeTrash(req, x);
      if (b.dry !== false) {
        const p = await trashPlan(ph, keepMin, only);
        return { ok: true, dry: true, ...p };
      }
      const lock = MAINT.enter('回收站清理');
      if (!lock) return { ok: false, msg: '容量清理或回收站清理正在运行，稍后再试' };
      try {
        const r = await trashRun(ph, keepMin, only);
        if (r.removed) pushLog({ type: 'trash', keep: r.keep, removed: r.removed });
        return { ok: true, ...r };
      } finally {
        lock.release();
      }
    },
  };
};
