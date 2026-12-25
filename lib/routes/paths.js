'use strict';
/*
 * 网盘目录（设置页 → 常用 → 网盘目录）
 *
 * 自己的 115 里习惯把库放在「影视库」、离线下载放「云下载」，
 * 但别人下载开源版之后，目录名不一定一样，所以这里让用户自己选：
 *   - 影视库根目录：库里四个分类（电影/剧集/动画/4K原盘电影）挂在这下面
 *   - 云下载目录：115 离线下载的落点，归档、换源清理、转存都读它
 *
 * 规则：没选过就按默认名字找（影视库 / 云下载），选了就优先用选的，
 * 选的目录读不到时回退按名字找，不会因为一次改名就整个库打不开。
 */
module.exports = function pathsRoutes(ctx) {
  const { N, getSettings, saveSettings, playhouse, cloudCid, applyRoutes, markLiveDirty, audit, actorOf, ipOf, isAdminReq } = ctx;

  const LIB_DIRS = ['电影', '剧集', '动画', '4K原盘电影'];
  const TRASH_DIR = '_回收站';

  function dirsOf(rows) {
    return (rows || [])
      .filter((x) => !x.fid)
      .map((x) => ({ cid: String(x.cid), name: String(x.n || '') }))
      .filter((x) => x.name)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  async function readOne(cid) {
    const rows = await N.listAll(String(cid), { retry: 0, gap: 0 });
    if (!Array.isArray(rows)) throw new Error('这个目录读不到');
    return rows;
  }

  return {
    // 当前用的是哪两个目录（设置页打开时读一次；仅管理员可看）
    'GET /api/paths': async (req) => {
      if (!isAdminReq || !isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const st = getSettings();
      let lib = { cid: st.libCid || '', name: st.libName || '', found: false, dirs: [] };
      let err = '';
      try {
        const ph = await playhouse();
        lib = { cid: ph.libCid, name: ph.libName || st.libName || '影视库', found: true, dirs: Object.keys(ph.dirs || {}) };
      } catch (e) { err = e.message; }

      let cloud = { cid: st.cloudCid || '', name: st.cloudName || '', found: false };
      try {
        const cid = await cloudCid();
        if (cid) {
          cloud.cid = String(cid);
          cloud.found = true;
          if (!cloud.name) {
            const root = await N.listAll(0);
            const hit = root.find((x) => !x.fid && String(x.cid) === String(cid));
            cloud.name = hit ? String(hit.n || '') : '云下载';
          }
        }
      } catch (e) { /* 115 读不到就把错误留给上面 lib 的提示 */ }

      return {
        ok: true,
        lib,
        cloud,
        dirs: LIB_DIRS,
        defaults: { lib: '影视库', cloud: '云下载' },
        err,
      };
    },

    // 浏览 115 目录（只列文件夹，够用来选库根/云下载；仅管理员可浏览）
    'GET /api/paths/browse': async (req, u) => {
      const cid = String(u.searchParams.get('cid') || '0');
      if (!isAdminReq || !isAdminReq(req)) return { ok: false, cid, items: [], msg: '需要管理员权限' };
      try {
        const rows = await N.listAll(cid, { retry: 0, gap: 0 });
        return { ok: true, cid, items: dirsOf(rows) };
      } catch (e) {
        return { ok: false, cid, items: [], msg: '读不到这个目录：' + e.message };
      }
    },

    // 选好了保存（空字符串 = 恢复默认，按名字找）
    'POST /api/paths': async (req, u, body) => {
      const patch = {};
      const libCid = String((body && body.libCid) || '').trim();
      const cloudCidIn = String((body && body.cloudCid) || '').trim();
      const libName = String((body && body.libName) || '').trim();
      const cloudName = String((body && body.cloudName) || '').trim();

      if (libCid) {
        try { await readOne(libCid); } catch (e) { return { ok: false, msg: '这个影视库目录读不到，可能刚被移动或删除，重新选一个' }; }
      }
      if (cloudCidIn) {
        try { await readOne(cloudCidIn); } catch (e) { return { ok: false, msg: '这个云下载目录读不到，可能刚被移动或删除，重新选一个' }; }
      }

      patch.libCid = libCid || '';
      patch.libName = libCid ? libName : '';
      patch.cloudCid = cloudCidIn || '';
      patch.cloudName = cloudCidIn ? cloudName : '';
      saveSettings(patch);
      applyRoutes();
      try { markLiveDirty(600); } catch (e) { /* 忽略 */ }
      try { audit(ipOf(req), 'paths', [libName || libCid || '默认', cloudName || cloudCidIn || '默认'].join(' / '), actorOf(req)); } catch (e) { /* 忽略 */ }

      let ph = null;
      let err = '';
      try { ph = await playhouse(); } catch (e) { err = e.message; }
      return {
        ok: true,
        lib: ph ? { cid: ph.libCid, name: ph.libName || libName, dirs: Object.keys(ph.dirs || {}) } : null,
        err,
        msg: err ? '目录已保存，但这个目录暂时读不到：' + err : '目录已保存，已按新目录重新读库',
      };
    },

    // 一键建库：没有「影视库」就建一个，并把四个分类和 _回收站补齐（已有就跳过）
    'POST /api/paths/init': async (req, u, body) => {
      const wantName = String((body && body.name) || '影视库').trim() || '影视库';
      try {
        const root = await N.listAll(0);
        let lib = root.find((x) => !x.fid && x.n === wantName);
        const created = [];
        if (!lib) {
          const cid = await N.mkdir(0, wantName);
          if (!cid) return { ok: false, msg: '建目录失败：115 没返回目录 ID，稍后再试一次' };
          lib = { cid, n: wantName };
          created.push(wantName);
        }
        const libCid = String(lib.cid);
        const subs = await N.listAll(libCid);
        const have = new Set(subs.filter((x) => !x.fid).map((x) => String(x.n)));
        for (const name of LIB_DIRS.concat([TRASH_DIR])) {
          if (have.has(name)) continue;
          const cid = await N.mkdir(libCid, name);
          if (cid) created.push(name);
        }
        saveSettings({ libCid, libName: String(lib.n || wantName) });
        applyRoutes();
        try { markLiveDirty(300); } catch (e) { /* 忽略 */ }
        try { audit(ipOf(req), 'paths:init', String(lib.n || wantName) + '（新建 ' + created.length + ' 个目录）', actorOf(req)); } catch (e) { /* 忽略 */ }
        return {
          ok: true,
          libCid,
          libName: String(lib.n || wantName),
          created,
          msg: created.length
            ? '已经建好「' + (lib.n || wantName) + '」：新建了 ' + created.join('、') + '。云下载目录请照你 115 客户端里的实际名字选一下。'
            : '「' + (lib.n || wantName) + '」已经齐全，不用新建；云下载目录请照你 115 客户端里的实际名字选一下。',
        };
      } catch (e) {
        return { ok: false, msg: '建库失败：' + e.message };
      }
    },
  };
};
