'use strict';
// 每日推荐分类保底的回归测试：旧实现先保底再按口碑重排，结果前 60 条会被剧集占满。
const assert = require('assert');
const B = require('../lib/daily-balance');

function item(dir, i, score, verdict) {
  return { name: dir + i, dir, score, rep: verdict ? { verdict } : undefined };
}

// 故意把剧集分数排最高、电影最低，模拟“按总分排序时电影被挤出前 60”的旧问题
const out = [];
for (let i = 0; i < 100; i++) out.push(item('电影', i, 100 - i, i < 20 ? 'good' : 'mixed'));
for (let i = 0; i < 100; i++) out.push(item('剧集', i, 300 - i, 'good'));
for (let i = 0; i < 100; i++) out.push(item('动画', i, 200 - i, 'good'));
out.sort((a, b) => b.score - a.score);

const r = B.balance(out, {
  st: { catMin: { 电影: 20, 剧集: 25, 动画: 10 } },
  cats: ['电影', '剧集', '动画'],
  displayLimit: 60,
  planLimit: 120,
});
const first = r.list.slice(0, 60);
const count = {};
first.forEach((x) => { count[x.dir] = (count[x.dir] || 0) + 1; });
assert.strictEqual(first.length, 60, '前 60 条必须满');
assert.ok(count['电影'] >= 20, '电影至少 20 条，实际 ' + count['电影']);
assert.ok(count['剧集'] >= 25, '剧集至少 25 条，实际 ' + count['剧集']);
assert.ok(count['动画'] >= 10, '动画至少 10 条，实际 ' + count['动画']);
assert.ok(r.list.length >= 60, '下载候选仍要保留后续条目');
assert.strictEqual(new Set(r.list).size, r.list.length, '不能有重复条目');

// 某一类候选不够时，不能硬凑，应该用其他类补满 60
const few = out.filter((x) => x.dir !== '动画').concat(out.filter((x) => x.dir === '动画').slice(0, 2));
const r2 = B.balance(few, {
  st: { catMin: { 电影: 20, 剧集: 25, 动画: 10 } },
  cats: ['电影', '剧集', '动画'],
  displayLimit: 60,
  planLimit: 120,
});
assert.strictEqual(r2.list.slice(0, 60).length, 60, '动画不够时也要补满 60');
assert.ok(r2.list.slice(0, 60).filter((x) => x.dir === '动画').length <= 2, '动画只有 2 条就只放 2 条');

// 三类保底加起来超过 60 时自动压回 60
const q = B.catMin({ catMin: { 电影: 30, 剧集: 30, 动画: 20 } }, ['电影', '剧集', '动画'], 60);
assert.strictEqual(q['电影'] + q['剧集'] + q['动画'], 60, '超额的保底必须压回 60');

console.log('daily-balance PASS');
