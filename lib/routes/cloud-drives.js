'use strict';
const CLOUD = require('../cloud-drives');

module.exports = function cloudDriveRoutes(ctx) {
  const { isAdminReq, isOwnerReq } = ctx;
  return {
    'GET /api/cloud-drives/status': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return CLOUD.status();
    },
    'POST /api/cloud-drives/config': async (req, u, body) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能改系统设置' };
      const b = body || {};
      const patch = {};
      for (const k of ['quark', 'uc', 'pan123', 'tianyi', 'guangya']) if (b[k] && typeof b[k] === 'object') patch[k] = b[k];
      CLOUD.save(patch);
      return CLOUD.status();
    },
    'POST /api/cloud-drives/parse': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return CLOUD.parseShare(body && body.url);
    },
    'POST /api/cloud-drives/transfer': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const b = body || {};
      return CLOUD.transfer(b.url, { passcode: b.passcode, cookie: b.cookie, folderId: b.folderId });
    },
  };
};
