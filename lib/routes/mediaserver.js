'use strict';
const MEDIA = require('../media-server');

module.exports = function mediaServerRoutes(ctx) {
  const { isOwnerReq } = ctx;
  return {
    'GET /api/media-server': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '需要超级管理员权限' };
      return MEDIA.status();
    },
    'POST /api/media-server': async (req, u, body) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能改系统设置' };
      const b = body || {};
      const patch = {};
      for (const k of ['enabled', 'type', 'url', 'apiKey']) if (k in b) patch[k] = b[k];
      if (b.test === true) {
        const saved = MEDIA.configure(patch);
        const r = await MEDIA.refresh();
        return Object.assign({ ok: r.ok, msg: r.msg, config: MEDIA.status() }, r.ok ? {} : { saved: !!saved });
      }
      MEDIA.configure(patch);
      return { ok: true, config: MEDIA.status() };
    },
    'POST /api/media-server/refresh': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能刷新系统设置' };
      return MEDIA.refresh();
    },
  };
};
