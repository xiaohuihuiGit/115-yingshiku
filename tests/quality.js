'use strict';
const assert = require('assert');
const Q = require('../lib/quality');

assert.ok(Q.score('电影 2160p HDR10 REMUX 中字.mkv') > Q.score('电影 1080p WEB-DL.mkv'), '4K REMUX 应高于 1080P');
assert.ok(Q.score('电影 1080p 中字.mkv') > Q.score('电影 1080p.mkv'), '中字应加分');
assert.strictEqual(Q.label('电影 2160p.mkv'), '4K');
assert.strictEqual(Q.label('电影 1080p.mkv'), '1080P');
assert.ok(Q.better(['电影 1080p.mkv'], '电影 2160p HDR 中字.mkv').ok, '1080P 应允许洗成 4K');
assert.ok(!Q.better(['电影 2160p REMUX.mkv'], '电影 1080p.mkv').ok, '不应反向降级');
assert.ok(Q.better([], '电影 1080p.mkv').ok, '空库直接可用');
console.log('quality PASS');
