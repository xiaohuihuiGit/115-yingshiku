// 片名清洗的回归测试：文件名里的年份、季号、画质必须和片名分开，
// 否则站点搜索会把「片名 + 年份」当整体去搜，一条都搜不到（曾导致英文剧刮削整条返回空）。
const S = require('../lib/scrape');

const cases = [
  // [输入文件名, 期望片名, 期望年份]
  ['Severance 2022', 'Severance', '2022'],
  ['The Bear 2022 1080P', 'The Bear', '2022'],
  ['Severance', 'Severance', ''],
  ['1917', '1917', ''],                                // 整名就是数字，不能被当成「末尾年份」摘掉
  ['1917 (2019) 1080P', '1917', '2019'],
  ['少年歌行 (2022) S01 4K', '少年歌行', '2022'],
  ['长安三万里 (2023) 4K.mkv', '长安三万里', '2023'],
  ['Succession S03 1080P', 'Succession', ''],
  ['熊出没·重启未来 (2025) 1080P', '熊出没·重启未来', '2025'],
];

let pass = 0, fail = 0;
for (const [input, wantTitle, wantYear] of cases) {
  const got = S.splitName(input);
  const ok = got.title === wantTitle && got.year === wantYear;
  if (ok) pass++;
  else {
    fail++;
    console.log(`FAIL  ${JSON.stringify(input)} → 实际 ${JSON.stringify(got)}，期望 title=${JSON.stringify(wantTitle)} year=${JSON.stringify(wantYear)}`);
  }
}

// 片名不能被清空（空片名会让后续所有站点都搜不到东西）
for (const [input] of cases) {
  if (!S.splitName(input).title) { console.log('FAIL  片名被清空:', input); fail++; }
}

console.log(fail ? `scrape-name FAIL（${pass} 通过 / ${fail} 失败）` : `scrape-name PASS（${pass} 条）`);
process.exit(fail ? 1 : 0);
