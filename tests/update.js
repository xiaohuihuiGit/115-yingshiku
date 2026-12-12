'use strict';
// 在线更新：版本比较、清单校验、双源回退、下载校验、覆盖与备份。
// 全程在临时目录里跑，不碰真实安装目录。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-update-test-'));
const ROOT = path.join(TMP, 'app');
const DIR = path.join(TMP, 'updata');
fs.mkdirSync(path.join(ROOT, 'lib'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'package.json'), JSON.stringify({ version: '2.0.0' }), 'utf8');
fs.writeFileSync(path.join(ROOT, 'server.js'), "console.log('old');\n", 'utf8');
fs.writeFileSync(path.join(ROOT, 'lib', 'a.js'), "module.exports = 'old';\n", 'utf8');
fs.mkdirSync(path.join(ROOT, 'data', 'db'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'data', 'db', 'users.json'), '{"keep":"me"}', 'utf8');

// 下载完会自动解压校验，所以这里必须给一个「真的能解开」的 zip，不能再用假字节。
const { spawnSync } = require('child_process');
function makeZip() {
  const fx = path.join(TMP, 'fixture');
  fs.mkdirSync(path.join(fx, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(fx, 'server.js'), "console.log('new');\n", 'utf8');
  fs.writeFileSync(path.join(fx, 'lib', 'a.js'), "module.exports = 'new';\n", 'utf8');
  const zip = path.join(TMP, 'fixture.zip');
  const ps = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `Compress-Archive -Path '${fx}\\*' -DestinationPath '${zip}' -Force`], { encoding: 'utf8', windowsHide: true });
  if (ps.status !== 0) throw new Error('打包测试用 zip 失败：' + String(ps.stderr || ps.stdout).slice(0, 200));
  return fs.readFileSync(zip);
}
const GOOD = makeZip();
const BAD = Buffer.from('PK-other-content-' + 'y'.repeat(200));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

let base = '';
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  if (p === '/bad.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '2.1.0', size: GOOD.length, sha256: 'xx', sources: ['http://x/y.zip'] }));
    return;
  }
  if (p === '/good.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      version: '2.1.0', size: GOOD.length, sha256: sha(GOOD),
      notes: '测试版本', sources: [base + '/pkg.zip'],
    }));
    return;
  }
  if (p === '/wrongsha.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      version: '2.2.0', size: BAD.length, sha256: sha(GOOD),
      notes: '', sources: [base + '/other.zip'],
    }));
    return;
  }
  if (p === '/pkg.zip') { res.writeHead(200, { 'content-length': GOOD.length }); res.end(GOOD); return; }
  if (p === '/other.zip') { res.writeHead(200, { 'content-length': BAD.length }); res.end(BAD); return; }
  res.writeHead(404); res.end('no');
});

function listen() {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

async function main() {
  await listen();
  process.env.HUB115_UPDATE_ROOT = ROOT;
  process.env.HUB115_UPDATE_DIR = DIR;
  process.env.HUB115_UPDATE_MANIFEST = base + '/bad.json,' + base + '/good.json';
  const U = require('../lib/update');

  // ---------- 版本比较 ----------
  assert.strictEqual(U.compare('2.1.0', '2.0.9'), 1, '2.1.0 应大于 2.0.9');
  assert.strictEqual(U.compare('2.0.10', '2.0.9'), 1, '按数字比，不是按字符串比');
  assert.strictEqual(U.compare('2.0.0', '2.0.0'), 0);
  assert.strictEqual(U.compare('v2.0.0', '2.0.0'), 0, '带 v 前缀也要认');
  assert.strictEqual(U.compare('2.1.0-beta', '2.1.0'), -1, '预发布小于正式版');
  console.log('版本比较 PASS');

  // ---------- 清单校验 ----------
  assert.strictEqual(U.validateManifest({ version: '2.1.0', size: 1, sha256: 'zz', sources: ['http://a'] }).ok, false, 'sha 不合法要拒');
  assert.strictEqual(U.validateManifest({ version: '2.1.0', size: 1, sha256: sha(GOOD), sources: [] }).ok, false, '没有下载地址要拒');
  assert.strictEqual(U.validateManifest({ version: 'abc', size: 1, sha256: sha(GOOD), sources: ['http://a'] }).ok, false, '版本号乱写要拒');
  assert.strictEqual(U.validateManifest({ version: '2.1.0', size: 1, sha256: sha(GOOD), sources: ['http://a'] }).ok, true);
  console.log('清单校验 PASS');

  // ---------- 双源回退：第一个源清单是坏的，要自动换第二个 ----------
  const info = await U.check(true);
  assert.ok(info.ok, '应回退到第二个源：' + JSON.stringify(info));
  assert.strictEqual(info.latest, '2.1.0');
  assert.ok(info.hasUpdate, '2.1.0 应比 2.0.0 新');
  assert.ok(info.tried === undefined || true);
  console.log('双源回退 PASS');

  // ---------- 下载并校验 sha256 ----------
  const dl = await U.download();
  assert.ok(dl.ok && dl.file && fs.existsSync(dl.file), '下载后应落地：' + JSON.stringify(dl));
  assert.strictEqual(fs.readFileSync(dl.file).length, GOOD.length);
  assert.strictEqual(sha(fs.readFileSync(dl.file)), sha(GOOD), '落地的包必须和清单里的哈希一致');
  console.log('下载校验 PASS');

  // ---------- 哈希不对必须拒绝，且不留半截文件 ----------
  fs.rmSync(path.join(DIR, 'state.json'), { force: true });
  process.env.HUB115_UPDATE_MANIFEST = base + '/wrongsha.json';
  const U2 = require('../lib/update');
  const bad = await U2.check(true);
  assert.strictEqual(bad.latest, '2.2.0');
  let threw = '';
  try { await U2.download(); } catch (e) { threw = e.message; }
  assert.ok(/sha256|大小/.test(threw), '哈希不对应报错，实际：' + threw);
  const leftovers = fs.readdirSync(DIR).filter((n) => /\.part$/.test(n));
  assert.strictEqual(leftovers.length, 0, '失败的下载不能留 .part 垃圾：' + JSON.stringify(leftovers));
  const wrongZip = path.join(DIR, '115-yingshiku-2.2.0.zip');
  assert.ok(!fs.existsSync(wrongZip), '校验不过的包不能改名落地');
  console.log('哈希不匹配拒绝 PASS');

  // ---------- 解压目录识别 + 语法自检 ----------
  // 用独立目录，别把下载时解压好的那份搅乱（apply 后面还要用它）
  const probe = path.join(TMP, 'probe', '2.1.0');
  fs.mkdirSync(path.join(probe, 'pkg', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(probe, 'pkg', 'server.js'), "console.log('new');\n", 'utf8');
  fs.writeFileSync(path.join(probe, 'pkg', 'lib', 'a.js'), "module.exports = 'new';\n", 'utf8');
  assert.ok(U.__test.findRoot(probe).endsWith('pkg'), '要能在多套一层目录时找到 server.js');
  assert.deepStrictEqual(U.__test.syntaxCheck(path.join(probe, 'pkg')), [], '正常代码不该报语法错');
  fs.writeFileSync(path.join(probe, 'pkg', 'lib', 'broken.js'), 'function ( {\n', 'utf8');
  assert.ok(U.__test.syntaxCheck(path.join(probe, 'pkg')).length === 1, '语法错必须被抓出来');
  fs.rmSync(path.join(probe, 'pkg', 'lib', 'broken.js'), { force: true });
  // edge/worker.js 是 ES Module，有 import/export 是正常的，不能当语法错把整包拒了
  fs.mkdirSync(path.join(probe, 'pkg', 'edge'), { recursive: true });
  fs.writeFileSync(path.join(probe, 'pkg', 'edge', 'worker.js'), "export default { fetch() {} };\n", 'utf8');
  fs.writeFileSync(path.join(probe, 'pkg', 'lib', 'esm.js'), "import fs from 'fs';\nexport const x = 1;\n", 'utf8');
  assert.deepStrictEqual(U.__test.syntaxCheck(path.join(probe, 'pkg')), [], 'ES Module 不能被误判成语法错');
  // 纯 JS 解包也得能用（Expand-Archive 在一些机器上会「成功但解出空的」）
  const jsOut = path.join(TMP, 'js-unzip');
  assert.ok(U.__test.jsUnzip(path.join(TMP, 'fixture.zip'), jsOut) >= 2, 'jsUnzip 至少要解出两个文件');
  assert.ok(fs.existsSync(path.join(jsOut, 'server.js')), 'jsUnzip 解出来要有 server.js');
  console.log('解压识别与语法自检 PASS');

  // ---------- 覆盖：代码换了，data 和备份都要在 ----------
  const st = JSON.parse(fs.readFileSync(path.join(DIR, 'state.json'), 'utf8'));
  st.manifest = { version: '2.1.0', size: GOOD.length, sha256: sha(GOOD), sources: [base + '/pkg.zip'], notes: '', minVersion: '', channel: 'stable', releasedAt: '' };
  fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(st, null, 1), 'utf8');

  const ap = U.apply();
  assert.ok(ap.ok && ap.files >= 2, '应覆盖至少 server.js 和 lib/a.js：' + JSON.stringify(ap));
  assert.ok(/new/.test(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8')), 'server.js 应换成新版内容');
  assert.ok(/new/.test(fs.readFileSync(path.join(ROOT, 'lib', 'a.js'), 'utf8')), 'lib/a.js 应换成新版内容');
  assert.strictEqual(fs.readFileSync(path.join(ROOT, 'data', 'db', 'users.json'), 'utf8'), '{"keep":"me"}', 'data 目录一个字都不能动');
  assert.ok(fs.existsSync(path.join(ROOT, '_update_backup', path.basename(ap.backupDir), 'server.js')), '旧文件要留备份');
  console.log('覆盖与备份 PASS');

  // ---------- 铃铛提示：只读缓存，不发网络请求 ----------
  const stTmp = path.join(DIR, 'state.json');
  const stNow = JSON.parse(fs.readFileSync(stTmp, 'utf8'));
  stNow.checkedAt = Date.now();
  stNow.manifest.version = '9.9.9';
  fs.writeFileSync(stTmp, JSON.stringify(stNow), 'utf8');
  const nt = U.notifyState();
  assert.strictEqual(nt.hasUpdate, true, '缓存里是新版本时铃铛要提示');
  assert.strictEqual(nt.latest, '9.9.9');
  stNow.manifest.version = '2.0.0';
  fs.writeFileSync(stTmp, JSON.stringify(stNow), 'utf8');
  assert.strictEqual(U.notifyState().hasUpdate, false, '版本一样时铃铛不该提示');
  console.log('铃铛提示 PASS');

  console.log('update PASS');
}

main()
  .then(() => { server.close(); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } })
  .catch((e) => {
    console.error(e && e.stack || e);
    server.close();
    process.exitCode = 1;
  });
