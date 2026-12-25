'use strict';
// 下载失败记录的云下载清理规则：
// 1) 只有 dl_failed 需要清云下载残留；失败记录被收走前必须先确认残留清理成功。
// 2) 清不掉时保留记录，隔 RETRY_MS 再试，避免把记录删了却留下孤儿文件夹。

const RETRY_MS = 5 * 60 * 1000;

function needsFailedClean(rec, nowT, retryMs) {
  if (!rec || rec.state !== 'dl_failed') return false;
  const cc = rec.cloudClean;
  if (cc && cc.ok) return false;
  const lastTry = Number(cc && cc.at) || 0;
  const gap = retryMs == null ? RETRY_MS : Number(retryMs);
  return !lastTry || (Number(nowT) || Date.now()) - lastTry >= gap;
}

function cleanResolved(rec) {
  return !rec || rec.state !== 'dl_failed' || !!(rec.cloudClean && rec.cloudClean.ok);
}

module.exports = { RETRY_MS, needsFailedClean, cleanResolved };