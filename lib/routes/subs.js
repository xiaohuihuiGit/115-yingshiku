'use strict';
/*
 * 追更（订阅）系统 —— 按系统拆路由的第三批（前两批：maint.js 设置页、auth.js 账号）
 *
 * 只搬家、不改逻辑：键名、返回字段、错误文案全部与原 server.js 一致。
 * 依赖统一从 ctx 注入，不 require server.js。
 */
const CAL = require('../sub-calendar');
module.exports = function subsRoutes(ctx) {
  const {
    store, subLib, getSettings, playhouse,
    N, C, P,
    fixParsedTitle, countEps, checkSub, subTick, grabSub, subFolderCid,
    currentUser, isAdminReq, isOwnerReq, ownerOf, USERS,
  } = ctx;

  // 订阅归属：旧数据没有 ownerUid，统一归到 owner.json 的超级管理员；
  // 新订阅按当前登录账号记，之后普通账号只能动自己的。
  function ensureOwner(s) {
    if (s && s.ownerUid) return s;
    const o = (ownerOf && ownerOf()) || {};
    const patch = {
      ownerUid: String(o.uid || 'legacy'),
      ownerName: String(o.name || '超级管理员'),
      ownerRole: 'owner',
    };
    return subLib.update(s.id, patch) || { ...s, ...patch };
  }
  function currentOwnerInfo(req) {
    const me = currentUser(req);
    if (me) return { uid: String(me.id || ''), name: String(me.name || ''), role: String(me.role || 'member') };
    if (isOwnerReq(req)) {
      const o = (ownerOf && ownerOf()) || {};
      return { uid: String(o.uid || 'access'), name: String(o.name || '超级管理员'), role: 'owner' };
    }
    return { uid: '', name: '', role: '' };
  }
  function canManage(req, s) {
    if (isOwnerReq(req)) return true;
    const me = currentUser(req);
    if (!me) return false;
    if (me.role === 'admin') return true;
    return String(s.ownerUid || '') === String(me.id || '');
  }
  function ownerLabel(s) {
    return s.ownerName || (s.ownerUid ? '未知账号' : '超级管理员');
  }

  return {
    // 更新日历：按现有订阅数据算“这周查到什么、还缺几集、多久没查”
    'GET /api/subs/calendar': async () => {
      return CAL.calendar({ intervalH: Number(getSettings().subIntervalH) || 6 });
    },

    'GET /api/subs': async (req) => {
      const running = {};
      store.all().forEach((x) => {
        if (x.subId && (x.state === 'pending' || x.state === 'downloading' || x.state === 'settling')) running[x.subId] = x;
      });
      const items = subLib.all().map((s0) => {
        const s = ensureOwner(s0);
        return {
          ...s,
          task: running[s.id] ? { percent: Math.round(running[s.id].percent || 0), state: running[s.id].state } : null,
          canManage: canManage(req, s),
          ownerLabel: ownerLabel(s),
        };
      });
      return { ok: true, items, intervalH: Number(getSettings().subIntervalH) || 6 };
    },

    // 新增订阅：可以带 folderCid（从影视库某部剧点进来），也可以只给片名
    'POST /api/subs': async (req, u, body) => {
      let title = String(body.title || '').trim();
      let year = body.year || null;
      let season = body.season || null;
      let quality = body.quality || '';
      let dir = body.dir || '';
      let folder = String(body.folder || '').trim();
      let folderCid = body.folderCid ? String(body.folderCid) : '';
      let eps = Number(body.eps) || 0;

      // 只给了片名：先去库里找同名文件夹，有就接上（沿用已有集数）
      if (!folderCid && title) {
        try {
          const ph = await playhouse();
          const want = subLib.norm(title);
          const found = [];
          for (const [d, cid] of Object.entries(ph.dirs)) {
            if (/回收站/.test(d)) continue;
            if (dir && d !== dir) continue;
            let rows = [];
            try { rows = await N.listAll(cid, { gap: 200 }); } catch (e) { continue; }
            rows.filter((x) => !x.fid && subLib.norm(x.n) && subLib.norm(x.n).includes(want))
              .forEach((x) => found.push({ cid: String(x.cid), name: x.n, dir: d }));
            await N.sleep(150);
          }
          // 同名多部（比如动画分了好几个篇章）时让用户自己挑
          if (found.length > 1 && !body.pickCid) {
            return { ok: true, needPick: true, candidates: found, msg: `库里有 ${found.length} 个「${title}」，选一个要追的` };
          }
          const hit = found[0];
          if (hit) {
            folderCid = hit.cid;
            folder = folder || hit.name;
            dir = dir || hit.dir;
            const p = C.parse(hit.name);
            year = year || p.year;
            season = season || p.season || 1;
            if (!quality) quality = p.resolution === '其他' ? '' : p.resolution;
          }
        } catch (e) { /* 找不到就当新订阅 */ }
      }

      if (folderCid) {
        const name = String(body.name || folder || '').trim();
        if (!folder) folder = name;
        const p = fixParsedTitle(C.parse(name || title));
        if (!title) title = p.title;
        year = year || p.year;
        season = season || p.season || 1;
        if (!quality) quality = p.resolution === '其他' ? '' : p.resolution;
        if (!dir) dir = C.decide(p).dir;
        try {
          const c = await countEps(folderCid);
          eps = Math.max(eps, c.max || c.count);
        } catch (e) { /* 数不出来就按 0 */ }
      }
      if (!title) return { ok: false, msg: '缺少片名' };
      if (!season) season = 1;
      if (!dir) dir = C.decide(C.parse(title)).dir;
      if (!folder) folder = P.folderName({ title, year, season, resolution: quality });
      const old = subLib.find(title);
      if (old) return { ok: false, msg: `「${title}」已经在订阅里了${old.ownerName ? '（订阅人：' + old.ownerName + '）' : ''}` };

      const owner = currentOwnerInfo(req);
      const item = subLib.add({
        title, year, season, quality, dir, folder, folderCid, eps, mode: body.mode,
        ownerUid: owner.uid, ownerName: owner.name, ownerRole: owner.role,
      });
      let first = null;
      if (body.checkFirst !== false) {
        try { first = await checkSub(item); } catch (e) { first = { ok: false, msg: e.message }; }
      }
      return { ok: true, item: subLib.get(item.id), first };
    },

    'POST /api/subs/update': async (req, u, body) => {
      const s0 = subLib.get(body.id);
      if (!s0) return { ok: false, msg: '订阅不存在' };
      const s = ensureOwner(s0);
      if (!canManage(req, s)) return { ok: false, msg: '只能改自己订阅的；别人的订阅要找管理员或超级管理员' };
      const patch = {};
      if (body.mode) { patch.mode = body.mode === 'notify' ? 'notify' : 'auto'; patch.lastMsg = ''; }
      if (body.enabled != null) patch.enabled = !!body.enabled;
      if (body.eps != null) patch.eps = Math.max(0, Number(body.eps) || 0);
      if (body.title) patch.title = String(body.title).trim();
      if (body.quality != null) patch.quality = String(body.quality);
      subLib.update(s.id, patch);
      // 刚开「自动下载」就顺手查一次：不然用户点完以为没反应，要等下一个 20 分钟周期
      if (patch.mode === 'auto' && s.mode !== 'auto') {
        const item = subLib.get(s.id);
        checkSub(item).catch(() => {});
      }
      return { ok: true, item: subLib.get(s.id) };
    },

    'POST /api/subs/remove': async (req, u, body) => {
      const s0 = subLib.get(body.id);
      if (!s0) return { ok: false, msg: '订阅不存在' };
      const s = ensureOwner(s0);
      if (!canManage(req, s)) return { ok: false, msg: '只能取消自己订阅的；别人的订阅要找管理员或超级管理员' };
      const n = subLib.remove(s.id);
      return { ok: n > 0, msg: n ? '已取消订阅，库里的文件没动' : '订阅不存在' };
    },

    'POST /api/subs/check': async (req, u, body) => {
      if (body.id) {
        const s0 = subLib.get(body.id);
        if (!s0) return { ok: false, msg: '订阅不存在' };
        const s = ensureOwner(s0);
        if (!canManage(req, s)) return { ok: false, msg: '只能检查自己订阅的；别人的订阅要找管理员或超级管理员' };
        const r = await checkSub(s);
        return { ok: true, item: subLib.get(s.id), result: r };
      }
      if (!isOwnerReq(req)) return { ok: false, msg: '全部检查会触发所有人的下载，只有超级管理员能操作' };
      const r = await subTick(null, true);
      return { ok: true, ...r, list: subLib.all() };
    },

    // 「仅提醒」模式下确认下载
    'POST /api/subs/grab': async (req, u, body) => {
      const s0 = subLib.get(body.id);
      if (!s0) return { ok: false, msg: '订阅不存在' };
      const s = ensureOwner(s0);
      if (!canManage(req, s)) return { ok: false, msg: '只能下载自己订阅的新集；别人的订阅要找管理员或超级管理员' };
      const pick = s.pending && s.pending.pick;
      if (!pick) return { ok: false, msg: '没有待确认的新集' };
      if (pick.latest <= s.eps) return { ok: false, msg: '已经是最新了' };
      const g = await grabSub(s, pick);
      return { ok: g.ok, msg: g.ok ? `已开始下载到第 ${pick.latest} 集` : g.msg, item: subLib.get(s.id) };
    },

    // 重新数一遍库里已有集数
    'POST /api/subs/resync': async (req, u, body) => {
      const s0 = subLib.get(body.id);
      if (!s0) return { ok: false, msg: '订阅不存在' };
      const s = ensureOwner(s0);
      if (!canManage(req, s)) return { ok: false, msg: '只能重新统计自己订阅的；别人的订阅要找管理员或超级管理员' };
      const ph = await playhouse();
      const cid = await subFolderCid(s, ph);
      const c = await countEps(cid);
      const eps = c.max || c.count || 0;
      subLib.update(s.id, { eps, lastMsg: `重新统计：已有 ${eps} 集` });
      return { ok: true, item: subLib.get(s.id) };
    },
  };
};
