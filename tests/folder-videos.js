'use strict';
// 文件夹选集回归：短视频不再被 30MB 门槛过滤；多子目录/每集一目录能拿全；
// 同名视频用父目录名区分；旧缓存只读到一个文件时能被识别为不完整。
const assert = require('assert');
const FV = require('../lib/folder-videos');

// 1) 同一文件夹里 4 个大视频 + 3 个十几 MB 的短视频：一个都不能少
const rows = [
  { fid: '1', n: '秋日的清晨.mp4', pc: 'p1', s: 1399249593 },
  { fid: '2', n: '玩偶姐姐 (140).mp4', pc: 'p2', s: 39902615 },
  { fid: '3', n: '玩偶姐姐 (146).mp4', pc: 'p3', s: 15328465 },
  { fid: '4', n: '森林秘境 番外.mp4', pc: 'p4', s: 1858876563 },
  { fid: '5', n: '预告片.mp4', pc: 'p5', s: 10793388 },
  { fid: '6', n: '更多电视剧集下载请访问 高清剧集网官网（www.BTHDTV.com）.mp4', pc: 'p6', s: 500000000 },
  { fid: '7', n: '说明.txt', pc: 'p7', s: 100 },
];
const picked = FV.pickEpisodes(rows);
assert.strictEqual(picked.length, 5, '短视频要保留，广告/非视频要剔除');
assert.deepStrictEqual(picked.map((x) => x.pc).sort(), ['p1', 'p2', 'p3', 'p4', 'p5']);

// 2) 国漫「每集一个子目录」：同名文件用 WORLD-27 这类父目录名区分并按集号排序
const tree = [
  { fid: 'a', cid: 'd28', n: '完美世界 1080P.mkv', pc: 'pa', s: 561917787, parent: 'WORLD-28' },
  { fid: 'b', cid: 'd27', n: '完美世界 1080P.mkv', pc: 'pb', s: 561917787, parent: 'WORLD-27' },
  { fid: 'c', cid: 'd30', n: '完美世界 1080P.mkv', pc: 'pc', s: 561917787, parent: 'WORLD-30' },
  { fid: 'd', cid: 'd29', n: '完美世界 1080P.mkv', pc: 'pd', s: 561917787, parent: 'WORLD-29' },
];
const sorted = FV.pickEpisodes(tree);
assert.strictEqual(sorted.length, 4, '4 集都要在');
assert.strictEqual(FV.epNumOf(sorted[0]), 27, 'WORLD-27 应排第 1');
assert.deepStrictEqual(sorted.map((x) => FV.epNumOf(x)), [27, 28, 29, 30]);
const labelled = FV.labelEpisodes(sorted);
assert.strictEqual(new Set(labelled.map((x) => x.n)).size, 4, '同名视频必须用父目录名区分开');
assert.strictEqual(labelled[0].n, 'WORLD-27 · 完美世界 1080P.mkv');

// 3) 旧缓存不完整判断：1 个 549MB 的视频放在 51GB 的文件夹里 => 必须重拉
assert.strictEqual(FV.cacheIncomplete([{ n: 'A.Mortal\'s.Journey S01E01.mp4', pc: 'x', s: 549410227 }], 51668 * 1024 * 1024), true);
// 完整的 32 集（总大小接近文件夹体积） => 不用重拉
const full = Array.from({ length: 32 }, (_, i) => ({ n: 'S01E' + String(i + 1).padStart(2, '0') + '.mkv', pc: 'p' + i, s: 420 * 1024 * 1024 }));
assert.strictEqual(FV.cacheIncomplete(full, 32 * 420 * 1024 * 1024 + 20 * 1024 * 1024), false);
// 空缓存 => 要重拉
assert.strictEqual(FV.cacheIncomplete([], 10 * 1024 * 1024 * 1024), true);
// 只有一个电影文件，体积和文件夹大小对得上 => 不重拉
assert.strictEqual(FV.cacheIncomplete([{ n: '电影.mkv', pc: 'm', s: 5 * 1024 * 1024 * 1024 }], 5.05 * 1024 * 1024 * 1024), false);

// 4) 中文剧名直接贴集号：爱的多米诺01.mp4 也要能认出集号并按 1→24 排好
const dom = Array.from({ length: 24 }, (_, i) => ({ fid: 'd' + i, n: '爱的多米诺' + String(i + 1).padStart(2, '0') + '.mp4', pc: 'p' + i, s: 100 }));
const domRev = dom.slice().reverse();
const domSorted = FV.pickEpisodes(domRev);
assert.strictEqual(FV.epNumOf({ n: '爱的多米诺01.mp4' }), 1, '贴片名两位集号应认出第 1 集');
assert.deepStrictEqual(domSorted.slice(0, 3).map((x) => FV.epNumOf(x)), [1, 2, 3], '倒序返回时也要按集号从小到大排');
assert.strictEqual(FV.epNumOf({ n: '银翼杀手2049.mp4' }), null, '四位年份/片名数字不能误认成集号');

console.log('folder-videos PASS（短视频/多子目录/同名区分/缓存完整性均通过）');