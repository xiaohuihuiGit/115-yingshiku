'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-store-test-'));
process.env.HUB115_DB_DIR = path.join(tmp, 'db');
process.env.HUB115_BACKUP_DIR = path.join(tmp, 'backups');
fs.mkdirSync(process.env.HUB115_DB_DIR, { recursive: true });
fs.mkdirSync(process.env.HUB115_BACKUP_DIR, { recursive: true });

const store = require('../lib/store');

const dbFile = path.join(process.env.HUB115_DB_DIR, 'library.json');
fs.writeFileSync(dbFile, JSON.stringify({ items: [{ id: 'a', name: '旧片' }], settings: {} }), 'utf8');
store.upsert({ id: 'b', name: '新片' });
assert.strictEqual(store.all().length, 2, '正常写入应保留两条');

// 模拟断电/磁盘坏块：library.json 变成半截 JSON。应自动从上一份 .bak 恢复，而不是返回空台账。
fs.writeFileSync(dbFile, '{"items":[{"id":"b"', 'utf8');
const recovered = store.all();
assert.strictEqual(recovered.length, 1, '损坏后应从备份恢复，不能返回空台账');
assert.ok(fs.readdirSync(process.env.HUB115_DB_DIR).some((x) => /library\.json\.corrupt-/.test(x)), '坏文件应留档');

// 没有备份时必须报错并保留原文件，不能静默当空台账。
fs.rmSync(path.join(process.env.HUB115_DB_DIR, 'library.json.bak'), { force: true });
fs.writeFileSync(dbFile, 'not-json', 'utf8');
assert.throws(() => store.all(), /没有可用备份/, '无备份时应明确报错');
assert.strictEqual(fs.readFileSync(dbFile, 'utf8'), 'not-json', '无备份时不能删改原文件');

console.log('store-recovery PASS');
fs.rmSync(tmp, { recursive: true, force: true });
