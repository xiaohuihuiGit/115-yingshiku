'use strict';
// 封包用：出 zip → 算 sha256 → 写 version.json。以后发版一条命令，不靠手抄哈希。
//
//   node tools/make-release.js            # 按 package.json 的版本号打包
//   node tools/make-release.js --notes "修了什么"
//
// 产物：dist/115-yingshiku-<版本>.zip、仓库根目录 version.json
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VER = String(pkg.version);
const OUT = path.join(ROOT, 'dist');
const ZIP = path.join(OUT, '115-yingshiku-' + VER + '.zip');

// 用户数据、版本库、备份、构建缓存一律不进包
const SKIP_DIRS = new Set(['data', '.git', 'dist', 'node_modules', '_archive', '_update_backup', '.claude', '.vscode']);
const SKIP_FILES = /(^\.|\.log$|\.bak-|^version\.json$)/i;

function notes() {
  const i = process.argv.indexOf('--notes');
  return i > -1 ? String(process.argv[i + 1] || '') : '';
}

function copyTree(src, dst) {
  const items = fs.readdirSync(src, { withFileTypes: true });
  for (const it of items) {
    if (it.isDirectory() && SKIP_DIRS.has(it.name)) continue;
    if (!it.isDirectory() && SKIP_FILES.test(it.name)) continue;
    const a = path.join(src, it.name);
    const b = path.join(dst, it.name);
    if (it.isDirectory()) {
      fs.mkdirSync(b, { recursive: true });
      copyTree(a, b);
    } else {
      fs.copyFileSync(a, b);
    }
  }
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  const buf = fs.readFileSync(file);
  h.update(buf);
  return h.digest('hex');
}

function main() {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-release-'));
  try {
    copyTree(ROOT, stage);
    try { fs.rmSync(ZIP, { force: true }); } catch (e) { /* 忽略 */ }
    const ps = spawnSync('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      "Compress-Archive -Path '" + stage + "\\*' -DestinationPath '" + ZIP + "' -CompressionLevel Optimal",
    ], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
    if (ps.status !== 0) throw new Error('压缩失败：' + String(ps.stderr || ps.stdout || '').slice(0, 400));
  } finally {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  const size = fs.statSync(ZIP).size;
  const digest = sha256(ZIP);
  const manifest = {
    version: VER,
    channel: 'stable',
    minVersion: '',
    releasedAt: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()),
    notes: notes(),
    size: size,
    sha256: digest,
    // 国内直连 GitHub 经常连不上，前面两个是公益反代，跑得比 GitHub 原链快；后面才是原链和自家备用源。
    sources: [
      'https://gh-proxy.com/https://github.com/xiaohuihuiGit/115-yingshiku/releases/download/v' + VER + '/115-yingshiku-' + VER + '.zip',
      'https://ghfast.top/https://github.com/xiaohuihuiGit/115-yingshiku/releases/download/v' + VER + '/115-yingshiku-' + VER + '.zip',
      'https://github.com/xiaohuihuiGit/115-yingshiku/releases/download/v' + VER + '/115-yingshiku-' + VER + '.zip?download=1',
      'https://hub.xiaohuihui001.xyz/update/115-yingshiku-' + VER + '.zip',
    ],
  };
  fs.writeFileSync(path.join(ROOT, 'version.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  console.log('包：' + ZIP);
  console.log('大小：' + size + ' 字节（' + (size / 1048576).toFixed(1) + ' MB）');
  console.log('sha256：' + digest);
  console.log('清单：' + path.join(ROOT, 'version.json'));
  console.log('');
  console.log('下一步：把 zip 传到 GitHub Release v' + VER + '，再把 version.json 传到备用源并提交进仓库。');
}

main();
