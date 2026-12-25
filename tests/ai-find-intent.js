'use strict';
// AI 找片口语理解回归：
// 1) 长口语里的自言自语/填充词不能当片名；
// 2) “像功夫那样…但不要功夫”要识别相似片种子 + 否定排除，不再乱推动画/儿童片；
// 3) 多类型、地区、全家向筛选要硬过滤；忘词时不乱推 12 部。
const assert = require('assert');
const path = require('path');

const { createEngine, parseQuery } = require('../lib/ai-find');

// 1) 解析：截图原句
const shot = parseQuery('哦，我现在想看那个叫什么？嗯，就是我想看那些相当于功夫这类的武打片刺激一点的，但是我不是要看功夫。');
assert.strictEqual(shot.title, '', '口语壳不能残留成片名');
assert.ok(shot.types.includes('动作'), '武打片应映射为动作');
assert.ok(shot.moods.includes('刺激'), '刺激一点应识别为氛围');
assert.ok(shot.tags.includes('武侠'), '武打片应带武侠标签');
assert.strictEqual(shot.similarTo, '功夫', '“相当于功夫这类”应识别成相似片种子');
assert.ok(shot.excludeTitles.includes('功夫'), '“不是要看功夫”应进入排除片名');
assert.strictEqual(shot.form, 'movie', '武打片应偏电影，不要混进动画剧集');
assert.strictEqual(shot.descriptive, true);

// 2) 解析：常见口语/纠错
const forgot = parseQuery('我想看那个叫什么来着忘了');
assert.strictEqual(forgot.title, '', '忘词自言自语不是片名');
assert.strictEqual(forgot.descriptive, false);

const high = parseQuery('推荐几部高分悬疑片');
assert.strictEqual(high.title, '');
assert.ok(high.types.includes('悬疑'));
assert.strictEqual(high.ratingMin, 8);
assert.strictEqual(high.form, 'movie');

const hk = parseQuery('来点港片警匪枪战');
assert.ok(hk.types.includes('动作') && hk.types.includes('犯罪'));
assert.ok(hk.regions.includes('香港'));
assert.strictEqual(hk.form, 'movie');

const light = parseQuery('想看轻松一点的喜剧，别太烧脑');
assert.ok(light.types.includes('喜剧'));
assert.ok(light.moods.includes('轻松'));
assert.ok(light.excludeTypes.includes('悬疑'));
assert.ok(light.excludeMoods.includes('烧脑'));

// 3) 运行：假数据片库（不走网络）
const META = {
  '功夫 (2004)': { title: '功夫', year: '2004', types: ['喜剧', '动作', '犯罪'], region: '中国香港 中国大陆', rate: '7.8', isTv: false },
  '怒火·重案 (2021)': { title: '怒火·重案', year: '2021', types: ['动作', '犯罪'], region: '中国香港 中国大陆', rate: '7.2', isTv: false },
  '怒火·重案 (2021) 4K': { title: '怒火·重案', year: '2021', types: ['动作', '犯罪'], region: '中国香港 中国大陆', rate: '7.2', isTv: false },
  '唐探1900 (2025)': { title: '唐探1900', year: '2025', types: ['喜剧', '动作', '悬疑'], region: '中国大陆 中国香港', rate: '6.4', isTv: false },
  '迪迦奥特曼 (1996)': { title: '迪迦奥特曼', year: '1996', types: ['动作', '科幻', '儿童', '奇幻'], region: '日本', rate: '9.3', isTv: true },
  '指环王2 (2002)': { title: '指环王2', year: '2002', types: ['动作', '奇幻', '冒险'], region: '美国', rate: '9.2', isTv: false },
  '神兵小将1 上部 (2007)': { title: '神兵小将', year: '2007', types: ['动画', '奇幻', '儿童'], region: '中国大陆', rate: '9.1', isTv: true },
  '王牌保镖 (2017) 4K': { title: '王牌保镖', year: '2017', types: ['喜剧', '动作', '犯罪'], region: '美国 中国香港', rate: '7.2', isTv: false },
  '猎战狂徒 (2026) 4K': { title: '猎战狂徒', year: '2026', types: ['动作', '犯罪'], region: '中国大陆', rate: '5.3', isTv: false },
  '蜘蛛侠：平行宇宙 (2018) 4K': { title: '蜘蛛侠：平行宇宙', year: '2018', types: ['科幻', '动画', '动作'], region: '美国', rate: '8.6', isTv: false },
  'X特遣队：全员集结 (2021)': { title: 'X特遣队：全员集结', year: '2021', types: ['喜剧', '动作', '科幻', '冒险'], region: '美国', rate: '8.0', isTv: false },
  '疯狂动物城 (2016) 4K': { title: '疯狂动物城', year: '2016', types: ['动画', '喜剧', '冒险'], region: '美国', rate: '9.2', isTv: false },
  '流浪地球2 (2023) 4K': { title: '流浪地球2', year: '2023', types: ['科幻', '冒险', '灾难'], region: '中国大陆', rate: '8.3', isTv: false },
};
const SCRAPE = { get(name) { return META[name] || {}; } };
const items = Object.keys(META).map((name) => ({ name, dir: '电影' }));
const engine = createEngine({ SCRAPE });

(async () => {
  const r1 = await engine.run({ q: '哦，我现在想看那个叫什么？嗯，就是我想看那些相当于功夫这类的武打片刺激一点的，但是我不是要看功夫。', items });
  const names1 = (r1.items || []).map((x) => x.name);
  assert.ok(names1.length > 0, '应能给出推荐');
  assert.ok(!names1.some((n) => /^功夫\b/.test(n)), '不能把《功夫》本身推回来');
  assert.ok(names1.some((n) => /怒火·重案/.test(n)), '港产动作犯罪片应排进结果');
  assert.ok(!names1.some((n) => /迪迦奥特曼|神兵小将|指环王/.test(n)), '不能把奥特曼/动画/奇幻当功夫片');
  assert.strictEqual(names1.filter((n) => /怒火·重案/.test(n)).length, 1, '同一部片的多版本要去重');
  assert.ok(/避开了《功夫》/.test(r1.answer.text), '回答要明确说避开了《功夫》');
  assert.ok(r1.steps && r1.steps[0] && /像《功夫》那样/.test(r1.steps[0].detail), '理解步骤要显示相似片');

  const r2 = await engine.run({ q: '我想看那个叫什么来着忘了', items });
  assert.strictEqual((r2.items || []).length, 0, '完全没听出条件时不能乱推片');
  assert.ok(/没听出/.test(r2.answer.title), '应直接说没听出，而不是硬凑结果');

  const r3 = await engine.run({ q: '来点港片警匪枪战', items });
  const names3 = (r3.items || []).map((x) => x.name);
  assert.ok(names3.length > 0);
  assert.ok(names3.every((n) => /功夫|怒火·重案/.test(n)), '港片动作+犯罪只留港产且两个类型都沾边的片，美国合拍/只有动作的不要');
  assert.ok(!names3.some((n) => /王牌保镖|唐探1900|猎战狂徒|蜘蛛侠|X特遣队/.test(n)));

  const r4 = await engine.run({ q: '适合全家看的科幻片', items });
  const names4 = (r4.items || []).map((x) => x.name);
  assert.ok(names4.some((n) => /蜘蛛侠：平行宇宙/.test(n)), '全家向科幻要有动画科幻片');
  const iSpider = names4.findIndex((n) => /蜘蛛侠：平行宇宙/.test(n));
  const iSuicide = names4.findIndex((n) => /X特遣队/.test(n));
  assert.ok(iSuicide === -1 || iSpider < iSuicide, '暴力动作片不能排在动画科幻前面');

  console.log('ai-find-intent PASS（长口语/否定/相似片/忘词不乱推/多类型与地区过滤）');
})().catch((e) => { console.error(e); process.exit(1); });