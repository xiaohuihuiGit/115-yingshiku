'use strict';
// 破坏性接口权限清单的单元测试
// 这个文件只验证「清单覆盖对不对」，不起服务、不碰数据。
// 真正的拒绝行为由 tests/authz-live.js（可选）在运行中的服务上验证。
const assert = require('assert');
const { needsAdmin, EXACT } = require('../lib/authz');

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + ' → ' + e.message); process.exitCode = 1; }
}

console.log('权限清单：' + EXACT.length + ' 条');

// 1. 六个别名/主接口都必须收进管理员
for (const p of ['/api/file/delete', '/api/file/restore', '/api/file/purge', '/api/delete', '/api/restore', '/api/purge']) {
  ok(p + ' 需要管理员', () => assert.equal(needsAdmin('POST', p), true));
}

// 2. 维护/共享配置类
for (const p of ['/api/repack', '/api/clear-tasks', '/api/intro/scan', '/api/stats/rebuild', '/api/scrape/one', '/api/sources', '/api/sources/remove', '/api/site/login', '/api/site/reset']) {
  ok(p + ' 需要管理员', () => assert.equal(needsAdmin('POST', p), true));
}

// 3. 日常使用不能被误伤：入库、播放、收藏、追更、投屏、观看记录
for (const p of ['/api/grab', '/api/grab-best', '/api/play-now', '/api/star', '/api/progress', '/api/progress/pos', '/api/subs', '/api/cast/play', '/api/queue/remove', '/api/daily/plan']) {
  ok(p + ' 不要求管理员', () => assert.equal(needsAdmin('POST', p), false));
}

// 4. 只按方法精确匹配：GET 同路径不能误判
ok('GET /api/file/delete 不算管理员接口', () => assert.equal(needsAdmin('GET', '/api/file/delete'), false));
// 5. 大小写/空值不炸
ok('method 小写也认', () => assert.equal(needsAdmin('post', '/api/file/purge'), true));
ok('空参数返回 false', () => assert.equal(needsAdmin('', ''), false));

if (!process.exitCode) console.log('\n' + pass + ' 项全部通过');
