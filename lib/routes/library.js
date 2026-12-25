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

  // 115 还没登录/登录态失效：返回 503 + need115，让前端展示扫码引导；不能扔 500，也不能回 401（会跳站内登录页）
  const NEED115_RE = /115\s*(?:尚未登录|登录已失效|登录态.*(?:损坏|失效))|没有可用的\s*Cookie|请先扫码登录|请重新扫码登录/i;
  const isNeed115 = (e) => NEED115_RE.test(String((e && e.message) || e || ''));
  const need115Payload = (e) => ({
    ok: false,
    need115: true,
    items: [],
    trash: [],
    msg: (e && e.message) || '115 尚未登录，请先扫码登录',
  });
  const sendNeed115 = (res, e) => {
    const out = need115Payload(e);
    if (res && !res.headersSent) {
      const raw = Buffer.from(JSON.stringify(out));
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': raw.length,
      });
      res.end(raw);
      return undefined;
    }
    return out;
  };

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
    'GET /api/library/live': async (req, u, body, res) => {
      const force = u.searchParams.get('fresh') === '1';
      LIVE.visitAt = Date.now();

      if (force) {
        try {
          const out = await refreshLive();
          return { ...view(out, req), ok: true, cachedAt: LIVE.at, rev: Number(LIVE.rev) || 0 };
        } catch (e) {
          const c = LIVE.cache || loadLive();
          const need115 = isNeed115(e);
          if (c) {
            return {
              ...view(c, req),
              ok: true,
              stale: true,
              ...(need115 ? { need115: true } : {}),
              cachedAt: c.at,
              rev: Number(LIVE.rev) || 0,
              msg: need115
                ? '115 尚未登录，先显示上次缓存；请扫码登录后刷新'
                : '115 限流中，下面显示的是 ' + new Date(c.at || Date.now()).toLocaleString('zh-CN') + ' 的缓存',
            };
          }
          if (need115) return sendNeed115(res, e);
          throw e;
        }
      }

      let cached = LIVE.cache;
      if (!cached) {
        cached = loadLive();
        if (cached && Array.isArray(cached.items)) { LIVE.cache = cached; LIVE.at = Number(cached.at) || 0; }
      }

      // 一点缓存都没有（第一次用）只能老实等一次
      if (!cached) {
        try {
          return view(await refreshLive(), req);
        } catch (e) {
          if (isNeed115(e)) return sendNeed115(res, e);
          throw e;
        }
      }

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
