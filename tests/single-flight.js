'use strict';
const assert = require('assert');
const SF = require('../lib/single-flight');

// 同一 key：第一个拿到，第二个 busy；第一个放掉后还能再拿
const a = SF.enter('offline:magnet:?xt=urn:btih:abc');
assert.strictEqual(a.ok, true);
const b = SF.enter('offline:magnet:?xt=urn:btih:abc');
assert.strictEqual(b.ok, false);
assert.ok(b.heldMs >= 0);
a.leave();
const c = SF.enter('offline:magnet:?xt=urn:btih:abc');
assert.strictEqual(c.ok, true);
c.leave();

// 不同 key 互不影响
const d = SF.enter('transfer:https://115.com/s/aaa');
const e = SF.enter('transfer:https://115.com/s/bbb');
assert.strictEqual(d.ok, true);
assert.strictEqual(e.ok, true);
d.leave();
e.leave();

// 空 key 不加锁，也不会挡住别人
const f = SF.enter('');
assert.strictEqual(f.ok, true);
f.leave();

// 旧锁的 leave 不能误删后来者的锁
const g = SF.enter('x');
g.leave();
const h = SF.enter('x');
assert.strictEqual(h.ok, true);
g.leave();
assert.strictEqual(SF.enter('x').ok, false);
h.leave();
const i = SF.enter('x');
assert.strictEqual(i.ok, true);
i.leave();

// key 只做去空白/小写，不改 URL 内容
assert.strictEqual(SF.key('  HTTPS://115.com/s/AbC  '), 'https://115.com/s/abc');
assert.strictEqual(SF.size(), 0);
console.log('single-flight ok');