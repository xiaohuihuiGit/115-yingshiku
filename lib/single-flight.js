'use strict';
// 提交守卫：把「正在提交」和「刚刚提交过」分成两层，不要混成一个长锁。
//  - enter/leave：同一 key 同时只允许一个提交在飞，防双击、防两个人同时点。
//  - markDone/recentBlock：提交成功或结果未知后，短时间内不再重复提交；
//    只记一小段时间，避免把用户有意重新入库的正常操作长期挡住。
const crypto = require('crypto');

const RECENT_OK_MS = 60 * 1000;        // 明确成功：60 秒内不重复提交同一条链接
const RECENT_UNKNOWN_MS = 30 * 1000;   // 网络/限流导致结果未知：30 秒内先让用户核对，别急着重发

const running = new Map();
const recent = new Map();

// key 只做协议相关的规范化，不再无条件小写/截断：
//  - magnet 链接大小写不敏感，统一小写；
//  - http/https/ed2k/ftp 保留原样，路径和参数可能区分大小写；
//  - 最后算 SHA-256，长度固定，长链接不会因为截断撞车。
function key(s) {
  let v = String(s || '').trim();
  if (!v) return '';
  if (/^magnet:\?/i.test(v)) v = v.toLowerCase();
  return crypto.createHash('sha256').update(v).digest('hex');
}

function enter(name) {
  const k = String(name || '');
  if (!k) return { ok: true, key: '', leave() {} };
  const now = Date.now();
  const cur = running.get(k);
  if (cur) return { ok: false, key: k, heldMs: now - cur.at, leave() {} };
  const token = Symbol(k);
  running.set(k, { at: now, token });
  let left = false;
  return {
    ok: true,
    key: k,
    leave() {
      if (left) return;
      left = true;
      const v = running.get(k);
      if (v && v.token === token) running.delete(k);
    },
  };
}

function markDone(name, state, ttlMs) {
  const k = String(name || '');
  if (!k) return;
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : (state === 'unknown' ? RECENT_UNKNOWN_MS : RECENT_OK_MS);
  recent.set(k, { at: Date.now(), ttl, state: state === 'unknown' ? 'unknown' : 'ok' });
  // 超过 500 条时顺手清过期项，正常使用不会涨到这么大。
  if (recent.size > 500) {
    const now = Date.now();
    for (const [rk, rv] of recent) {
      if (now - rv.at > rv.ttl) recent.delete(rk);
    }
  }
}

function recentBlock(name, now) {
  const k = String(name || '');
  if (!k) return { blocked: false, remainMs: 0, state: '' };
  const v = recent.get(k);
  if (!v) return { blocked: false, remainMs: 0, state: '' };
  const t = Number(now) || Date.now();
  const remain = v.ttl - (t - v.at);
  if (remain <= 0) {
    recent.delete(k);
    return { blocked: false, remainMs: 0, state: '' };
  }
  return { blocked: true, remainMs: remain, state: v.state };
}

function size() { return running.size; }
function recentSize() { return recent.size; }
function _clear() { running.clear(); recent.clear(); }

module.exports = {
  key, enter, markDone, recentBlock, size, recentSize, _clear,
  RECENT_OK_MS, RECENT_UNKNOWN_MS,
};