'use strict';
// 每日推荐新逻辑回归：
// 1) 同名不同年（《悲惨世界》2026 vs 2012）不再被当成“库里已有”
// 2) 等片源队列：去重、累计尝试、30 天过期、出源移除、落盘重载不丢
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

/* ---------- HOT.inLibrary 按年份区分 ---------- */
const HOT = require('../lib/hot');
const libNames = ['悲惨世界', '复仇者联盟5'];
const libYears = new Map([
  ['悲惨世界', new Set(['2012'])],
  ['复仇者联盟5', new Set(['2026'])],
]);
assert.strictEqual(
  HOT.inLibrary({ name: '悲惨世界', year: 2026, release: '2026-12-04' }, libNames, libYears),
  false,
  '库里只有 2012 版时，2026 新版不能算已有'
);
assert.strictEqual(
  HOT.inLibrary({ name: '悲惨世界', year: 2012 }, libNames, libYears),
  true,
  '2012 同名同年仍算已有'
);
assert.strictEqual(
  HOT.inLibrary({ name: '复仇者联盟5', year: 2026 }, libNames, libYears),
  true,
  '同年同名算已有'
);
assert.strictEqual(
  HOT.inLibrary({ name: '悲惨世界', year: 2026 }, ['悲惨世界'], new Map()),
  true,
  '库里记录没写年份时保持老规则：算已有'
);

/* ---------- 在临时目录隔离测试 lib/daily.js ---------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-waiting-test-'));
fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
['paths.js', 'backup.js', 'json-safe.js', 'daily.js'].forEach((f) => {
  fs.copyFileSync(path.join(__dirname, '..', 'lib', f), path.join(tmp, 'lib', f));
});
const DAY = require(path.join(tmp, 'lib', 'daily.js'));

DAY.waitingAdd({ name: '复仇者联盟5', year: 2026, release: '2026-12-16', dir: '电影', onShow: true, why: '院线在映，等片源' });
DAY.waitingAdd({ name: '复仇者联盟5', year: 2026, release: '2026-12-16', dir: '电影', onShow: true, why: '没搜到种子' });
let list = DAY.waitingList();
assert.strictEqual(list.length, 1, '同名重复加入只保留一条');
assert.strictEqual(list[0].why, '没搜到种子', '再次加入刷新原因');
const addedAt0 = list[0].addedAt;

DAY.waitingSync([
  { name: '复仇者联盟5', year: 2026, onShow: true }, // 已存在，不重复
  { name: '珠穆朗玛：云中彼岸', year: 2026, dir: '电影', onShow: true, why: '院线在映，等片源' },
  { name: '悲惨世界', year: 2026, release: '2026-12-04', dir: '电影', onShow: true, why: '院线在映，等片源' },
]);
assert.strictEqual(DAY.waitingList().length, 3, '批量同步去重后共 3 部');
assert.strictEqual(DAY.waitingList().find((x) => x.name === '复仇者联盟5').addedAt, addedAt0, '重复同步不能重置已等时间');

DAY.waitingTouch('复仇者联盟5', { why: '没搜到种子' });
DAY.waitingTouch('复仇者联盟5', { why: '没搜到种子' });
let w5 = DAY.waitingList().find((x) => x.name === '复仇者联盟5');
assert.strictEqual(w5.tries, 2, '重试次数要累计');
assert.ok(w5.lastTry > 0, '要记录最后尝试时间');

const view = DAY.waitingView();
assert.strictEqual(view.length, 3);
assert.ok(view.every((x) => x.waitedDays === 0), '刚加入的条目已等 0 天');

// 出源后移出
assert.strictEqual(DAY.waitingTouch('复仇者联盟5', { ok: true }), true);
assert.strictEqual(DAY.waitingList().length, 2, '下到后要从等片源移除');
assert.strictEqual(DAY.waitingTouch('不存在的片', { ok: true }), null);

// 超过 30 天自动移出
const oldName = DAY.waitingList()[0].name;
DAY.waitingList()[0].addedAt = Date.now() - 31 * 24 * 3600 * 1000;
const pruned = DAY.waitingPrune(30);
assert.strictEqual(pruned, 1, '超过 30 天的条目要清掉');
assert.strictEqual(DAY.waitingList().length, 1);
assert.notStrictEqual(DAY.waitingList()[0].name, oldName, '清掉的是超期那条');

// 落盘后 reload 不丢，已等天数按 addedAt 计算
DAY.waitingList()[0].addedAt = Date.now() - 5 * 24 * 3600 * 1000;
DAY.waitingAdd({ name: DAY.waitingList()[0].name });
DAY.reload();
assert.strictEqual(DAY.waitingList().length, 1, '重载后等片源队列还在');
assert.strictEqual(DAY.waitingView()[0].waitedDays, 5, '已等天数按 addedAt 计算');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('daily-waiting PASS');