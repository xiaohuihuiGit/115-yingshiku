'use strict';
// 账号会话回归：重置某个账号的密码只失效该账号的旧 token，不踢全家。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-session-'));
const db = path.join(tmp, 'db');
fs.mkdirSync(db, { recursive: true });
fs.writeFileSync(path.join(db, 'users.json'), JSON.stringify({ secret: 'test-secret', users: [] }));

const pathsPath = require.resolve('../lib/paths');
require.cache[pathsPath] = {
  id: pathsPath, filename: pathsPath, loaded: true,
  exports: { DIRS: { db, config: db }, p: (kind, name) => path.join(db, name || '') },
};
const USERS = require('../lib/users');
USERS.load();

const a = USERS.register({ name: '甲甲', phone: '13800000001', password: 'OldPass123' });
assert.strictEqual(a.ok, true);
USERS.approve(a.user.id);
const tokenA = USERS.issue(USERS.findById(a.user.id));
assert.ok(USERS.verifyToken(tokenA), '重置前旧 token 应有效');

const b = USERS.register({ name: '乙乙', phone: '13800000002', password: 'OtherPass123' });
assert.strictEqual(b.ok, true);
USERS.approve(b.user.id);
const tokenB = USERS.issue(USERS.findById(b.user.id));

const r = USERS.resetPass(a.user.id, 'NewPass123');
assert.strictEqual(r.ok, true);
assert.strictEqual(USERS.verifyToken(tokenA), null, '重置后该账号旧 token 应失效');
assert.ok(USERS.verifyToken(tokenB), '其他账号的 token 不应被连坐');

const good = USERS.verify('13800000001', 'NewPass123');
assert.strictEqual(good.ok, true, '新密码应能登录');
const tokenA2 = USERS.issue(good.user);
assert.ok(USERS.verifyToken(tokenA2), '新密码签发的新 token 应有效');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('session-epoch PASS（5 项断言）');
