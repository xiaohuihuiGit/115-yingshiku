'use strict';
/*
 * 影视库台账系统 —— 按系统拆路由的第四批（maint 设置 / auth 账号 / subs 追更 之后）
 *
 * 只搬家，不改逻辑。两处必须显式注入的运行时状态：
 *   - LIVE：实时目录缓存对象（内部属性会被反复改写，传引用即可）
 *   - isPending：原来直接用模块级 let 变量 livePending，这里改成取值函数，
 *     保证每次拿到的都是「这一刻」的值，而不是搬家时那个瞬间的快照。
 */
module.exports = function libraryRoutes(ctx) {
  const { store, kickAutoSettle, LIVE, LIVE_TTL, loadLive, liveAge, refreshLive, isPending, ST, PRIVATE, favs, accountUid } = ctx;

  // 私人片库过滤：公共列表/回收站都走这里。非 owner 看不到未共享的私人条目；
  // 共享账号能看到被共享的那条；owner 看到全部并带 private 标记。
  // 星标是个人数据：共享缓存里的 star 是所有人的并集，返回前必须按访问者重算。
  function view(cache, req) {
    let out = cache;
    try {
      if (PRIVATE && typeof PRIVATE.filterCache === 'function') out = PRIVATE.filterCache(req, cache);
    } catch (e) {
      out = cache;
    }
    try {
      if (out && Array.isArray(out.items) && favs && typeof favs.withStars === 'function' && typeof accountUid === 'function') {
        out = { ...out, items: favs.withStars(accountUid(req) || 'local', out.items) };
      }
    } catch (e) { /* 星标叠加失败不影响列表本身 */ }
    return out;
  }

  return {
    'GET /api/library': async (req) => {
      // 前端队列每 8 秒会来拿一次记录；顺手踢一下自动归档。
      // 这样 115 下载完成后，不用等后台一分钟的定时器。
      kickAutoSettle();
      const rows = store.all();
      const items = PRIVATE && typeof PRIVATE.filterRecords === 'function' ? PRIVATE.filterRecords(req, rows) : rows;
      return { items };
    },

    // 轻量版本号：页面每几秒问一次，只有影视库真的变了才去拉全量
    'GET /api/library/rev': async (req) => {
      const c = LIVE.cache;
      const vc = c ? view(c, req) : c;
      const items = vc && Array.isArray(vc.items) ? vc.items : [];
      return {
        ok: true,
        rev: Number(LIVE.rev) || 0,
        at: Number(LIVE.at) || 0,
        items: items.length,
        trash: (vc && vc.trash || []).length,
        refreshing: !!isPending(),
        // 正在重建时的进度（读到哪个分类了），给手动刷新那行提示用
        prog: isPending() && LIVE.prog ? { done: LIVE.prog.done || 0, total: LIVE.prog.total || 0, dir: LIVE.prog.dir || '' } : null,
      };
    },

    // 实时读取影视库真实文件（管理台用）
    // 默认：先给缓存（秒开），需要时在后台去网盘核对，不阻塞页面
    // ?fresh=1：用户点了「刷新」，同步读一次
    'GET /api/library/live': async (req, u) => {
      const force = u.searchParams.get('fresh') === '1';
      LIVE.visitAt = Date.now();

      if (force) {
        try {
          const out = await refreshLive();
          return { ...view(out, req), ok: true, cachedAt: LIVE.at, rev: Number(LIVE.rev) || 0 };
        } catch (e) {
          const c = LIVE.cache || loadLive();
          if (c) return { ...view(c, req), ok: true, stale: true, cachedAt: c.at, rev: Number(LIVE.rev) || 0, msg: '115 限流中，下面显示的是 ' + new Date(c.at || Date.now()).toLocaleString('zh-CN') + ' 的缓存' };
          throw e;
        }
      }

      let cached = LIVE.cache;
      if (!cached) {
        cached = loadLive();
        if (cached && Array.isArray(cached.items)) { LIVE.cache = cached; LIVE.at = Number(cached.at) || 0; }
      }

      // 一点缓存都没有（第一次用）只能老实等一次
      if (!cached) return view(await refreshLive(), req);

      // 统计体积时会写缓存；这时候先给旧数据，别让页面干等
      if (ST.snapshot().building) {
        if (!isPending() && liveAge() > LIVE_TTL) refreshLive().catch(() => {});
        return { ...view(cached, req), ok: true, stale: true, cachedAt: cached.at, refreshing: true, rev: Number(LIVE.rev) || 0, msg: '正在后台整理目录，先显示上次的结果' };
      }

      // 注意：这里只按「缓存太旧」触发重读，不能按 dirty 触发。
      // dirty 表示「刚在本地改过（删/移/找回）并已安排稍后重读」，此时立刻去读 115，
      // 很可能读到还没反映这次改动的旧快照，把界面上正确的状态又冲掉（表现为「删了没反应，要手动刷新」）。
      if (!isPending() && liveAge() > LIVE_TTL) refreshLive().catch(() => {});
      return { ...view(cached, req), ok: true, cachedAt: cached.at || LIVE.at, refreshing: !!isPending(), rev: Number(LIVE.rev) || 0 };
    },
  };
};
