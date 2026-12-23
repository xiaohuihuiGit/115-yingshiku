'use strict';
// 私人影片下载记录权限回归：设为私人后，这条下载记录只给超级管理员本人看；
// 管理员、普通成员、甚至被共享影片的账号都看不到；owner 端会带上「仅你可见」标记。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-private-records-'));
const privateFile = path.join(tmp, 'private-library.json');
fs.writeFileSync(privateFile, JSON.stringify({
  version: 1,
  updatedAt: Date.now(),
  items: [
    {
      id: '3589752655037073210',
      name: '@香港极品博主HongKongDoll 玩偶姐姐Onlyfans原档资源合集',
      dir: '剧集',
      isDir: true,
      pickCode: 'fbf6usl3vplrqpwwtz',
      pcs: ['fbf6usl3vplrqpwwtz', 'fbf6ussyo9vmb1wwtz'],
      shareTo: ['u_shared'],
      addedAt: Date.now(),
    },
    {
      id: 'file-9',
      name: '流浪地球.2023.2160p.mkv',
      dir: '电影',
      isDir: false,
      pickCode: 'pc-lone',
      pcs: ['pc-lone'],
      shareTo: [],
      addedAt: Date.now(),
    },
  ],
}, null, 2));

// 替换真实数据目录，测试不碰 data/db/private-library.json
const pathsPath = require.resolve('../lib/paths');
require.cache[pathsPath] = {
  id: pathsPath, filename: pathsPath, loaded: true,
  exports: {
    DIRS: { db: tmp },
    p: (kind, name) => path.join(kind === 'db' ? tmp : tmp, name || ''),
  },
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

const recDone = {
  id: 'e52511b12e1ba9f39963f63dd7cbd704c657522e',
  hash: 'e52511b12e1ba9f39963f63dd7cbd704c657522e',
  title: 'www.98T.la@香港极品博主HongKongDoll (hongkongdoll)玩偶姐姐Onlyfans原档资源合集',
  finalName: '@香港极品博主HongKongDoll 玩偶姐姐Onlyfans原档资源合集',
  fid: '3589752655037073210',
  dir: '剧集',
  state: 'done',
  quick: true,
};
const recCopy = {
  id: 'copy-hash-1',
  title: 'www.98T.la@香港极品博主HongKongDoll (hongkongdoll)玩偶姐姐Onlyfans原档资源合集',
  state: 'downloading',
};
const recPc = {
  id: 'file-hash-2',
  title: '另一个名字',
  files: [{ name: 'movie.mkv', pc: 'pc-lone' }],
  state: 'done',
};
const recLone = { id: 'lone-hash-3', title: '流浪地球 4K 国语', state: 'done' };
const recOther = { id: 'other-hash-4', title: '三体 2023 4K 电视剧', state: 'done', quick: true };

const owner = { owner: true };
const admin = { user: { id: 'u_admin', role: 'admin' } };
const member = { user: { id: 'u_member', role: 'member' } };
const shared = { user: { id: 'u_shared', role: 'member' } };
const all = [recDone, recCopy, recPc, recLone, recOther];

// owner：全部保留，私人记录带标记
const mine = PRIV.filterRecords(owner, all);
assert.strictEqual(mine.length, all.length, 'owner 应该看到全部下载记录');
for (const rec of [recDone, recCopy, recPc, recLone]) {
  const hit = mine.find((x) => x.id === rec.id);
  assert.strictEqual(hit.private, true, rec.id + ' 应标记为私人记录');
  assert.strictEqual(hit.privateRecord, true);
}
assert.strictEqual(mine.find((x) => x.id === recOther.id).private, undefined, '无关记录不能误标私人');
assert.strictEqual(PRIV.canAccessRecord(owner, recDone), true);

// 管理员、普通成员、共享账号：私人影片的下载记录都看不到
for (const [name, req] of [['管理员', admin], ['普通成员', member], ['共享账号', shared]]) {
  const rows = PRIV.filterRecords(req, all);
  for (const rec of [recDone, recCopy, recPc, recLone]) {
    assert.strictEqual(rows.some((x) => x.id === rec.id), false, name + ' 不应看到私人下载记录 ' + rec.id);
  }
  assert.strictEqual(rows.some((x) => x.id === recOther.id), true, name + ' 仍应看到无关记录');
  assert.strictEqual(PRIV.canAccessRecord(req, recDone), false, name + ' 不能访问私人记录');
  assert.strictEqual(PRIV.canAccessRecord(req, recOther), true, name + ' 可以访问无关记录');
}

// 影片共享给别人时，影片本身可见，但下载记录仍然只给 owner
assert.strictEqual(PRIV.visibleItems(shared, [{ id: '3589752655037073210' }]).length, 1, '共享账号应能看到被共享的影片');
assert.strictEqual(PRIV.canAccessRecord(shared, recDone), false, '共享影片不等于共享下载记录');

// 云下载待整理条目也按同一规则隐藏
const cloud = [
  { name: 'www.98T.la@香港极品博主HongKongDoll (hongkongdoll)玩偶姐姐Onlyfans原档资源合集', to: '剧集' },
  { name: '三体.S01.2023.2160p', to: '剧集' },
];
assert.strictEqual(PRIV.filterNamed(member, cloud).length, 1, '成员看不到云下载里的私人影片');
assert.strictEqual(PRIV.filterNamed(owner, cloud).length, 2, 'owner 看得到全部云下载条目');

// GET /api/library 路由出口同样只给 owner 私人记录
const libraryRoutes = require('../lib/routes/library')({
  store: { all: () => all },
  kickAutoSettle: () => {},
  LIVE: { cache: { items: [], trash: [] }, rev: 1, at: 1 },
  LIVE_TTL: 60000, loadLive: () => null, liveAge: () => 0, refreshLive: async () => null,
  isPending: () => false, ST: { snapshot: () => ({ building: false }) }, PRIVATE: PRIV,
});
(async () => {
  const ownerOut = await libraryRoutes['GET /api/library'](owner);
  const memberOut = await libraryRoutes['GET /api/library'](member);
  assert.strictEqual(ownerOut.items.length, all.length);
  assert.strictEqual(ownerOut.items.find((x) => x.id === recDone.id).private, true);
  assert.strictEqual(memberOut.items.some((x) => x.id === recDone.id), false, '接口不能把私人下载记录返回给成员');
  assert.strictEqual(memberOut.items.some((x) => x.id === recLone.id), false, '接口不能把私人单文件记录返回给成员');
  assert.strictEqual(memberOut.items.some((x) => x.id === recOther.id), true);

  // 入库并播的提醒/轮询/删记录接口同样不能暴露私人影片
  const grabRoutes = require('../lib/routes/grab')({
    store: { all: () => all }, PRIVATE: PRIV,
  });
  const memberWatch = await grabRoutes['GET /api/play-now/watch'](member);
  assert.strictEqual(memberWatch.items.some((x) => x.id === recDone.id), false, 'watch 不能把私人影片推给成员');
  const ownerWatch = await grabRoutes['GET /api/play-now/watch'](owner);
  assert.strictEqual(ownerWatch.items.find((x) => x.id === recDone.id).private, true, 'owner 的 watch 应带仅你可见标记');
  const hiddenPoll = await grabRoutes['GET /api/play-now/poll'](member, { searchParams: new URLSearchParams('id=' + recDone.id) });
  assert.strictEqual(hiddenPoll.stage, 'gone', '成员轮询私人影片记录应返回已消失');
  const hiddenSettle = await grabRoutes['POST /api/settle'](member, null, { id: recDone.id });
  assert.strictEqual(hiddenSettle.ok, false, '成员不能对私人影片记录重试归档');
  const hiddenRemove = await grabRoutes['POST /api/queue/remove'](member, null, { id: recDone.id });
  assert.strictEqual(hiddenRemove.ok, false, '成员不能删私人影片记录');
  assert.strictEqual(/不存在/.test(hiddenRemove.msg || ''), true);

  // 私人入库：提交时就带 private 标记的记录，归档前也只给 owner 看
  const flagged = { id: 'h-private-ingest', title: '私人入库的新片', state: 'pending', private: true };
  assert.strictEqual(PRIV.filterRecords(owner, [flagged])[0].private, true, 'owner 应看到自己的私人入库记录');
  assert.strictEqual(PRIV.filterRecords(owner, [flagged])[0].privateRecordName, '私人入库的新片');
  assert.deepStrictEqual(PRIV.filterRecords(admin, [flagged]), [], '管理员看不到私人入库记录');
  assert.deepStrictEqual(PRIV.filterRecords(member, [flagged]), [], '普通成员看不到私人入库记录');
  assert.strictEqual(PRIV.canAccessRecord(shared, flagged), false, '共享账号也不能访问私人入库记录');

  // /api/grab：只有超级管理员能传 private:true；其他人即使绕过按钮直接发请求也拒绝
  const upserted = [];
  let offlineCalls = 0;
  const grabRoute2 = require('../lib/routes/grab')({
    store: { all: () => [], upsert: (r) => { upserted.push(r); return r; } },
    PRIVATE: PRIV,
    dupOf: () => null,
    N: { offlineAdd: async () => { offlineCalls++; return { ok: true, hash: 'h-new-ingest', name: '私人入库的新片' }; } },
    S: { parseSize: () => 0 },
    previewOf: (r) => ({ name: r.title, mode: 'single', dir: '电影' }),
    audit: () => {},
    actorOf: () => 'tester',
    ipOf: () => '127.0.0.1',
  });
  for (const [name, req] of [['管理员', admin], ['普通成员', member], ['共享账号', shared]]) {
    const out = await grabRoute2['POST /api/grab'](req, null, {
      magnet: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', title: '私人入库的新片', private: true,
    });
    assert.strictEqual(out.ok, false, name + '不能使用私人入库');
    assert.strictEqual(/超级管理员/.test(out.msg || ''), true);
  }
  assert.strictEqual(offlineCalls, 0, '被拒绝的私人入库请求不应调用 115 离线下载');
  assert.strictEqual(upserted.length, 0, '被拒绝的私人入库请求不应写下载记录');
  const ownerGrab = await grabRoute2['POST /api/grab'](owner, null, {
    magnet: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', title: '私人入库的新片', private: true,
  });
  assert.strictEqual(ownerGrab.ok, true, '超级管理员应能使用私人入库');
  assert.strictEqual(ownerGrab.private, true);
  assert.strictEqual(upserted[0].private, true, '私人入库的下载记录应带 private 标记');
  const normalGrab = await grabRoute2['POST /api/grab'](owner, null, {
    magnet: 'magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc', title: '普通入库的片',
  });
  assert.strictEqual(normalGrab.ok, true);
  assert.strictEqual(upserted[1].private, undefined, '普通入库不应带私人标记');

  // 归档成功后自动写进私人片库（不等影视库缓存刷新），且重复调用不会写两条
  const settled = await PRIV.addSettled({ title: '私人入库的新片', private: true }, {
    fid: 'settled-100', finalName: '私人入库的新片', dir: '电影', mode: 'file',
  }, 'pc-settled');
  assert.strictEqual(settled.ok, true, '私人入库归档后应自动进私人片库');
  assert.strictEqual(settled.item.id, 'settled-100');
  assert.strictEqual(settled.item.pickCode, 'pc-settled');
  assert.strictEqual(PRIV.canAccessRecord(member, { id: 'whatever', title: '私人入库的新片', state: 'done' }), false, '自动进私人片库后名字匹配的记录也要隐藏');
  const settledAgain = await PRIV.addSettled({ title: '私人入库的新片' }, { fid: 'settled-100', finalName: '私人入库的新片', dir: '电影', mode: 'file' }, 'pc-settled');
  assert.strictEqual(settledAgain.ok, true);
  assert.strictEqual(PRIV.list(owner).items.filter((x) => x.id === 'settled-100').length, 1, '重复归档不应重复写私人片库');

  console.log('private-records PASS（权限/标记/接口/私人入库均通过）');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});