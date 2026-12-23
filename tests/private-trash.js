'use strict';
// 私人影片回收站权限回归：
// 1) 私人影片移入回收站后只有超级管理员本人能看到；管理员、普通成员、被共享账号都看不到
// 2) 回收站里缺 id/pc 时按「归一化片名 + 原分类」兜底识别，不能漏
// 3) 管理员不能通过删除/找回/彻底删接口动私人影片，普通公共影片不受影响
// 4) 「看谁到期了」/回收站清理接口同样按账号过滤，缓存不能把私人片名带给别人
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-private-trash-'));
const privateFile = path.join(tmp, 'private-library.json');
fs.writeFileSync(privateFile, JSON.stringify({
  version: 1,
  updatedAt: Date.now(),
  items: [
    { id: 'priv-movie-1', name: '私密收藏.mkv', dir: '电影', isDir: false, pickCode: 'pc-priv-1', pcs: ['pc-priv-1'], shareTo: ['u_shared'], addedAt: 3 },
    { id: 'priv-movie-delete', name: '要删的私密片.mkv', dir: '电影', isDir: false, pickCode: 'pc-priv-2', pcs: ['pc-priv-2'], shareTo: [], addedAt: 2 },
    { id: 'priv-movie-forget', name: '彻底删的私密片.mkv', dir: '电影', isDir: false, pickCode: 'pc-priv-3', pcs: ['pc-priv-3'], shareTo: [], addedAt: 1 },
    { id: 'priv-old-api', name: '老接口私密片.mkv', dir: '电影', isDir: false, pickCode: 'pc-priv-4', pcs: ['pc-priv-4'], shareTo: [], addedAt: 0 },
  ],
}, null, 2));

const pathsPath = require.resolve('../lib/paths');
require.cache[pathsPath] = {
  id: pathsPath, filename: pathsPath, loaded: true,
  exports: { DIRS: { db: tmp }, p: (kind, name) => path.join(tmp, name || '') },
};
const PRIV = require('../lib/private-library');
PRIV.configure({
  isOwnerReq: (req) => !!(req && req.owner),
  currentUser: (req) => (req && req.user) || null,
  ownerOf: () => ({ uid: 'u_owner', name: '超级管理员' }),
  LIVE: { cache: { items: [], trash: [] }, rev: 1, at: 1 },
  markLiveDirty: () => {},
  N: { listAll: async () => [] },
});

const owner = { owner: true };
const admin = { user: { id: 'u_admin', role: 'admin' } };
const member = { user: { id: 'u_member', role: 'member' } };
const shared = { user: { id: 'u_shared', role: 'member' } };

const cache = {
  at: 123,
  items: [
    { id: 'priv-movie-1', name: '私密收藏.mkv', dir: '电影', isDir: false, size: 100, pickCode: 'pc-priv-1' },
    { id: 'pub-item', name: '公共电影.mkv', dir: '电影', isDir: false, size: 300 },
  ],
  trash: [
    { id: 'priv-movie-1', name: '私密收藏.mkv', dir: '电影', size: 100 },
    { id: 'changed-id-999', name: '私密收藏.mkv', dir: '电影', size: 200 }, // 移动后 id 变了，靠片名+分类兜底
    { id: 'changed-pc', name: '随便名字', dir: '电影', pc: 'pc-priv-1' },     // 只带 pc 也能兜底
    { id: 'pub-trash', name: '公共电影.mkv', dir: '电影', size: 300 },
  ],
};

// 1) filterCache：owner 能看到全部回收站条目并带私人标记；其他人只能看到公共条目
const ownerView = PRIV.filterCache(owner, cache);
assert.strictEqual(ownerView.trash.length, 4, 'owner 回收站应看到自己全部条目');
for (const id of ['priv-movie-1', 'changed-id-999', 'changed-pc']) {
  const hit = ownerView.trash.find((x) => x.id === id);
  assert(hit && hit.private === true && hit.privateOwner === true, 'owner 的回收站私人条目应带仅你可见标记：' + id);
}
for (const [name, req] of [['管理员', admin], ['普通成员', member], ['共享账号', shared]]) {
  const v = PRIV.filterCache(req, cache);
  assert.strictEqual(v.trash.length, 1, name + '回收站只能看到公共条目');
  assert.strictEqual(v.trash[0].id, 'pub-trash', name + '回收站不能看到私人影片');
  assert.strictEqual(PRIV.canSeeTrashItem(req, { id: 'priv-movie-1', name: '私密收藏.mkv' }), false, name + '不能看私人回收站条目');
  assert.strictEqual(PRIV.canSeeTrashItem(req, { id: 'changed-id-999', name: '私密收藏.mkv' }), false, name + '改名后也不能看');
  assert.strictEqual(PRIV.canSeeTrashItem(req, { id: 'pub-trash', name: '公共电影.mkv' }), true, name + '公共条目仍可看');
}
assert.strictEqual(PRIV.canSeeTrashItem(owner, { id: 'priv-movie-1', name: '私密收藏.mkv' }), true, 'owner 能看自己的私人回收站条目');
// 共享账号在影视库列表里仍能看到被共享的私人影片（影片共享逻辑不变）
assert.strictEqual(PRIV.filterCache(shared, cache).items.some((x) => x.id === 'priv-movie-1'), true, '共享影片本身仍可见');
assert.strictEqual(PRIV.filterCache(admin, cache).items.some((x) => x.id === 'priv-movie-1'), false, '管理员列表看不到私人影片');

// 2) /api/library/rev 的回收站数量也得跟着过滤
const libraryRoutes = require('../lib/routes/library')({
  store: { all: () => [] },
  kickAutoSettle: () => {},
  LIVE: { cache, rev: 5, at: 123 },
  LIVE_TTL: 60000, loadLive: () => cache, liveAge: () => 0, refreshLive: async () => cache,
  isPending: () => false, ST: { snapshot: () => ({ building: false }) }, PRIVATE: PRIV,
});

// 3) 回收站操作接口：管理员不能删/找回/彻底删私人影片，owner 可以；公共条目管理员照常能删
const moved = [];
const trashed = [];
const upserted = [];
const audits = [];
let storeRows = [{ id: 'priv-old-api', fid: 'priv-old-api', title: '老接口私密片.mkv', finalName: '老接口私密片.mkv', dir: '电影' }];
const trashRoutes = require('../lib/routes/trash')({
  playhouse: async () => ({ libCid: 'lib-cid', dirs: { 电影: 'movie-cid' } }),
  N: {
    mkdirPath: async () => 'trash-cid',
    moveMany: async (ids) => { moved.push(...ids); return true; },
    trash: async (id) => { trashed.push(id); return true; },
  },
  SEC: { getPass: () => '' },
  sameTitle: () => true,
  store: { all: () => storeRows.slice(), upsert: (r) => { upserted.push(r); return r; } },
  liveMoveToTrash: () => {}, liveRestore: () => {}, liveRemove: () => {}, trashUnstamp: () => {},
  markLiveDirty: () => {}, META: { forget: () => {} }, SCRAPE: { forget: () => {} },
  audit: (ip, act, detail) => { audits.push({ act, detail: String(detail || '') }); }, actorOf: () => 'tester', ipOf: () => '127.0.0.1', PRIVATE: PRIV,
});

(async () => {
  const ownerRev = await libraryRoutes['GET /api/library/rev'](owner);
  const adminRev = await libraryRoutes['GET /api/library/rev'](admin);
  const sharedRev = await libraryRoutes['GET /api/library/rev'](shared);
  assert.strictEqual(ownerRev.trash, 4, 'owner 回收站计数应包含私人影片');
  assert.strictEqual(adminRev.trash, 1, '管理员回收站计数不能算入私人影片');
  assert.strictEqual(sharedRev.trash, 1, '共享账号回收站计数不能算入私人影片');

  const adminDel = await trashRoutes['POST /api/file/delete'](admin, null, { id: 'priv-movie-delete', dir: '电影', name: '要删的私密片.mkv' });
  assert.strictEqual(adminDel.ok, false, '管理员不能把私人影片移入回收站');
  assert.strictEqual(moved.length, 0, '被拒绝的删除不应移动 115 文件');
  const ownerDel = await trashRoutes['POST /api/file/delete'](owner, null, { id: 'priv-movie-delete', dir: '电影', name: '要删的私密片.mkv' });
  assert.strictEqual(ownerDel.ok, true, 'owner 可以把自己的私人影片移入回收站');
  assert.deepStrictEqual(moved, ['priv-movie-delete']);
  const pubDel = await trashRoutes['POST /api/file/delete'](admin, null, { id: 'pub-item', dir: '电影', name: '公共电影.mkv' });
  assert.strictEqual(pubDel.ok, true, '管理员仍可删除公共影片');

  const adminRestore = await trashRoutes['POST /api/file/restore'](admin, null, { id: 'priv-movie-1', dir: '电影', name: '私密收藏.mkv' });
  assert.strictEqual(adminRestore.ok, false, '管理员不能找回私人影片');
  const ownerRestore = await trashRoutes['POST /api/file/restore'](owner, null, { id: 'priv-movie-1', dir: '电影', name: '私密收藏.mkv' });
  assert.strictEqual(ownerRestore.ok, true, 'owner 可以找回自己的私人影片');

  const adminPurge = await trashRoutes['POST /api/file/purge'](admin, null, { id: 'priv-movie-forget', name: '彻底删的私密片.mkv' });
  assert.strictEqual(adminPurge.ok, false, '管理员不能彻底删除私人影片');
  assert.strictEqual(trashed.length, 0, '被拒绝的彻底删不应调用 115');
  const ownerPurge = await trashRoutes['POST /api/file/purge'](owner, null, { id: 'priv-movie-forget', name: '彻底删的私密片.mkv' });
  assert.strictEqual(ownerPurge.ok, true, 'owner 可以彻底删除自己的私人影片');
  assert.deepStrictEqual(trashed, ['priv-movie-forget']);
  assert.strictEqual(PRIV.itemById('priv-movie-forget'), null, '彻底删除后应清掉私人保护清单，避免旧清单误伤以后同名新片');

  const oldAdminDel = await trashRoutes['POST /api/delete'](admin, null, { id: 'priv-old-api' });
  assert.strictEqual(oldAdminDel.ok, false, '旧接口也不能让管理员动私人影片');
  const oldOwnerDel = await trashRoutes['POST /api/delete'](owner, null, { id: 'priv-old-api' });
  assert.strictEqual(oldOwnerDel.ok, true, '旧接口 owner 可以正常操作自己的私人影片');
  assert.strictEqual(audits.some((x) => x.detail.includes('要删的私密片.mkv')), false, '审计日志不能把私人影片片名写给普通管理员看');
  assert.strictEqual(audits.some((x) => x.detail.includes('公共电影.mkv')), true, '公共影片审计日志仍正常记录');

  // 4) 「看谁到期了」/回收站清理接口：缓存先被 owner 填满，管理员再调也不能看到私人片名
  let lastFilter = null;
  const rawPlan = {
    keep: 1440, keepMin: 1440,
    items: [
      { id: 'priv-movie-1', name: '私密收藏.mkv', dir: '电影', expire: true, leftSec: 0 },
      { id: 'pub-trash', name: '公共电影.mkv', dir: '电影', expire: false, leftSec: 600 },
    ],
    expireCount: 1,
  };
  const maintRoutes = require('../lib/routes/maint')({
    getSettings: () => ({ trashKeepMin: 1440 }),
    saveSettings: () => {},
    ST: { snapshot: () => ({ building: false }), data: { items: [] } },
    favs: { all: () => [] },
    LIVE: { cache },
    nmKey: (s) => String(s || ''),
    playhouse: async () => ({ libCid: 'lib-cid', dirs: {} }),
    runHeavy: async (fn) => fn(),
    cleanPlan: async () => ({ plan: [] }),
    cleanRun: async () => [],
    trashPlan: async (ph, minutes, filterFn) => {
      lastFilter = filterFn || null;
      let items = rawPlan.items.slice();
      if (typeof filterFn === 'function') items = items.filter(filterFn);
      return { ...rawPlan, items, expireCount: items.filter((x) => x.expire).length };
    },
    trashRun: async (ph, minutes, filterFn) => {
      lastFilter = filterFn || null;
      let items = rawPlan.items.slice();
      if (typeof filterFn === 'function') items = items.filter(filterFn);
      return { keep: 1440, removed: items.filter((x) => x.expire).length, physical: 0, items };
    },
    pushLog: () => {}, autoLibSet: () => ({ ids: new Set(), names: new Set() }),
    MAINT: { enter: () => ({ release: () => {} }) },
    isAdminReq: () => true, isOwnerReq: () => true, readLogs: () => ({ lines: [] }),
    PRIVATE: PRIV, audit: () => {}, actorOf: () => '', ipOf: () => '',
  });
  const ownerPlan = await maintRoutes['GET /api/trash/plan'](owner, new URLSearchParams('fresh=1'));
  assert.strictEqual(ownerPlan.items.length, 2, 'owner 的到期预览应看到全部条目');
  const adminPlanCached = await maintRoutes['GET /api/trash/plan'](admin, new URLSearchParams(''));
  assert.strictEqual(adminPlanCached.items.length, 1, '缓存命中时管理员也不能看到私人片名');
  assert.strictEqual(adminPlanCached.items[0].id, 'pub-trash');
  assert.strictEqual(adminPlanCached.expireCount, 0, '管理员到期数不能算入私人影片');
  const adminDry = await maintRoutes['POST /api/trash/run'](admin, null, { dry: true });
  assert.strictEqual(adminDry.items.length, 1, '管理员预览清理只能看到公共条目');
  const adminRun = await maintRoutes['POST /api/trash/run'](admin, null, { dry: false });
  assert.strictEqual(adminRun.removed, 0, '管理员触发的清理不能动私人影片');
  const ownerRun = await maintRoutes['POST /api/trash/run'](owner, null, { dry: false });
  assert.strictEqual(ownerRun.removed, 1, 'owner 触发清理仍可正常清理到期的私人影片');

  console.log('private-trash PASS（回收站隐藏/计数/操作拦截/到期清理均通过）');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});