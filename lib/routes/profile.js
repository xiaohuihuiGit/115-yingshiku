'use strict';
/*
 * 观看记录 + 站内通知 —— 都属于「每个账号自己的那点数据」
 * 观看记录按 uid 分文件，本机直连归服务器管理员；通知也按账号分开。
 */
module.exports = function profileRoutes(ctx) {
  const { currentUser, progressUid, PROG, LIVE, ownerName, ownerOf, isOwnerReq, isPrivateOwnerReq, NOTIF, PRIVATE, UIPREFS } = ctx;

  // 私人片库过滤：别人看不到的私人片，不能从「最近观看」「继续观看」里露出来。
  const canId = (req, id) => !PRIVATE || !id || PRIVATE.canAccessId(req, id);
  const canPc = (req, pc) => !PRIVATE || !pc || PRIVATE.canAccessPc(req, pc);
  const cleanRecent = (req, rows) => (Array.isArray(rows) ? rows : [])
    .filter((x) => x && canId(req, x.id) && canPc(req, x.pc));

  // 通知身份必须严格跟 progressUid 一致：本机免密时 progressUid 已经是 owner uid；
  // 失效 token 是 guest、非本机访问密码是 local，都不能折回 owner 而泄露管理员通知。
  const notifUid = (req) => progressUid(req, currentUser(req));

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
    const ownReq = !!(isOwnerReq && isOwnerReq(req));
    const ownInfo = (ownerOf && ownerOf()) || {};
    const showOwner = !me && ownReq;
    return {
      ok: true, uid,
      // 带着失效/被封禁账号 token 的本机请求不能把 owner 的昵称头像当成自己的显示
      name: me ? (me.nickname || me.name) : (showOwner ? (ownerName() || '本机') : '本机'),
      avatar: me ? (me.avatar || '') : (showOwner ? (ownInfo.avatar || '') : ''),
      role: ownReq ? 'owner' : (me ? me.role : ((uid === 'local' || uid === 'guest') ? 'guest' : 'member')),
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

  'GET /api/ui-prefs': async (req) => {
    const uid = progressUid(req, currentUser(req));
    const pref = UIPREFS && typeof UIPREFS.get === 'function' ? UIPREFS.get(uid) : { dlBubble: null };
    return { ok: true, uid, dlBubble: pref.dlBubble || null };
  },

  'POST /api/ui-prefs': async (req, u, body) => {
    const uid = progressUid(req, currentUser(req));
    const p = body && body.dlBubble;
    if (!UIPREFS || typeof UIPREFS.setDlBubble !== 'function') return { ok: false, msg: '界面偏好存储不可用' };
    const saved = UIPREFS.setDlBubble(uid, p);
    if (!saved) return { ok: false, msg: '悬浮泡泡位置数据不对' };
    return { ok: true, uid, dlBubble: saved };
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
