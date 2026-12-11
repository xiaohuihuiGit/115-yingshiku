'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// 测试不能跟正在运行的 7788 抢同一把锁；用临时锁文件隔离。
const TMP = path.join(os.tmpdir(), 'hub115-maint-lock-' + process.pid + '-' + Date.now() + '.json');
process.env.HUB115_MAINT_LOCK_FILE = TMP;
process.on('exit', () => { try { fs.rmSync(TMP, { force: true }); } catch (e) { /* 忽略 */ } });
const L = require('../lib/maint-lock');

const a = L.enter('容量清理');
assert.ok(a, '第一个任务应拿到锁');
assert.strictEqual(L.state().label, '容量清理');
assert.strictEqual(L.enter('回收站清理'), null, '第二个任务不能同时拿锁');
a.release();
assert.strictEqual(L.state(), null);

const b = L.enter('回收站清理');
assert.ok(b);
a.release();  // 旧任务重复释放，不能误删新锁
assert.strictEqual(L.state().label, '回收站清理');
b.release();
b.release();
assert.strictEqual(L.state(), null);

console.log('maint-lock ok');
