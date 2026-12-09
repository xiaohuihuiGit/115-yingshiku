'use strict';
/*
 * 115 扫码登录 —— 出二维码、轮询扫码结果；确认后换 Cookie 落盘
 */
module.exports = function login115Routes(ctx) {
  const { N, QR_SESSION, ST, markLiveDirty } = ctx;

  return {
  // ---------- 115 扫码登录 ----------
  'GET /api/115/qr': async () => {
    const t = await N.qrStart();
    const img = await N.qrImage(t);
    QR_SESSION.token = t;
    QR_SESSION.at = Date.now();
    return { ok: true, img, url: t.url, expiresIn: 180 };
  },

  // 轮询扫码状态；确认登录后自动换 Cookie 落盘
  'GET /api/115/qr/poll': async () => {
    const t = QR_SESSION.token;
    if (!t || Date.now() - QR_SESSION.at > 5 * 60 * 1000) {
      return { ok: false, status: -1, msg: '二维码已过期，请刷新' };
    }
    const s = await N.qrStatus(t);
    if (s.status === 2) {
      try {
        await N.qrLogin(t);
        QR_SESSION.token = null;
        ST.clear();                 // 体积统计是按旧会话算的，让后台重算
        markLiveDirty(800);         // 影视库缓存也重新对一次
        return { ok: true, status: 2, msg: '登录成功' };
      } catch (e) {
        return { ok: false, status: 0, msg: e.message };
      }
    }
    return {
      ok: true,
      status: s.status,
      msg: s.status === 1 ? '已扫码，请在手机上确认' : s.msg || '',
    };
  },
  };
};
