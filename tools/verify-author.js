'use strict';
// 署名完整性自检：只检查，不改文件。删掉或改掉署名时，这里会明确报出缺了哪一处。
const A = require('../lib/author');
const c = A.check();

console.log('作者：' + c.author.name);
console.log('邮箱：' + c.author.email);
console.log('QQ：' + c.author.qq);

if (!c.ok) {
  console.error('署名信息不完整：');
  for (const x of c.missing) console.error('  - ' + x);
  console.error('请恢复对应文件；如需移除署名或改名分发，请先联系作者取得书面授权。');
  process.exit(1);
}

console.log('署名信息完整（6 处检查全部通过）');
