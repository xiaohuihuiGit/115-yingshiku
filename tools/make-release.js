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

// 用户数据、版本库、备份、开发日志、外部二进制一律不进包。
// 注意：只看用户数据/结构，不按文件名过滤业务源码；排除规则全部集中在 shouldSkip 方便单测。
const SKIP_DIR_NAMES = new Set([
  'data', 'dist', 'node_modules', '_archive', '_update_backup', '_audit', 'logs', 'cache',
]);
const SKIP_REL_DIRS = new Set(['public/dl', 'public/update']); // 手机安装包、历史更新包由用户自行下载，不进发布包
const SKIP_FILE_RE = /(^\.|\.log$|\.bak$|\.bak-|\.corrupt-|\.old$|\.zip$|\.exe$|\.apk$|\.msi$|\.dll$|\.node$|^version\.json$|^_)/i;

// 防呆上限：开源版排除后约 15-20MB；私人版带管理面板/文档也在 80MB 内。
// 超过就中止并打印大文件，避免以前把 dist/.workbuddy/备份一起打进 929MB 的事故。
const MAX_FILES = 3000;
const MAX_BYTES = 80 * 1024 * 1024;

function shouldSkip(rel, name, isDir) {
  const base = String(name || '');
  const relPosix = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!base) return true;
  if (base.startsWith('.')) return true;
  if (isDir) {
    if (SKIP_DIR_NAMES.has(base)) return true;
    if (base.startsWith('_')) return true; // _backup* / _rollback_* / _bak 等历史备份
    if (SKIP_REL_DIRS.has(relPosix)) return true;
    return false;
  }
  if (SKIP_FILE_RE.test(base)) return true;
  return false;
}

function collectFiles(root) {
  const out = [];
  function walk(dir, rel) {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const it of items) {
      const relChild = rel ? rel + '/' + it.name : it.name;
      const isDir = it.isDirectory();
      if (shouldSkip(relChild, it.name, isDir)) continue;
      const p = path.join(dir, it.name);
      if (isDir) {
        walk(p, relChild);
      } else if (it.isFile()) {
        try { out.push({ rel: relChild, size: fs.statSync(p).size }); } catch (e) { /* 跳过读不到的文件 */ }
      }
    }
  }
  walk(root, '');
  return out;
}

function copyTree(src, dst, rel) {
  const baseRel = rel || '';
  const items = fs.readdirSync(src, { withFileTypes: true });
  for (const it of items) {
    const relChild = baseRel ? baseRel + '/' + it.name : it.name;
    const isDir = it.isDirectory();
    if (shouldSkip(relChild, it.name, isDir)) continue;
    const a = path.join(src, it.name);
    const b = path.join(dst, it.name);
    if (isDir) {
      fs.mkdirSync(b, { recursive: true });
      copyTree(a, b, relChild);
    } else if (it.isFile()) {
      fs.copyFileSync(a, b);
    }
  }
}

function notes() {
  const i = process.argv.indexOf('--notes');
  return i > -1 ? String(process.argv[i + 1] || '') : '';
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  const buf = fs.readFileSync(file);
  h.update(buf);
  return h.digest('hex');
}

function main() {
  const files = collectFiles(ROOT);
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  console.log('发布清单：' + files.length + ' 个文件，' + (totalBytes / 1048576).toFixed(2) + ' MB（上限 ' + MAX_FILES + ' 个 / ' + (MAX_BYTES / 1048576).toFixed(0) + ' MB）');
  const big = files.slice().sort((a, b) => b.size - a.size).slice(0, 8);
  for (const f of big) console.log('  ' + (f.size / 1048576).toFixed(2) + ' MB  ' + f.rel);
  if (files.length > MAX_FILES || totalBytes > MAX_BYTES) {
    throw new Error('发布包源文件超过上限：' + files.length + ' 个 / ' + (totalBytes / 1048576).toFixed(1) + ' MB（上限 ' + MAX_FILES + ' 个 / ' + (MAX_BYTES / 1048576).toFixed(0) + ' MB），已中止，请检查排除规则');
  }

  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hub115-release-'));
  try {
    copyTree(ROOT, stage, '');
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
  if (size > MAX_BYTES) throw new Error('压缩包超过上限：' + (size / 1048576).toFixed(1) + ' MB，已中止');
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

if (require.main === module) {
  try { main(); } catch (e) { console.error(e && e.message ? e.message : e); process.exit(1); }
}

module.exports = { shouldSkip, collectFiles, copyTree, MAX_FILES, MAX_BYTES, SKIP_DIR_NAMES, SKIP_FILE_RE };