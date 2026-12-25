'use strict';
// 115 限流/冷却期间的队列保持规则：
// 1) 115 目录/离线接口限流不是任务失败，不能把已下完的任务打成 settle_failed；
// 2) 卡片要明确显示「限流等待中」，不能一直显示「排队中，还没开始」。

const RATE_HOLD_RE = /115\s*(?:限流|排队|接口繁忙)|冷却中|429|405/i;

function isRateHold(msg) {
  return RATE_HOLD_RE.test(String(msg || ''));
}

// 把底层报错收成一句稳定的用户提示，避免「约 N 分钟」每次刷新跳变。
function holdNote(msg) {
  const s = String(msg || '');
  if (/云下载|目录/.test(s)) return '115 目录限流中，恢复后自动归档';
  return '115 接口限流中，稍后自动同步';
}

module.exports = { isRateHold, holdNote };