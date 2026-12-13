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

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return null; }
}

function pidAlive(pid) {
  const n = Number(pid) || 0;
  if (!n) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function isRunning(st) {
  if (!st || !st.running) return false;
  // 老版本/被强杀的任务会留下 running:true 的脏状态；PID 不在了就不要再拿它挡住整库队列
  if (st.pid && !pidAlive(st.pid)) return false;
  if (st.at && Date.now() - Number(st.at) > 6 * 3600 * 1000) return false;
  return true;
}

function status() {
  const st = readState();
  let tail = '';
  try {
    const raw = fs.readFileSync(LOG, 'utf8');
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
    last: tail || (okCount ? '已生成字幕 ' + okCount + ' 集' : ''),
    hasCloud: !!cloudConfigPath(),
    cloudConfig: cfg.cloudConfig || '',
  };
}

function start(folderCid, remoteDir, limit, only, title) {
  if (process.env.SUBTITLE_ASR_NORUN === '1') return { ok: false, msg: '预览模式不启动识别' };
  const st = readState();
  if (isRunning(st)) return { ok: false, msg: '正在跑，等这一轮结束再点' };
  if (!cloudConfigPath()) {
    return { ok: false, msg: '还没配语音识别的云端凭据：把 mediakit 的 cloud_config.json 路径填到 data/config/asr.json 的 cloudConfig' };
  }
  fs.mkdirSync(WORK, { recursive: true });
  const args = [SCRIPT, remoteDir, String(Number(limit) || 0)];
  if (only) args.push(String(only));
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: Object.assign({}, process.env, {
      CLI_CLOUD_CONFIG_FILE: cloudConfigPath(),
      ASR_FOLDER_CID: String(folderCid || ''),
      ASR_TITLE: String(title || ''),
    }),
  });
  child.unref();
  try {
    fs.writeFileSync(STATE, JSON.stringify({
      running: true, state: 'running', folderCid: String(folderCid || ''), title: String(title || ''),
      remoteDir, total: 0, done: 0, current: '', pid: child.pid, at: Date.now(),
    }, null, 2));
  } catch (e) {}
  try { fs.writeFileSync(LOG, ''); } catch (e) {}
  return { ok: true, started: true, pid: child.pid };
}

module.exports = { status, start, cloudConfigPath, saveCfg, loadCfg, STATE };
