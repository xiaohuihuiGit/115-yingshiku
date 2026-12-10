'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dav-admin-'));
const cfgFile = path.join(temp, 'dav.json');
const strmFile = path.join(temp, 'strm.json');
fs.writeFileSync(cfgFile, JSON.stringify({ password: 'oldpass', createdAt: '2026-12-11T00:00:00.000Z' }), 'utf8');
process.env.HUB115_DAV_CFG = cfgFile;
process.env.HUB115_STRM_CFG = strmFile;

const DAV = require('../lib/routes/dav');
const admin = require('../lib/routes/dav-admin')();

(async () => {
  try {
    const info = await admin['GET /api/dav/info']({ headers: { host: '192.168.1.9:7788' }, socket: {} });
    assert.strictEqual(info.ok, true);
    assert.strictEqual(info.password, 'oldpass');
    assert.strictEqual(info.url, 'http://192.168.1.9:7788/dav');
    assert.strictEqual(info.path, '/dav');
    assert.strictEqual(info.strm.url, 'http://192.168.1.9:7788/strm');
    assert.strictEqual(info.strm.path, '/strm');
    const reset = await admin['POST /api/dav/reset']();
    assert.strictEqual(reset.ok, true);
    assert.notStrictEqual(reset.password, 'oldpass', '重置后密码应变化');
    const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.strictEqual(saved.password, reset.password, '新密码应落盘');
    assert.strictEqual(DAV.ensureCfg().password, reset.password, 'DAV 鉴权应读新密码');
    const sr = await admin['POST /api/dav/strm/reset']();
    assert.strictEqual(sr.ok, true);
    assert.ok(sr.resetAt, 'STRM 重置应返回时间');
    const ss = JSON.parse(fs.readFileSync(strmFile, 'utf8'));
    assert.ok(ss.secret && ss.secret.length >= 32, 'STRM secret 应落盘');
    console.log('dav-admin ok');
  } finally {
    delete process.env.HUB115_DAV_CFG;
    delete process.env.HUB115_STRM_CFG;
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
})().catch((e) => { console.error(e); process.exit(1); });