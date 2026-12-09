'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-json-test-'));
process.env.HUB115_BACKUP_DIR = path.join(tmp, 'backups');
fs.mkdirSync(process.env.HUB115_BACKUP_DIR, { recursive: true });
const JF = require('../lib/json-safe');

const file = path.join(tmp, 'favorites.json');
const valid = (o) => !!o && Array.isArray(o.items);

JF.write(file, { items: [{ id: 'a' }, { id: 'b' }] }, valid);
assert.strictEqual(JF.read(file, valid).items.length, 2, '正常读写');

// 再写两次会留下上一版 .bak（最新版为 1 条）；损坏后应恢复，而不是当空数组
JF.write(file, { items: [{ id: 'a' }] }, valid);
JF.write(file, { items: [{ id: 'a' }] }, valid);
fs.writeFileSync(file, '{"items":[', 'utf8');
assert.strictEqual(JF.read(file, valid).items.length, 1, '损坏后应从 .bak 恢复');
assert.ok(fs.readdirSync(tmp).some((x) => /\.corrupt-/.test(x)), '坏文件应留档');

// 没有备份时不能静默返回空，也不能覆盖
fs.rmSync(file + '.bak', { force: true });
fs.writeFileSync(file, '{"items":[', 'utf8');
assert.throws(() => JF.read(file, valid), /没有可用备份/, '无备份应报错');
assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"items":[', '原文件应保留');
assert.throws(() => JF.write(file, { items: [] }, valid), /拒绝覆盖/, '损坏时拒绝写入');

console.log('json-safe PASS');
fs.rmSync(tmp, { recursive: true, force: true });
