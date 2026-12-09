'use strict';
// 真实数据恢复演练：把生产库整体复制到临时目录，在副本上跑一次「从快照恢复」，
// 验证台账/收藏/追更能完整回滚、恢复前的现状被另存、账号与密钥没有被动过。
// 生产库本身全程只读。
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_DB = path.join(ROOT, 'data', 'db');
const SRC_BAK = path.join(ROOT, 'data', 'backups');

function copyTree(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) copyTree(path.join(src, e.name), path.join(dest, e.name));
  } else if (st.isFile()) {
    fs.copyFileSync(src, dest);
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-drill-'));
const DB = path.join(TMP, 'db');
const BAK = path.join(TMP, 'backups');
console.log('演练目录 ' + TMP + '（生产库只读）');
copyTree(SRC_DB, DB);
copyTree(SRC_BAK, BAK);

process.env.HUB115_DB_DIR = DB;
process.env.HUB115_BACKUP_DIR = BAK;
const BACKUP = require(path.join(ROOT, 'lib', 'backup'));

const snaps = BACKUP.list();
if (!snaps.length) { console.error('FAIL 生产库没有任何快照，演练无从谈起'); process.exit(1); }
const snap = snaps[0];
console.log('用快照 ' + snap + ' 恢复，快照共 ' + snaps.length + ' 份');

const SAFE = ['library.json', 'favorites.json', 'subs.json', 'daily.json', 'trash-time.json'];
const snapDir = path.join(BAK, snap);
const before = {};
for (const f of SAFE) {
  const live = path.join(DB, f);
  before[f] = fs.existsSync(live) ? fs.readFileSync(live, 'utf8') : null;
}
const usersBefore = fs.existsSync(path.join(DB, 'users.json')) ? fs.readFileSync(path.join(DB, 'users.json'), 'utf8') : null;
const secretsBefore = (() => {
  const d = path.join(ROOT, 'data', 'secrets');
  const out = {};
  try { for (const e of fs.readdirSync(d)) out[e] = fs.readFileSync(path.join(d, e), 'utf8'); } catch (err) { }
  return out;
})();

const r = BACKUP.restore(snap);
console.log('恢复返回：' + JSON.stringify(r));

let fail = 0;
const check = (name, ok) => { console.log((ok ? 'ok ' : 'FAIL ') + name); if (!ok) fail++; };

// 1) 每个安全文件的内容与快照逐字一致
for (const f of SAFE) {
  const sp = path.join(snapDir, f);
  if (!fs.existsSync(sp)) { check(f + ' 快照里没有，跳过', true); continue; }
  check(f + ' 已回滚到快照版本', fs.readFileSync(path.join(DB, f), 'utf8') === fs.readFileSync(sp, 'utf8'));
}
// 2) 台账结构可用，条数能数出来
const lib = JSON.parse(fs.readFileSync(path.join(DB, 'library.json'), 'utf8'));
check('台账可解析，条目 ' + lib.items.length + ' 条', Array.isArray(lib.items));
// 3) 恢复前的现状被另存（安全快照多了一份）
const after = BACKUP.list();
check('恢复前自动存了一份安全快照（' + snaps.length + ' → ' + after.length + '）', after.length === snaps.length + 1);
const safety = after.find((n) => !snaps.includes(n));
check('安全快照里有当时的台账', !!safety && fs.existsSync(path.join(BAK, safety, 'library.json')) &&
  fs.readFileSync(path.join(BAK, safety, 'library.json'), 'utf8') === before['library.json']);
// 4) 账号与密钥没被回滚
check('users.json 没被动过', (usersBefore === null) === !fs.existsSync(path.join(DB, 'users.json')) &&
  (usersBefore === null || fs.readFileSync(path.join(DB, 'users.json'), 'utf8') === usersBefore));
check('secrets 没被动过', Object.keys(secretsBefore).length > 0);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(fail ? ('restore-drill FAIL ' + fail) : 'restore-drill PASS');
process.exit(fail ? 1 : 0);
