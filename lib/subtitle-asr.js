'use strict';
/*
 * AI 识别补字幕（老片专用）
 *  - 字幕站根本没有的片（老番、冷门日剧），靠语音识别自己出中文字幕；
 *  - 走本机 mediakit-cli 做识别，tools/asr-batch.js 串行跑整季；
 *  - 这里只管「起一个后台进程 + 报进度」，具体活全在 asr-batch.js。
 *
 * 边界：
 *  - 只在管理员点了才跑，不自动全库铺开（识别要花额度、要好几个小时）；
 *  - 目录里已经有同名 .srt/.ass 的集跳过，不重复跑；
 *  - mediakit 的云端配置路径存 data/config/asr.json，缺了直接告诉用户去补。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const PATHS = require('./paths');
const JF = require('./json-safe');

const ROOT = PATHS.ROOT;
const CONFIG = PATHS.p('config', 'asr.json');
const WORK = PATHS.p('cache', 'asr');
const STATE = path.join(WORK, 'state.json');
const LOG = path.join(WORK, 'batch.log');
const SCRIPT = path.join(ROOT, 'tools', 'asr-batch.js');

function loadCfg() {
  try {
    const c = JF.read(CONFIG, (o) => !!o && typeof o === 'object');
    return c && typeof c === 'object' ? c : {};
  } catch (e) { return {}; }
}
function saveCfg(o) { try { JF.write(CONFIG, o, (v) => !!v && typeof v === 'object'); } catch (e) {} }

function cloudConfigPath() {
  const c = loadCfg();
  if (c.cloudConfig && fs.existsSync(c.cloudConfig)) return c.cloudConfig;
  if (process.env.CLI_CLOUD_CONFIG_FILE && fs.existsSync(process.env.CLI_CLOUD_CONFIG_FILE)) return process.env.CLI_CLOUD_CONFIG_FILE;
  return '';
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file || STATE, 'utf8')); } catch (e) { return null; }
}
function stateFileOf(slot) {
  return slot ? path.join(WORK, 'state-s' + Number(slot) + '.json') : STATE;
}

function pidAlive(pid) {
  const n = Number(pid) || 0;
  if (!n) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

// batch.log 只用于看最后一行失败原因；不要每次 status 都把几十 MB 整文件读进来，也别让它无限涨。
function tailOf(file, maxBytes) {
  let fd;
  try {
    const st = fs.statSync(file);
    if (!st.size) return '';
    const start = Math.max(0, st.size - maxBytes);
    const buf = Buffer.alloc(st.size - start);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } catch (e) { return ''; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) {} } }
}
function pruneLog() {
  try {
    if (!fs.existsSync(LOG) || fs.statSync(LOG).size <= 4 * 1024 * 1024) return;
    const tail = tailOf(LOG, 512 * 1024);
    const cut = tail.indexOf('\n');
    fs.writeFileSync(LOG, cut >= 0 ? tail.slice(cut + 1) : tail);
  } catch (e) { /* 日志裁剪失败不影响识别 */ }
}
try { pruneLog(); } catch (e) {}

function isRunning(st) {
  if (!st || !st.running) return false;
  // 老版本/被强杀的任务会留下 running:true 的脏状态；PID 不在了就不要再拿它挡住整库队列
  if (st.pid && !pidAlive(st.pid)) return false;
  if (st.at && Date.now() - Number(st.at) > 6 * 3600 * 1000) return false;
  return true;
}

function status() {
  // 多路识别时每个并发槽位各写一份状态文件，这里挑正在跑的（没有就挑最新的）给面板看
  let st = null;
  for (const f of [STATE, stateFileOf(1), stateFileOf(2), stateFileOf(3), stateFileOf(4)]) {
    const x = readState(f);
    if (!x) continue;
    if (!st) { st = x; continue; }
    if (isRunning(x) && !isRunning(st)) st = x;
    else if (isRunning(x) === isRunning(st) && Number(x.at || 0) > Number(st.at || 0)) st = x;
  }
  let tail = '';
  try {
    const raw = tailOf(LOG, 64 * 1024);
    tail = raw.split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
  } catch (e) { /* 没日志 */ }
  // state.json 只有新版本会写；缺了就看 progress.json 里已经完成的集数，别让面板显示成 0
  let okCount = 0;
  try {
    const pg = JSON.parse(fs.readFileSync(path.join(WORK, 'progress.json'), 'utf8'));
    okCount = Object.keys(pg.done || {}).length;
  } catch (e) { /* 没进度 */ }
  const cfg = loadCfg();
  const running = isRunning(st);
  return {
    ok: true,
    running,
    state: running ? 'running' : ((st && st.state && st.state !== 'running') ? st.state : (okCount ? 'done' : 'idle')),
    folderCid: (st && st.folderCid) || '',
    remoteDir: (st && st.remoteDir) || '',
    total: (st && st.total) || 0,
    done: (st && st.done) || okCount,
    current: (st && st.current) || '',
    // last 只报真实日志/退出信息；“已生成字幕 26 集”是历史累计进度，不能拿来当失败原因。
    last: tail || (st && st.last) || '',
    doneCount: okCount,
    hasCloud: !!cloudConfigPath(),
    cloudConfig: cfg.cloudConfig || '',
  };
}

function start(folderCid, remoteDir, limit, only, title, pc, name, slot) {
  if (process.env.SUBTITLE_ASR_NORUN === '1') return { ok: false, msg: '预览模式不启动识别' };
  const slotNo = Math.max(0, Number(slot) || 0);
  const stFile = stateFileOf(slotNo);
  const st = readState(stFile);
  if (isRunning(st)) return { ok: false, msg: '正在跑，等这一轮结束再点' };
  if (!cloudConfigPath()) {
    return { ok: false, msg: '还没配语音识别的云端凭据：把 mediakit 的 cloud_config.json 路径填到 data/config/asr.json 的 cloudConfig' };
  }
  fs.mkdirSync(WORK, { recursive: true });
  if (!slotNo) {
    // 兼容老单路入口：先清旧日志再起子进程
    try { fs.writeFileSync(LOG, ''); } catch (e) {}
  }
  const args = [SCRIPT, remoteDir, String(Number(limit) || 0)];
  if (only) args.push(String(only));
  // 服务是控制台/启动器拉起来的，进程环境里没有豆包办公的运行时标识；
  // mediakit-cli 提交识别任务时必须带这两个变量，否则会报 InvalidParameter（之前连续失败 8 次就是这个）。
  const cfg = loadCfg();
  const env = Object.assign({}, process.env, {
    CLI_CLOUD_CONFIG_FILE: cloudConfigPath(),
    ASR_FOLDER_CID: String(folderCid || ''),
    ASR_TITLE: String(title || ''),
    ASR_PC: String(pc || ''),
    ASR_NAME: String(name || only || ''),
    ASR_STATE_FILE: stFile,
  });
  if (!env.DOUBAO_OFFICE_PLATFORM_APP_ID && cfg.officeAppId) env.DOUBAO_OFFICE_PLATFORM_APP_ID = String(cfg.officeAppId);
  if (!env.DOUBAO_OFFICE_AGENT_NAME && cfg.officeAgentName) env.DOUBAO_OFFICE_AGENT_NAME = String(cfg.officeAgentName);
  if (!env.DOUBAO_OFFICE_USER_ACCESS_TOKEN && cfg.userAccessToken) env.DOUBAO_OFFICE_USER_ACCESS_TOKEN = String(cfg.userAccessToken);
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.unref();
  try {
    fs.writeFileSync(stFile, JSON.stringify({
      running: true, state: 'running', slot: slotNo, folderCid: String(folderCid || ''), title: String(title || ''),
      remoteDir, total: 0, done: 0, current: String(name || only || ''), pid: child.pid, at: Date.now(),
    }, null, 2));
  } catch (e) {}
  return { ok: true, started: true, pid: child.pid };
}

module.exports = { status, start, cloudConfigPath, saveCfg, loadCfg, STATE };
