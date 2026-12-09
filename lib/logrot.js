'use strict';
// 日志滚动：单个文件超过上限就切一份带时间戳的旧档，老档按天数清理。
// 抽成独立模块的原因很实际：server.js 里那段不好单测，写坏了一个人也不会发现，
// 只有等到哪天磁盘满了才暴露。
const fs = require('fs');
const path = require('path');

function tag(d) {
  const z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes());
}

// 超过 maxBytes 就把 name 改名为 name-YYYYMMDD-HHMM.log；同名已存在时加序号
function rotateLog(dir, name, maxBytes) {
  const p = path.join(dir, name);
  let st;
  try { st = fs.statSync(p); } catch (e) { return null; }   // 还没这个文件
  if (st.size < maxBytes) return null;
  const base = name.replace(/\.log$/, '');
  let to = path.join(dir, base + '-' + tag(new Date()) + '.log');
  let i = 1;
  while (fs.existsSync(to)) to = path.join(dir, base + '-' + tag(new Date()) + '-' + (i++) + '.log');
  fs.renameSync(p, to);   // 直写进程下一次 append 会自动新建原文件
  return to;
}

// 只清理滚动出来的旧档（形如 xxx-20261116-1234.log），不动 access.log 本身
function pruneLogs(dir, days) {
  let removed = 0;
  try {
    const cut = Date.now() - days * 24 * 3600 * 1000;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !/-\d{8}-\d{4}(-\d+)?\.log$/.test(e.name)) continue;
      const p = path.join(dir, e.name);
      try {
        if (fs.statSync(p).mtimeMs < cut) { fs.unlinkSync(p); removed++; }
      } catch (e2) { /* 忽略单个文件失败 */ }
    }
  } catch (e) { /* 目录不存在等 */ }
  return removed;
}

module.exports = { rotateLog, pruneLogs };
