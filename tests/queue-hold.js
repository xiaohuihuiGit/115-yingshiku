'use strict';
// 115 限流期间自动归档回归：
// 1) 限流要识别成「等待」而不是「失败」；
// 2) cloudCid 不能在限流时丢掉已确认的云下载目录；
// 3) autoSettleOnce 不能因为拿不到 cloudCid 就直接 return，已下完的记录要切成归档中并挂等待提示；
// 4) 队列卡片要展示等待原因，且不显示「排队 N 分钟还没开始」的误导提示。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const QHOLD = require(path.join(ROOT, 'lib', 'queue-hold'));

assert.strictEqual(QHOLD.isRateHold('115 限流冷却中（约 5 分钟），先跳过目录读取'), true);
assert.strictEqual(QHOLD.isRateHold('115 限流了，约 30 秒后恢复'), true);
assert.strictEqual(QHOLD.isRateHold('115 排队中（约 30 秒），稍后再试'), true);
assert.strictEqual(QHOLD.isRateHold('HTTP 429'), true);
assert.strictEqual(QHOLD.isRateHold('云下载里没找到对应条目，可能还在转存中'), false);
assert.strictEqual(QHOLD.isRateHold('115 目录读取异常：目录不存在'), false);
assert.strictEqual(QHOLD.holdNote('115 限流冷却中（约 5 分钟），先跳过目录读取'), '115 目录限流中，恢复后自动归档');
assert.strictEqual(QHOLD.holdNote('115 限流了，约 30 秒后恢复'), '115 接口限流中，稍后自动同步');

const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const cloudStart = src.indexOf('async function cloudCid()');
const cloudEnd = src.indexOf('function json(res, code, obj)', cloudStart);
const cloudBlock = src.slice(cloudStart, cloudEnd);
assert(cloudBlock.includes('QHOLD.isRateHold'), 'cloudCid 限流时要保留已知云下载目录');
assert(!/catch \(e\) \{ CACHE\.cloudCid = null; \}/.test(cloudBlock), 'cloudCid 不能任何异常都直接清空 cloudCid');

const autoStart = src.indexOf('async function autoSettleOnce()');
const autoEnd = src.indexOf('// ---------------- 订阅追更 ----------------', autoStart);
const autoBlock = src.slice(autoStart, autoEnd);
assert(!/const cloud = await cloudCid\(\)\.catch\(\(\) => null\);\s*if \(!cloud\) return;/.test(autoBlock), '拿不到 cloudCid 不能直接退出整轮 autoSettle');
assert(autoBlock.includes('if (!cloud) {'), '拿不到 cloudCid 时要单独处理等待状态');
assert(autoBlock.includes('QHOLD.isRateHold(msg)'), '归档遇到 115 限流要按等待处理');
const holdIdx = autoBlock.indexOf('if (QHOLD.isRateHold(msg))');
const failIdx = autoBlock.indexOf("state: 'settle_failed'", autoBlock.indexOf('} else {', holdIdx));
assert(holdIdx > 0 && (failIdx < 0 || holdIdx < failIdx), '限流等待分支要在归档失败分支之前');
assert(autoBlock.includes("state: 'settling'"), '已下完的任务限流期间应显示归档中');
assert(autoBlock.includes('waitNote'), '等待提示要写入队列记录');

const front = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
assert(front.includes('x.waitNote'), '队列卡片要展示等待原因');
assert(/const stuckTip = .*!x\.waitNote/.test(front), '有等待原因时不能再提示「排队 N 分钟还没开始」');
assert(front.includes('115 已下完，等待归档'), '归档等待文案要区分于正在搬进影视库');

console.log('queue-hold PASS');