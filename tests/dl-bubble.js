'use strict';
// 主动下载悬浮泡泡：只给当前账号主动点的下载；每日推荐/追更等系统任务不出现；
// 完成/失败的确认按记录保存；位置偏好按账号分桶并能跨刷新保存。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-dl-bubble-'));
process.env.HUB115_DB_DIR = tmp;

const UIPREFS = require('../lib/ui-prefs');
assert.deepStrictEqual(UIPREFS.get('u_a'), { dlBubble: null });
assert.strictEqual(UIPREFS.setDlBubble('u_a', { rx: 2, ry: -0.5 }).rx, 1, '越界坐标要夹到 1');
assert.strictEqual(UIPREFS.get('u_a').dlBubble.ry, 0, '越界坐标要夹到 0');
assert.strictEqual(UIPREFS.setDlBubble('u_b', { rx: '0.25', ry: '0.75' }).rx, 0.25);
assert.deepStrictEqual(UIPREFS.get('u_b').dlBubble, { rx: 0.25, ry: 0.75 }, '两个账号的位置要分开存');
assert.deepStrictEqual(UIPREFS.get('u_a').dlBubble, { rx: 1, ry: 0 }, '改 B 不能影响 A');
assert.strictEqual(UIPREFS.setDlBubble('u_a', { rx: 'x', ry: 0 }), null, '非法位置要拒绝');
assert.ok(fs.existsSync(path.join(tmp, 'ui-prefs.json')), '位置要落盘');

// profile 路由的每账号偏好读写
const profileRoutes = require('../lib/routes/profile')({
  currentUser: (req) => ({ id: req.uid }),
  progressUid: (req, me) => (me && me.id) || req.uid,
  PROG: {}, LIVE: {}, ownerName: () => '', ownerOf: () => ({}),
  isOwnerReq: () => false, isPrivateOwnerReq: () => false, NOTIF: {}, PRIVATE: null, UIPREFS,
});
const savedPrefP = profileRoutes['POST /api/ui-prefs']({ uid: 'u_api' }, null, { dlBubble: { rx: 0.2, ry: 0.8 } });

// 假 store：像真实 store.upsert 一样按 id 合并
const records = [];
const store = {
  all: () => records.slice().sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0)),
  upsert: (patch) => {
    const i = records.findIndex((x) => String(x.id) === String(patch.id));
    if (i >= 0) records[i] = { ...records[i], ...patch };
    else records.unshift({ ...patch, addedAt: patch.addedAt || Date.now() });
    return records.find((x) => String(x.id) === String(patch.id));
  },
};

let seq = 0;
const grabRoutes = require('../lib/routes/grab')({
  store,
  uidOf: (req) => (req && req.uid) || 'guest',
  PRIVATE: null,
  dupOf: () => null,
  findWithFix: async (q) => ({ items: [{ title: q, magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), hash: 'h-best', quality: '4K', size: 1024 }], corrected: null }),
  libIndex: () => ({}), DUP: { lookup: () => ({ level: 'none', hits: [] }) },
  S: { parseSize: () => 0 },
  C: { parse: (s) => ({ title: String(s || '') }) },
  site: { btDetail: async () => null },
  N: {
    offlineAdd: async () => ({ ok: true, hash: 'h-' + (++seq), name: '片' }),
    transferShare: async () => ({ ok: true }),
  },
  cloudCid: async () => 'cloud-1',
  previewOf: (r) => ({ name: r.title }),
  audit: () => {}, actorOf: () => 'tester', ipOf: () => '127.0.0.1',
});

(async () => {
  const reqMe = { uid: 'u_me' };
  const reqOther = { uid: 'u_other' };

  const savedPref = await savedPrefP;
  assert.strictEqual(savedPref.ok, true);
  assert.deepStrictEqual((await profileRoutes['GET /api/ui-prefs']({ uid: 'u_api' })).dlBubble, { rx: 0.2, ry: 0.8 });
  assert.strictEqual((await profileRoutes['GET /api/ui-prefs']({ uid: 'u_api2' })).dlBubble, null, '另一个账号读不到别人的位置');
  assert.strictEqual((await profileRoutes['POST /api/ui-prefs']({ uid: 'u_api' }, null, { dlBubble: {} })).ok, false);

  // 四个主动入口都要带 manual / manualUid
  const g = await grabRoutes['POST /api/grab'](reqMe, null, { magnet: 'magnet:?xt=urn:btih:' + 'b'.repeat(40), title: '主动入库' });
  assert.strictEqual(g.ok, true);
  const recG = store.all().find((x) => x.title === '主动入库');
  assert.strictEqual(recG.manual, true);
  assert.strictEqual(recG.manualUid, 'u_me');

  const gb = await grabRoutes['POST /api/grab-best'](reqMe, null, { q: '最佳片', force: true });
  assert.strictEqual(gb.ok, true);
  const recGb = store.all().find((x) => x.title === '最佳片');
  assert.strictEqual(recGb.manual, true, '自动挑最佳也要算主动下载');
  assert.strictEqual(recGb.manualUid, 'u_me');

  const pn = await grabRoutes['POST /api/play-now'](reqMe, null, { magnet: 'magnet:?xt=urn:btih:' + 'c'.repeat(40), title: 'AI入库并播', q: 'AI入库并播' });
  assert.strictEqual(pn.ok, true);
  const recPn = store.all().find((x) => x.title === 'AI入库并播');
  assert.strictEqual(recPn.manual, true);
  assert.strictEqual(recPn.manualUid, 'u_me');

  const pan = await grabRoutes['POST /api/grab-pan'](reqMe, null, { url: 'https://pan.example/s/abcdef', title: '转存片', force: true });
  assert.strictEqual(pan.ok, true);
  const recPan = store.all().find((x) => x.title === '转存片');
  assert.strictEqual(recPan.manual, true);
  assert.strictEqual(recPan.manualUid, 'u_me');

  // 清掉入口造的数据，换成可控状态夹具
  records.length = 0;
  const now = Date.now();
  const add = (o) => records.push({ manual: true, manualUid: 'u_me', title: o.id, ...o });
  add({ id: 'm-pending', state: 'pending', percent: 0, addedAt: now - 100 });
  add({ id: 'm-down', state: 'downloading', percent: 47, addedAt: now - 90 });
  add({ id: 'm-settle', state: 'settling', percent: 100, addedAt: now - 80 });
  add({ id: 'm-retry', state: 'settle_failed', settleTransient: true, failedAt: now - 1000, addedAt: now - 70 });
  add({ id: 'm-fail', state: 'dl_failed', failedAt: now - 500, settleError: '种子失效', addedAt: now - 60 });
  add({ id: 'm-fail-ack', state: 'dl_failed', failedAt: now - 500, bubbleFailAckAt: now - 100, addedAt: now - 50 });
  add({ id: 'm-fail-again', state: 'dl_failed', failedAt: now - 10, bubbleFailAckAt: now - 100, addedAt: now - 40 });
  add({ id: 'm-done-new', state: 'done', percent: 100, settledAt: now - 500, addedAt: now - 30 });
  add({ id: 'm-done-old', state: 'done', percent: 100, settledAt: now - 300000, addedAt: now - 20 });
  add({ id: 'm-done-ack', state: 'done', percent: 100, settledAt: now - 500, bubbleDoneAckAt: now - 100, addedAt: now - 10 });
  add({ id: 'sys-daily', state: 'downloading', percent: 20, auto: true, batch: 'b1', manual: false, manualUid: '', addedAt: now });
  add({ id: 'other-manual', state: 'downloading', percent: 30, manualUid: 'u_other', addedAt: now });
  records.push({ id: 'no-manual', state: 'downloading', percent: 80, manualUid: 'u_me', addedAt: now }); // 没有 manual:true 的旧/自动记录

  const bubble = await grabRoutes['GET /api/dl-bubble'](reqMe);
  assert.strictEqual(bubble.ok, true);
  assert.strictEqual(bubble.uid, 'u_me');
  const ids = bubble.items.map((x) => x.id);
  assert.deepStrictEqual(ids.sort(), ['m-done-new', 'm-down', 'm-fail', 'm-fail-again', 'm-pending', 'm-retry', 'm-settle'].sort());
  assert.strictEqual(ids.includes('sys-daily'), false, '每日推荐等系统自动任务不能出现');
  assert.strictEqual(ids.includes('other-manual'), false, '别人的主动下载不能出现');
  assert.strictEqual(ids.includes('no-manual'), false, '没有主动标记的记录不能出现');
  assert.strictEqual(ids.includes('m-fail-ack'), false, '已确认过的失败不再提示');
  assert.strictEqual(ids.includes('m-done-old'), false, '太久以前的完成不再重播动画');
  assert.strictEqual(ids.includes('m-done-ack'), false, '确认过的完成不再出现');
  assert.strictEqual(bubble.items.find((x) => x.id === 'm-settle').percent, 100, '归档中按 100% 显示');
  assert.strictEqual(bubble.items.find((x) => x.id === 'm-retry').phase, 'active', '自动重试中不报失败');
  assert.strictEqual(bubble.items.find((x) => x.id === 'm-fail').error, '种子失效');

  assert.deepStrictEqual((await grabRoutes['GET /api/dl-bubble'](reqOther)).items.map((x) => x.id), ['other-manual'], '另一个账号只看到自己的主动下载');

  // 归档中 → done：同一记录后续更新后，泡泡进入完成态；确认后不再出现
  store.upsert({ id: 'm-settle', state: 'done', percent: 100, settledAt: Date.now() });
  assert.strictEqual((await grabRoutes['GET /api/dl-bubble'](reqMe)).items.find((x) => x.id === 'm-settle').phase, 'done');
  const ackDone = await grabRoutes['POST /api/dl-bubble/ack'](reqMe, null, { ids: ['m-done-new', 'm-settle'], kind: 'done' });
  assert.strictEqual(ackDone.count, 2);
  const afterDone = (await grabRoutes['GET /api/dl-bubble'](reqMe)).items.map((x) => x.id);
  assert.strictEqual(afterDone.includes('m-done-new'), false);
  assert.strictEqual(afterDone.includes('m-settle'), false);

  // 别人不能确认我的失败记录；自己点失败泡泡后该条消失
  const ackOther = await grabRoutes['POST /api/dl-bubble/ack'](reqOther, null, { ids: ['m-fail'], kind: 'failed' });
  assert.strictEqual(ackOther.count, 0, '不能确认别人的记录');
  assert.strictEqual((await grabRoutes['GET /api/dl-bubble'](reqMe)).items.some((x) => x.id === 'm-fail'), true);
  const ackFail = await grabRoutes['POST /api/dl-bubble/ack'](reqMe, null, { ids: ['m-fail'], kind: 'failed' });
  assert.strictEqual(ackFail.count, 1);
  assert.strictEqual((await grabRoutes['GET /api/dl-bubble'](reqMe)).items.some((x) => x.id === 'm-fail'), false);

  console.log('dl-bubble tests passed');
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });