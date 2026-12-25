'use strict';
/*
 * 回收站 —— 删除、找回、彻底删除（属于「数据库系统」的文件动作）
 *
 * 两个名字都留：/api/file/* 是回收站页在用，/api/delete|restore|purge 是老接口，
 * 页面和第三方脚本还在调，键名一个都不能改。
 *
 * 依赖全部从 ctx 注入：这里 require 不到 server.js 的 store 与 115 客户端，
 * 自己 require 会造出第二份台账实例。
 */
module.exports = function trashRoutes(ctx) {
  const {
    playhouse, N, SEC, store, sameTitle,
    liveMoveToTrash, liveRestore, liveRemove, trashUnstamp, markLiveDirty, META, SCRAPE,
    audit, actorOf, ipOf, PRIVATE,
  } = ctx;

  // 私人影片进了回收站也只有 owner 本人能看/找回/彻底删；普通管理员就算知道 id 也不让动
  function denyPrivate(req, probe) {
    try {
      if (PRIVATE && typeof PRIVATE.canSeeTrashItem === 'function' && !PRIVATE.canSeeTrashItem(req, probe || {})) {
        return { ok: false, msg: '这是超级管理员的私人影片，只有本人能查看和操作' };
      }
    } catch (e) { /* 权限模块异常时不影响公共条目，但不能把私人条目放过去 */ }
    return null;
  }
  function forgetPrivate(id, probe) {
    try {
      if (PRIVATE && typeof PRIVATE.privateTrashItemOf === 'function' && PRIVATE.privateTrashItemOf(probe || { id })) {
        if (typeof PRIVATE.forget === 'function') PRIVATE.forget(id);
      }
    } catch (e) { /* 忽略 */ }
  }
  // 普通管理员能看账号审计日志；私人影片的片名不能写进公共审计记录里
  function auditLabel(probe, name, id) {
    try {
      if (PRIVATE && typeof PRIVATE.privateTrashItemOf === 'function' && PRIVATE.privateTrashItemOf(probe || {})) {
        return '私人影片（仅超级管理员可见）';
      }
    } catch (e) { /* 忽略 */ }
    return String(name || id || '');
  }

  // 片删掉后，115 离线任务列表里那条「下载成功」记录还在，同一种子重下会被判「任务已存在」。
  // 彻底删成功后顺手清掉旧任务记录（只删记录，不动网盘文件）；清不掉也不影响删片。
  function clearOfflineHistory(id) {
    setImmediate(async () => {
      try {
        if (!N || typeof N.offlineClear !== 'function' || !store) return;
        const sid = String(id || '');
        if (!sid) return;
        const list = store.all() || [];
        const rec = list.find((x) => String(x.fid || '') === sid || String(x.id || '') === sid || String(x.hash || '') === sid);
        const hash = rec && String(rec.hash || '');
        if (!hash) return;
        const ok = await N.offlineClear([hash]);
        if (ok) console.log('[回收站] 已清掉旧离线任务记录', hash);
      } catch (e) { /* 清理失败不影响删片；重下时 offlineAdd 还会再兜底清一次 */ }
    });
  }

  return {
  'POST /api/file/delete': async (req, u, body) => {
    const { id, dir, name } = body;
    if (!id) return { ok: false, msg: '缺少文件 id' };
    const deny = denyPrivate(req, { id, name });
    if (deny) return deny;
    const ph = await playhouse();
    const tc = await N.mkdirPath(ph.libCid, ['_回收站', dir || '未分类']);
    const ok = await N.moveMany([id], tc);
    if (ok) { liveMoveToTrash(id, dir); markLiveDirty(4000); META.forget(name); SCRAPE.forget(name); }
    if (ok) { try { audit(ipOf(req), 'trash', auditLabel({ id, name }, name, id), actorOf(req)); } catch (e) { /* 忽略 */ } }
    return { ok, msg: ok ? `「${name || ''}」已移入回收站` : '移动失败' };
  },

  'POST /api/file/restore': async (req, u, body) => {
    const { id, dir, name } = body;
    if (!id) return { ok: false, msg: '缺少文件 id' };
    const deny = denyPrivate(req, { id, name });
    if (deny) return deny;
    const ph = await playhouse();
    const target = ph.dirs[dir] || ph.dirs['电影'];
    const ok = await N.moveMany([id], target);
    if (ok) { liveRestore(id, dir); trashUnstamp(id); markLiveDirty(4000); }
    if (ok) { try { audit(ipOf(req), 'restore', auditLabel({ id, name }, name, id) + ' → ' + String(dir || ''), actorOf(req)); } catch (e) { /* 忽略 */ } }
    return { ok, msg: ok ? `「${name || ''}」已找回 → ${dir}` : '移回失败' };
  },

  // 回收站里的「彻底删」：设了安全密钥就真删（释放空间），没设只能先移进 115 回收站
  'POST /api/file/purge': async (req, u, body) => {
    const { id, name } = body;
    if (!id) return { ok: false, msg: '缺少文件 id' };
    const deny = denyPrivate(req, { id, name });
    if (deny) return deny;
    const pass = SEC.getPass();
    const forget = () => {
      liveRemove(id); trashUnstamp(id); markLiveDirty(4000); META.forget(name); SCRAPE.forget(name);
      forgetPrivate(id, { id, name });
    };

    // 没密钥：沿用老行为，只移进 115 回收站（30 天后 115 自己清），把话说清楚
    if (!pass) {
      const ok = await N.trash(id);
      if (!ok) return { ok: false, msg: '删除失败（115 可能限流，几秒后再点一次）' };
      forget();
      clearOfflineHistory(id);
      try { audit(ipOf(req), 'purge', auditLabel({ id, name }, name, id) + ' · 移入115回收站', actorOf(req)); } catch (e) { /* 忽略 */ }
      return { ok: true, physical: false, msg: `「${name || ''}」已移入 115 回收站；设了密钥才会立即释放空间` };
    }

    // 有密钥：移进回收站 → 只认「刚刚新增、名字对得上」的那一条 → 彻底删除
    const ring0 = await N.rbList().catch(() => null);
    const prot = new Set((ring0 || []).map((x) => String(x.rid)));
    const t0 = Math.floor(Date.now() / 1000) - 5;
    const moved = await N.trash(id);
    if (!moved) return { ok: false, msg: '删除失败（115 可能限流，几秒后再点一次）' };
    forget();
    clearOfflineHistory(id);
    await N.sleep(900);
    const ring = await N.rbList().catch(() => null);
    if (!ring) return { ok: true, physical: false, msg: '已移入 115 回收站，但列表读不到，没敢乱清' };
    const fresh = ring.filter((x) => !prot.has(String(x.rid)) && x.dtime >= t0);
    const hit = fresh.find((x) => sameTitle(x.name, name)) || (fresh.length === 1 ? fresh[0] : null);
    if (!hit) return { ok: true, physical: false, msg: '已移入 115 回收站，但没认出是哪条，请到 115 回收站里清' };
    const r = await N.rbClean([hit.rid], pass);
    if (r && r.ok) {
      try { audit(ipOf(req), 'purge', auditLabel({ id, name }, name, id) + ' · 彻底删除', actorOf(req)); } catch (e) { /* 忽略 */ }
      return { ok: true, physical: true, freed: Number(hit.size) || 0, msg: `「${name || ''}」已彻底删除，空间已释放` };
    }
    return { ok: true, physical: false, msg: '已移入 115 回收站，物理删除没成功：' + ((r && r.msg) || '密钥可能不对') };
  },

  // 删除 = 移进「影视库/_回收站/<原分类>」，不动 115 真回收站，随时可移回
  'POST /api/delete': async (req, u, body) => {
    const item = store.all().find((x) => x.id === body.id);
    if (!item) return { ok: false, msg: '记录不存在' };
    const deny = denyPrivate(req, { id: item.id || item.fid, pc: item.pickCode, name: item.finalName || item.title || item.name });
    if (deny) return deny;
    const ph = await playhouse();
    const srcDir = item.dir || '未分类';
    try {
      const tc = await N.mkdirPath(ph.libCid, ['_回收站', srcDir]);
      const ok = await N.moveMany([item.cid || item.fid], tc);
      if (!ok) return { ok: false, msg: '移动失败' };
      store.upsert({ id: item.id, state: 'deleted', deletedAt: Date.now(), origDir: srcDir, trashCid: tc });
      const liveId = String(item.fid || item.cid || item.id || '');
      if (liveId) liveMoveToTrash(liveId, srcDir);
      markLiveDirty(4000);
      try { audit(ipOf(req), 'trash', auditLabel({ id: item.id || item.fid, pc: item.pickCode, name: item.finalName || item.title || item.name }, item.name || item.title, item.id), actorOf(req)); } catch (e) { /* 忽略 */ }
      return { ok: true, msg: '已移入回收站，可随时找回' };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  },

  // 找回：从回收站移回原分类
  'POST /api/restore': async (req, u, body) => {
    const item = store.all().find((x) => x.id === body.id);
    if (!item) return { ok: false, msg: '记录不存在' };
    const deny = denyPrivate(req, { id: item.id || item.fid, pc: item.pickCode, name: item.finalName || item.title || item.name });
    if (deny) return deny;
    const ph = await playhouse();
    const dir = item.origDir || item.dir || '电影';
    const target = ph.dirs[dir] || ph.libCid;
    try {
      const ok = await N.moveMany([item.cid || item.fid], target);
      if (!ok) return { ok: false, msg: '移回失败' };
      store.upsert({ id: item.id, state: 'done', dir, restoredAt: Date.now() });
      const liveId = String(item.fid || item.cid || item.id || '');
      if (liveId) { liveRestore(liveId, dir); trashUnstamp(liveId); }
      markLiveDirty(4000);
      try { audit(ipOf(req), 'restore', auditLabel({ id: item.id || item.fid, pc: item.pickCode, name: item.finalName || item.title || item.name }, item.finalName || item.title || item.name, item.id) + ' → ' + dir, actorOf(req)); } catch (e) { /* 忽略 */ }
      return { ok: true, msg: `已找回 → ${dir}` };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  },

  // 彻底删除：移到 115 真回收站（30 天后自动清空，释放空间）
  'POST /api/purge': async (req, u, body) => {
    const item = store.all().find((x) => x.id === body.id);
    if (!item) return { ok: false, msg: '记录不存在' };
    const probe = { id: item.id || item.fid, pc: item.pickCode, name: item.finalName || item.title || item.name };
    const deny = denyPrivate(req, probe);
    if (deny) return deny;
    const ok = await N.trash(item.cid || item.fid);
    if (ok) {
      store.upsert({ id: item.id, state: 'purged', purgedAt: Date.now() });
      const liveId = String(item.fid || item.cid || item.id || '');
      if (liveId) { liveRemove(liveId); trashUnstamp(liveId); }
      markLiveDirty(4000);
      clearOfflineHistory(liveId || item.id);
      forgetPrivate(item.id, probe);
    }
    if (ok) { try { audit(ipOf(req), 'purge', auditLabel(probe, item.finalName || item.title || item.name, item.id) + ' · 移入115回收站', actorOf(req)); } catch (e) { /* 忽略 */ } }
    return { ok, msg: ok ? '已彻底删除（115 回收站 30 天后清空）' : '删除失败' };
  },
  };
};
