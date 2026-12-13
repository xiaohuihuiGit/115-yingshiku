'use strict';
/*
 * 观看记录 + 站内通知 —— 都属于「每个账号自己的那点数据」
 * 观看记录按 uid 分文件，本机直连归服务器管理员；通知也按账号分开。
 */
module.exports = function profileRoutes(ctx) {
  const { currentUser, progressUid, PROG, LIVE, ownerName, ownerOf, isOwnerReq, isPrivateOwnerReq, NOTIF, PRIVATE } = ctx;

  // 私人片库过滤：别人看不到的私人片，不能从「最近观看」「继续观看」里露出来。
  const canId = (req, id) => !PRIVATE || !id || PRIVATE.canAccessId(req, id);
  const canPc = (req, pc) => !PRIVATE || !pc || PRIVATE.canAccessPc(req, pc);
  const cleanRecent = (req, rows) => (Array.isArray(rows) ? rows : [])
    .filter((x) => x && canId(req, x.id) && canPc(req, x.pc));

  // 通知和观看记录一样，按「当前是谁」分开。访问密码/本机免密没有注册用户时，
  // 归到服务器管理员；其他账号只看到自己的订阅更新。
  const notifUid = (req) => {
    const me = currentUser(req);
    const uid = progressUid(req, me);
    if (uid === 'local') {
      const o = ownerOf ? ownerOf() : { uid: '' };
      return String((o && o.uid) || 'local');
    }
    return uid;
  };

  return {
  // ---------- 每个账号自己的观看记录 ----------
  // 登录了各记各的；本机直连（127.0.0.1，不用登录）归到「服务器管理员」那个账号，
  // 否则记录会落进一个叫 local 的匿名筐里，跟自己的 115 账号对不上。
  'GET /api/progress': async (req) => {
    const me = currentUser(req);
    const uid = progressUid(req, me);
    const d = PROG.get(uid);
    // 影视库重新扫描/删片后，旧观看记录可能还指向已经不存在的文件。
    // 返回前按当前影视库 id 对账，清掉这些过期记录，避免前端继续请求
    // /api/play/info 拿到 404，也避免用户点旧记录时看到「打不开」。
    try {
      const items = LIVE.cache && Array.isArray(LIVE.cache.items) ? LIVE.cache.items : [];
      if (items.length) {
        const ids = new Set(items.map((x) => String(x.id)));
        const kept = (d.recent || []).filter((x) => x && (!x.id || ids.has(String(x.id))));
        if (kept.length !== d.recent.length) {
          d.recent = kept;
          PROG.setRecent(uid, kept);
        }
      }
    } catch (e) { /* 缓存没准备好时先不清理，不能因为一次读不到库就把记录全删了 */ }
    const recent = cleanRecent(req, d.recent);
    const pos = {};
    Object.entries(d.pos || {}).forEach(([pc, sec]) => { if (canPc(req, pc)) pos[pc] = sec; });
    return {
      ok: true, uid,
      name: me ? (me.nickname || me.name) : (ownerName() || '本机'),
      avatar: me ? (me.avatar || '') : ((ownerOf && ownerOf().avatar) || ''),
      role: isOwnerReq(req) ? 'owner' : (me ? me.role : (uid === 'local' ? 'guest' : 'member')),
      // 私人片库单独一个标志：访问密码是公用钥匙，不能凭它看 owner 的私人片。
      priv: !!(isPrivateOwnerReq && isPrivateOwnerReq(req)),
      recent, pos,
    };
  },

  'POST /api/progress': async (req, u, body) => {
    // 空 body 曾经等于「写入空列表」，把观看记录整份清掉。现在先验形状：
    // 没有 recent 数组就直接拒绝，已有记录一个字节都不动。
    if (!body || !Array.isArray(body.recent)) return { ok: false, msg: '缺少 recent 数组（不会改动已有观看记录）' };
    const me = currentUser(req);
    const uid = progressUid(req, me);
    const rows = cleanRecent(req, body.recent);
    const d = PROG.setRecent(uid, rows);
    return { ok: true, uid, count: d.recent.length };
  },

  'POST /api/progress/pos': async (req, u, body) => {
    const me = currentUser(req);
    const uid = progressUid(req, me);
    const pc = String((body && body.pc) || '');
    if (pc && !canPc(req, pc)) return { ok: false, msg: '没有权限' };
    PROG.setPos(uid, pc, Number(body && body.sec) || 0);
    return { ok: true };
  },

  'POST /api/progress/del': async (req, u, body) => {
    const me = currentUser(req);
    const uid = progressUid(req, me);
    const id = String((body && body.id) || '');
    if (id) PROG.del(uid, id);
    return { ok: true };
  },

  'GET /api/notifications': async (req) => {
    const uid = notifUid(req);
    return { ok: true, items: NOTIF.all(uid), unread: NOTIF.unreadCount(uid) };
  },
  'POST /api/notifications/read': async (req, u, body) => {
    const uid = notifUid(req);
    if (body && body.id) NOTIF.markRead(body.id, uid); else NOTIF.markAllRead(uid);
    return { ok: true, unread: NOTIF.unreadCount(uid) };
  },
  };
};
