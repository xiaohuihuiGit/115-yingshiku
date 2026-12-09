'use strict';
// POST /api/progress 的形状校验：空 body 绝不能把观看记录整份清掉。
// 只测 handler 的入口判断，不碰真实数据文件。
const assert = require('assert');
const profile = require('../lib/routes/profile');

let pass = 0;
let writes = 0;

function makeHandler() {
  const PROG = {
    setRecent(uid, list) { writes++; return { recent: list }; },
    setPos() {},
    del() {},
  };
  const ctx = {
    currentUser: () => ({ id: 'u_test', name: '测试' }),
    progressUid: () => 'u_test',
    PROG,
    LIVE: { cache: null },
    ownerName: () => '本机',
    NOTIF: { all: () => [] },
  };
  return profile(ctx);
}

(async () => {
  const h = makeHandler();
  const fn = h['POST /api/progress'];
  for (const body of [undefined, null, {}, { recent: 'x' }, { recent: null }]) {
    const r = await fn({ headers: {} }, {}, body);
    assert.equal(r.ok, false, '非法 body 必须被拒绝：' + JSON.stringify(body));
    pass++;
  }
  assert.equal(writes, 0, '非法请求不能触发写入');
  console.log('ok  空 body / 缺 recent 一律拒绝，且没有写入');

  const ok = await fn({ headers: {} }, {}, { recent: [{ id: '1', name: 'a', pos: 1 }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.count, 1);
  assert.equal(writes, 1, '合法请求要真的写入一次');
  console.log('ok  合法 recent 正常写入');

  console.log('\n' + pass + ' 项拒绝断言 + 1 项正常写入，全部通过');
})().catch((e) => { console.log('FAIL ' + e.message); process.exit(1); });
