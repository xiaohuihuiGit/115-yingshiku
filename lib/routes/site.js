'use strict';
/*
 * 片源站点登录 —— 状态、验证码、登录、重置（与搜索/下载共用同一个 site 实例）
 */
module.exports = function siteRoutes(ctx) {
  const { site } = ctx;

  return {
  'GET /api/site/status': async () => {
    const st = site.status();
    let logged = false;
    try { logged = await site.isLoggedIn(); } catch (e) {}
    return { ...st, logged };
  },

  'GET /api/site/captcha': async () => {
    const c = await site.captcha();
    return { ok: true, ...c };
  },

  'POST /api/site/login': async (req, u, body) => {
    if (!body.username || !body.password) return { ok: false, msg: '请填账号和密码' };
    if (body.code) {
      const good = await site.checkCaptcha(body.code);
      if (!good) return { ok: false, needCaptcha: true, msg: '验证码点选不正确，请重试' };
    }
    const r = await site.login(body.username, body.password, body.code);
    return r;
  },

  'POST /api/site/reset': async () => {
    site.reset();
    return { ok: true };
  },
  };
};
