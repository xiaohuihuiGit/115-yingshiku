'use strict';
// 重下同一部片（比如删掉后换画质再下）：115 已完成任务记录还在时，不能卡死在「任务已存在」。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'n115-redl-'));
fs.mkdirSync(path.join(temp, 'db'), { recursive: true });
fs.writeFileSync(path.join(temp, 'cookie.json'), JSON.stringify({ uid: 'u1', cid: 'c1', seid: 's1' }), 'utf8');
process.env.HUB115_COOKIE_PATH = path.join(temp, 'cookie.json');
process.env.HUB115_DB_DIR = path.join(temp, 'db');

const N = require('../lib/n115');
const SF = require('../lib/single-flight');
const OB = require('../lib/submit-outbox');
const HASH = 'd3d410dbc0586aee1f15dffa660d997d1396bc82';
const MAGNET = 'magnet:?xt=urn:btih:' + HASH;

let mode = 'done';
let cleared = false;
let addCalls = 0;
let delCalls = 0;
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
global.fetch = async (url, opt) => {
  const u = String(url);
  if (/ct=offline&ac=space/.test(u)) return json({ sign: 's1', time: 1 });
  if (/task_lists/.test(u)) {
    return json({
      count: 1,
      tasks: [{
        info_hash: HASH, name: '爱的多米诺', size: 7666516623, percentDone: mode === 'done' ? 100 : 40,
        status: mode === 'done' ? 2 : 1, status_text: mode === 'done' ? '下载成功' : '下载中', url: MAGNET,
      }],
    });
  }
  if (/ac=task_del/.test(u)) {
    delCalls++;
    const body = String((opt && opt.body) || '');
    if (body.includes(HASH)) cleared = true;
    return json({ state: true });
  }
  if (/ac=add_task_url/.test(u)) {
    addCalls++;
    if (!cleared) return json({ state: false, errno: 10008, error_msg: '任务已存在，请勿输入重复的链接地址' });
    return json({ state: true, info_hash: HASH, name: '爱的多米诺' });
  }
  return json({ state: true });
};

(async () => {
  try {
    // 1) 旧的已完成任务：自动清掉旧记录（只删记录）后重提成功
    mode = 'done'; cleared = false; addCalls = 0; delCalls = 0; SF._clear(); OB.clear();
    const r1 = await N.offlineAdd(MAGNET);
    assert.strictEqual(r1.ok, true, '已完成的旧任务应能自动清记录后重下');
    assert.strictEqual(r1.recovered, true, '应标记为自动恢复重提');
    assert.strictEqual(r1.hash, HASH);
    assert.strictEqual(delCalls, 1, '应先调一次 task_del 清旧完成记录');
    assert.strictEqual(addCalls, 2, '清记录后应再提交一次');

    // 2) 旧任务还在跑：直接复用，不清任务也不重复提交
    mode = 'active'; cleared = false; addCalls = 0; delCalls = 0; SF._clear(); OB.clear();
    const r2 = await N.offlineAdd(MAGNET);
    assert.strictEqual(r2.ok, true, '还在跑的旧任务应直接复用');
    assert.strictEqual(r2.attached, true, '应标记 attached');
    assert.strictEqual(r2.hash, HASH);
    assert.strictEqual(delCalls, 0, '还在跑的任务绝不能删');
    assert.strictEqual(addCalls, 1, '不应重复提交');

    console.log('offline-redownload PASS（2 项）');
  } finally {
    delete process.env.HUB115_COOKIE_PATH;
    delete process.env.HUB115_DB_DIR;
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
})().catch((e) => { console.error(e); process.exit(1); });