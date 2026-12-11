'use strict';
// 在线更新接口：版本、检查、下载、应用。下载和应用只有超级管理员能用（server.js 里统一拦了一层）。
const U = require('../update');

module.exports = function updateRoutes(ctx) {
  const { isAdminReq } = ctx;
  let busy = false;

  return {
    // 当前版本：成员也能读，报问题时一眼看到版本号
    'GET /api/version': async () => ({ ok: true, version: U.currentVersion() }),

    'GET /api/update/state': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return U.status();
    },

    // 铃铛用：只读缓存，不在这个请求里等网络（缓存过期会在后台刷一次）
    'GET /api/update/notify': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return U.notifyState();
    },

    'POST /api/update/check': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return U.check(!!(body && body.force));
    },

    // 下载可能几十 MB，放后台跑，前端轮询 state 看进度
    'POST /api/update/download': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      if (busy) return { ok: false, msg: '正在下载，请稍等' };
      busy = true;
      U.download()
        .catch((e) => { console.log('[更新] 下载失败', e.message); })
        .then(() => { busy = false; });
      return { ok: true, started: true };
    },

    // 覆盖文件后主动退出，启动脚本的循环会把新版拉起来；不在这里 kill 进程
    'POST /api/update/apply': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const r = U.apply();
      setTimeout(() => { try { process.exit(0); } catch (e) { /* 忽略 */ } }, 1200);
      return Object.assign({ ok: true, restarting: true }, r);
    },
  };
};
