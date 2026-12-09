'use strict';
// 日志滚动的行为验证：超过上限才切、切完原文件能重新写、14 天前的老档会被清掉、
// 不会误删 access.log 本身。
const fs = require('fs');
const os = require('os');
const path = require('path');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-logrot-'));
const { rotateLog, pruneLogs } = require(path.join(__dirname, '..', 'lib', 'logrot'));

let fail = 0;
const check = (n, ok) => { if (!ok) { fail++; } console.log((ok ? 'ok ' : 'FAIL ') + n); };

const p = path.join(DIR, 'access.log');
fs.writeFileSync(p, 'x'.repeat(1024));
check('未超限不滚动', rotateLog(DIR, 'access.log', 8 * 1024 * 1024) === null && fs.existsSync(p));

fs.writeFileSync(p, 'y'.repeat(1024));
const to = rotateLog(DIR, 'access.log', 512);
check('超限后切出带时间戳的旧档', !!to && /access-\d{8}-\d{4}(-\d+)?\.log$/.test(path.basename(to)));
check('旧档带原内容', fs.readFileSync(to, 'utf8').startsWith('y'));
check('原 access.log 已让位', !fs.existsSync(p));
fs.appendFileSync(p, 'after\n');
check('切完原文件可继续写', fs.readFileSync(p, 'utf8') === 'after\n');

// 老档清理：把其中一个的修改时间调到 20 天前
const old = path.join(DIR, 'access-20200101-0000.log');
fs.writeFileSync(old, 'old');
const t = Date.now() - 20 * 24 * 3600 * 1000;
fs.utimesSync(old, new Date(t), new Date(t));
const removed = pruneLogs(DIR, 14);
check('20 天前的老档被清掉（清 ' + removed + ' 个）', removed >= 1 && !fs.existsSync(old));
check('最近切出的档还在', fs.existsSync(to));
check('access.log 本身没被清', fs.existsSync(p));

fs.rmSync(DIR, { recursive: true, force: true });
console.log(fail ? 'logrot FAIL' : 'logrot PASS');
process.exit(fail ? 1 : 0);
