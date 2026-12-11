'use strict';
// 容量清理 / 回收站清理共用的一把进程内锁。
// 两个任务都会移动、删除 115 文件，不能同时跑；锁只防同一进程内的并发，
// 跨进程（同时开两份服务）仍要靠 115 侧的文件校验兜底。
let held = null;

function enter(label) {
  if (held) return null;
  const token = { label: String(label || '清理任务'), at: Date.now() };
  held = token;
  let released = false;
  return {
    label: token.label,
    release() {
      if (released) return;
      released = true;
      // 只释放自己拿到的锁，不能让旧任务的 release 误删后来者的锁
      if (held === token) held = null;
    },
  };
}

function state() {
  if (!held) return null;
  return { label: held.label, heldMs: Date.now() - held.at };
}

module.exports = { enter, state };
