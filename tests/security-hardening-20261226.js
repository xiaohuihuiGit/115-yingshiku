'use strict';
// 2026-12-26 安全收口回归：
// 1) 注册总开关默认关闭；关闭时 /api/register 不收申请；管理员可保存开关
// 2) WebDAV / STRM Basic 认证同 IP 失败 5 次锁 10 分钟，第 6 次 429 + Retry-After
// 3) 成功认证会清掉本 IP 计数；不同 IP 互不影响
// 4) strm.js 鉴权走 DAV.reject，不再绕过限速
// 5) remote-setup.bat 覆盖 7788/7789/7790 并拦截 Public
// 6) 公开文档与开源版更新源不含个人内网地址 / 个人域名
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];
async function ok(name, fn) {
  try { await fn(); pass++; } catch (e) { fails.push(name + ' → ' + e.message); }
}

(async () => {
  // ---------- 1) 注册总开关 ----------
  await ok('注册默认关闭：状态 open=false，提交申请被拒且不写入 USERS', async () => {
    const authFactory = require('../lib/routes/auth');
    const cfg = { registrationOpen: false };
    let registerCalls = 0;
    const base = {
      ACCESS: { state: () => ({ enabled: false, algo: 'sha256' }) },
      USERS: {
        register: () => { registerCalls++; return { ok: true, user: { name: '测试', phone: '13800000000' } }; },
        publicOf: (u) => u,
        pendingCount: () => 0,
        tsHintOf: () => 2,
      },
      MAIL: { ready: () => false },
      SEC: {},
      tokenOf: () => '', audit() {}, auditTail() {}, auditRead() {}, actorOf: () => '', readSystemLogs: () => [],
      ipOf: () => '203.0.113.10', currentUser: () => null, authed: () => false, isLocal: () => false,
      ipScope: () => 'public', isHttps: () => false, ALLOW_PUBLIC: true,
      isAdminReq: () => false, isOwnerReq: () => false,
      regTooMany: () => false, bumpReg() {}, tooMany: () => false, bumpFail() {}, clearFail() {},
      deviceOf: () => '', GEO: null, ownerOf: () => ({ uid: 'owner1' }), saveOwnerProfile() {},
      getSettings: () => cfg,
    };
    const routes = authFactory(base);
    const st = await routes['GET /api/auth/state']({ headers: {}, socket: { encrypted: false, remoteAddress: '203.0.113.10' } }, null, {}, null);
    assert.strictEqual(st.registration.open, false, '默认关闭时状态应为 open=false');
    const r = await routes['POST /api/register']({ headers: {}, socket: { encrypted: false, remoteAddress: '203.0.113.10' } }, null, { name: '测试', phone: '13800000000', password: 'abc12345' });
    assert.strictEqual(r.ok, false, '关闭时注册应被拒绝');
    assert.ok(/暂停/.test(r.msg || ''), '关闭时提示应说明注册已暂停');
    assert.strictEqual(registerCalls, 0, '关闭时不应调用 USERS.register');

    // 读不到设置时也按关闭处理，避免配置坏掉把入口敞开
    const noGet = authFactory({ ...base, getSettings: undefined });
    const st2 = await noGet['GET /api/auth/state']({ headers: {}, socket: { encrypted: false, remoteAddress: '203.0.113.10' } }, null, {}, null);
    assert.strictEqual(st2.registration.open, false, '读不到设置时应按关闭处理');
    const r2 = await noGet['POST /api/register']({ headers: {}, socket: { encrypted: false, remoteAddress: '203.0.113.10' } }, null, {});
    assert.strictEqual(r2.ok, false, '读不到设置时注册应被拒绝');

    cfg.registrationOpen = true;
    const st3 = await routes['GET /api/auth/state']({ headers: {}, socket: { encrypted: false, remoteAddress: '203.0.113.10' } }, null, {}, null);
    assert.strictEqual(st3.registration.open, true, '打开后状态应为 open=true');
    const r3 = await routes['POST /api/register']({ headers: {}, socket: { encrypted: false, remoteAddress: '203.0.113.10' } }, null, { name: '测试', phone: '13800000000', password: 'abc12345' });
    assert.strictEqual(r3.ok, true, '打开后注册应放行');
    assert.strictEqual(registerCalls, 1, '打开后应调用一次 USERS.register');
  });

  await ok('设置接口可读写 registrationOpen，且 POST /api/settings 仍由 owner-only 拦截', async () => {
    const maintFactory = require('../lib/routes/maint');
    const st = { quotaTB: 20, autoClean: false, trashKeepMin: 1440, autoTrash: true, autoDupClean: true, registrationOpen: false, cleanLog: [] };
    const routes = maintFactory({
      getSettings: () => st,
      saveSettings: (patch) => { Object.assign(st, patch); return st; },
      ST: { snapshot: () => ({ total: 0, autoTotal: 0 }), data: { items: [] } },
      favs: { all: () => [] }, accountUid: () => 'local', LIVE: {}, nmKey: (x) => x,
      playhouse: async () => ({}), runHeavy: async () => ({}), cleanPlan: async () => ({}), cleanRun: async () => ({}),
      trashPlan: async () => ({}), trashRun: async () => ({}), pushLog() {}, autoLibSet: () => ({ ids: new Set(), names: new Set() }),
      MAINT: {}, isAdminReq: () => true, isOwnerReq: () => true, readLogs: () => ({}), PRIVATE: null, audit() {}, actorOf: () => '', ipOf: () => '',
    });
    const g0 = await routes['GET /api/settings']({});
    assert.strictEqual(g0.registrationOpen, false, 'GET 应返回默认关闭');
    const p1 = await routes['POST /api/settings']({}, null, { registrationOpen: true });
    assert.strictEqual(p1.ok, true, '保存开关应成功');
    assert.strictEqual(p1.registrationOpen, true, 'POST 返回应为 true');
    assert.strictEqual((await routes['GET /api/settings']({})).registrationOpen, true, 'GET 应读到 true');
    await routes['POST /api/settings']({}, null, { registrationOpen: false });
    assert.strictEqual(st.registrationOpen, false, '关闭开关应保存为 false');

    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(/p === '\/api\/settings' && method === 'POST'/.test(src), 'POST /api/settings 应仍在 ownerOnlyKey 清单里');
  });

  // ---------- 2) WebDAV / STRM 认证限速 ----------
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'security-hardening-'));
  process.env.HUB115_DAV_CFG = path.join(temp, 'dav.json');
  process.env.HUB115_DAV_LIBRARY = path.join(temp, 'library.json');
  process.env.HUB115_DAV_LIVE = path.join(temp, 'live-missing.json');
  process.env.HUB115_DAV_CACHE = path.join(temp, 'pickcodes.json');
  fs.writeFileSync(process.env.HUB115_DAV_CFG, JSON.stringify({ password: 'testpass', createdAt: '2026-12-26T00:00:00.000Z' }), 'utf8');
  fs.writeFileSync(process.env.HUB115_DAV_LIBRARY, JSON.stringify({ items: [] }), 'utf8');

  const DAV = require('../lib/routes/dav');
  DAV._authFailClear();

  function davReq(ip, auth) {
    return {
      url: '/dav',
      headers: auth ? { authorization: auth } : {},
      socket: { encrypted: false, remoteAddress: ip },
    };
  }
  function resStub() {
    return {
      statusCode: 0, headers: {}, body: '',
      writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
      end(body) { if (body != null) this.body += String(body); },
    };
  }
  const badAuth = 'Basic ' + Buffer.from('dav:wrong').toString('base64');
  const goodAuth = 'Basic ' + Buffer.from('dav:testpass').toString('base64');

  await ok('同一 IP 连错 5 次返回 401，第 6 次返回 429 且带 Retry-After', async () => {
    DAV._authFailClear();
    for (let i = 1; i <= 5; i++) {
      const r = resStub();
      const blocked = await DAV.reject(davReq('203.0.113.21', badAuth), r);
      assert.strictEqual(blocked, true, `第 ${i} 次错误应被拒绝`);
      assert.strictEqual(r.statusCode, 401, `第 ${i} 次错误应返回 401`);
      assert.ok(/^Basic /.test(r.headers['WWW-Authenticate'] || ''), '401 应带 Basic 认证头');
      assert.strictEqual(r.headers['Retry-After'], undefined, `第 ${i} 次错误不应带 Retry-After`);
    }
    const r6 = resStub();
    const blocked6 = await DAV.reject(davReq('203.0.113.21', badAuth), r6);
    assert.strictEqual(blocked6, true, '第 6 次应被锁定');
    assert.strictEqual(r6.statusCode, 429, '第 6 次应返回 429');
    const ra = Number(r6.headers['Retry-After']);
    assert.ok(Number.isFinite(ra) && ra >= 1 && ra <= 600, 'Retry-After 应为 1~600 秒');
    assert.ok(/^Basic /.test(r6.headers['WWW-Authenticate'] || ''), '429 也应保留 Basic 认证头');
  });

  await ok('不同 IP 不受影响；成功认证会清掉本 IP 失败计数', async () => {
    DAV._authFailClear();
    // A 已被锁定
    for (let i = 0; i < 5; i++) {
      const r = resStub();
      await DAV.reject(davReq('203.0.113.22', badAuth), r);
    }
    // B 用正确密码应直接通过，不写响应
    const rb = resStub();
    const passB = await DAV.reject(davReq('203.0.113.23', goodAuth), rb);
    assert.strictEqual(passB, false, '正确密码应放行');
    assert.strictEqual(rb.statusCode, 0, '放行时不应写响应');
    // A 换正确密码也仍在锁定期内，返回 429
    const ra = resStub();
    const stillLocked = await DAV.reject(davReq('203.0.113.22', goodAuth), ra);
    assert.strictEqual(stillLocked, true, '锁定期间即使密码正确也应先拒绝');
    assert.strictEqual(ra.statusCode, 429, '锁定期间应返回 429');

    // C 错 4 次 → 正确 1 次（清零）→ 再错 1 次仍应是 401，不是 429
    for (let i = 0; i < 4; i++) {
      const r = resStub();
      await DAV.reject(davReq('203.0.113.24', badAuth), r);
      assert.strictEqual(r.statusCode, 401);
    }
    const rcOk = resStub();
    assert.strictEqual(await DAV.reject(davReq('203.0.113.24', goodAuth), rcOk), false, '成功认证应通过');
    const rcBad = resStub();
    await DAV.reject(davReq('203.0.113.24', badAuth), rcBad);
    assert.strictEqual(rcBad.statusCode, 401, '成功后计数应清零，再错一次应为 401');
  });

  await ok('没带 Authorization 的普通探测返回 401，但不计失败、不延迟，不会误锁正常客户端', async () => {
    DAV._authFailClear();
    const t0 = Date.now();
    for (let i = 0; i < 8; i++) {
      const r = resStub();
      const blocked = await DAV.reject(davReq('203.0.113.25', ''), r);
      assert.strictEqual(blocked, true, '无凭据应返回拒绝');
      assert.strictEqual(r.statusCode, 401, '无凭据应返回 401');
      assert.strictEqual(r.headers['Retry-After'], undefined, '无凭据不应带 Retry-After');
    }
    assert.ok(Date.now() - t0 < 150, '无凭据探测不应被延迟');
    // 再连错 5 次才该锁：如果上面 8 次空探测有计数，这里会更早出现 429
    for (let i = 1; i <= 5; i++) {
      const r = resStub();
      await DAV.reject(davReq('203.0.113.25', badAuth), r);
      assert.strictEqual(r.statusCode, 401, `空探测后第 ${i} 次错密码仍应是 401`);
    }
    const r6 = resStub();
    await DAV.reject(davReq('203.0.113.25', badAuth), r6);
    assert.strictEqual(r6.statusCode, 429, '错满 5 次后第 6 次才应锁定 429');
  });

  await ok('锁定从第 5 次失败起算满 10 分钟，不是从第 1 次失败算', async () => {
    DAV._authFailClear();
    const realNow = Date.now;
    let now = 1700000000000;
    Date.now = () => now;
    try {
      let r = resStub();
      await DAV.reject(davReq('203.0.113.26', badAuth), r);
      assert.strictEqual(r.statusCode, 401);
      now += 4 * 60 * 1000;
      for (let i = 2; i <= 4; i++) {
        r = resStub();
        await DAV.reject(davReq('203.0.113.26', badAuth), r);
        assert.strictEqual(r.statusCode, 401);
      }
      now += 5 * 60 * 1000; // 第 9 分钟才第 5 次失败
      r = resStub();
      await DAV.reject(davReq('203.0.113.26', badAuth), r);
      assert.strictEqual(r.statusCode, 401, '第 5 次失败本身返回 401');
      const lockStart = now;
      now = 1700000000000 + 10 * 60 * 1000 + 5000; // 距第 1 次失败已超过 10 分钟，但距第 5 次只过了 1 分钟
      r = resStub();
      await DAV.reject(davReq('203.0.113.26', goodAuth), r);
      assert.strictEqual(r.statusCode, 429, '第 1 次失败满 10 分钟不应提前解锁');
      const ra = Number(r.headers['Retry-After']);
      assert.ok(ra >= 500 && ra <= 560, '剩余锁定时间应从第 5 次失败时刻算，实际 ' + ra + ' 秒');
      now = lockStart + 10 * 60 * 1000 - 1000;
      r = resStub();
      await DAV.reject(davReq('203.0.113.26', goodAuth), r);
      assert.strictEqual(r.statusCode, 429, '锁满前 1 秒仍应拒绝');
      now = lockStart + 10 * 60 * 1000 + 1;
      r = resStub();
      const passed = await DAV.reject(davReq('203.0.113.26', goodAuth), r);
      assert.strictEqual(passed, false, '从第 5 次失败起满 10 分钟后应恢复放行');
    } finally {
      Date.now = realNow;
    }
  });

  await ok('strm.js 鉴权走 DAV.reject，没有绕过限速', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'routes', 'strm.js'), 'utf8');
    assert.ok(!/DAV\.auth\s*\(/.test(src), 'strm.js 不应再直接调用 DAV.auth');
    const n = (src.match(/await DAV\.reject\(req,\s*res\)/g) || []).length;
    assert.ok(n >= 2, 'strm.js 两处鉴权都应走 await DAV.reject，实际 ' + n);
  });

  // ---------- 3) remote-setup.bat 与脱敏扫描 ----------
  await ok('remote-setup.bat 覆盖 7788/7789/7790、专用/域放行与 Public 拦截', () => {
    const f = path.join(ROOT, 'remote-setup.bat');
    assert.ok(fs.existsSync(f), '缺少 remote-setup.bat');
    const s = fs.readFileSync(f, 'utf8');
    for (const p of ['7788', '7789', '7790']) assert.ok(s.includes(p), '脚本应覆盖端口 ' + p);
    assert.ok(/profile=private,domain/i.test(s), '脚本应只对 private,domain 放行');
    assert.ok(/profile=public/i.test(s) && /action=block/i.test(s), '脚本应包含 Public 拦截规则');
    assert.ok(/115影视库 %%P/.test(s), '脚本应兼容旧「115影视库」规则名');
  });

  await ok('公开文档与开源版更新源不含个人内网地址 / 个人域名', () => {
    const files = ['README.md', 'SECURITY.md', 'REMOTE.md'].map((f) => path.join(ROOT, f));
    const docs = path.join(ROOT, 'docs');
    if (fs.existsSync(docs)) {
      for (const f of fs.readdirSync(docs)) if (/\.md$/i.test(f)) files.push(path.join(docs, f));
    }
    const re = /192\.168\.0\.105|100\.125\.111\.94|hub\.xiaohuihui001\.xyz|ts\.xiaohuihui001\.xyz|xiaohuihui001\.xyz|192\.168\.1\.10|192\.168\.0\.255|hub\.xiaohui…/;
    const hits = [];
    for (const f of files) {
      const s = fs.readFileSync(f, 'utf8');
      for (const line of s.split(/\r?\n/)) if (re.test(line)) hits.push(path.relative(ROOT, f) + ': ' + line.trim());
    }
    assert.deepStrictEqual(hits.slice(0, 8), [], '公开文档仍有敏感地址：\n' + hits.slice(0, 8).join('\n'));

    if (path.basename(ROOT).includes('开源版')) {
      for (const f of ['version.json', 'lib/update.js', 'tools/make-release.js']) {
        const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
        assert.ok(!/xiaohuihui001\.xyz/.test(s), f + ' 仍含个人域名');
      }
    }
  });

  console.log(`security-hardening-20261226: ${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.error('FAIL ' + f);
    process.exit(1);
  }
})().catch((e) => { console.error(e); process.exit(1); });