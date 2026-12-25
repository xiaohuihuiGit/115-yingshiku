'use strict';
// 每日推荐 B 方案回归：
// 1) 保留天数（默认 1 天，可调 1–30，按批次到期才算清）
// 2) 当天失败自动重试状态（最多 3 次、隔 1 小时，生成预览不覆盖，成功清零）
// 3) 不感兴趣（这部不再推 + 同类型软降权 + 立刻从清单移除 + 落盘）
// 4) 推荐卡状态（已入库 / 下载中 / 未下载 / 没下成）
// 5) 推荐理由人话 + 缺体积的种子不再被当成不可用
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-daily-b-test-'));
fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
['paths.js', 'backup.js', 'json-safe.js', 'daily.js'].forEach((f) => {
  fs.copyFileSync(path.join(__dirname, '..', 'lib', f), path.join(tmp, 'lib', f));
});
const DAY = require(path.join(tmp, 'lib', 'daily.js'));

/* ---------- 保留天数 ---------- */
let st = DAY.settings();
assert.strictEqual(st.keepDays, 1, '保留天数默认 1 天');
st = DAY.settings({ keepDays: 3 });
assert.strictEqual(st.keepDays, 3, '保留天数可调到 3 天');
st = DAY.settings({ hour: 6 });
assert.strictEqual(st.keepDays, 3, '改其它设置不能把保留天数冲回默认');
assert.strictEqual(DAY.settings({ keepDays: 0 }).keepDays, 1, '小于 1 夹到 1');
assert.strictEqual(DAY.settings({ keepDays: 99 }).keepDays, 30, '大于 30 夹到 30');
assert.strictEqual(DAY.settings({ keepDays: 'abc' }).keepDays, 1, '非数字回默认 1');
assert.strictEqual(DAY.settings({ keepDays: 1 }).keepDays, 1);

assert.strictEqual(DAY.shouldPurgeBatch('2026-12-24', 1, '2026-12-25'), true, '保留 1 天：昨天那批今天清');
assert.strictEqual(DAY.shouldPurgeBatch('2026-12-25', 1, '2026-12-25'), false, '当天的批次不清');
assert.strictEqual(DAY.shouldPurgeBatch('2026-12-24', 3, '2026-12-25'), false, '保留 3 天：昨天那批还没到期');
assert.strictEqual(DAY.shouldPurgeBatch('2026-12-22', 3, '2026-12-25'), true, '保留 3 天：12-22 那批到期要清');

/* ---------- 失败自动重试状态 ---------- */
DAY.saveRun({ batch: '2026-12-25', status: 'error', error: '探针失败' });
let rt = DAY.get().retry;
assert.strictEqual(rt.attempts, 1, '第一次失败记 1 次');
assert.ok(rt.nextAt > Date.now() + 55 * 60 * 1000, '失败后约 1 小时再重试');
assert.strictEqual(DAY.get().lastRun.attempts, 1);
DAY.saveRun({ batch: '2026-12-25', status: 'error', error: '探针失败' });
assert.strictEqual(DAY.get().retry.attempts, 2, '第二次失败记 2 次');
DAY.saveRun({ batch: '2026-12-25', status: 'error', error: '探针失败' });
assert.strictEqual(DAY.get().retry.attempts, 3, '第三次失败记 3 次');
assert.strictEqual(DAY.get().retry.nextAt, 0, '3 次用完不再自动重试');
// 「生成今日推荐」只是预览（planOnly），不能把失败重试状态冲掉
DAY.saveRun({ batch: '2026-12-25', status: 'done', planOnly: true });
assert.strictEqual(DAY.get().retry.attempts, 3, '预览不覆盖失败重试状态');
// 新的一天重新计数，成功一次清零
DAY.saveRun({ batch: '2026-12-26', status: 'error' });
assert.strictEqual(DAY.get().retry.attempts, 1, '换一天重新从 1 开始');
DAY.saveRun({ batch: '2026-12-26', status: 'done' });
assert.strictEqual(DAY.get().retry, null, '成功一次后重试状态清零');

/* ---------- 不感兴趣 ---------- */
DAY.setPlan([{ name: '测试片' }, { name: '另一部' }], { batch: '2026-12-26' });
assert.strictEqual(DAY.disliked('测试片'), false);
DAY.dislike('测试片', { dir: '电影', genres: ['喜剧'] });
assert.strictEqual(DAY.disliked('测试片'), true, '点过不感兴趣的片要记住');
assert.strictEqual(DAY.disliked('另一部'), false);
const ds = DAY.dislikeStats();
assert.strictEqual(ds.dirs['电影'], 1);
assert.strictEqual(ds.genres['喜剧'], 1);
assert.strictEqual(DAY.dislikePenalty('电影', ['喜剧']), 5, '同分类 + 同题材软降权');
assert.strictEqual(DAY.dislikePenalty('电影', ['动作']), 2, '只同分类降一点');
assert.strictEqual(DAY.removePlanItem('测试片'), 1, '点了立刻从当前清单移除');
assert.strictEqual(DAY.get().plan.items.length, 1);

/* ---------- 落盘重载不丢 ---------- */
DAY.settings({ keepDays: 4 });
DAY.reload();
assert.strictEqual(DAY.settings().keepDays, 4, '重载后保留天数还在');
assert.strictEqual(DAY.disliked('测试片'), true, '重载后不感兴趣还在');

/* ---------- 推荐卡状态 ---------- */
const ST = require('../lib/daily-status');
const plan = {
  batch: '2026-12-25',
  items: [
    { name: '无名之辈：意义非凡 1080P' },
    { name: '流人 第六季 S06 1080P' },
    { name: '异国日记 S01 1080P' },
    { name: '没下载的' },
  ],
};
const recs = [
  { auto: true, batch: '2026-12-25', pText: '无名之辈：意义非凡 1080P', state: 'done', moved: true },
  { auto: true, batch: '2026-12-25', pText: '流人 第六季 S06 1080P', state: 'downloading' },
  { auto: true, batch: '2026-12-25', pText: '异国日记 S01 1080P', state: 'failed' },
  { auto: true, batch: '2026-12-24', pText: '没下载的', state: 'done', moved: true },
];
const decorated = ST.decoratePlan(plan, recs, DAY.recoKey, '2026-12-25');
assert.strictEqual(decorated.items[0].statusLabel, '已入库');
assert.strictEqual(decorated.items[1].statusLabel, '下载中');
assert.strictEqual(decorated.items[2].statusLabel, '没下成');
assert.strictEqual(decorated.items[3].statusLabel, '未下载');

/* ---------- 推荐理由（人话） ---------- */
const R = require('../lib/daily-reason');
const r1 = R.reasonFor(
  { dir: '电影', douban: 8.8, rep: { verdict: 'good', reason: '评论说好看' }, watch: { watched: 1, unseen: 2 } },
  { watchSeeds: { 电影: { name: '测试片 (2020) 1080P' } }, year: 2026 }
);
assert.ok(/1 人看过/.test(r1.short), '看过人数写进短理由');
assert.ok(/看过《测试片》/.test(r1.long), '完整理由说清看过什么');
assert.ok(/评论说好看/.test(r1.long), '完整理由带上口碑');
const r2 = R.reasonFor({ dir: '电影', onShow: true }, {});
assert.strictEqual(r2.short, '正在热映');
const r3 = R.reasonFor({ dir: '剧集' }, { watchSeeds: { 剧集: { name: '某剧' } } });
assert.ok(/爱看的剧集/.test(r3.short), '没别的信号时用观看分类兜底');

/* ---------- 清理时「正在看」的宽松匹配 ---------- */
const WATCH = require('../lib/watch-profile');
assert.strictEqual(
  WATCH.baseKeyOf('异国日记 第01集 1080P'),
  WATCH.keyOf('异国日记 (2024) S01 1080P'),
  '带「第01集」的播放进度能和整季片名对齐'
);
assert.strictEqual(WATCH.episodeTailMatch('异国日记', '异国日记第01集'), true);
assert.strictEqual(WATCH.episodeTailMatch('某片', '某片2'), false, '续集不能被当成同一部');

/* ---------- 缺体积结果的可用判断 ---------- */
const PICK = require('../lib/daily-pick');
assert.strictEqual(PICK.usable({ magnet: 'magnet:?xt=urn:btih:abc', size: 0 }), true, '缺体积不能当没种子');
assert.strictEqual(PICK.usable({ magnet: 'magnet:?xt=urn:btih:abc' }), true);
assert.strictEqual(PICK.usable({ magnet: 'magnet:?xt=urn:btih:abc', size: 512 * 1024 }), false, '已知太小的样片仍要挡');
assert.strictEqual(PICK.usable({ siteId: '123', size: 5 * 1024 ** 3 }), true, '只有资源页 id 也算可用');
assert.strictEqual(PICK.usable({ magnet: 'm', kind: 'pan' }), false, '网盘结果不算种子');
assert.strictEqual(PICK.usable({ magnet: 'm', sub: '预告' }), false, '预告不算正片');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('daily-b-plan PASS');