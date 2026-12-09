'use strict';
// 回收站「进站时间」台账（data/db/trash-time.json）的破坏性验证：
// 1) 主文件损坏时能从 .bak 自动恢复，且坏文件被留档；
// 2) 没有任何备份时，读取必须明确报错，写入必须拒绝覆盖（不能把旧数据冲掉）。
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-trash-'));
process.env.HUB115_DB_DIR = path.join(TMP, 'db');
process.env.HUB115_BACKUP_DIR = path.join(TMP, 'backups');
fs.mkdirSync(process.env.HUB115_DB_DIR, { recursive: true });

const JF = require(path.join(__dirname, '..', 'lib', 'json-safe'));
const FILE = path.join(process.env.HUB115_DB_DIR, 'trash-time.json');
const valid = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function check(name, ok) {
  if (!ok) { console.error('FAIL ' + name); process.exit(1); }
  console.log('ok ' + name);
}

// 正常写入两轮，形成一份 .bak
JF.write(FILE, { a: 1760000000 }, valid);
JF.write(FILE, { a: 1760000000, b: 1760000100 }, valid);
check('正常读回', JSON.stringify(JF.read(FILE, valid)) === JSON.stringify({ a: 1760000000, b: 1760000100 }));
check('.bak 已生成', fs.existsSync(FILE + '.bak'));

// 主文件被写坏
fs.writeFileSync(FILE, '{"a":1760', 'utf8');
const recovered = JF.read(FILE, valid);
check('损坏后从 .bak 恢复', recovered && recovered.a === 1760000000);
check('恢复后的主文件可再次解析', JSON.parse(fs.readFileSync(FILE, 'utf8')).a === 1760000000);
const left = fs.readdirSync(process.env.HUB115_DB_DIR).filter((n) => n.startsWith('trash-time.json.corrupt-'));
check('坏文件被留档', left.length === 1);

// 没有备份时：读要报错，写要拒绝覆盖
const solo = path.join(process.env.HUB115_DB_DIR, 'rb-pending.json');
fs.writeFileSync(solo, 'not json at all', 'utf8');
let readErr = null;
try { JF.read(solo, valid); } catch (e) { readErr = e; }
check('无备份时读取明确报错', !!readErr && /没有可用备份/.test(readErr.message));
let writeErr = null;
try { JF.write(solo, { x: 1 }, valid); } catch (e) { writeErr = e; }
check('无备份时拒绝覆盖', !!writeErr);
check('坏文件原样保留', fs.readFileSync(solo, 'utf8') === 'not json at all');

fs.rmSync(TMP, { recursive: true, force: true });
console.log('trash-time PASS');
