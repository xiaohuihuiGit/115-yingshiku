'use strict';
// 下载失败残留清理回归：
// 1) 最终下载失败要清 115 离线任务与云下载半成品，清不掉保留记录重试，不能直接收走记录。
// 2) 已清理过的失败记录换源时不再要求云下载里还能找到旧文件。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const QC = require(path.join(ROOT, 'lib', 'queue-cleanup'));

// 1) 清理规则
assert.strictEqual(QC.needsFailedClean({ state: 'pending' }, Date.now()), false, '下载中的任务不应清理');
assert.strictEqual(QC.needsFailedClean({ state: 'settle_failed' }, Date.now()), false, '归档失败不应清云下载');
assert.strictEqual(QC.needsFailedClean({ state: 'dl_failed' }, 1000), true, '首次下载失败应立即清残留');
assert.strictEqual(QC.cleanResolved({ state: 'dl_failed' }), false, '没清残留的失败记录不能删');
const failedAt = 1000 * 1000;
const recent = { state: 'dl_failed', cloudClean: { ok: false, at: failedAt } };
assert.strictEqual(QC.needsFailedClean(recent, failedAt + 60 * 1000), false, '5 分钟内失败重试要退避');
assert.strictEqual(QC.cleanResolved(recent), false, '清理失败仍不能删记录');
assert.strictEqual(QC.needsFailedClean(recent, failedAt + QC.RETRY_MS + 1), true, '过了退避时间要重试清理');
const done = { state: 'dl_failed', cloudClean: { ok: true, at: failedAt } };
assert.strictEqual(QC.needsFailedClean(done, failedAt + QC.RETRY_MS * 10), false, '清干净后不重复清');
assert.strictEqual(QC.cleanResolved(done), true, '清干净后允许到期收走记录');

// 2) server.js 调用链检查，防止以后只删记录不清理
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const sweepStart = src.indexOf('async function sweepFailed()');
assert(sweepStart > 0, 'sweepFailed 应改成 async');
const sweepEnd = src.indexOf('function healSettleFailed()', sweepStart);
const sweep = src.slice(sweepStart, sweepEnd);
assert(/await cleanQueueCloud\(rec, \{ allowMissing: true \}\)/.test(sweep), 'sweepFailed 必须调用云下载清理');
const resolvedIdx = sweep.indexOf('QCLEAN.cleanResolved(rec)');
const removeIdx = sweep.indexOf('store.remove(rec.id)');
assert(resolvedIdx > 0 && removeIdx > resolvedIdx, '必须先确认残留清干净再移除失败记录');

const settle = src.slice(src.indexOf('async function autoSettleOnce()'));
assert(/await sweepFailed\(\)/.test(settle), 'autoSettleOnce 必须等待 sweepFailed 清理完成');

const failStart = settle.indexOf('if (tFailed) {');
const failEnd = settle.indexOf('// 2) 任务还在排队', failStart);
assert(failStart > 0 && failEnd > failStart, '找不到最终下载失败分支');
const failBlock = settle.slice(failStart, failEnd);
assert(/cleanQueueCloud\(rec, \{ allowMissing: true \}\)/.test(failBlock), '最终失败分支必须清云下载残留');
assert(/cloudClean: cleanState/.test(failBlock), '最终失败分支必须记下清理结果');
assert(failBlock.indexOf('state: \'dl_failed\'') < failBlock.lastIndexOf('continue;'), '标记失败后清理再继续');

// 自动换源次数用完且仍然卡住：必须收成 dl_failed 交给 sweepFailed 清半成品，不能继续挂在 downloading
const stallStart = settle.indexOf('if (stallReason) {');
const stallEnd = settle.indexOf("state: 'downloading'", stallStart);
assert(stallStart > 0 && stallEnd > stallStart, '找不到卡住自动换源分支');
const stallBlock = settle.slice(stallStart, stallEnd);
assert(/AUTO_SWITCH_MAX/.test(stallBlock), '卡住分支必须检查自动换源次数上限');
assert(/state: 'dl_failed'/.test(stallBlock), '自动换源次数用完仍卡住必须标成最终失败');
assert(/plannedReleased: !!rec\.auto/.test(stallBlock), '最终失败必须释放每日计划额度');
assert(stallBlock.indexOf("state: 'dl_failed'") < stallBlock.lastIndexOf('continue;'), '标成最终失败后再继续，不能落回 downloading');

const cleanStart = src.indexOf('async function cleanQueueCloud(rec, opts = {})');
assert(cleanStart > 0, 'cleanQueueCloud 应接收 allowMissing 选项');
assert(src.slice(cleanStart, cleanStart + 500).includes('const allowMissing = !!opts.allowMissing'), 'cleanQueueCloud 应支持 allowMissing');
assert(src.includes('115 离线任务没取消掉，稍后重试'), '清理要确认 115 离线任务取消成功');

const switchStart = src.indexOf('async function switchQueueSource(');
assert(switchStart > 0);
const switchBlock = src.slice(switchStart, src.indexOf('async function autoSettleOnce()', switchStart));
assert(/const alreadyClean = !!\(rec\.cloudClean && rec\.cloudClean\.ok\)/.test(switchBlock), '已清理过的失败记录换源时不能重复要求旧文件存在');

console.log('queue-cloud-clean PASS');