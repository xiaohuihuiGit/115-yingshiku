'use strict';
/*
 * 115 云备份：把本机台账快照压缩成一个 zip，上传到 115 的「影视库/软件备份」。
 *
 * 为什么用 115driver CLI：
 *  - 115 的网页上传要 ECDH + OSS 签名，自己拼很容易在升级后失效；
 *  - 这个 CLI 是独立小工具，只在上传时调用，不改变主服务的 115 登录态和请求节流。
 *
 * 边界：
 *  - 只上传台账快照（data/db），不碰影片、不碰 115 上的影视文件；
 *  - 默认每天一次，远端保留最近 N 份；
 *  - 上传失败只记录并发一封邮件，不影响主服务。
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const PATHS = require('./paths');
const JF = require('./json-safe');
const BACKUP = require('./backup');
const N = require('./n115');
const MAIL = require('./mail');

const pexec = promisify(execFile);
const CONFIG = PATHS.p('config', 'backup115.json');
const CACHE = PATHS.p('cache', 'offsite');
const CLI = path.join(PATHS.ROOT, 'tools', '115driver', '115driver.exe');
const DEFAULT = {
  enabled: false,
  remoteDir: '影视库/软件备份',
  everyHours: 24,
  keep: 14,
  lastAt: 0,
  lastFile: '',
  lastMsg: '',
  lastOk: false,
};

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
  if (typeof input.remoteDir === 'string' && input.remoteDir.trim()) {
    out.remoteDir = input.remoteDir.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\.{2,}/g, '');
  }
  out.everyHours = clampInt(input.everyHours, out.everyHours, 1, 168);
  out.keep = clampInt(input.keep, out.keep, 1, 60);
  out.lastAt = Number(input.lastAt) || 0;
  out.lastFile = typeof input.lastFile === 'string' ? input.lastFile : '';
  out.lastMsg = typeof input.lastMsg === 'string' ? input.lastMsg.slice(0, 300) : '';
  out.lastOk = input.lastOk === true;
  return out;
}

function load() {
  try {
    return normalize(JF.read(CONFIG, validObj));
  } catch (e) {
    return clone(DEFAULT);
  }
}
function saveConfig(cfg) {
  try { JF.write(CONFIG, cfg, validObj); } catch (e) { console.log('[云备份] 保存配置失败：' + e.message); }
}

function status() {
  const c = load();
  return {
    ok: true,
    enabled: c.enabled,
    remoteDir: c.remoteDir,
    everyHours: c.everyHours,
    keep: c.keep,
    lastAt: c.lastAt,
    lastFile: c.lastFile,
    lastMsg: c.lastMsg,
    lastOk: c.lastOk,
    cliReady: fs.existsSync(CLI),
    busy: busy,
    local: BACKUP.stats(),
  };
}

let busy = false;
let lastTryAt = 0;

function cookieOf(c) {
  return 'UID=' + c.uid + '; CID=' + c.cid + '; SEID=' + (c.seid || c.se) + '; KID=' + c.kid;
}

async function cli(args, opts) {
  const o = opts || {};
  const c = await N.loadCookie();
  const out = await pexec(CLI, ['--json', ...args], {
    cwd: PATHS.ROOT,
    // Cookie 走环境变量，不上命令行；否则本机进程列表/WMI 能直接看到 115 登录态。
    env: Object.assign({}, process.env, { DRIVER115_COOKIE: cookieOf(c) }),
    timeout: Number(o.timeout) || 180000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const text = String(out.stdout || '').trim();
  if (!text) throw new Error((out.stderr || '115driver 没有返回结果').toString().slice(0, 300));
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('115driver 返回不是 JSON：' + text.slice(0, 200)); }
  if (!j || j.success === false || (j.code && j.code !== 0)) {
    throw new Error((j && (j.message || j.msg)) || (text.slice(0, 200)) || '115 上传失败');
  }
  return j;
}

function tarCommand() {
  // Windows 自带的是 bsdtar，能按 .zip 后缀生成真正的 ZIP。
  // 如果服务从 Git Bash 拉起，PATH 里会先命中 GNU tar，它会把盘符当远程主机，
  // 而且 -a 对 .zip 只会生成一个改名的 tar，恢复时会坏。这里固定用系统 tar。
  if (process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

function assertZip(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(4);
  try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
  if (head.toString('hex') !== '504b0304') throw new Error('压缩结果不是有效 zip，已停止上传');
}

async function zipSnapshot(snapshot) {
  fs.mkdirSync(CACHE, { recursive: true });
  const zip = path.join(CACHE, snapshot + '.zip');
  try { fs.rmSync(zip, { force: true }); } catch (e) { /* 忽略 */ }
  // 注意：服务从 Git Bash 拉起时，PATH 里的 tar 是 GNU tar；它会把盘符路径
  // F:\... 当成远程主机 F 并报 "Cannot connect to F: resolve failed"。
  // 用 cwd 切到缓存目录、-f 只传文件名，避开盘符，Windows/Linux 都兼容。
  await pexec(tarCommand(), ['-a', '-c', '-f', path.basename(zip), '-C', BACKUP.BACKUP_DIR, snapshot], {
    cwd: CACHE,
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (!fs.existsSync(zip)) throw new Error('压缩快照失败：没有生成 zip');
  assertZip(zip);
  return zip;
}

async function pruneRemote(cfg) {
  try {
    const ls = await cli(['ls', cfg.remoteDir, '--json', '--limit', '200']);
    const files = ((ls.data && ls.data.files) || [])
      .filter((f) => f && !f.is_dir && /^\d{8}-\d{6}(-\d+)?\.zip$/.test(String(f.name || '')))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const drop = files.slice(0, Math.max(0, files.length - cfg.keep));
    for (const f of drop) {
      try { await cli(['rm', cfg.remoteDir + '/' + f.name]); } catch (e) { console.log('[云备份] 删远端旧包失败：' + f.name + ' ' + e.message); }
    }
    return { total: files.length, removed: drop.length };
  } catch (e) {
    return { total: 0, removed: 0, error: e.message };
  }
}

async function notify(subject, text) {
  try {
    if (!MAIL.ready || !MAIL.ready()) return;
    await MAIL.send({ subject, text });
  } catch (e) {
    console.log('[云备份] 邮件失败：' + e.message);
  }
}

async function runNow(opts) {
  const o = opts || {};
  if (busy) return { ok: false, msg: '正在备份，稍后再试' };
  busy = true;
  lastTryAt = Date.now();
  const cfg = load();
  let zip = '';
  try {
    if (!fs.existsSync(CLI)) throw new Error('缺少 tools/115driver/115driver.exe');
    let snap = BACKUP.list()[0];
    if (!snap) {
      const b = BACKUP.create();
      snap = b.name;
    }
    zip = await zipSnapshot(snap);
    const up = await cli(['upload', zip, cfg.remoteDir]);
    const remoteName = path.basename(zip);
    const pr = await pruneRemote(cfg);
    cfg.lastAt = Date.now();
    cfg.lastFile = remoteName;
    cfg.lastOk = true;
    cfg.lastMsg = '已上传 ' + remoteName + (pr.removed ? '，清理远端旧包 ' + pr.removed + ' 个' : '');
    saveConfig(cfg);
    if (o.notify !== false) {
      // 成功不必每天发邮件；只有手动测试或失败才发，避免收件箱疲劳
      if (o.forceMail) await notify('【115影视库】云备份成功', '快照 ' + snap + ' 已上传到 115：' + cfg.remoteDir + '/' + remoteName);
    }
    return { ok: true, msg: cfg.lastMsg, file: remoteName, snapshot: snap, remote: up.data || null, prune: pr, status: status() };
  } catch (e) {
    cfg.lastAt = Date.now();
    cfg.lastOk = false;
    cfg.lastMsg = String(e && e.message || '上传失败').slice(0, 300);
    saveConfig(cfg);
    await notify('【115影视库】云备份失败', '时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) + '\n原因：' + cfg.lastMsg + '\n本机快照还在 data/backups，115 上的旧备份没有被删。');
    return { ok: false, msg: cfg.lastMsg, status: status() };
  } finally {
    busy = false;
    if (zip) { try { fs.rmSync(zip, { force: true }); } catch (e) { /* 忽略 */ } }
  }
}

function maybeRun() {
  const cfg = load();
  if (!cfg.enabled) return null;
  if (busy) return null;
  if (cfg.lastAt && Date.now() - cfg.lastAt < cfg.everyHours * 3600 * 1000) return null;
  return runNow({ notify: false }).catch((e) => console.log('[云备份] 后台失败：' + e.message));
}

function save(patch) {
  const cfg = load();
  if (validObj(patch)) {
    if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
    if (patch.remoteDir != null) cfg.remoteDir = normalize({ ...cfg, remoteDir: patch.remoteDir }).remoteDir;
    if (patch.everyHours != null) cfg.everyHours = clampInt(patch.everyHours, cfg.everyHours, 1, 168);
    if (patch.keep != null) cfg.keep = clampInt(patch.keep, cfg.keep, 1, 60);
  }
  saveConfig(cfg);
  return status();
}

function start() {
  setTimeout(() => { maybeRun(); }, 60 * 1000).unref();
  setInterval(() => { maybeRun(); }, 30 * 60 * 1000).unref();
}

module.exports = { status, save, runNow, maybeRun, start, CONFIG, cli, notify, load };
