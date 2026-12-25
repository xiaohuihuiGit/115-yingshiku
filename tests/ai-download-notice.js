'use strict';
// AI 找片「入库完成通知」回归：
// 1) 片名对齐：神兵小将 → 神兵小将1 上部 (2007)，爱的多米诺 → 同名条目；
// 2) 下载完成写回同一条对话、同一账号隔离、重复通知幂等；
// 3) 老对话打开对账片库，只补一次可播放消息。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-ai-notice-'));
const db = path.join(tmp, 'db');
const cfg = path.join(tmp, 'config');
fs.mkdirSync(db, { recursive: true });
fs.mkdirSync(cfg, { recursive: true });

const pathsPath = require.resolve('../lib/paths');
require.cache[pathsPath] = {
  id: pathsPath, filename: pathsPath, loaded: true,
  exports: {
    DIRS: { db, config: cfg },
    p: (kind, name) => path.join(kind === 'config' ? cfg : db, name || ''),
  },
};

const AI_CHAT = require('../lib/ai-chat-store');
const AI_NOTICE = require('../lib/ai-notice');

const metaOf = (name) => (/神兵小将/.test(name) ? { year: 2007, rate: '9.1', types: ['动画', '奇幻'] } : { year: 2014, types: ['剧情'] });

// 1) 片名对齐
const lib = [
  { id: 'sb1', name: '神兵小将1 上部 (2007)', dir: '剧集', time: 20 },
  { id: 'sb2', name: '神兵小将2', dir: '剧集', time: 10 },
  { id: 'dom', name: '爱的多米诺', dir: '剧集', time: 11 },
];
assert.strictEqual(AI_NOTICE.matchLibraryItem(lib, '神兵小将').id, 'sb1', '神兵小将应优先对上最新的上部条目');
assert.strictEqual(AI_NOTICE.matchLibraryItem(lib, '爱的多米诺').id, 'dom');
assert.strictEqual(AI_NOTICE.matchLibraryItem(lib, '完全无关的片子'), null);
assert.deepStrictEqual(AI_NOTICE.pendingTitles({
  miss: { title: '神兵小将' },
  actions: [{ type: 'now', title: '神兵小将' }, { type: 'want', title: '神兵小将' }],
}), ['神兵小将']);

// 2) 下载完成通知写回同一轮对话
const first = AI_CHAT.saveTurn('u_a', '', '神兵小将', {
  ok: true, miss: { title: '神兵小将' }, actions: [{ type: 'now', title: '神兵小将' }],
}, 't_a_1');
const cid = first.conversation.id;
const rec = {
  id: 'hash_sb', hash: 'hash_sb', fid: '3591849477440276030',
  finalName: '神兵小将1 上部 (2007)', dir: '剧集',
  aiUid: 'u_a', aiCid: cid, aiTurnId: 't_a_1', aiTitle: '神兵小将',
};
const n1 = AI_NOTICE.notify(rec, {}, { chat: AI_CHAT, metaOf });
assert.ok(n1.ok && n1.added, '第一次完成通知应追加成功');
let conv = AI_CHAT.get('u_a', cid);
assert.strictEqual(conv.turns.length, 2);
const up = conv.turns[1];
assert.strictEqual(up.kind, 'update');
assert.strictEqual(up.q, '');
assert.strictEqual(up.forTurnId, 't_a_1');
assert.strictEqual(up.title, '神兵小将');
assert.strictEqual(up.result.updateKind, 'download');
assert.ok(up.result.answer.text.includes('神兵小将1 上部 (2007)'), '正文要说明实际入库名');
assert.strictEqual(up.result.items[0].id, '3591849477440276030');
assert.strictEqual(up.result.items[0].dir, '剧集');
assert.strictEqual(up.result.items[0].year, 2007);
assert.strictEqual(up.result.miss, null);
assert.deepStrictEqual(up.result.actions, []);
// 对话列表仍按「用户问了几轮」计数，并带最新一条通知摘要
const sum = AI_CHAT.list('u_a')[0];
assert.strictEqual(sum.turns, 1, '入库通知不算一轮用户提问');
assert.strictEqual(sum.lastQ, '神兵小将');
assert.ok(sum.lastUpdate.includes('神兵小将'));

// 重复通知（同 key 或同 forTurnId+片名）不重复追加
const n2 = AI_NOTICE.notify(rec, {}, { chat: AI_CHAT, metaOf });
assert.ok(n2.ok && !n2.added, '重复通知应幂等');
assert.strictEqual(AI_CHAT.get('u_a', cid).turns.length, 2);
// 对账当前片库也不应重复补
const rec2 = AI_NOTICE.reconcile(AI_CHAT.get('u_a', cid), 'u_a', lib, { chat: AI_CHAT, metaOf });
assert.strictEqual(rec2.turns.length, 2, '下载通知已写过，对账不能再补一条');

// 3) 老对话没有下载通知：打开时按当前片库补一条
const old = AI_CHAT.saveTurn('u_a', cid, '爱的多米诺', {
  ok: true, miss: { title: '爱的多米诺' }, actions: [{ type: 'now', title: '爱的多米诺' }],
}, 't_a_2');
assert.strictEqual(old.conversation.turns.length, 3);
const rec3 = AI_NOTICE.reconcile(AI_CHAT.get('u_a', cid), 'u_a', lib, { chat: AI_CHAT, metaOf });
assert.strictEqual(rec3.turns.length, 4, '对账后应补一条入库消息');
const up3 = rec3.turns[3];
assert.strictEqual(up3.kind, 'update');
assert.strictEqual(up3.forTurnId, 't_a_2');
assert.strictEqual(up3.result.items[0].id, 'dom');
// 再次对账不重复
const rec4 = AI_NOTICE.reconcile(AI_CHAT.get('u_a', cid), 'u_a', lib, { chat: AI_CHAT, metaOf });
assert.strictEqual(rec4.turns.length, 4);
// 库里仍然没有的片不补
const noHit = AI_CHAT.saveTurn('u_a', cid, '还没下载的片', {
  ok: true, miss: { title: '还没下载的片' }, actions: [{ type: 'now', title: '还没下载的片' }],
}, 't_a_3');
const rec5 = AI_NOTICE.reconcile(noHit.conversation, 'u_a', lib, { chat: AI_CHAT, metaOf });
assert.strictEqual(rec5.turns.length, 5, '片库没有的片不能被误判成已入库');

// 4) 账号隔离：别的账号读不到、也写不进 u_a 的对话
assert.strictEqual(AI_CHAT.get('u_b', cid), null);
const cross = AI_CHAT.appendUpdate('u_b', cid, { key: 'x', forTurnId: 't_a_1', title: '神兵小将', result: AI_NOTICE.noticeResult('神兵小将', lib[0]) });
assert.ok(!cross.ok && !cross.added, '跨账号追加必须失败');
assert.strictEqual(AI_CHAT.get('u_a', cid).turns.length, 5);

console.log('ai-download-notice PASS（片名对齐 / 入库通知幂等 / 老对话对账 / 账号隔离）');
fs.rmSync(tmp, { recursive: true, force: true });