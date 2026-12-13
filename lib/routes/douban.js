'use strict';
const DOU = require('../douban');

module.exports = function doubanRoutes(ctx) {
  const { isAdminReq } = ctx;
  return {
    'GET /api/douban/status': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return DOU.status();
    },
    'POST /api/douban/config': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const b = body || {};
      const patch = {};
      for (const k of ['userId', 'cookie']) if (k in b) patch[k] = b[k];
      DOU.save(patch);
      return DOU.status();
    },
    'GET /api/douban/wish': async (req, u) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      try { return await DOU.wishlist(u.searchParams.get('limit')); }
      catch (e) { return { ok: false, msg: e.message }; }
    },
  };
};
