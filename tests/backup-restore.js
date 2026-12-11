'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-backup-test-'));
process.env.HUB115_DB_DIR = path.join(tmp, 'db');
process.env.HUB115_BACKUP_DIR = path.join(tmp, 'backups');
fs.mkdirSync(process.env.HUB115_DB_DIR, { recursive: true });
fs.mkdirSync(process.env.HUB115_BACKUP_DIR, { recursive: true });

const db = process.env.HUB115_DB_DIR;
const lib = path.join(db, 'library.json');
const fav = path.join(db, 'favorites.json');
const users = path.join(db, 'users.json');
fs.writeFileSync(lib, JSON.stringify({ items: [{ id: 'old' }], settings: {} }), 'utf8');
fs.writeFileSync(fav, JSON.stringify({ 'old': true }), 'utf8');
fs.writeFileSync(users, JSON.stringify({ admin: 'old' }), 'utf8');

const backup = require('../lib/backup');
const snap = backup.create();
assert.ok(snap.name, '应创建快照');
assert.ok(
  !fs.existsSync(path.join(process.env.HUB115_BACKUP_DIR, snap.name, 'users.json')),
  '本地快照不能带 users.json 密码哈希'
);

// 改台账、收藏、账号，然后只恢复快照里的业务数据
fs.writeFileSync(lib, JSON.stringify({ items: [{ id: 'new' }], settings: {} }), 'utf8');
fs.writeFileSync(fav, JSON.stringify({ 'new': true }), 'utf8');
fs.writeFileSync(users, JSON.stringify({ admin: 'new' }), 'utf8');

const r = backup.restore(snap.name);
assert.deepStrictEqual(JSON.parse(fs.readFileSync(lib, 'utf8')).items.map((x) => x.id), ['old'], '台账应回到快照');
assert.deepStrictEqual(JSON.parse(fs.readFileSync(fav, 'utf8')), { old: true }, '收藏应回到快照');
assert.deepStrictEqual(JSON.parse(fs.readFileSync(users, 'utf8')), { admin: 'new' }, '账号不应被恢复覆盖');
assert.ok(r.safety && r.safety !== snap.name, '恢复前应另存安全快照');

assert.throws(() => backup.restore('99999999-999999'), /没有这个快照/, '不存在的快照应拒绝');
console.log('backup-restore PASS');
fs.rmSync(tmp, { recursive: true, force: true });
