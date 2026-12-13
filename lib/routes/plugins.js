'use strict';
const PLUGINS = require('../plugins');

module.exports = function pluginRoutes(ctx) {
  const { isOwnerReq } = ctx;
  return {
    'GET /api/plugins': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '需要超级管理员权限' };
      return PLUGINS.status();
    },
    'POST /api/plugins': async (req, u, body) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能改插件' };
      const list = Array.isArray(body && body.enabled) ? body.enabled : [];
      const avail = new Set(PLUGINS.available());
      return PLUGINS.setEnabled(list.filter((x) => avail.has(String(x))));
    },
    'POST /api/plugins/reload': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能重载插件' };
      return PLUGINS.load();
    },
  };
};
