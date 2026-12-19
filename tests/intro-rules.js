'use strict';
const assert = require('assert');
const I = require('../lib/intro');
const P = require('../lib/intro-prewarm');

// 3 集投票：片头最低置信 0.61、2 集对上就允许自动跳（对齐前端 INTRO_AUTO_CONF=0.6）
const h3 = I._aggregateHead([
  { from: 0, to: 100, conf: 0.63 },
  { from: 1, to: 101, conf: 0.65 },
  { from: 0, to: 100, conf: 0.61 },
], 3);
assert.ok(h3 && h3.auto === true && h3.votes === 3, '3 集片头投票应自动跳');

// 片尾：3 集投票里 2 集对上、置信 0.48 也要允许自动进下一集（偷偷藏不住回归）
const t3 = I._aggregateTail([
  { outLen: 93, conf: 0.48, endGap: 0 },
  { outLen: 94, conf: 0.52, endGap: 1 },
  { outLen: 45, conf: 0.7, endGap: 0 },
], 3);
assert.ok(t3 && Math.abs(t3.outLen - 93) <= 1 && t3.auto === true && t3.votes === 2, '3 集片尾票数够时应自动跳');

// 只有 2 集样本时门槛提高到 0.7，0.63 不允许自动跳
const h2 = I._aggregateHead([
  { from: 0, to: 100, conf: 0.63 },
  { from: 1, to: 101, conf: 0.66 },
], 2);
assert.ok(h2 && h2.auto === false, '只有 2 集样本时低置信不应自动跳');

// 预热只处理剧集/动画等多数集的分类，电影不进去
assert.strictEqual(P._test.isShowDir('剧集'), true);
assert.strictEqual(P._test.isShowDir('动画'), true);
assert.strictEqual(P._test.isShowDir('电影'), false);
assert.strictEqual(P._test.isShowDir('4K原盘电影'), false);
assert.strictEqual(P._test.cleanShow({ id: '1', name: '某电影', dir: '电影' }), null);
assert.deepStrictEqual(P._test.keyOf('123', '剧集'), '123|剧集');

console.log('intro-rules PASS');