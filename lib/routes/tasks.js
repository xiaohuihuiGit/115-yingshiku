'use strict';
// 任务中心（只读汇总）：把散在各个模块里的后台任务状态收在一处。
const FINDER = require('../subtitle-finder');
const MEDIA = require('../media-server');
const INCR = require('../incremental');
const SCRAPE = require('../scrape');

module.exports = function taskCenterRoutes(ctx) {
  const { isAdminReq } = ctx;
  return {
    'GET /api/tasks': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return {
        ok: true,
        at: Date.now(),
        subtitle: FINDER.status(),
        mediaServer: MEDIA.status(),
        incremental: INCR.status(),
        scrape: SCRAPE.status(),
      };
    },
  };
};
