'use strict';
const assert = require('assert');
const SF = require('../lib/single-flight');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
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
  const d = SF.enter('transfer:https://115.com/s/aaa:111');
  const e = SF.enter('transfer:https://115.com/s/aaa:222');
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

  // key：magnet 大小写不敏感；http 路径保留大小写；长链接不截断碰撞
  assert.strictEqual(SF.key('MAGNET:?XT=URN:BTIH:ABC'), SF.key('magnet:?xt=urn:btih:abc'));
  assert.notStrictEqual(SF.key('https://115.com/s/AbC'), SF.key('https://115.com/s/abc'));
  const p1 = 'https://x/' + 'a'.repeat(400);
  const p2 = 'https://x/' + 'a'.repeat(399) + 'b';
  assert.notStrictEqual(SF.key(p1), SF.key(p2));
  assert.strictEqual(SF.key('x').length, 64);

  // 近期记录：成功默认 60 秒内拦住，过期后放行
  SF.markDone('recent:test', 'ok');
  assert.strictEqual(SF.recentBlock('recent:test').blocked, true);
  assert.strictEqual(SF.recentBlock('recent:test').state, 'ok');
  assert.strictEqual(SF.recentBlock('recent:test', Date.now() + SF.RECENT_OK_MS + 1).blocked, false);
  assert.strictEqual(SF.recentSize(), 0);

  // 结果未知只拦 30 秒；短 TTL 用于测试
  SF.markDone('recent:unknown', 'unknown');
  const u = SF.recentBlock('recent:unknown');
  assert.strictEqual(u.blocked, true);
  assert.strictEqual(u.state, 'unknown');
  assert.ok(u.remainMs <= SF.RECENT_UNKNOWN_MS);
  SF.markDone('recent:short', 'ok', 10);
  assert.strictEqual(SF.recentBlock('recent:short').blocked, true);
  await sleep(20);
  assert.strictEqual(SF.recentBlock('recent:short').blocked, false);

  SF._clear();
  assert.strictEqual(SF.size(), 0);
  assert.strictEqual(SF.recentSize(), 0);
  console.log('single-flight ok');
})().catch((e) => { console.error(e); process.exit(1); });