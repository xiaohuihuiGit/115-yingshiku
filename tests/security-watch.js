'use strict';
// 安全哨兵回归：只对公网来源分级，5 次只记、10 次发邮件、20 次持续告警；
// 邮件失败要进待发队列，恢复后能补发；本机/局域网不能误报。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SW = require('../lib/security-watch');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-sec-'));
const files = {
  configFile: path.join(dir, 'security.json'),
  eventsFile: path.join(dir, 'security-events.json'),
  outboxFile: path.join(dir, 'security-outbox.json'),
};
let nowMs = Date.parse('2026-11-20T10:00:00+08:00');
const sent = [];
let mailReady = true;
const mail = {
  ready: () => mailReady,
  publicCfg: () => ({ to: 'owner@example.com' }),
  send: async (m) => { sent.push(m); return { ok: true }; },
};
const sec = SW.create({ ...files, mail, now: () => nowMs });
const meta = (ip) => ({ ip, scope: 'public', device: '电脑 · Windows · Edge', geo: '中国 北京 北京' });
const tick = () => new Promise((r) => setImmediate(r));

(async () => {
  // 1. 本机 / 局域网不参与告警
  sec.noteLoginFail({ ip: '127.0.0.1', scope: 'local', device: '本机', geo: '' });
  sec.noteLoginFail({ ip: '192.168.1.8', scope: 'lan', device: '手机', geo: '' });
  assert.strictEqual(sec.recent(20).length, 0, '本机和局域网不能产生安全事件');

  // 2. 5 次：只记站内提醒，不发邮件
  for (let i = 1; i <= 5; i++) sec.noteLoginFail(meta('1.2.3.4'));
  await tick();
  assert.strictEqual(sent.length, 0, '5 次不应发邮件');
  assert.ok(sec.recent(10).some((e) => e.type === 'login_warn'), '5 次应留下提醒事件');

  // 3. 10 次：发 P1 邮件
  for (let i = 6; i <= 10; i++) sec.noteLoginFail(meta('1.2.3.4'));
  await tick();
  assert.strictEqual(sent.length, 1, '10 次应发一封邮件');
  assert.ok(/暴力破解/.test(sent[0].subject), '邮件标题要能看出是暴力破解');

  // 4. 20 次：再发一封“持续”告警，不能被 30 分钟去重吞掉
  for (let i = 11; i <= 20; i++) sec.noteLoginFail(meta('1.2.3.4'));
  await tick();
  assert.strictEqual(sent.length, 2, '20 次应再发一封持续告警');

  // 5. 成功后清掉该 IP 的计数，避免成员输错后一直被记着
  sec.loginSuccess(meta('1.2.3.4'));
  for (let i = 1; i <= 5; i++) sec.noteLoginFail(meta('1.2.3.4'));
  await tick();
  assert.strictEqual(sent.length, 2, '成功登录后重新计数，5 次不能再发邮件');

  // 6. 邮件未配置：先入待发队列，恢复后能补发
  mailReady = false;
  for (let i = 1; i <= 10; i++) sec.noteLoginFail(meta('5.6.7.8'));
  await tick();
  assert.ok(sec._debug.outbox().length >= 1, '邮件没配时应进待发队列');
  const before = sent.length;
  mailReady = true;
  await sec.flush();
  assert.ok(sent.length > before, '邮件恢复后应补发队列里的告警');

  // 7. 开关关闭后不再发邮件
  sec.save({ enabled: false });
  for (let i = 1; i <= 10; i++) sec.noteLoginFail(meta('9.9.9.9'));
  await tick();
  const afterOff = sent.length;
  assert.strictEqual(afterOff, 2 + 1, '关闭告警后不应再新增邮件');

  // 8. 设置和事件能读回
  const st = sec.settings();
  assert.strictEqual(st.enabled, false, '开关状态要能读回');
  assert.strictEqual(st.mailReady, true, '邮件状态要能读回');
  assert.ok(Array.isArray(st.recent) && st.recent.length > 0, '最近事件要能读回');

  console.log('security-watch PASS');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
