'use strict';
// 2026-12-26 审计修复回归：
// 1) 发布包排除规则与体积上限（防 929MB 事故）
// 2) paths 两个 GET 仅管理员
// 3) readBody 分块 UTF-8 不截断汉字；超过 1MB 抛 413
// 4) library/live 未登录 115 返回 503 + need115，前端展示扫码引导
// 5) e2e-audit 不再点已删除的 #toolBtn/#toolPanel，单步异常不中断
// 6) clean-failed 普通账号只清自己的失败记录；guard/priority 仅管理员
// 7) 访问密码不再算 owner（方案 A），/api/auth/me 显示管理员
// 8) 伪造 X-Forwarded-For: 127.0.0.1 不能拿到本机免密
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];
async function ok(name, fn) {
  try { await fn(); pass++; } catch (e) { fails.push(name + ' → ' + e.message); }
}

(async () => {
  // 1) 发布包排除规则
  const REL = require('../tools/make-release');
  await ok('发布包排除 .git/.workbuddy/备份/安装包/日志并受体积上限约束', () => {
    assert.strictEqual(REL.shouldSkip('.git', '.git', true), true);
    assert.strictEqual(REL.shouldSkip('.workbuddy', '.workbuddy', true), true);
    assert.strictEqual(REL.shouldSkip('_backup_old', '_backup_old', true), true);
    assert.strictEqual(REL.shouldSkip('_archive', '_archive', true), true);
    assert.strictEqual(REL.shouldSkip('public/dl', 'dl', true), true);
    assert.strictEqual(REL.shouldSkip('public/update', 'update', true), true);
    assert.strictEqual(REL.shouldSkip('server.js.bak-1', 'server.js.bak-1', false), true);
    assert.strictEqual(REL.shouldSkip('_run_7798.log', '_run_7798.log', false), true);
    assert.strictEqual(REL.shouldSkip('115影视库一键安装.exe', '115影视库一键安装.exe', false), true);
    assert.strictEqual(REL.shouldSkip('version.json', 'version.json', false), true);
    assert.strictEqual(REL.shouldSkip('server.js', 'server.js', false), false);
    assert.strictEqual(REL.shouldSkip('lib/routes/library.js', 'library.js', false), false);
    const files = REL.collectFiles(ROOT);
    const total = files.reduce((a, x) => a + x.size, 0);
    assert.ok(files.length <= REL.MAX_FILES, '文件数 ' + files.length + ' 超过上限 ' + REL.MAX_FILES);
    assert.ok(total <= REL.MAX_BYTES, '总大小 ' + (total / 1048576).toFixed(1) + 'MB 超过上限');
    const bad = files.filter((f) => /(^|\/)(\.git|\.workbuddy|\.github|_backup|_archive|_audit|dist|node_modules|public\/dl|public\/update)(\/|$)|\.(exe|apk|zip|log)$|\.bak-/i.test(f.rel));
    assert.deepStrictEqual(bad.slice(0, 5).map((x) => x.rel), [], '发布清单混进了应排除的文件');
  });

  // 2) paths 两个 GET 仅管理员
  await ok('paths 查询/浏览只给管理员', async () => {
    const factory = require('../lib/routes/paths');
    let calls = 0;
    const r = factory({
      N: { listAll: async () => { calls++; return [{ cid: '1', n: '电影' }]; } },
      getSettings: () => ({}), saveSettings: () => {}, applyRoutes: () => {}, markLiveDirty: () => {},
      playhouse: async () => ({ libCid: '1', libName: '影视库', dirs: {} }),
      cloudCid: async () => '', audit: () => {}, actorOf: () => '', ipOf: () => '',
      isAdminReq: (req) => !!(req && req.admin),
    });
    const member = {};
    const a = await r['GET /api/paths'](member);
    assert.strictEqual(a.ok, false, '普通成员能读 /api/paths');
    const b = await r['GET /api/paths/browse'](member, new URL('http://x/api/paths/browse?cid=0'));
    assert.strictEqual(b.ok, false, '普通成员能浏览 /api/paths/browse');
    assert.deepStrictEqual(b.items, []);
    assert.strictEqual(calls, 0, '被拒绝的请求不应触碰 115 目录接口');
    const admin = { admin: true };
    const c = await r['GET /api/paths'](admin);
    assert.strictEqual(c.ok, true, '管理员读 /api/paths 失败');
    const d = await r['GET /api/paths/browse'](admin, new URL('http://x/api/paths/browse?cid=0'));
    assert.strictEqual(d.ok, true, '管理员浏览目录失败');
    assert.strictEqual(calls, 1);
  });

  // 3) readBody 分块 UTF-8 与 413
  const { readBody } = require('../lib/read-body');
  await ok('readBody 分块到达时汉字 UTF-8 不截断', async () => {
    const obj = { title: '流浪地球 4K 国语中字', note: '测试汉字刚好卡在分块边界' };
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    const stream = new PassThrough();
    const p = readBody(stream);
    for (let i = 0; i < buf.length; i++) stream.write(buf.subarray(i, i + 1));
    stream.end();
    assert.deepStrictEqual(await p, obj);
  });
  await ok('readBody 超过 1MB 抛 413', async () => {
    const stream = new PassThrough();
    const p = readBody(stream);
    const chunk = Buffer.alloc(256 * 1024, 0x61);
    for (let i = 0; i < 4; i++) stream.write(chunk);
    stream.write(Buffer.from([0x61]));
    await assert.rejects(p, (e) => !!(e && e.statusCode === 413 && e.code === 'BODY_TOO_LARGE'));
    try { stream.end(); } catch (e) { /* 已结束 */ }
  });

  // 4) library/live 未登录 115 返回 503 + need115
  await ok('library/live 未登录 115 返回 503 need115 而非 500', async () => {
    const factory = require('../lib/routes/library');
    const LIVE = { cache: null, at: 0, rev: 0 };
    const r = factory({
      store: { all: () => [] }, kickAutoSettle: () => {}, LIVE, LIVE_TTL: 60000,
      loadLive: () => null, liveAge: () => 999999,
      refreshLive: async () => { throw new Error('115 尚未登录（没有可用的 Cookie），请先扫码登录'); },
      isPending: () => false, ST: { snapshot: () => ({ building: false }) },
      PRIVATE: null, favs: null, accountUid: () => 'local',
    });
    const res = { headersSent: false, writeHead(code, headers) { this.code = code; this.headers = headers; }, end(body) { this.body = body; } };
    const out = await r['GET /api/library/live']({}, new URL('http://x/api/library/live'), {}, res);
    assert.strictEqual(out, undefined);
    assert.strictEqual(res.code, 503);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.ok, false);
    assert.strictEqual(body.need115, true);
    assert.ok(/扫码/.test(body.msg), '提示里应引导扫码登录');
    assert.deepStrictEqual(body.items, []);
    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
    assert.ok(/next\.need115/.test(appSrc), '前端没有处理 need115');
    assert.ok(/emptyQr/.test(appSrc), '前端没有给扫码登录入口');
    assert.ok(/openQrLogin\(\)/.test(appSrc), '前端扫码按钮没有绑定 openQrLogin');
  });

  // 5) e2e-audit 选择器与单步隔离
  await ok('e2e-audit 不再点已删除的工具面板，且单步异常不中断', () => {
    const src = fs.readFileSync(path.join(ROOT, 'tools', 'e2e-audit.js'), 'utf8');
    assert.ok(!/clickSel\('#toolBtn'|querySelector\('#toolPanel'|locator\('#toolAi'\)/.test(src), '巡检脚本仍在引用已删除的工具面板元素');
    assert.ok(/runStep\(/.test(src), '巡检脚本缺少单步隔离');
    assert.ok(/panelOn\('#notifPanel'\)/.test(src), '通知面板缺少空值保护');
    assert.ok(!/getComputedStyle\(document\.querySelector\(/.test(src), '仍有未判空的 getComputedStyle');
    assert.ok(!/issues\.push\('巡检脚本异常：'/.test(src), '仍在用一个大 try/catch 截断后续用例');
  });

  // 6) clean-failed 只能清自己的；guard/priority 仅管理员
  await ok('clean-failed 普通账号只清自己的失败记录，管理员可清全部', async () => {
    const factory = require('../lib/routes/grab');
    const records = [
      { id: 'mine', state: 'dl_failed', manualUid: 'u_a', title: 'mine' },
      { id: 'mine2', state: 'settle_failed', manualUid: 'u_a', title: 'mine2' },
      { id: 'other', state: 'dl_failed', manualUid: 'u_b', title: 'other' },
      { id: 'sys', state: 'dl_failed', title: '系统自动任务' },
      { id: 'done', state: 'done', manualUid: 'u_a', title: 'done' },
    ];
    const store = {
      all: () => records.slice(),
      remove: (id) => { const i = records.findIndex((x) => x.id === id); if (i >= 0) records.splice(i, 1); },
    };
    const r = factory({
      store, uidOf: (req) => (req && req.uid) || 'guest', isAdminReq: (req) => !!(req && req.admin),
      DAY: { untrack: () => {} }, markLiveDirty: () => {}, PRIVATE: null,
    });
    const a = await r['POST /api/queue/clean-failed']({ uid: 'u_a' });
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.removed, 2, '普通账号应只清掉自己的 2 条失败记录');
    assert.deepStrictEqual(records.map((x) => x.id).sort(), ['done', 'other', 'sys'].sort());
    const b = await r['POST /api/queue/clean-failed']({ uid: 'u_admin', admin: true });
    assert.strictEqual(b.removed, 2, '管理员应清掉剩余的 other 和 sys');
    assert.deepStrictEqual(records.map((x) => x.id), ['done']);
  });
  await ok('subtitle guard/priority 仅管理员，内部直调不受影响', async () => {
    const guardPath = require.resolve('../lib/subtitle-guard');
    let calls = 0;
    require.cache[guardPath] = {
      id: guardPath, filename: guardPath, loaded: true,
      exports: { priority: (b) => { calls++; return { ok: true, hit: calls, b }; } },
    };
    const factory = require('../lib/routes/subtitles');
    const r = factory({
      N: {}, is115SubUrl: () => false, subStem: () => '', toVtt: () => '', decodeSub: () => '',
      LIVE: { cache: null }, isAdminReq: (req) => !!(req && req.admin), isOwnerReq: () => false, PRIVATE: null,
    });
    const denied = await r['POST /api/subtitle/guard/priority']({}, null, { pc: 'abc' });
    assert.strictEqual(denied.ok, false);
    assert.strictEqual(calls, 0, '普通成员不应改全站共享字幕队列优先级');
    const allowed = await r['POST /api/subtitle/guard/priority']({ admin: true }, null, { pc: 'abc' });
    assert.strictEqual(allowed.ok, true);
    assert.strictEqual(calls, 1);
  });

  // 7) 访问密码不再算 owner
  await ok('访问密码只算普通管理员（ownerDecision + /api/auth/me）', async () => {
    const { ownerDecision } = require('../lib/owner-role');
    assert.strictEqual(ownerDecision({ token: 'access-tok', meId: null, localNoToken: false, ownerUid: 'u_owner' }), false);
    assert.strictEqual(ownerDecision({ token: 'access-tok', meId: null, localNoToken: true, ownerUid: 'u_owner' }), false);
    assert.strictEqual(ownerDecision({ token: '', meId: null, localNoToken: true, ownerUid: 'u_owner' }), true);
    assert.strictEqual(ownerDecision({ token: '', meId: null, localNoToken: false, ownerUid: 'u_owner' }), false);
    assert.strictEqual(ownerDecision({ token: 'u-tok', meId: 'u_owner', localNoToken: false, ownerUid: 'u_owner' }), true);
    assert.strictEqual(ownerDecision({ token: 'u-tok', meId: 'u_admin', localNoToken: false, ownerUid: 'u_owner' }), false);
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const block = serverSrc.slice(serverSrc.indexOf('function isOwnerReq'), serverSrc.indexOf('function isPrivateOwnerReq'));
    assert.ok(/ownerDecision/.test(block), 'isOwnerReq 没有使用 ownerDecision');
    assert.ok(!/st\.token/.test(block), 'isOwnerReq 仍直接放行访问密码');
    const authFactory = require('../lib/routes/auth');
    const auth = authFactory({
      ACCESS: { state: () => ({ enabled: true, token: 'access-tok' }) },
      USERS: { all: () => [], publicOf: (x) => x, findById: () => null },
      MAIL: {}, SEC: {}, tokenOf: (req) => (req && req.token) || '', audit: () => {}, auditTail: () => [], auditRead: () => [], actorOf: () => '',
      readSystemLogs: () => [], ipOf: () => '', currentUser: () => null, authed: () => true, isLocal: () => false,
      ipScope: () => 'lan', isHttps: () => false, ALLOW_PUBLIC: false,
      isAdminReq: (req) => !!(req && req.token === 'access-tok'), isOwnerReq: () => false,
      regTooMany: () => false, bumpReg: () => {}, tooMany: () => false, bumpFail: () => {}, clearFail: () => {},
      deviceOf: () => '', GEO: null, ownerOf: () => ({ name: '超级管理员', avatar: '' }), saveOwnerProfile: () => ({}),
    });
    const me = await auth['GET /api/auth/me']({ token: 'access-tok' });
    assert.strictEqual(me.ok, true);
    assert.strictEqual(me.admin, true, '访问密码仍应保留普通管理员入口');
    assert.strictEqual(me.user.role, 'admin', '访问密码不应显示成 owner');
  });

  // 8) XFF 伪造不能冒充本机管理员
  await ok('伪造 XFF/CF 回环不能拿到本机身份', () => {
    const CIP = require('../lib/client-ip');
    const req = (remote, headers = {}) => ({ socket: { remoteAddress: remote }, headers });
    assert.strictEqual(CIP.isLocal(req('127.0.0.1')), true, '真实本机直连仍应算本机');
    assert.strictEqual(CIP.isLocal(req('::1')), true);
    assert.strictEqual(CIP.isLocal(req('')), false, '没有来源地址不能算本机');
    const spoof = req('127.0.0.1', { 'x-forwarded-for': '127.0.0.1' });
    assert.strictEqual(CIP.isLocal(spoof), false, '伪造 XFF:127.0.0.1 不能算本机');
    assert.strictEqual(CIP.ipOf(spoof), CIP.FORWARDED_LOOPBACK);
    assert.strictEqual(CIP.isLocal(req('127.0.0.1', { 'x-forwarded-for': '192.168.1.50, 127.0.0.1' })), false);
    assert.strictEqual(CIP.isLocal(req('::ffff:127.0.0.1', { 'cf-connecting-ip': '127.0.0.1' })), false);
    assert.strictEqual(CIP.isLocal(req('127.0.0.1', { 'x-forwarded-for': 'not-an-ip' })), false);
    const proxy = req('127.0.0.1', { 'x-forwarded-for': '127.0.0.1, 192.168.1.50' });
    assert.strictEqual(CIP.ipOf(proxy), '192.168.1.50', '应取反代追加的最右一项而非最左可伪造项');
    assert.strictEqual(CIP.isLocal(proxy), false);
    assert.strictEqual(CIP.ipOf(req('203.0.113.9', { 'x-forwarded-for': '127.0.0.1' })), '203.0.113.9', '外部直连伪造 XFF 应被忽略');
  });

  // 11) package.json test 脚本收齐全部用例
  await ok('npm test 收齐 tests 目录全部用例', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const testScript = String(pkg.scripts && pkg.scripts.test || '');
    for (const name of ['ecosystem.js', 'nfo.js', 'quality.js', 'audit-20261226.js']) {
      assert.ok(testScript.includes('tests/' + name), 'npm test 缺少 tests/' + name);
    }
  });

  for (const f of fails) console.log('  FAIL ' + f);
  if (fails.length) { console.log('\n' + fails.length + ' 项失败，' + pass + ' 项通过'); process.exit(1); }
  console.log('\n' + pass + ' 项全部通过');
})().catch((e) => { console.error(e); process.exit(1); });