'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-outbox-test-'));
process.env.HUB115_DB_DIR = path.join(tmp, 'db');
fs.mkdirSync(process.env.HUB115_DB_DIR, { recursive: true });

const OB = require('../lib/submit-outbox');

const key = 'offline:abc123';
const url = 'magnet:?xt=urn:btih:ABC123';
OB.record(key, url, 'offline');

let block = OB.recentBlock(key);
assert.ok(block.blocked, '待提交记录应在短时间内挡住重复提交');
assert.strictEqual(block.status, 'pending');

OB.mark(key, 'submitted', { hash: 'hash-1' });
block = OB.recentBlock(key);
assert.ok(block.blocked, '已提交记录仍应在 60 秒内挡住重复提交');
assert.strictEqual(block.status, 'submitted');

OB.mark(key, 'unknown');
block = OB.recentBlock(key);
assert.ok(block.blocked, '结果未知记录应在 30 秒内挡住重复提交');
assert.strictEqual(block.status, 'unknown');

const pending = OB.pending();
assert.ok(pending.some((x) => x.key === key), '待对账记录应进入 pending 列表');

const remaining = OB.reconcile([{ url, hash: 'hash-2' }]);
assert.ok(!remaining.some((x) => x.key === key), '对账到 115 任务后不应再留在 pending');

OB.mark(key, 'failed');
block = OB.recentBlock(key);
assert.ok(block.blocked, '被 115 拒绝后也应有很短的重复提交保护');
assert.strictEqual(block.status, 'failed');

console.log('submit-outbox PASS');
fs.rmSync(tmp, { recursive: true, force: true });
