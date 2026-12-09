'use strict';
// 通知归属回归：新通知按账号分开，老通知归服务器管理员；成员点全部已读不清管理员的未读。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-notif-'));
const db = path.join(tmp, 'db');
const cfg = path.join(tmp, 'config');
fs.mkdirSync(db, { recursive: true });
fs.mkdirSync(cfg, { recursive: true });
fs.writeFileSync(path.join(cfg, 'owner.json'), JSON.stringify({ uid: 'u1', name: '管理员' }));
fs.writeFileSync(path.join(db, 'notifications.json'), JSON.stringify([
  { id: 'n1', uid: 'u1', title: '管理员新集', latest: 1, at: Date.now(), read: false },
  { id: 'n2', uid: 'u2', title: '成员新集', latest: 1, at: Date.now(), read: false },
  { id: 'n3', title: '老通知', latest: 1, at: Date.now(), read: false },
]));

// 用临时 paths 替换真实数据目录，测试绝不碰 data/db/notifications.json
const pathsPath = require.resolve('../lib/paths');
require.cache[pathsPath] = {
  id: pathsPath, filename: pathsPath, loaded: true,
  exports: {
    DIRS: { db, config: cfg },
    p: (kind, name) => path.join(kind === 'config' ? cfg : db, name || ''),
  },
};
const NOTIF = require('../lib/notif');

assert.strictEqual(NOTIF.all('u2').length, 1, '成员不应看到管理员的通知');
assert.strictEqual(NOTIF.unreadCount('u2'), 1);
assert.strictEqual(NOTIF.all('u1').length, 2, '管理员应看到自己的新通知和老通知');
assert.strictEqual(NOTIF.unreadCount('u1'), 2);

NOTIF.markAllRead('u2');
assert.strictEqual(NOTIF.unreadCount('u2'), 0, '成员全部已读只清自己的');
assert.strictEqual(NOTIF.unreadCount('u1'), 2, '成员点已读不能清管理员的未读');

NOTIF.markRead('n1', 'u2');
assert.strictEqual(NOTIF.unreadCount('u1'), 2, '成员不能标记管理员的单条通知');

NOTIF.add('sub1', '成员订阅', 2, { uid: 'u2' });
assert.strictEqual(NOTIF.all('u1').some((x) => x.id === 'sub1'), false, '新通知不应串到管理员');
assert.strictEqual(NOTIF.all('u2').some((x) => x.title === '成员订阅'), true, '新通知应归成员');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('notif-scope PASS（8 项断言）');
