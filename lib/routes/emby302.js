'use strict';
const EMBY = require('../emby302');

module.exports = function emby302Routes(ctx) {
  const { isOwnerReq } = ctx;
  return {
    'GET /api/emby302/status': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '需要超级管理员权限' };
      const s = EMBY.status();
      const c = EMBY.ensureToken();
      return Object.assign(s, { token: c.token, path: '/emby302/play?pc=<pickcode>&token=' + encodeURIComponent(c.token) });
    },
    'POST /api/emby302/config': async (req, u, body) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能改系统设置' };
      const b = body || {};
      const patch = {};
      if ('enabled' in b) patch.enabled = b.enabled === true;
      if ('token' in b && String(b.token || '').trim()) patch.token = String(b.token).trim();
      if (!patch.token && !EMBY.load().token) patch.token = EMBY.ensureToken().token;
      EMBY.save(patch);
      return EMBY.status();
    },
    'GET /emby302/play': async (req, u, body, res) => {
      const pc = String(u.searchParams.get('pc') || '');
      const token = String(u.searchParams.get('token') || '');
      if (!EMBY.verify(token)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('forbidden'); return; }
      const r = await EMBY.resolve(pc);
      if (!r.ok) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(r.msg || 'not found'); return; }
      res.writeHead(302, { Location: r.url, 'Cache-Control': 'no-store' });
      res.end();
    },
  };
};
