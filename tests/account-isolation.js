'use strict';
// 账号系统数据隔离回归：收藏按账号分桶 + 旧全局收藏迁移归 owner + 星标叠加不改共享缓存 + 通知空 uid 不放行。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-account-'));
const db = path.join(tmp, 'db');
const cfg = path.join(tmp, 'config');
fs.mkdirSync(db, { recursive: true });
fs.mkdirSync(cfg, { recursive: true });

fs.writeFileSync(path.join(cfg, 'owner.json'), JSON.stringify({
  uid: 'u_owner', name: '超级管理员', phone: '13800000000', avatar: '',
}));
fs.writeFileSync(path.join(db, 'favorites.json'), JSON.stringify({
  items: [
    { id: 'a', name: 'A', dir: '电影', at: 100 },
    { id: 'b', name: 'B', dir: '电影', at: 200 },
  ],
}));

// 临时目录隔离，绝不碰真实 data/db/favorites.json
const pathsPath = require.resolve('../lib/paths');
require.cache[pathsPath] = {
  id: pathsPath, filename: pathsPath, loaded: true,
  exports: {
    DIRS: { db, config: cfg },
    p: (kind, name) => path.join(kind === 'config' ? cfg : db, name || ''),
  },
};

const favs = require('../lib/favs');
const NOTIF = require('../lib/notif');
const maintRoutes = require('../lib/routes/maint');

// 1) 旧版全局收藏第一次读取：只归 owner，成员从空开始；并集仍是全部（自动清理保护用）
assert.deepStrictEqual(favs.all('u_owner').map((x) => x.id), ['b', 'a'], 'owner 应继承旧全局收藏并按时间倒序');
assert.strictEqual(favs.all('u_member').length, 0, '普通成员不能继承旧全局收藏');
assert.strictEqual(favs.all().length, 2, '无 uid 查询应返回所有账号收藏的并集');
assert.strictEqual(favs.migrate(), true, '旧格式应落盘迁移一次');
const migrated = JSON.parse(fs.readFileSync(path.join(db, 'favorites.json'), 'utf8'));
assert.strictEqual(migrated.version, 2);
assert.strictEqual(migrated.users.u_owner.length, 2);
assert.strictEqual(migrated.users.u_member, undefined);

// 2) 各账号独立增删：成员收藏不污染 owner，取消收藏也只动自己
favs.set('u_member', 'c', true, { name: '成员片', dir: '电影' });
assert.strictEqual(favs.all('u_member').length, 1);
assert.strictEqual(favs.all('u_owner').length, 2, '成员新增收藏不能出现在 owner 列表');
assert.strictEqual(favs.has('c'), true, '任一账号收藏都应进入自动清理保护集合');
assert.strictEqual(favs.hasFor('u_member', 'c'), true);
assert.strictEqual(favs.hasFor('u_owner', 'c'), false);
favs.set('u_member', 'a', true, { name: 'A 新名字', dir: '电影' });
assert.strictEqual(favs.all('u_member').length, 2);
assert.strictEqual(favs.all('u_owner').length, 2, '成员再收藏不能改变 owner 的收藏数量');

// 3) withStars 只给当前账号打标，不修改共享 LIVE.cache 条目
const sharedItems = [
  { id: 'a', star: false },
  { id: 'b', star: true },
  { id: 'c' },
  { id: 'z' },
];
const memberView = favs.withStars('u_member', sharedItems);
assert.deepStrictEqual(memberView.map((x) => x.id), ['a', 'b', 'c', 'z']);
assert.strictEqual(memberView[0].star, true, '双方都收藏的 a 在自己视角应是星标');
assert.strictEqual(memberView[1].star, false, 'owner 收藏的 b 在成员视角不能被点亮');
assert.strictEqual(memberView[2].star, true, '成员收藏的 c 在自己视角应点亮');
assert.strictEqual(memberView[3].star, false, '未收藏条目应补成 false');
assert.strictEqual(sharedItems[0].star, false, '不能改动共享缓存里的原条目');
assert.strictEqual(sharedItems[1].star, true, '共享缓存里的并集星标不能被成员视角改掉');
const ownerView = favs.withStars('u_owner', sharedItems);
assert.strictEqual(ownerView[0].star, true, '双方都收藏的 a 在 owner 视角也应点亮');
assert.strictEqual(ownerView[1].star, true, 'owner 自己收藏的 b 应点亮');
assert.strictEqual(ownerView[2].star, false, '成员收藏的 c 在 owner 视角不能点亮');
assert.strictEqual(ownerView[3].star, false);

// 4) 对账按账号分别迁移/清理：成员收藏不能被 owner 的对账覆盖
const rec = favs.reconcile({
  items: [
    { id: 'a', name: 'A', dir: '电影' },
    { id: 'b2', name: 'B', dir: '电影' },
  ],
  trash: [],
});
assert.strictEqual(rec.remapped, 1, 'owner 的 b 应迁移到新 id b2');
assert.strictEqual(rec.removed, 1, '成员的 c 已不在库里应被清掉');
assert.deepStrictEqual(favs.all('u_owner').map((x) => x.id), ['b2', 'a']);
assert.deepStrictEqual(favs.all('u_member').map((x) => x.id), ['a']);
assert.strictEqual(favs.has('c'), false);

// 5) 彻底删片摘掉所有账号的星标
assert.strictEqual(favs.remove('a'), true);
assert.strictEqual(favs.all('u_member').length, 0);
assert.deepStrictEqual(favs.all('u_owner').map((x) => x.id), ['b2']);

// 6) 走真实路由：成员和 owner 的 /api/favs、/api/star、/api/settings.favCount 互不串
const LIVE = { cache: { items: [{ id: 'x', star: false }, { id: 'b2', star: true }] } };
const h = maintRoutes({
  getSettings: () => ({ quotaTB: 20, autoClean: false, trashKeepMin: 1440, autoTrash: false, autoDupClean: true, subIntervalH: 6, cleanLog: [] }),
  saveSettings: () => ({}),
  ST: { snapshot: () => ({ total: 0, items: 0 }), data: null },
  favs,
  accountUid: (req) => req.uid,
  LIVE,
  nmKey: (s) => String(s || '').toLowerCase(),
  playhouse: async () => ({ dirs: {} }),
  runHeavy: (fn) => fn(),
  cleanPlan: async () => ({}), cleanRun: async () => ({}), trashPlan: async () => ({}), trashRun: async () => ({}),
  pushLog() {}, autoLibSet: () => ({ ids: new Set(), names: new Set() }),
  MAINT: {}, isAdminReq: () => false, isOwnerReq: () => true, readLogs: () => ({}), PRIVATE: null,
  audit() {}, actorOf: () => '', ipOf: () => '',
});
(async () => {
  const fOwner = await h['GET /api/favs']({ uid: 'u_owner', headers: {} });
  const fMember = await h['GET /api/favs']({ uid: 'u_member', headers: {} });
  assert.deepStrictEqual(fOwner.items.map((x) => x.id), ['b2']);
  assert.deepStrictEqual(fMember.items, [], '成员接口不能返回 owner 的收藏');

  const starM = await h['POST /api/star']({ uid: 'u_member', headers: {} }, {}, { id: 'x', name: '成员新片', dir: '电影', on: true });
  assert.strictEqual(starM.ok, true);
  assert.deepStrictEqual((await h['GET /api/favs']({ uid: 'u_member', headers: {} })).items.map((x) => x.id), ['x']);
  assert.deepStrictEqual((await h['GET /api/favs']({ uid: 'u_owner', headers: {} })).items.map((x) => x.id), ['b2'], '成员收藏后 owner 列表不能变');
  assert.strictEqual(LIVE.cache.items[0].star, true, '共享缓存记录并集星标用于清理保护');

  const setM = await h['GET /api/settings']({ uid: 'u_member', headers: {} });
  const setO = await h['GET /api/settings']({ uid: 'u_owner', headers: {} });
  assert.strictEqual(setM.favCount, 1);
  assert.strictEqual(setO.favCount, 1);

  // owner 取消 x（本来也没收藏过 x）：不应把成员的 x 星标取消掉
  await h['POST /api/star']({ uid: 'u_owner', headers: {} }, {}, { id: 'x', name: '成员新片', dir: '电影', on: false });
  assert.strictEqual(favs.hasFor('u_member', 'x'), true, 'owner 操作同一 id 不能删掉成员的收藏');
  assert.strictEqual(LIVE.cache.items[0].star, true, '成员仍收藏 x 时共享并集星标应保持 true');
  assert.deepStrictEqual((await h['GET /api/favs']({ uid: 'u_owner', headers: {} })).items.map((x) => x.id), ['b2']);

  // 成员取消 x 后，并集星标才归零
  await h['POST /api/star']({ uid: 'u_member', headers: {} }, {}, { id: 'x', name: '成员新片', dir: '电影', on: false });
  assert.strictEqual(favs.has('x'), false);
  assert.strictEqual(LIVE.cache.items[0].star, false);

  // 7) 通知：空 uid 不返回任何通知；老通知（无 uid）只归 owner
  fs.writeFileSync(path.join(db, 'notifications.json'), JSON.stringify([
    { id: 'legacy', title: '老通知', latest: 1, at: 1, read: false },
    { id: 'own', uid: 'u_owner', title: 'owner 通知', latest: 1, at: 2, read: false },
    { id: 'mem', uid: 'u_member', title: '成员通知', latest: 1, at: 3, read: false },
  ]));
  assert.deepStrictEqual(NOTIF.all('').map((x) => x.id), [], '空 uid 必须看不到任何人的通知');
  assert.deepStrictEqual(NOTIF.all('u_member').map((x) => x.id), ['mem']);
  assert.deepStrictEqual(NOTIF.all('u_owner').map((x) => x.id), ['legacy', 'own']);
  // 通知路由不能把 local（失效 token / 非本机访问密码）折回 owner
  const profileRoutes = require('../lib/routes/profile');
  const ph = profileRoutes({
    currentUser: () => null,
    progressUid: (req) => req.uid,
    PROG: { get: () => ({ recent: [], pos: {} }) },
    LIVE: { cache: { items: [] } },
    ownerName: () => '超级管理员',
    ownerOf: () => ({ uid: 'u_owner', avatar: '' }),
    isOwnerReq: (req) => !!req.ownerReq,
    isPrivateOwnerReq: () => false,
    NOTIF,
    PRIVATE: null,
  });
  assert.deepStrictEqual((await ph['GET /api/notifications']({ uid: 'local' })).items, [], 'local 身份不能把 owner 通知折回来');
  assert.deepStrictEqual((await ph['GET /api/notifications']({ uid: 'u_member' })).items.map((x) => x.id), ['mem']);
  assert.deepStrictEqual((await ph['GET /api/notifications']({ uid: 'u_owner' })).items.map((x) => x.id), ['legacy', 'own']);
  const gp = await ph['GET /api/progress']({ uid: 'guest', ownerReq: false });
  assert.strictEqual(gp.role, 'guest', '失效 token 的 guest 身份角色必须是游客');
  assert.strictEqual(gp.name, '本机', '失效 token 不能显示管理员昵称');
  assert.strictEqual(gp.avatar, '', '失效 token 不能显示管理员头像');
  // 没有 owner.json 的纯本机模式：local 仍能看到无 uid 老通知，但普通账号看不到
  fs.rmSync(path.join(cfg, 'owner.json'), { force: true });
  assert.deepStrictEqual(NOTIF.all('local').map((x) => x.id), ['legacy']);
  assert.deepStrictEqual(NOTIF.all('u_member').map((x) => x.id), ['mem'], '缺 owner 配置也不能把无主老通知放给成员');

  // 8) 前端关键隔离逻辑静态核对（app.js 是构建源文件）
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.ok(/function getRecent\(\) \{\s*\n\s*\/\/[^\n]*\n\s*if \(!ME_UID\) return \[\];/.test(app), '账号未确认前 getRecent 必须返回空');
  assert.ok(/localStorage\.removeItem\(REC_KEY_BASE\)/.test(app), '旧共享搜索记录认领后必须删除旧键');
  assert.ok(/#meLogout'\)\.onclick = async \(\) => \{[\s\S]{0,260}?hubTokenClear\(\);/.test(app), '#meLogout 退出必须清掉 hub_token');
  assert.ok((app.match(/const stripStar = \(x\) =>/g) || []).length >= 2, '影视库本地快照读写都必须剥掉 star 字段');
  assert.ok(/if \(!ME_UID\) return; \/\/ 账号未确认前不写任何搜索记录/.test(app), 'pushRecent 在账号确认前不能写入共享 local 键');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(/if \(isLocal\(req\) && !t\) return o\.uid \|\| 'local';[\s\S]{0,260}?return 'guest';/.test(server), '失效 token 必须归 guest，不能回退 owner 或旧 local 历史');

  console.log('account-isolation PASS（收藏分账号 / 迁移 / 星标叠加 / 路由 / 通知 / 前端清理）');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error('FAIL ' + e.stack);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  process.exit(1);
});