'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dav-admin-'));
const cfgFile = path.join(temp, 'dav.json');
fs.writeFileSync(cfgFile, JSON.stringify({ password: 'oldpass', createdAt: '2026-12-11T00:00:00.000Z' }), 'utf8');
process.env.HUB115_DAV_CFG = cfgFile;

const DAV = require('../lib/routes/dav');
const admin = require('../lib/routes/dav-admin')();

(async () => {
  try {
    const info = await admin['GET /api/dav/info']({ headers: { host: '192.168.1.9:7788' }, socket: {} });
    assert.strictEqual(info.ok, true);
    assert.strictEqual(info.password, 'oldpass');
    assert.strictEqual(info.url, 'http://192.168.1.9:7788/dav');
    assert.strictEqual(info.path, '/dav');
    const reset = await admin['POST /api/dav/reset']();
    assert.strictEqual(reset.ok, true);
    assert.notStrictEqual(reset.password, 'oldpass', '重置后密码应变化');
    const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.strictEqual(saved.password, reset.password, '新密码应落盘');
    assert.strictEqual(DAV.ensureCfg().password, reset.password, 'DAV 鉴权应读新密码');
    console.log('dav-admin ok');
  } finally {
    delete process.env.HUB115_DAV_CFG;
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
})().catch((e) => { console.error(e); process.exit(1); });