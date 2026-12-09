'use strict';
// 下载守卫回归：没有完全同名时不自动开下；115 任务没删掉时不抹本地记录。
const assert = require('assert');
const build = require('../lib/routes/grab');
const C = require('../lib/classify');

const queue = [{ id: 'rec1', hash: 'h1', title: '测试片', state: 'downloading', percent: 0 }];
let adds = 0;
let removes = 0;
const store = {
  all: () => queue.slice(),
  remove: (id) => { const i = queue.findIndex((x) => String(x.id) === String(id)); if (i >= 0) { queue.splice(i, 1); removes++; } },
  upsert: (rec) => { const i = queue.findIndex((x) => String(x.id) === String(rec.id)); if (i >= 0) queue[i] = { ...queue[i], ...rec }; else queue.push(rec); return rec; },
};

const deps = {
  dupOf: () => null,
  findWithFix: async () => ({
    items: [{ title: '别的片子.2024.1080p.WEB-DL', kind: 'magnet', magnet: 'magnet:?xt=urn:btih:abc', hash: 'abc', size: 0, seeders: 0 }],
    corrected: null,
  }),
  libIndex: () => ({}),
  DUP: { lookup: () => ({ level: 'none', hits: [] }) },
  N: {
    offlineAdd: async () => { adds++; return { ok: true, hash: 'abc' }; },
    offlineClear: async () => false,
  },
  site: { btDetail: async () => null },
  store,
  previewOf: () => ({ name: '测试片', dir: '电影' }),
  allOfflineTasks: async () => [{ hash: 'h1', status: 1 }],
  DAY: { untrack: () => {} },
  markLiveDirty: () => {},
  audit: () => {},
  actorOf: () => 'test',
  ipOf: () => '127.0.0.1',
  C,
  S: { parseSize: () => 0 },
};

(async () => {
  const routes = build(deps);

  // 1) 没有完全同名：返回 needConfirm，且不提交 115
  const g = await routes['POST /api/grab-best']({ headers: {} }, {}, { q: '去你的鸟2026' });
  assert.strictEqual(g.ok, false, '没有完全同名时不能直接下载');
  assert.strictEqual(g.needConfirm, true, '应该要求确认');
  assert.strictEqual(adds, 0, '确认前不能调用 offlineAdd');

  // 2) 115 离线任务还在跑、删除失败：保留本地队列记录
  const fail = await routes['POST /api/queue/remove']({ headers: {} }, {}, { id: 'rec1' });
  assert.strictEqual(fail.ok, false, '任务没删掉不能假装成功');
  assert.strictEqual(fail.kept, true, '应该保留记录');
  assert.strictEqual(store.all().length, 1, '队列记录不能被抹掉');

  // 3) 用户明确选择只移除本地记录：才允许 force 删除
  const forced = await routes['POST /api/queue/remove']({ headers: {} }, {}, { id: 'rec1', force: true });
  assert.strictEqual(forced.ok, true, '明确 force 后才允许移除');
  assert.strictEqual(store.all().length, 0, 'force 后本地记录应移除');
  assert.strictEqual(removes, 1, '只应移除一次');

  console.log('grab-guard PASS（3 项）');
})().catch((e) => { console.error(e); process.exit(1); });
