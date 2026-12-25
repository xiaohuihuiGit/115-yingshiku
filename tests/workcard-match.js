'use strict';
// 作品卡匹配回归：资源站模糊搜索返回的无关条目不能硬套成置顶作品卡。
const assert = require('assert');
const site = require('../lib/site');
const WC = require('../lib/workcard');

function mockList(cards) {
  const L = {
    title: cards.map((c) => c.title),
    name: cards.map((c) => c.name || ''),
    ename: cards.map((c) => c.ename || c.name || ''),
    year: cards.map((c) => c.year || 0),
    i: cards.map((c) => c.id),
    d: cards.map((c) => c.dir || 'tv'),
  };
  return { ok: true, search: { l: L } };
}

(async () => {
  const origSearch = site.search;
  const origDetail = site.detail;
  let detailCalls = 0;
  try {
    site.detail = async () => { detailCalls++; return { raw: '' }; };

    // 1) 资源站没有《爱的多米诺》，只返回一堆含“多米诺/爱”的无关作品 → 不能硬套《多米诺骨牌 1977》
    site.search = async () => mockList([
      { title: '多米诺骨牌', name: 'The Domino Principle', year: 1977, id: 'Xkdg', dir: 'mv' },
      { title: '多米诺的日子', name: 'Domino Day', year: 2024, id: 'yvjZ', dir: 'tv' },
      { title: '爱的根源', name: 'Grounded in Love', year: 2025, id: 'rRAm', dir: 'mv' },
    ]);
    const r1 = await WC.workcard('爱的多米诺');
    assert.strictEqual(r1.card, null, '无关作品不能当置顶作品卡');
    assert.deepStrictEqual(r1.seasons, []);
    assert.strictEqual(detailCalls, 0, '无匹配卡时不该去拉无关作品详情');

    // 2) 有精准同名作品时仍正常返回，并且同系列下拉只保留标题相关的作品
    site.search = async () => mockList([
      { title: '地球最后的夜晚', name: 'Long Day\'s Journey Into Night', year: 2018, id: 'C', dir: 'mv' },
      { title: '流浪地球2', name: 'The Wandering Earth II', year: 2023, id: 'B', dir: 'mv' },
      { title: '流浪地球', name: 'The Wandering Earth', year: 2019, id: 'A', dir: 'mv' },
    ]);
    const r2 = await WC.workcard('流浪地球');
    assert.strictEqual(r2.card.title, '流浪地球');
    assert.deepStrictEqual(r2.seasons.map((x) => x.name), ['流浪地球 2019', '流浪地球2 2023']);
    assert.ok(!r2.seasons.some((x) => /地球最后的夜晚/.test(x.name)), '无关的地球片不能混进系列下拉');

    // 3) 英文别名命中仍算相关，不能被误杀
    site.search = async () => mockList([
      { title: '多米诺骨牌', name: 'The Domino Principle', year: 1977, id: 'Xkdg', dir: 'mv' },
    ]);
    const r3 = await WC.workcard('Domino');
    assert.ok(r3.card && r3.card.title === '多米诺骨牌', '英文别名命中的作品卡应保留');
    const scoreUnrelated = WC._internal.scoreCard({ title: '多米诺骨牌', name: 'The Domino Principle', year: 1977 }, '爱的多米诺');
    assert.ok(scoreUnrelated <= 10, '完全无关的作品卡分数必须低于相关阈值');
  } finally {
    site.search = origSearch;
    site.detail = origDetail;
  }
  console.log('workcard-match PASS（相关度过滤 / 无匹配不硬套 / 同系列不混无关项 / 英文别名保留）');
})().catch((e) => { console.error(e); process.exit(1); });