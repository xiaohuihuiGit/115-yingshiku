'use strict';
/*
 * 看门狗专用发信脚本：主服务挂了也能单独跑。
 * 用法：node tools\notify-mail.js down|up|loop|test
 * 只读 mail.json，不启动主服务，不碰业务数据。
 */
const fs = require('fs');
const PATHS = require('../lib/paths');
const MAIL = require('../lib/mail');

const mode = String(process.argv[2] || 'test').toLowerCase();
MAIL.load();

const when = new Date().toLocaleString('zh-CN', { hour12: false });
const subjects = {
  down: '【115影视库·安全告警】服务掉线',
  up: '【115影视库】服务已恢复',
  loop: '【115影视库·安全告警】服务连续重启失败',
  test: '【115影视库】看门狗通知测试',
};
const bodies = {
  down: [
    '115 影视库服务掉线',
    '',
    '时间：' + when,
    '看门狗连续三次探测 /api/status 失败，已尝试自动拉起。',
    '恢复后不会再单独发信；30 分钟内反复掉线也只保留这一封。',
    '如果长时间没恢复，建议打开电脑看一下服务窗口和 data/logs/server.err.log。',
  ].join('\n'),
  up: [
    '115 影视库服务已恢复',
    '',
    '时间：' + when,
    '看门狗探测 /api/status 已恢复正常。',
  ].join('\n'),
  loop: [
    '115 影视库服务连续重启失败',
    '',
    '时间：' + when,
    '看门狗已经连续多次拉起服务，但健康检查仍未通过。',
    '这不是普通掉线，建议尽快打开电脑检查 tools\\node.exe、server.err.log 和端口 7788 是否被占用。',
  ].join('\n'),
  test: [
    '115 影视库看门狗通知测试',
    '',
    '时间：' + when,
    '收到这封说明看门狗能独立发信。',
  ].join('\n'),
};

function log(line) {
  try {
    fs.appendFileSync(PATHS.p('logs', 'watchdog-mail.log'), new Date().toISOString() + ' ' + line + '\n');
  } catch (e) { /* 日志写不了不影响发信 */ }
}

(async () => {
  if (!MAIL.ready()) {
    log(mode + ' skipped: mail not ready');
    process.exit(2);
  }
  try {
    await MAIL.send({ subject: subjects[mode] || subjects.test, text: bodies[mode] || bodies.test });
    log(mode + ' sent');
    process.exit(0);
  } catch (e) {
    log(mode + ' failed: ' + (e && e.message || 'unknown'));
    process.exit(1);
  }
})();
