'use strict';
// WebDAV 设置接口：给后续设置页用，只返回给超级管理员。
// 密码是独立于网页访问密码的 WebDAV Basic 密码，不会出现在普通代码备份里。
const DAV = require('./dav');
const STRM = require('../strm-token');

function origin(req) {
  const h = (req && req.headers) || {};
  const proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim()
    || (req && req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = String(h['x-forwarded-host'] || h.host || '127.0.0.1:7788').split(',')[0].trim();
  return proto + '://' + host;
}

module.exports = function davAdminRoutes() {
  const routes = {};
  routes['GET /api/dav/info'] = async (req) => {
    const c = DAV.ensureCfg();
    const s = STRM.info();
    return {
      ok: true,
      path: '/dav',
      username: 'dav',
      usernameAny: true,
      password: c.password,
      createdAt: c.createdAt || '',
      url: origin(req) + '/dav',
      localUrl: 'http://127.0.0.1:7788/dav',
      strm: {
        path: '/strm',
        url: origin(req) + '/strm',
        createdAt: s.createdAt || '',
        resetAt: s.resetAt || '',
      },
    };
  };
  routes['POST /api/dav/reset'] = async () => {
    const c = DAV.resetCfg();
    return { ok: true, password: c.password, createdAt: c.createdAt || '' };
  };
  routes['POST /api/dav/strm/reset'] = async () => {
    const c = STRM.resetCfg();
    return { ok: true, resetAt: c.resetAt || c.createdAt || '' };
  };
  return routes;
};