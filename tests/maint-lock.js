'use strict';
const assert = require('assert');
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
