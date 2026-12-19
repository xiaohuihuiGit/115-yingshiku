'use strict';
// 字幕站匹配回归：中文片名 + 英文整季包要能认出来，并且能按集挑对文件。
const assert = require('assert');
const O = require('../lib/subtitle-online');

const video = '护工不是人 第一季 S01E01.mkv';
const meta = O.parseMeta(video, '护工不是人 第一季', '');
const media = { id: '5116197865', title: '护工不是人 第一季', year: 2026, type: 'tv' };
const cands = [{
  id: '3754291544', format: 'ass', release: 'Ann.Droid.S01.1080p.HEVC.x265-MeGusta.Chs&Eng',
  text: '简体中文 中英双语 ASS 1080P',
}];
const best = O.pickCandidate(cands, video, meta, media);
assert(best, '整季包候选应被选中');
assert.strictEqual(best.id, '3754291544');

const wrongSeason = O.pickCandidate([{
  id: 'x', format: 'ass', release: 'Some.Show.S02.1080p.WEB-DL.x265', text: '中英双语 ASS',
}], video, meta, media);
assert.strictEqual(wrongSeason, null, '跨季候选不能选中');

const files = ['01', '02', '03', '04', '05', '06'].map((e) => ({
  path: 'x' + e, name: 'Ann.Droid.S01E' + e + '.1080p.HEVC.x265-MeGusta.Chs&Eng.ass', size: 1000 + Number(e),
}));
for (const e of ['01', '02', '06']) {
  const hit = O.pickEpisodeFile(files, '护工不是人 第一季 S01E' + e + '.mkv');
  assert(hit, '应匹配到第 ' + e + ' 集');
  assert(hit.name.includes('S01E' + e), '挑出来的是第 ' + e + ' 集：' + hit.name);
}
assert.strictEqual(O.pickEpisodeFile(files, '护工不是人 第一季 S01E09.mkv'), null, '包里没有第9集时不能乱配一集');

console.log('subtitle-online OK');