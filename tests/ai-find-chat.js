'use strict';
// AI 找片解析与账号对话记录回归：
// 1) 演员+片名、年份片名、寒暄/天气闸门解析正确；
// 2) 对话记录按账号隔离，同一个 turnId 重试不重复开新对话。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-ai-chat-'));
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

const { parseQuery, _internal } = require('../lib/ai-find');
const AI_CHAT = require('../lib/ai-chat-store');

// 1) 演员 + 具体片名：片名不能被演员名覆盖
const cc = parseQuery('成龙的警察故事');
assert.strictEqual(cc.kind, 'person');
assert.strictEqual(cc.personHint, '成龙');
assert.strictEqual(cc.workHint, '警察故事');
assert.strictEqual(cc.title, '警察故事');

// 类型词同时是片名（周星驰的功夫）：保留 workHint 给人物作品核对
const gongfu = parseQuery('周星驰的功夫');
assert.strictEqual(gongfu.personHint, '周星驰');
assert.strictEqual(gongfu.workHint, '功夫');
assert.notStrictEqual(gongfu.title, '周星驰', '片名不能被演员名反过来覆盖');

// 只有演员 + 类型：没有具体片名，按演员代表作推
const tv = parseQuery('杨幂的电视剧');
assert.strictEqual(tv.kind, 'person');
assert.strictEqual(tv.personHint, '杨幂');
assert.strictEqual(tv.workHint, '');
assert.strictEqual(tv.form, 'tv');

const action = parseQuery('成龙的动作电影');
assert.strictEqual(action.personHint, '成龙');
assert.strictEqual(action.workHint, '动作');
assert.strictEqual(action.form, 'movie');
assert.ok(action.types.includes('动作'));

// 演员名直接接书名号
const quotedPerson = parseQuery('成龙《警察故事》');
assert.strictEqual(quotedPerson.personHint, '成龙');
assert.strictEqual(quotedPerson.title, '警察故事');
assert.strictEqual(quotedPerson.workHint, '警察故事');

// 2) 四位年份片名不能被当成年份条件剥掉
for (const q of ['2046', '2046 电影', '《2046》', '1917 电影']) {
  const p = parseQuery(q);
  assert.ok(/^(?:19|20)\d{2}$/.test(p.title), q + ' 应保留年份片名，实际：' + p.title);
  assert.strictEqual(p.yearMin, 0, q + ' 不应被当成年份筛选');
  assert.strictEqual(p.yearMax, 0, q + ' 不应被当成年份筛选');
}
assert.strictEqual(parseQuery('2046 电影').form, 'movie');
assert.strictEqual(parseQuery('猎鹰1949').title, '猎鹰1949');
assert.strictEqual(parseQuery('请回答1988').title, '请回答1988');

// 真正的年份条件仍生效
const y = parseQuery('2024年的科幻电影');
assert.strictEqual(y.yearMin, 2024);
assert.strictEqual(y.yearMax, 2024);
assert.strictEqual(y.form, 'movie');
assert.ok(y.types.includes('科幻'));

// 3) 寒暄/天气闸门：闲聊不硬找片，片名里含“你好”也不误拦
assert.strictEqual(_internal.detectChatIntent('你好').type, 'greeting');
assert.strictEqual(_internal.detectChatIntent('明天会下雨吗').type, 'weather');
assert.strictEqual(_internal.detectChatIntent('谢谢你').type, 'thanks');
assert.strictEqual(_internal.detectChatIntent('燕双鹰的电视剧'), null);
assert.strictEqual(_internal.detectChatIntent('你好，李焕英'), null, '片名里有“你好”不能被当寒暄');

// 3.5) 自然口语外包装：嗯/那/呢/怎么样/帮我看看 不能混进片名，也不能误伤真片名
const nlDom = parseQuery('嗯，那神兵小将呢？');
assert.strictEqual(nlDom.title, '神兵小将', '口语问句应还原出核心片名「神兵小将」');
assert.strictEqual(_internal.detectChatIntent('嗯，那神兵小将呢？'), null, '带片名的口语问句不能当闲聊拦掉');
for (const q of ['那神兵小将呢', '神兵小将呢？', '那个 神兵小将 怎么样', '请问神兵小将好看吗', '帮我看看神兵小将', '我现在想看神兵小将']) {
  assert.strictEqual(parseQuery(q).title, '神兵小将', q + ' 应还原为首片名 神兵小将，实际：' + parseQuery(q).title);
}
const nlGongfu = parseQuery('嗯，那周星驰的功夫呢？');
assert.strictEqual(nlGongfu.personHint, '周星驰');
assert.strictEqual(nlGongfu.workHint, '功夫');
for (const q of ['那山那人那狗', '那山那人那狗呢', '那个男人来自地球呢', '那些年我们一起追的女孩呢']) {
  const want = q.replace(/呢$/, '');
  assert.strictEqual(parseQuery(q).title, want, q + ' 是完整片名，开头“那”不能被误删');
}
assert.strictEqual(parseQuery('《你好，李焕英》呢？').title, '你好 李焕英', '书名号里的片名不能被口语清理误伤');
assert.strictEqual(parseQuery('《神兵小将》呢？').title, '神兵小将');
const nl2046 = parseQuery('2046电影呢');
assert.strictEqual(nl2046.title, '2046');
assert.strictEqual(nl2046.form, 'movie');
const nlYear = parseQuery('那2024年的科幻电影呢');
assert.strictEqual(nlYear.yearMin, 2024);
assert.strictEqual(nlYear.form, 'movie');

// 4) 对话记录：账号隔离 + 同一 turnId 重试不重复新建
const first = AI_CHAT.saveTurn('u_a', '', '燕双鹰的电视剧', { ok: true, msg: '第一版' }, 't_retry_1');
assert.ok(first && first.conversation && first.conversation.id);
assert.ok(!path.basename(AI_CHAT.fileOf('u_a')).includes('u_a'), '文件名不能直接暴露账号 uid');
const retry = AI_CHAT.saveTurn('u_a', '', '燕双鹰的电视剧', { ok: true, msg: '重试版' }, 't_retry_1');
assert.strictEqual(retry.conversation.id, first.conversation.id, '同一个 turnId 重试要复用原对话');
assert.strictEqual(AI_CHAT.list('u_a').length, 1, '同一个 turnId 重试不能多出一条对话');
const convA = AI_CHAT.get('u_a', first.conversation.id);
assert.strictEqual(convA.turns.length, 1);
assert.strictEqual(convA.turns[0].result.msg, '重试版', '重试结果应覆盖旧结果');

// 同一个对话追加新的一轮
const second = AI_CHAT.saveTurn('u_a', first.conversation.id, '猎鹰1949', { ok: true, msg: '第二问' }, 't_retry_2');
assert.strictEqual(second.conversation.id, first.conversation.id);
assert.strictEqual(AI_CHAT.get('u_a', first.conversation.id).turns.length, 2);

// 其他账号看不到、也改不到 u_a 的记录
assert.strictEqual(AI_CHAT.list('u_b').length, 0);
assert.strictEqual(AI_CHAT.get('u_b', first.conversation.id), null);
AI_CHAT.saveTurn('u_b', '', '庆余年', { ok: true, msg: 'B 的记录' }, 't_b_1');
assert.strictEqual(AI_CHAT.list('u_b').length, 1);
assert.strictEqual(AI_CHAT.list('u_a').length, 1);
assert.strictEqual(AI_CHAT.get('u_a', first.conversation.id).turns.length, 2, 'B 写记录不能影响 A');

// 删除 / 清空只动自己账号
AI_CHAT.remove('u_b', AI_CHAT.list('u_b')[0].id);
assert.strictEqual(AI_CHAT.list('u_b').length, 0);
assert.strictEqual(AI_CHAT.list('u_a').length, 1);
AI_CHAT.clear('u_a');
assert.strictEqual(AI_CHAT.list('u_a').length, 0);

console.log('ai-find-chat PASS（片名解析 / 年份片名 / 寒暄闸门 / 对话隔离与幂等）');
fs.rmSync(tmp, { recursive: true, force: true });