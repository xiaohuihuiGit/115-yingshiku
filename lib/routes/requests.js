'use strict';
/*
 * 家庭想看申请：成员提交，管理员审批。
 * 普通成员看不到别人提交了什么，只看到自己的；管理员看全部。
 */
module.exports = function requestRoutes(ctx) {
  const { REQ, currentUser, isAdminReq, ownerOf } = ctx;

  function meOf(req) {
    const me = currentUser(req);
    if (me) return { uid: String(me.id || ''), name: String(me.name || ''), role: String(me.role || 'member') };
    if (isAdminReq(req)) {
      const o = (ownerOf && ownerOf()) || {};
      return { uid: String(o.uid || 'local'), name: String(o.name || '超级管理员'), role: 'owner' };
    }
    return { uid: '', name: '', role: '' };
  }

  return {
    'GET /api/requests': async (req) => {
      const me = meOf(req);
      const admin = isAdminReq(req);
      const items = admin ? REQ.all() : REQ.all({ uid: me.uid });
      return { ok: true, items, pending: items.filter((x) => x.status === 'pending').length, admin, me };
    },

    'POST /api/requests': async (req, u, body) => {
      const me = meOf(req);
      if (!me.uid) return { ok: false, msg: '先登录再提交' };
      const r = REQ.add({ ...(body || {}), uid: me.uid, name: me.name, role: me.role });
      return r;
    },

    'POST /api/requests/update': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '只有管理员能审批' };
      const me = meOf(req);
      const r = REQ.update(String((body && body.id) || ''), String((body && body.status) || ''), me);
      return r;
    },

    'POST /api/requests/remove': async (req, u, body) => {
      const me = meOf(req);
      const id = String((body && body.id) || '');
      const item = REQ.all().find((x) => String(x.id) === id);
      if (!item) return { ok: false, msg: '申请不存在' };
      if (!isAdminReq(req) && String(item.uid) !== me.uid) return { ok: false, msg: '只能删自己的申请' };
      return REQ.remove(id);
    },
  };
};
