'use strict';
const INCR = require('../incremental');

module.exports = function incrementalRoutes(ctx) {
  const { isAdminReq } = ctx;
  return {
    'GET /api/incremental/status': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return INCR.status();
    },
    'POST /api/incremental/scan': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return INCR.scan();
    },
  };
};
