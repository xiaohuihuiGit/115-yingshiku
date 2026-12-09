'use strict';
const fs = require('fs');
const path = require('path');
const BACKUP = require('./backup');

function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }

function parse(p, validate) {
  const o = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (typeof validate === 'function' && !validate(o)) throw new Error(path.basename(p) + ' 结构不对');
  return o;
}

function corruptName(p) {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
  let out = p + '.corrupt-' + stamp;
  let n = 1;
  while (fs.existsSync(out)) out = p + '.corrupt-' + stamp + '-' + n++;
  return out;
}

function candidates(p) {
  const out = [p + '.bak'];
  try {
    for (const e of fs.readdirSync(path.dirname(p), { withFileTypes: true })) {
      if (e.isFile() && new RegExp('^' + path.basename(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.bak-').test(e.name)) {
        out.push(path.join(path.dirname(p), e.name));
      }
    }
  } catch (e) {}
  const daily = BACKUP.latestFile(path.basename(p));
  if (daily) out.push(daily);
  return out;
}

function recover(p, validate) {
  for (const c of candidates(p)) {
    if (!fs.existsSync(c)) continue;
    try {
      const data = parse(c, validate);
      const bad = corruptName(p);
      try { fs.renameSync(p, bad); } catch (e) {}
      const tmp = p + '.restore.tmp';
      fs.copyFileSync(c, tmp);
      fs.renameSync(tmp, p);
      console.warn('[数据] ' + path.basename(p) + ' 损坏，已从 ' + c + ' 恢复；坏文件保留为 ' + bad);
      return clone(data);
    } catch (e) {}
  }
  throw new Error(path.basename(p) + ' 已损坏，且没有可用备份；原文件已保留');
}

function read(p, validate) {
  if (!fs.existsSync(p)) return null;
  try {
    return parse(p, validate);
  } catch (e) {
    return recover(p, validate);
  }
}

function write(p, obj, validate) {
  if (typeof validate === 'function' && !validate(obj)) throw new Error('拒绝写入结构不对的 ' + path.basename(p));
  if (fs.existsSync(p)) {
    try { parse(p, validate); } catch (e) {
      throw new Error(path.basename(p) + ' 当前已损坏，拒绝覆盖；请先恢复备份');
    }
    const tmp = p + '.bak.tmp';
    fs.copyFileSync(p, tmp);
    fs.renameSync(tmp, p + '.bak');
  }
  const tmp = p + '.tmp';
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, p);
}

module.exports = { read, write, clone };
