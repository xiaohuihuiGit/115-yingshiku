'use strict';
// 进程内单飞锁：同一个 key 同时只允许一个提交动作，重复请求立刻返回 busy。
// 只防同一进程里的并发（双击、两个人同时点）；跨进程或重启后的重复提交，
// 仍然靠台账去重和 115 侧离线任务对账，不要把这里当分布式锁。
const running = new Map();

function key(s) {
  return String(s || '').trim().toLowerCase().slice(0, 300);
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

function size() { return running.size; }

module.exports = { key, enter, size };