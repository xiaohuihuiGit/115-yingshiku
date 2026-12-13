'use strict';
const PROW = require('../prowlarr');
module.exports = function prowlarrRoutes(ctx) {
  const { isAdminReq } = ctx;
  return {
    'GET /api/prowlarr/status': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return PROW.status();
    },
    'POST /api/prowlarr/config': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const b = body || {};
      const patch = {};
      for (const k of ['enabled', 'url', 'apiKey', 'limit']) if (k in b) patch[k] = b[k];
      PROW.save(patch);
      return PROW.status();
    },
    'POST /api/prowlarr/test': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const b = body || {};
      const patch = {};
      for (const k of ['enabled', 'url', 'apiKey', 'limit']) if (k in b) patch[k] = b[k];
      if (Object.keys(patch).length) PROW.save(patch);
      const r = await PROW.search(String(b.q || '测试'));
      return { ok: true, count: r.length, msg: r.length ? 'Prowlarr 接口可访问' : '接口可访问，但这次没搜到结果（换个片名再试）' };
    },
  };
};
