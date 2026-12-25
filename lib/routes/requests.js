'use strict';
/*
 * 家庭「想看」清单：成员提交片名后直接进入每日推荐的自动找片流程，
 * 不需要管理员审批；提交的记录保留在清单里，状态根据每日推荐队列/下载记录/影视库实时计算。
 * 普通成员只看自己的，管理员看全部（用于帮家里人撤回）。
 */
module.exports = function requestRoutes(ctx) {
  const { REQ, currentUser, isAdminReq, ownerOf, DAY, LIVE, loadLive, store, C, HOT } = ctx;

  function meOf(req) {
    const me = currentUser(req);
    if (me) return { uid: String(me.id || ''), name: String(me.name || ''), role: String(me.role || 'member') };
    if (isAdminReq(req)) {
      const o = (ownerOf && ownerOf()) || {};
      return { uid: String(o.uid || 'local'), name: String(o.name || '超级管理员'), role: 'owner' };
    }
    return { uid: '', name: '', role: '' };
  }

  function normName(s) {
    try { return HOT.norm(C.cleanTitle(String(s || ''))); } catch (e) { return ''; }
  }
  // 片名主干比对：同名/只多一两个字的副标题算同一部，但不能把「流浪地球」和「流浪地球2」混成一部
  function similarTitle(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length < 2 || b.length < 2) return false;
    const short = a.length <= b.length ? a : b;
    const long = a.length <= b.length ? b : a;
    if (!long.startsWith(short)) return false;
    const rest = long.slice(short.length);
    if (/\d$/.test(short) || /^\d/.test(rest)) return false; // 续集/不同季不算同一部
    return rest.length <= 2;
  }
  function titleYear(s) {
    const m = String(s || '').match(/(?:19|20)\d{2}/);
    return m ? Number(m[0]) : 0;
  }
  function buildLibIndex() {
    const cache = (LIVE && LIVE.cache) || (loadLive ? loadLive() : null) || {};
    const rows = [].concat(cache.items || [], cache.trash || []);
    const out = [];
    rows.forEach((x) => {
      const raw = x && x.name;
      const key = normName(raw);
      if (!key) return;
      const year = Number(x && x.year) || titleYear(raw) || 0;
      out.push({ key, year });
    });
    return out;
  }
  function inLibrary(title, idx) {
    const key = normName(title);
    if (!key) return false;
    const y = titleYear(title);
    for (const it of idx) {
      if (!similarTitle(key, it.key)) continue;
      if (y && it.year && String(y) !== String(it.year)) continue;
      return true;
    }
    return false;
  }
  function recNamesOf(r) {
    return [r && r.pText, r && r.finalName, r && r.title].map(normName).filter(Boolean);
  }
  function recMatches(title, r) {
    const key = normName(title);
    if (!key) return false;
    return recNamesOf(r).some((n) => similarTitle(key, n));
  }
  function waitKey(name) {
    try { return DAY.recoKey(name); } catch (e) { return String(name || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fa5]/g, ''); }
  }

  // 把清单条目和真实状态对起来：已入库 / 下载中 / 等系统找片 / 已停止
  function decorate(rawItems) {
    const libIdx = buildLibIndex();
    const waitList = (DAY && DAY.waitingList) ? DAY.waitingList() : [];
    const waitMap = new Map();
    waitList.forEach((w) => { const k = waitKey(w && w.name); if (k) waitMap.set(k, w); });
    const recs = (store && store.all) ? store.all() : [];
    const now = Date.now();
    const out = [];
    rawItems.forEach((raw) => {
      const x = { ...raw };
      const tk = waitKey(x.title);
      let stored = String(x.status || 'queued');
      const activeStored = ['queued', 'pending', 'approved'].includes(stored);
      const inLib = inLibrary(x.title, libIdx);
      const doneRec = recs.find((r) => r && r.state === 'done' && recMatches(x.title, r));
      const activeRec = recs.find((r) => r && ['pending', 'downloading', 'settling'].includes(r.state) && recMatches(x.title, r));
      const failedRec = recs
        .filter((r) => r && ['failed', 'deleted'].includes(r.state) && recMatches(x.title, r))
        .sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0))[0];
      let wait = waitMap.get(tk);
      let status, label, note, detail = '';
      if (inLib || doneRec) {
        status = 'done'; label = '已入库';
        note = inLib ? '已经入库了，可以直接去影视库看' : '下载完成了，等影视库刷新后就能看';
      } else if (activeRec) {
        status = 'downloading'; label = '正在下载';
        const pct = Number(activeRec.percent) || 0;
        note = pct > 0 && pct < 100
          ? `找到片源了，正在下载（${Math.round(pct)}%）`
          : '找到片源了，已经交给 115 下载，下完自动入库';
      } else if (wait) {
        status = 'queued'; label = '找片中';
        const tries = Number(wait.tries) || 0;
        note = tries
          ? `已自动找过 ${tries} 次，暂时没合适片源，之后会分批继续找`
          : '已加入每日推荐，系统会自己找片源';
        if (wait.why && wait.why !== '用户想看，系统自动找片') detail = String(wait.why);
      } else if (stored === 'rejected' || stored === 'expired') {
        status = 'expired'; label = '已停止'; note = '已取消';
      } else if (activeStored) {
        const age = now - (Number(x.at) || now);
        if (age >= 30 * 24 * 3600 * 1000) {
          status = 'expired'; label = '已停止'; note = '30 天没找到合适片源，已自动停止；可以重新提交';
        } else if (failedRec) {
          // 上次提交下载失败后又不在等片源队列里：自动放回队列，下一轮继续找
          try {
            wait = DAY.waitingAdd({ name: x.title, why: '上次下载没成，继续自动找片', want: true });
            if (wait) waitMap.set(tk, wait);
          } catch (e) { /* 放回失败不影响清单展示 */ }
          status = 'queued'; label = '找片中'; note = '上次下载没成，已放回每日推荐，之后接着找';
        } else {
          // 清单还在处理中但等片源队列里没有（例如被手工清理/上一轮被移出）：自动补回队列，避免永远挂着
          try {
            wait = DAY.waitingAdd({ name: x.title, why: '等下一轮自动找片', want: true });
            if (wait) waitMap.set(tk, wait);
          } catch (e) { /* 补回失败不影响清单展示 */ }
          status = 'queued'; label = '找片中'; note = '已加入每日推荐，等下一轮自动找片';
        }
      } else {
        status = stored === 'done' ? 'done' : 'expired';
        label = status === 'done' ? '已入库' : '已停止';
        note = status === 'done' ? '已经入库了，可以直接去影视库看' : '已停止';
      }
      x.status = status;
      x.statusLabel = label;
      x.statusNote = note;
      if (detail) x.statusDetail = detail;
      if (wait) {
        x.tries = Number(wait.tries) || 0;
        x.lastTry = Number(wait.lastTry) || 0;
        x.wantQueued = true;
      }
      out.push(x);
    });
    return out;
  }

  function scheduleInfo() {
    try {
      const st = (DAY && DAY.settings) ? DAY.settings() : {};
      return { enabled: !!st.enabled, hour: Number(st.hour) >= 0 ? Number(st.hour) : 5 };
    } catch (e) { return { enabled: false, hour: 5 }; }
  }

  return {
    'GET /api/requests': async (req) => {
      const me = meOf(req);
      const admin = isAdminReq(req);
      const raw = admin ? REQ.all() : REQ.all({ uid: me.uid });
      const items = decorate(raw);
      const active = items.filter((x) => x.status === 'queued' || x.status === 'downloading').length;
      return { ok: true, items, active, pending: 0, admin, me, daily: scheduleInfo() };
    },

    'POST /api/requests': async (req, u, body) => {
      const me = meOf(req);
      if (!me.uid) return { ok: false, msg: '先登录再提交' };
      const r = REQ.add({ ...(body || {}), uid: me.uid, name: me.name, role: me.role });
      if (!r || !r.ok) return r;
      const inLib = inLibrary(r.item.title, buildLibIndex());
      let wait = null;
      if (!inLib && DAY && DAY.waitingAdd) {
        try {
          wait = DAY.waitingAdd({
            name: r.item.title, year: 0, dir: '', cover: '', onShow: false,
            why: '用户想看，系统自动找片', want: true,
          });
        } catch (e) { /* 等片源写入失败不丢清单，下一轮页面读取时会补回状态 */ }
      }
      const item = decorate([r.item])[0];
      return {
        ok: true,
        item,
        inLibrary: inLib,
        addedToDaily: !!(wait || inLib),
        msg: inLib ? '影视库里已经有这部了，已经记到想看清单' : '已加入每日推荐，系统会自己找片下载',
      };
    },

    // 旧版审批接口保留占位，避免旧页面误调用；现在不需要审批
    'POST /api/requests/update': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '只有管理员能操作' };
      return { ok: false, msg: '想看清单已经改成自动加入每日推荐，不需要审批' };
    },

    'POST /api/requests/remove': async (req, u, body) => {
      const me = meOf(req);
      const id = String((body && body.id) || '');
      const item = REQ.all().find((x) => String(x.id) === id);
      if (!item) return { ok: false, msg: '想看记录不存在' };
      if (!isAdminReq(req) && String(item.uid) !== me.uid) return { ok: false, msg: '只能删自己的想看记录' };
      const r = REQ.remove(id);
      if (r && r.ok && DAY && DAY.waitingList) {
        try {
          const tk = waitKey(item.title);
          const still = REQ.all().some((y) => REQ.isActive(y) && waitKey(y.title) === tk);
          if (!still) {
            const w = (DAY.waitingList() || []).find((x) => waitKey(x && x.name) === tk);
            // 只处理因「想看」加入的条目；在映片继续排队等片源，但要清掉“想看”标记
            if (w && (w.want || w.source === 'want')) {
              if (typeof DAY.waitingUnwant === 'function') DAY.waitingUnwant(item.title);
              else if (!w.onShow) DAY.waitingRemove(item.title);
            }
          }
        } catch (e) { /* 清理等片源失败不影响撤回清单 */ }
      }
      return r;
    },
  };
};