'use strict';
// 日志缓存上限：总大小不超过 maxBytes；超了从最旧的文件、文件最前面的行开始删。
// 不直接按文件截断成 0：那会把整段日志一起丢掉，排障时最需要的近期日志反而没了。
const fs = require('fs');
const path = require('path');

function listLogs(dir) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return out; }
  for (const name of names) {
    if (!/\.log$/i.test(name)) continue;
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) out.push({ p, name, size: st.size, mtime: st.mtimeMs });
    } catch (e) { /* 文件可能在滚动中消失 */ }
  }
  return out;
}

// 从文件开头删掉至少 dropBytes，落点对齐到下一行开头，保证留下的都是完整行。
function trimFront(p, dropBytes) {
  let st;
  try { st = fs.statSync(p); } catch (e) { return 0; }
  if (!st.size || dropBytes <= 0) return 0;
  let buf;
  try { buf = fs.readFileSync(p); } catch (e) { return 0; }
  const drop = Math.min(st.size, Math.max(0, Math.floor(dropBytes)));
  if (!drop) return 0;
  let cut = drop;
  const nl = buf.indexOf(10, cut);
  if (nl >= 0) cut = nl + 1;
  else cut = buf.length;                 // 没有换行就说明整份都可丢
  if (cut >= buf.length) {
    try { fs.truncateSync(p, 0); return st.size; } catch (e) { return 0; }
  }
  try {
    fs.writeFileSync(p, buf.slice(cut));
    return cut;
  } catch (e) {
    return 0;
  }
}

function enforce(dir, maxBytes) {
  const result = { trimmed: 0, freed: 0, files: 0, before: 0, after: 0 };
  const files = listLogs(dir);
  result.files = files.length;
  let total = files.reduce((n, f) => n + f.size, 0);
  result.before = total;
  result.after = total;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || total <= maxBytes) return result;

  // 越老的文件越先删：旧档先让位，当前还在写的 access.log 最后才动。
  files.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
  for (const f of files) {
    if (total <= maxBytes) break;
    const drop = Math.min(f.size, total - maxBytes);
    if (!drop) continue;
    const got = trimFront(f.p, drop);
    if (got) { total -= got; result.freed += got; result.trimmed++; }
    // 文件在读取期间可能被追加；重新算一次，避免用旧大小判断。
    try { total = listLogs(dir).reduce((n, x) => n + x.size, 0); } catch (e) { /* 忽略 */ }
  }
  result.after = total;
  return result;
}

module.exports = { enforce, trimFront, listLogs };
