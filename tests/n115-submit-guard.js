'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'n115-submit-'));
const cookie = path.join(temp, 'cookie.json');
fs.mkdirSync(path.join(temp, 'db'), { recursive: true });
fs.writeFileSync(cookie, JSON.stringify({ uid: 'u1', cid: 'c1', seid: 's1' }), 'utf8');
process.env.HUB115_COOKIE_PATH = cookie;
process.env.HUB115_DB_DIR = path.join(temp, 'db');

const N = require('../lib/n115');
const SF = require('../lib/single-flight');
const OB = require('../lib/submit-outbox');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let addCalls = 0;
let shareCalls = 0;
let failAdd = false;
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
global.fetch = async (url) => {
  const u = String(url);
  await sleep(120);
  if (/ct=offline&ac=space/.test(u)) return json({ sign: 's1', time: 1 });
  if (/add_task_url/.test(u)) {
    if (failAdd) throw new Error('network down');
    addCalls++;
    return json({ state: true, info_hash: 'h1', name: '测试' });
  }
  if (/share\/receive/.test(u)) { shareCalls++; return json({ state: true }); }
  return json({ state: true });
};

(async () => {
  try {
    const magnet = 'magnet:?xt=urn:btih:ABC';
    SF._clear();
    addCalls = 0;

    // 同一链接并发：只允许一个真正提交
    const p1 = N.offlineAdd(magnet);
    const second = await N.offlineAdd(magnet);
    const first = await p1;
    assert.strictEqual(first.ok, true, '第一次应成功');
    assert.strictEqual(second.busy, true, '第二次应 busy');
    assert.strictEqual(second.recent, undefined, '并发时不应标成近期重复');
    assert.strictEqual(addCalls, 1, '同一链接只应调用一次提交');

    // 成功后再次提交：60 秒近期记录拦住
    const third = await N.offlineAdd(magnet);
    assert.strictEqual(third.ok, false, '成功后立刻再提交应被拦');
    assert.strictEqual(third.recent, true, '应标成近期已提交');
    assert.strictEqual(addCalls, 1, '近期拦住时不应再调提交');

    // 清掉近期记录后允许重新提交（模拟用户确认旧任务已删）
    SF._clear();
    OB.clear();
    const fourth = await N.offlineAdd(magnet);
    assert.strictEqual(fourth.ok, true, '清掉近期记录后应允许');
    assert.strictEqual(addCalls, 2, '重新提交应再调一次');

    // 网络断在回程：第一次抛错，第二次应被「结果未知」拦住，不能盲目重发
    SF._clear();
    OB.clear();
    failAdd = true;
    const bad = 'magnet:?xt=urn:btih:BAD';
    await assert.rejects(() => N.offlineAdd(bad), /network down/);
    const unknown = await N.offlineAdd(bad);
    assert.strictEqual(unknown.ok, false, '结果未知后应拦住');
    assert.strictEqual(unknown.recent, true, '应标成近期结果未知');
    assert.ok(/结果未知/.test(unknown.msg), '提示应说明结果未知');
    failAdd = false;

    // 同一分享、不同目标目录：应互不阻塞
    SF._clear();
    shareCalls = 0;
    const share = 'https://115.com/s/abcd?password=1234';
    const s1 = N.transferShare(share, 111);
    const s2 = N.transferShare(share, 222);
    const r1 = await s1;
    const r2 = await s2;
    assert.strictEqual(r1.ok, true, '分享转目录 111 应成功');
    assert.strictEqual(r2.ok, true, '分享转目录 222 应成功，不能被 111 拦');
    assert.strictEqual(shareCalls, 2, '不同目标目录应各转一次');

    // 同一分享、同一目录：成功后近期拦住
    const s3 = await N.transferShare(share, 111);
    assert.strictEqual(s3.ok, false, '同分享同目录立刻再转应被拦');
    assert.strictEqual(s3.recent, true, '应标成近期已转存');
    assert.strictEqual(shareCalls, 2, '近期拦住时不应再调转存');

    console.log('n115-submit-guard ok');
  } finally {
    delete process.env.HUB115_COOKIE_PATH;
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
})().catch((e) => { console.error(e); process.exit(1); });