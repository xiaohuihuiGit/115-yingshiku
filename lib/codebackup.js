'use strict';
/*
 * 整包备份：把「程序 + 台账 + 配置」打成一个可搬走的 zip，
 * 代码或数据有变化时才上传，解压到另一台电脑、装好 Node.js 就能原样跑。
 *
 * 两种模式（设置页的「包含登录态和密码」开关）：
 *  - 普通包（默认，includeSecrets=false）：不含 115 登录态、账号密码、邮箱授权码、
 *    隧道/边缘 token；换机后重新扫码登录、重设访问密码。
 *  - 完整包（includeSecrets=true）：含登录态和密码，包内是明文，只放自己的 115
 *    私有目录，绝不能转发给别人。
 *
 * 边界（两种模式都一样）：
 *  - 不含 data/cache/codebackup（打包过程自己的临时 zip）、data/logs（运行日志）；
 *  - 不含 _bak、*.bak-*、tools/pyenv、public/dl；
 *  - 包内是源码与数据，目标电脑装好 Node.js 18+ 即可运行；
 *  - 上传到 115 需要 tools/115driver/115driver.exe，缺失时只会报错，不影响本地使用。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const PATHS = require('./paths');
const JF = require('./json-safe');
const BACKUP115 = require('./backup115');

const pexec = promisify(execFile);
const ROOT = process.env.HUB115_CODE_ROOT || PATHS.ROOT;
const CONFIG = PATHS.p('config', 'codebackup.json');
const CACHE = PATHS.p('cache', 'codebackup');
const CLI = path.join(ROOT, 'tools', '115driver', '115driver.exe');
const DEFAULT = {
  enabled: false,
  includeSecrets: false,          // 默认普通备份：不含登录态/密码；换机要重新扫码，安全优先
  remoteDir: '影视库/软件备份',
  everyHours: 24,
  keep: 7,
  lastAt: 0,
  lastFile: '',
  lastFingerprint: '',
  lastMsg: '',
  lastOk: false,
  lastBytes: 0,
  lastCheckAt: 0,
};

const ROOT_ITEMS = [
  'server.js', 'package.json', 'icon.ico', 'README.md', 'REMOTE.md', '部署说明.txt',
  '启动.bat', 'autostart-server.bat', 'autostart-tunnel.bat', '手机远程访问.bat', '检查IPv6.bat',
];
const DIRS = ['lib', 'public', 'tools', 'tests', 'edge', 'node_modules', 'data'];
const SKIP_DIRS = new Set(['_bak', '.git', 'pyenv', 'dl', 'node_modules\\pyenv']);
const SKIP_FILES = [
  /\.bak-\d/i,
  /\.bak$/i,
  /115影视库-代码-\d{8}-\d{6}(-\d+)?\.zip$/i,
  // 锁 / 原子写留下的临时残件（.new-<pid>-<hex> / .rel- / .stale-），不能进指纹也不能进包
  /\.(?:new|rel|stale)-\d+-[0-9a-f]{6,}$/i,
];

let busy = false;
let lastTryAt = 0;
let fpCache = { at: 0, value: '', mode: '' };

function validObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function clampInt(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function normalize(input) {
  const out = clone(DEFAULT);
  if (!validObj(input)) return out;
  out.enabled = input.enabled === true;
  out.includeSecrets = input.includeSecrets === true;
  if (typeof input.remoteDir === 'string' && input.remoteDir.trim()) {
    out.remoteDir = input.remoteDir.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\.{2,}/g, '');
  }
  out.everyHours = clampInt(input.everyHours, out.everyHours, 1, 168);
  out.keep = clampInt(input.keep, out.keep, 1, 30);
  out.lastAt = Number(input.lastAt) || 0;
  out.lastFile = typeof input.lastFile === 'string' ? input.lastFile : '';
  out.lastFingerprint = typeof input.lastFingerprint === 'string' ? input.lastFingerprint : '';
  out.lastMsg = typeof input.lastMsg === 'string' ? input.lastMsg.slice(0, 300) : '';
  out.lastOk = input.lastOk === true;
  out.lastBytes = Number(input.lastBytes) || 0;
  out.lastCheckAt = Number(input.lastCheckAt) || 0;
  return out;
}
function load() {
  try { return normalize(JF.read(CONFIG, validObj)); } catch (e) { return clone(DEFAULT); }
}
function saveConfig(cfg) {
  try { JF.write(CONFIG, cfg, validObj); } catch (e) { console.log('[代码备份] 保存配置失败：' + e.message); }
}

// 普通备份（默认）要剔掉的敏感文件：登录态、账号密码、邮箱授权码、隧道/边缘 token、机主手机号。
// 完整迁移包（includeSecrets=true）才带上；完整包内是明文，只应放自己的 115 私有目录。
const SAFE_SKIP_FILES = new Set([
  'data/db/users.json',
  'data/config/access.json',
  'data/config/mail.json',
  'data/config/dav.json',
  'data/config/strm.json',
  'data/config/owner.json',
  'data/config/cf-zone.json',
  'data/config/edge.json',
  'data/config/edge-deployed.json',
  // 这些不是账号密码，但同样是可直接用的凭证；普通包不能带出去。
  'data/config/api-token.txt',
  'data/config/edge-key.txt',
  'data/config/emby302.json',
  'data/config/scrape-settings.json',
  'data/config/cloud-drives.json',
  'data/config/sources.json',
  // 备份/运维状态里带机主的远端目录、任务记录和本机路径，普通包没必要带。
  'data/config/backup115.json',
  'data/config/codebackup.json',
  'data/config/ops.json',
  'data/config/storage.json',
  'data/config/edge-purge.json',
]);
function isSkipDir(name, rel, safe) {
  const child = rel ? rel + '/' + name : name;
  // _bak 是临时回滚目录，里面的旧配置同样带凭证；不能只认名字刚好叫 _bak 的。
  if (SKIP_DIRS.has(name) || /^_bak/i.test(name)) return true;
  if (rel === 'public' && name === 'dl') return true;
  if (rel === 'tools' && name === 'pyenv') return true;
  if (rel === 'data' && name === 'logs') return true;
  // data/cache 全是能重建的缓存：ASR 模型 960MB、海报、字幕文本、低码率副本……进包只会把 zip 撑到 1GB+
  if (rel === 'data' && name === 'cache') return true;
  // data/backups 是台账的历史滚动备份：几十份、20 万个碎小文件，zip 就是被它拖超时的；当前台账本身已在 data/db 里
  if (rel === 'data' && name === 'backups') return true;
  if (rel === 'data/cache' && name === 'codebackup') return true;
  // 抖音自动化用的浏览器配置：体积大、全是本机缓存和个人登录态，任何模式都不进包
  if (child === 'data/config/douyin-profile') return true;
  // 普通备份不带登录态；快照目录里也有 users.json 副本，一起避开
  if (safe && (child === 'data/secrets' || child === 'data/backups')) return true;
  return false;
}
function isSkipFile(name, rel, forFingerprint, safe) {
  // 备份自己的配置每次上传都会变；算指纹时排除，避免自己触发自己。
  if (forFingerprint && rel === 'data/config' && name === 'codebackup.json') return true;
  if (safe && /\.(?:corrupt|bak|old)(?:-|$)/i.test(name)) return true;
  if (safe && SAFE_SKIP_FILES.has(rel ? rel + '/' + name : name)) return true;
  for (let i = 0; i < SKIP_FILES.length; i++) if (SKIP_FILES[i].test(name)) return true;
  return false;
}
function walk(dir, rel, out, forFingerprint, safe) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of ents) {
    const name = ent.name;
    const childRel = rel ? rel + '/' + name : name;
    if (ent.isDirectory()) {
      if (isSkipDir(name, rel, safe)) continue;
      walk(path.join(dir, name), childRel, out, forFingerprint, safe);
    } else if (ent.isFile()) {
      if (isSkipFile(name, rel, forFingerprint, safe)) continue;
      out.push(childRel);
    }
  }
}
function listFiles(forFingerprint, safe) {
  const out = [];
  for (const rel of ROOT_ITEMS) {
    const p = path.join(ROOT, rel);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && !isSkipFile(path.basename(p), '', forFingerprint, safe)) out.push(rel);
    } catch (e) { /* 可选文件缺失 */ }
  }
  for (const rel of DIRS) {
    const p = path.join(ROOT, rel);
    try { if (fs.statSync(p).isDirectory()) walk(p, rel, out, forFingerprint, safe); } catch (e) { /* 可选目录缺失 */ }
  }
  return out.sort();
}

function fingerprint(force, safe) {
  const now = Date.now();
  const mode = safe ? 'safe' : 'full';
  if (!force && fpCache.value && fpCache.mode === mode && now - fpCache.at < 60 * 1000) return fpCache.value;
  const files = listFiles(true, safe);
  const h = crypto.createHash('sha256');
  h.update(mode + '\n');   // 模式变了也要重新打一份，不能因为指纹相同就跳过
  for (const rel of files) {
    try {
      const st = fs.statSync(path.join(ROOT, rel));
      h.update(rel);
      h.update('|');
      h.update(String(st.size));
      h.update('|');
      h.update(String(Math.round(st.mtimeMs)));
      h.update('\n');
    } catch (e) { /* 文件在扫描时消失，忽略 */ }
  }
  const value = h.digest('hex');
  fpCache = { at: now, value, mode };
  return value;
}

function status() {
  const c = load();
  const safe = !c.includeSecrets;
  let dirty = true;
  let fp = '';
  try {
    fp = fingerprint(false, safe);
    dirty = !c.lastFingerprint || c.lastFingerprint !== fp;
  } catch (e) { dirty = true; }
  return {
    ok: true,
    enabled: c.enabled,
    includeSecrets: c.includeSecrets,
    safe: safe,
    remoteDir: c.remoteDir,
    everyHours: c.everyHours,
    keep: c.keep,
    lastAt: c.lastAt,
    lastFile: c.lastFile,
    lastMsg: c.lastMsg,
    lastOk: c.lastOk,
    lastBytes: c.lastBytes,
    lastCheckAt: c.lastCheckAt,
    dirty: dirty,
    fingerprint: fp ? fp.slice(0, 12) : '',
    cliReady: fs.existsSync(CLI),
    busy: busy,
    full: true,
    codeOnly: false,
  };
}

// 备份包里有 500MB 左右的台账/运行环境。以前用 copyFileSync 整段同步复制，
// 复制期间主线程完全不动，看门狗探活超时就会把服务当成挂了重启。
// 改成异步复制，复制大文件时也能正常响应页面请求。
async function copyOne(rel, destRoot) {
  const src = path.join(ROOT, rel);
  const dest = path.join(destRoot, rel);
  const dir = path.dirname(dest);
  await fs.promises.mkdir(dir, { recursive: true });
  try { await fs.promises.copyFile(src, dest); } catch (e) { throw new Error('复制 ' + rel + ' 失败：' + e.message); }
}
async function copyDir(rel, destRoot, safe) {
  const srcDir = path.join(ROOT, rel);
  const destDir = path.join(destRoot, rel);
  await fs.promises.mkdir(destDir, { recursive: true });
  const ents = await fs.promises.readdir(srcDir, { withFileTypes: true });
  for (const ent of ents) {
    const name = ent.name;
    if (ent.isDirectory()) {
      if (isSkipDir(name, rel, safe)) continue;
      await copyDir(rel ? rel + '/' + name : name, destRoot, safe);
    } else if (ent.isFile()) {
      if (isSkipFile(name, rel, false, safe)) continue;
      await copyOne(rel ? rel + '/' + name : name, destRoot);
    }
  }
}

function writeReadme(destRoot, fp, safe) {
  const intro = safe
    ? [
      '这个包是普通备份：包含程序、运行环境、台账和配置。',
      '不含 115 登录态、账号密码、邮箱授权码、隧道/边缘 token，换机后重新扫码登录即可。',
      '这样即使包被误转发，别人也进不了你的网盘和后台。',
    ]
    : [
      '这个包是给迁移用的完整包：包含程序、运行环境、115 登录态、隧道 token、邮箱/访问口令、账号、台账和配置。',
      '特别注意：包里带 data/db/users.json，里面是家庭成员的密码哈希（不是明文，但能被拿去跑字典）；还带 data/secrets 下的 115 登录态和各类 token。',
      '它只应放在你自己的 115 私有目录，不能转发给任何人、不能丢进群聊或公开网盘；别人拿到就能进你的影视库后台。',
      '只是想在别的电脑留一份能跑起来的副本、又不打算转移登录态时，请用「普通备份」而不是这个完整包。',
    ];
  const text = [
    '115 影视库 · 搬移包',
    '生成时间：' + new Date().toLocaleString('zh-CN', { hour12: false }),
    '文件指纹：' + fp,
    '',
    ...intro,
    '',
    '使用方法：',
    '1. 把 zip 完整解压到一个文件夹（不要直接在压缩包里双击）。',
    '2. 在这台电脑装好 Node.js 18+（零第三方依赖，不用 npm install）。',
    '3. 双击「启动.bat」，浏览器会自动打开 http://127.0.0.1:7788。',
    safe ? '4. 这个包不含登录态，第一次打开要扫码登录 115。' : '4. 115 登录态在包里，换机器一般不用重新扫码；过期了在「设置 → 115 登录」重新扫码一次。',
    '5. 目标目录已有 data 时，先停掉旧服务再覆盖，避免两边同时写台账。',
    '',
    safe ? '注意：普通备份不含登录态，换机后要重新扫码、重新设置访问密码。' : '注意：同一个 115 登录态和同一个 Cloudflare 隧道 token 不要两台机器同时当源站；换机时先把旧机停掉。',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(destRoot, '恢复说明.txt'), text, 'utf8');
}
function writeVersion(destRoot, fp, safe) {
  const out = {
    app: '115影视库',
    builtAt: Date.now(),
    fingerprint: fp,
    mode: safe ? '普通备份（不含登录态/密码）' : '完整搬移包（含登录态/密码/台账）',
    sensitive: !safe,
    sensitiveNote: safe ? '不含登录态、账号密码哈希、各类 token' : '含 data/db/users.json 密码哈希、data/secrets 登录态与 token，禁止转发',
    excludes: ['data/logs', 'data/cache', 'data/backups', '_bak', '*.bak-*', 'tools/pyenv', 'public/dl', 'data/config/douyin-profile']
      .concat(safe ? ['data/secrets', 'data/backups', 'data/db/users.json', 'data/config/access.json', 'data/config/mail.json', 'data/config/dav.json', 'data/config/strm.json', 'data/config/owner.json'] : []),
  };
  fs.writeFileSync(path.join(destRoot, '版本信息.json'), JSON.stringify(out, null, 2), 'utf8');
}

function psLiteral(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}
async function makePackage(fp, safe) {
  fs.mkdirSync(CACHE, { recursive: true });
  const stamp = new Date();
  const name = '115影视库-整包-' + stamp.getFullYear()
    + String(stamp.getMonth() + 1).padStart(2, '0') + String(stamp.getDate()).padStart(2, '0')
    + '-' + String(stamp.getHours()).padStart(2, '0') + String(stamp.getMinutes()).padStart(2, '0')
    + String(stamp.getSeconds()).padStart(2, '0') + '.zip';
  const stageRoot = path.join(CACHE, 'stage-' + stamp.getTime());
  const appDir = path.join(stageRoot, '115影视库');
  fs.mkdirSync(appDir, { recursive: true });

  // 上次打包如果被看门狗/关机打断，stage 目录会留下半个 500MB 包，先清掉再开始。
  // 上次压缩超时失败留下的半截 zip 也一并清掉（成功上传的 zip 在上传后会被删）。
  try {
    for (const ent of fs.readdirSync(CACHE, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith('stage-') && ent.name !== ('stage-' + stamp.getTime())) {
        await fs.promises.rm(path.join(CACHE, ent.name), { recursive: true, force: true });
      } else if (ent.isFile() && /^115影视库-整包-\d{8}-\d{6}\.zip$/.test(ent.name)) {
        try { fs.rmSync(path.join(CACHE, ent.name), { force: true }); } catch (e) { /* 清不掉不影响这次 */ }
      }
    }
  } catch (e) { /* 清不掉不影响这次打包 */ }

  let count = 0;
  for (const rel of ROOT_ITEMS) {
    const p = path.join(ROOT, rel);
    try {
      if (fs.statSync(p).isFile() && !isSkipFile(path.basename(p), '', false, safe)) { await copyOne(rel, appDir); count++; }
    } catch (e) { /* 可选文件缺失 */ }
  }
  for (const rel of DIRS) {
    const p = path.join(ROOT, rel);
    try { if (fs.statSync(p).isDirectory()) await copyDir(rel, appDir, safe); } catch (e) { /* 可选目录缺失 */ }
  }

  // data 完整进包；只保留空目录骨架这一步是给老包兼容，实际有 data 时会被整段复制。
  for (const d of ['data', 'data/config', 'data/db', 'data/cache', 'data/logs']) {
    try { fs.mkdirSync(path.join(appDir, d), { recursive: true }); } catch (e) { }
  }
  writeReadme(appDir, fp, safe);
  writeVersion(appDir, fp, safe);

  const zip = path.join(CACHE, name);
  try { fs.rmSync(zip, { force: true }); } catch (e) { }
  // 不用 tar 打 zip：Windows 资源管理器/Expand-Archive 会把 tar 写的中文名读成乱码。
  // ZipFile 会带 UTF-8 文件名标记，解压后仍是「115影视库」，速度也比 Compress-Archive 稳。
  const ps = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "if(Test-Path -LiteralPath " + psLiteral(zip) + "){Remove-Item -LiteralPath " + psLiteral(zip) + " -Force}",
    "[System.IO.Compression.ZipFile]::CreateFromDirectory(" + psLiteral(stageRoot) + ", " + psLiteral(zip) + ", [System.IO.Compression.CompressionLevel]::Optimal, $false)",
  ].join(';');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  try {
    await pexec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      cwd: ROOT,
      timeout: 15 * 60 * 1000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (e) {
    // 别再把一长串 EncodedCommand 当报错原因发到邮箱；写清楚是超时、退出码还是哪句报错。
    const detail = e && e.killed ? '压缩超时被中止（超过 15 分钟）'
      : ('压缩进程出错（退出码 ' + (e && e.code != null ? e.code : '未知') + '）');
    const raw = String((e && (e.stderr || e.stdout)) || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    throw new Error('压缩整包失败：' + detail + (raw ? '：' + raw : ''));
  }
  if (!fs.existsSync(zip)) throw new Error('压缩整包失败：没有生成 zip');
  const bytes = fs.statSync(zip).size;
  if (bytes < 10 * 1024 * 1024) throw new Error('整包异常偏小：' + bytes + ' 字节，可能没有复制到运行环境');
  return { zip, name, bytes, stageRoot, count };
}

async function pruneRemote(cfg) {
  try {
    const ls = await BACKUP115.cli(['ls', cfg.remoteDir, '--json', '--limit', '200']);
    const files = ((ls.data && ls.data.files) || [])
      .filter((f) => f && !f.is_dir && /^115影视库-(?:代码|整包)-\d{8}-\d{6}(-\d+)?\.zip$/.test(String(f.name || '')))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const drop = files.slice(0, Math.max(0, files.length - cfg.keep));
    for (const f of drop) {
      try { await BACKUP115.cli(['rm', cfg.remoteDir + '/' + f.name]); } catch (e) { console.log('[代码备份] 删除远端旧包失败：' + f.name + ' ' + e.message); }
    }
    return { total: files.length, removed: drop.length };
  } catch (e) {
    return { total: 0, removed: 0, error: e.message };
  }
}

async function notify(subject, text) {
  try {
    if (BACKUP115.notify) await BACKUP115.notify(subject, text);
  } catch (e) { console.log('[代码备份] 邮件失败：' + e.message); }
}

async function runNow(opts) {
  const o = opts || {};
  if (busy) return { ok: false, msg: '正在打包，稍后再试' };
  busy = true;
  lastTryAt = Date.now();
  const cfg = load();
  let made = null;
  try {
    if (!fs.existsSync(CLI)) throw new Error('缺少 tools/115driver/115driver.exe');
    const safe = !cfg.includeSecrets;
    const fp = fingerprint(true, safe);
    if (!o.force && cfg.lastFingerprint && fp === cfg.lastFingerprint) {
      cfg.lastAt = Date.now();
      cfg.lastCheckAt = Date.now();
      cfg.lastOk = true;
      cfg.lastMsg = '代码和数据没有变化，跳过打包';
      saveConfig(cfg);
      const st = status();
      st.busy = false;
      return { ok: true, skipped: true, msg: cfg.lastMsg, status: st };
    }

    console.log('[代码备份] 开始打包，指纹 ' + fp.slice(0, 12));
    made = await makePackage(fp, safe);
    console.log('[代码备份] 已生成 ' + made.name + '，' + Math.round(made.bytes / 1024 / 1024) + ' MB');
    await BACKUP115.cli(['upload', made.zip, cfg.remoteDir], { timeout: 20 * 60 * 1000 });
    const pr = await pruneRemote(cfg);
    cfg.lastAt = Date.now();
    cfg.lastCheckAt = cfg.lastAt;
    cfg.lastFile = made.name;
    cfg.lastFingerprint = fp;
    cfg.lastOk = true;
    cfg.lastBytes = made.bytes;
    cfg.lastMsg = '已上传 ' + made.name + '（' + Math.round(made.bytes / 1024 / 1024) + ' MB，' + (safe ? '普通包' : '完整包') + '）'
      + (pr.removed ? '，清理远端旧包 ' + pr.removed + ' 个' : '');
    saveConfig(cfg);
    if (o.notify !== false && o.forceMail) {
      await notify('【115影视库】整包备份成功', '整包 ' + made.name + ' 已上传到 115：' + cfg.remoteDir + '/' + made.name);
    }
    const st = status();
    st.busy = false;
    return { ok: true, msg: cfg.lastMsg, file: made.name, bytes: made.bytes, fingerprint: fp, prune: pr, status: st };
  } catch (e) {
    cfg.lastAt = Date.now();
    cfg.lastCheckAt = cfg.lastAt;
    cfg.lastOk = false;
    cfg.lastMsg = String(e && e.message || '整包备份失败').slice(0, 300);
    saveConfig(cfg);
    await notify('【115影视库】整包备份失败', '时间：' + new Date().toLocaleString('zh-CN', { hour12: false })
      + '\n原因：' + cfg.lastMsg + '\n本机代码和数据没有动，115 上的旧整包也没有删。');
    const st = status();
    st.busy = false;
    return { ok: false, msg: cfg.lastMsg, status: st };
  } finally {
    busy = false;
    if (made) {
      try { fs.rmSync(made.zip, { force: true }); } catch (e) { }
      try { fs.rmSync(made.stageRoot, { recursive: true, force: true }); } catch (e) { }
    }
  }
}

function maybeRun() {
  const cfg = load();
  if (!cfg.enabled) return null;
  if (busy) return null;
  const now = Date.now();
  const wait = cfg.everyHours * 3600 * 1000;
  if (cfg.lastAt) {
    const delay = cfg.lastOk ? wait : 30 * 60 * 1000;
    if (now - cfg.lastAt < delay) return null;
  }
  let fp;
  const safe = !cfg.includeSecrets;
  try { fp = fingerprint(true, safe); } catch (e) { return null; }
  if (cfg.lastFingerprint && fp === cfg.lastFingerprint) {
    cfg.lastAt = now;
    cfg.lastCheckAt = now;
    cfg.lastOk = true;
    cfg.lastMsg = '代码和数据没有变化，跳过本次打包';
    saveConfig(cfg);
    return null;
  }
  return runNow({ notify: false }).catch((e) => console.log('[代码备份] 后台备份失败：' + e.message));
}

function save(patch) {
  const cfg = load();
  if (validObj(patch)) {
    if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
    if (typeof patch.includeSecrets === 'boolean') cfg.includeSecrets = patch.includeSecrets;
    if (patch.remoteDir != null) cfg.remoteDir = normalize({ ...cfg, remoteDir: patch.remoteDir }).remoteDir;
    if (patch.everyHours != null) cfg.everyHours = clampInt(patch.everyHours, cfg.everyHours, 1, 168);
    if (patch.keep != null) cfg.keep = clampInt(patch.keep, cfg.keep, 1, 30);
  }
  saveConfig(cfg);
  return status();
}

function start() {
  setTimeout(() => { maybeRun(); }, 90 * 1000).unref();
  setInterval(() => { maybeRun(); }, 30 * 60 * 1000).unref();
}

module.exports = { status, save, runNow, maybeRun, start, fingerprint, listFiles, makePackage, CONFIG, CACHE };

