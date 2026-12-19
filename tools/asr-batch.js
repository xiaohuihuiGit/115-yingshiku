'use strict';
/**
 * 语音识别批量补字幕（离线跑，给公开字幕站没有的老片用）。
 *
 * 流程：列 115 目录 → 逐集「下载 mkv → 抽音轨 mp3 → mediakit ASR → 生成 srt → 传回同目录」
 * 用法：node tools/asr-batch.js "<115 目录路径>" [最多处理集数]
 *
 * 说明：
 *  - 目录里已经有同名 .srt/.ass 的集直接跳过，不重复花钱；
 *  - 每集处理完写一次 data/cache/asr/progress.json，断了下一次接着跑；
 *  - 依赖本机 mediakit-cli（语音识别）与 tools/ffmpeg.exe。
 */
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const { promisify } = require('util');
const ROOT = path.join(__dirname, '..');
const pathexec = require('path');
const PATHS = require(path.join(ROOT, 'lib', 'paths'));
const N = require(path.join(ROOT, 'lib', 'n115'));
const EMBED = require(path.join(ROOT, 'lib', 'subtitle-embed'));
// 直接命令行跑/守护进程拉起时，补上 mediakit-cli 需要的豆包办公运行时标识（从本地配置读，不写死）。
try {
  const _cfg = JSON.parse(fs.readFileSync(PATHS.p('config', 'asr.json'), 'utf8')) || {};
  if (!process.env.DOUBAO_OFFICE_PLATFORM_APP_ID && _cfg.officeAppId) process.env.DOUBAO_OFFICE_PLATFORM_APP_ID = String(_cfg.officeAppId);
  if (!process.env.DOUBAO_OFFICE_AGENT_NAME && _cfg.officeAgentName) process.env.DOUBAO_OFFICE_AGENT_NAME = String(_cfg.officeAgentName);
  // 看门狗/控制台拉起的服务没有当前会话的鉴权环境变量，从本地配置兜底，避免识别全部报“未配置云端鉴权”
  if (!process.env.DOUBAO_OFFICE_USER_ACCESS_TOKEN && _cfg.userAccessToken) process.env.DOUBAO_OFFICE_USER_ACCESS_TOKEN = String(_cfg.userAccessToken);
} catch (e) { /* 没这份配置就按原环境跑 */ }
const pexec = promisify(execFile);
const CLI = path.join(ROOT, 'tools', '115driver', '115driver.exe');
const FF = path.join(ROOT, 'tools', 'ffmpeg.exe');

// 服务/守护进程的 PATH 和用户终端不一样：直接 spawn('mediakit-cli') 在后台会 ENOENT，
// 表现就是“进程还活着、但一直不识别”。这里显式找到 exe，找不到再退回 PATH。
function findMediakit() {
  const cands = [];
  if (process.env.MEDIAKIT_CLI) cands.push(process.env.MEDIAKIT_CLI);
  try {
    const out = execFileSync('where.exe', ['mediakit-cli'], { encoding: 'utf8', windowsHide: true });
    for (const line of String(out).split(/\r?\n/)) if (line.trim()) cands.push(line.trim());
  } catch (e) { /* PATH 里没有就继续找 */ }
  try {
    const base = path.join(process.env.LOCALAPPDATA || '', 'Doubao', 'User Data', 'Default', 'sandbox_envs_dir', 'envs');
    for (const d of fs.readdirSync(base)) cands.push(path.join(base, d, 'override_dlcs', 'mediakit-cli.exe'));
  } catch (e) { /* 不是豆包环境的机器正常跳过 */ }
  for (const p of cands) { try { if (fs.statSync(p).isFile()) return p; } catch (e) {} }
  return 'mediakit-cli';
}
const MK = findMediakit();
const WORK = path.join(PATHS.p('cache'), 'asr');
const PROGRESS = path.join(WORK, 'progress.json');
const STATE = process.env.ASR_STATE_FILE ? path.resolve(process.env.ASR_STATE_FILE) : path.join(WORK, 'state.json');
const LOG = path.join(WORK, 'batch.log');

// 让设置面板/字幕面板能看到进度：跑起来写 state.json，结束后标 idle
let STATE_BASE = {};
try { STATE_BASE = JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}; } catch (e) { STATE_BASE = {}; }
// 子进程从 ASR.start 拿到目录/片名，别在 setState 时把面板要用的 folderCid 冲掉
if (process.env.ASR_FOLDER_CID) STATE_BASE.folderCid = String(process.env.ASR_FOLDER_CID);
if (process.env.ASR_TITLE) STATE_BASE.title = String(process.env.ASR_TITLE);
function setState(patch) {
  STATE_BASE = Object.assign(STATE_BASE, patch, { at: Date.now() });
  try { fs.mkdirSync(WORK, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(STATE_BASE, null, 2)); } catch (e) {}
}
const VID_RE = /\.(mkv|mp4|ts|avi|mov|wmv)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;

function log(msg) {
  const line = new Date().toLocaleString('zh-CN', { hour12: false }) + '  ' + msg;
  console.log(line);
  // 服务端用 stdio:'ignore' 起子进程，console.log 会丢；必须落盘，字幕守护才拿得到真实失败原因。
  try { fs.mkdirSync(WORK, { recursive: true }); fs.appendFileSync(LOG, line + '\n', 'utf8'); } catch (e) {}
}
function cookieOf(c) { return 'UID=' + c.uid + '; CID=' + c.cid + '; SEID=' + (c.seid || c.se) + '; KID=' + c.kid; }

function readProgress() {
  try { return JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); } catch (e) { return { done: {}, fail: {} }; }
}
function writeProgress(p) {
  try { fs.mkdirSync(WORK, { recursive: true }); fs.writeFileSync(PROGRESS, JSON.stringify(p, null, 2)); } catch (e) {}
}

async function cli(args, opts) {
  const o = opts || {};
  const c = await N.loadCookie();
  const r = await pexec(CLI, ['--json', ...args], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { DRIVER115_COOKIE: cookieOf(c) }),
    timeout: o.timeout || 30 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const raw = String(r.stdout || '').trim();
  const start = raw.indexOf('{');
  if (start < 0) throw new Error('115driver 无输出');
  return JSON.parse(raw.slice(start));
}

function fmt(sec) {
  const ms = Math.max(0, Math.round(Number(sec) * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const z = ms % 1000;
  const p2 = (n) => String(n).padStart(2, '0');
  return p2(h) + ':' + p2(m) + ':' + p2(s) + ',' + String(z).padStart(3, '0');
}

function toSrt(subs, addMs) {
  addMs = Number(addMs) || 0;
  const out = [];
  subs.forEach((it) => {
    const t = String(it.subtitle_text || '').trim();
    if (!t) return;
    const st = Number(it.start_time) + addMs;
    const et = Number(it.end_time || (Number(it.start_time) + 2000)) + addMs;
    out.push(String(out.length + 1));
    out.push(fmt(st) + ' --> ' + fmt(et));
    out.push(t);
    out.push('');
  });
  return out.join('\r\n');
}

function runAsr(mp3) {
  return new Promise((resolve, reject) => {
    // 强制按简体中文识别：不指定语种时，片头日语主题曲会被当成英语，出来一堆 "take me higher" 的乱码
    const p = spawn(MK, ['video', 'asr-subtitles', '--audio-url', mp3, '--language', 'cmn-Hans-CN', '--content-type', 'speech'], { windowsHide: true });
    // 上传 + 建任务有时候会卡住不返回，自己掐表，别让整季就这么停在这儿
    const timer = setTimeout(() => { try { p.kill(); } catch (e) {} reject(new Error('ASR 提交超时（6 分钟没回话）')); }, 6 * 60 * 1000);
    let out = '';
    p.stdout.on('data', (d) => out += d);
    p.stderr.on('data', (d) => out += d);
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out.slice(out.indexOf('{')));
        // 服务端限流时不回 task_id，把原始返回带上，日志里才看得出是限流还是参数错
        if (!j.task_id) return reject(new Error('ASR 未返回 task_id：' + out.replace(/\s+/g, ' ').slice(0, 260)));
        resolve(j.task_id);
      } catch (e) { reject(new Error('ASR 提交失败：' + out.slice(0, 200))); }
    });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function queryTask(taskId) {
  const r = await pexec(MK, ['shared', 'query-task', '--task-id', taskId, '--poll-complete'], { timeout: 4 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const raw = String(r.stdout || '');
  const j = JSON.parse(raw.slice(raw.indexOf('{')));
  if (!Array.isArray(j.subtitles) || !j.subtitles.length) throw new Error('识别结果为空');
  return j.subtitles;
}

async function oneEpisode(remoteDir, file, p) {
  const stem = file.name.replace(VID_RE, '');
  const mkv = path.join(WORK, stem + '.src.mkv');
  const mp3 = path.join(WORK, stem + '.mp3');
  const srt = path.join(WORK, stem + '.srt');
  // 上一次卡在这里的，音轨已经抽好了就别再下一遍 1.2G
  let hasAudio = false;
  try { hasAudio = fs.statSync(mp3).size > 1024 * 1024; } catch (e) { hasAudio = false; }
  if (!hasAudio) {
    log('[下载] ' + file.name);
    const d = await cli(['download', remoteDir.replace(/\/+$/, '') + '/' + file.name, mkv]);
    if (d && d.success === false) throw new Error('下载失败：' + (d.error || ''));
    log('[抽音轨] ' + file.name);
    try {
      await pexec(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', mkv, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', mp3], { timeout: 20 * 60 * 1000, windowsHide: true });
    } finally {
      fs.rmSync(mkv, { force: true });
    }
  }
  log('[识别] ' + file.name);
  // 服务端偶尔限流，直接判失败会把整季漏掉一大半：提交这一步重试四次，退避后再试
  let taskId = '';
  let lastErr = null;
  const backoff = [30000, 90000, 180000];
  for (let attempt = 1; attempt <= 4; attempt++) {
    try { taskId = await runAsr(mp3); lastErr = null; break; } catch (e) {
      lastErr = e;
      log('[识别重试 ' + attempt + '/4] ' + file.name + '：' + e.message);
      if (attempt < 4) await new Promise((r) => setTimeout(r, backoff[attempt - 1] || 180000));
    }
  }
  if (!taskId) throw (lastErr || new Error('识别提交失败'));
  const subs = await queryTask(taskId);
  fs.writeFileSync(srt, '\ufeff' + toSrt(subs), 'utf8');
  log('[上传] ' + stem + '.srt（' + subs.length + ' 条）');
  const u = await cli(['upload', srt, remoteDir], { timeout: 10 * 60 * 1000 });
  if (u && u.success === false) throw new Error('上传失败：' + (u.error || ''));
  fs.rmSync(mp3, { force: true });
  fs.rmSync(srt, { force: true });
  p.done[file.name] = Date.now();
  delete p.fail[file.name];
  writeProgress(p);
  log('[完成] ' + file.name);
}

// 115driver ls 默认只给前 100 条：迪迦这种 122 项的老番，第 1~17 集会被漏掉，
// 表现就是「明明有第 1 集，字幕却永远补不到」。这里按 limit/offset 翻完整个目录。
async function listAll(remoteDir) {
  const out = [];
  const limit = 100;
  for (let off = 0; off < 3000; off += limit) {
    const r = await cli(['ls', remoteDir, '--limit', String(limit), '--offset', String(off)]);
    const files = (r.data && r.data.files) || [];
    out.push(...files);
    if (files.length < limit) break;
  }
  return out;
}

/* 单集直连模式（守护进程用）：
 * 不查 115 目录（/files 被风控时也能跑），直接用 pickcode 拿原片直链，
 * 经本机 Range 代理让 ffmpeg 抽音轨，识别完把 SRT 写进 data/cache/srt（播放器本地字幕源）。
 * 这样不依赖上传接口，同目录家人/手机通过影视库服务照样能挂上字幕。 */
function localStemOf(name) {
  return path.basename(String(name || ''))
    .replace(VID_RE, '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
}

async function submitWithRetry(file, label) {
  let lastErr = null;
  const backoff = [20000, 60000, 120000];
  for (let attempt = 1; attempt <= 4; attempt++) {
    try { return await runAsr(file); } catch (e) {
      lastErr = e;
      log('[识别重试 ' + attempt + '/4] ' + label + '：' + e.message);
      if (attempt < 4) await new Promise((r) => setTimeout(r, backoff[attempt - 1] || 120000));
    }
  }
  throw (lastErr || new Error('识别提交失败'));
}

// 电影/长片音轨 40MB+ 时 mediakit 申请上传地址会失败（实测 43MB 报“响应缺少 result”）。
// 超过 24MB 就按时长切成 20 分钟一段分别识别，再把时间轴往后平移拼回一条完整字幕。
async function transcribeAudio(mp3, label) {
  const sz = fs.statSync(mp3).size;
  const parts = [];
  const base = path.basename(mp3, '.mp3');
  const prefix = base + '.part-';
  if (sz > 24 * 1024 * 1024) {
    for (const f of fs.readdirSync(WORK)) {
      if (f.startsWith(prefix) && f.endsWith('.mp3')) { try { fs.rmSync(path.join(WORK, f), { force: true }); } catch (e) {} }
    }
    await pexec(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-f', 'segment', '-segment_time', '1200', '-reset_timestamps', '1', '-c', 'copy', path.join(WORK, prefix + '%03d.mp3')], { timeout: 5 * 60 * 1000, windowsHide: true });
    const segs = fs.readdirSync(WORK).filter((f) => f.startsWith(prefix) && f.endsWith('.mp3')).sort();
    if (segs.length > 1) {
      log('[分段识别] ' + label + '：' + segs.length + ' 段，每段 20 分钟');
      for (let i = 0; i < segs.length; i++) parts.push({ file: path.join(WORK, segs[i]), offset: i * 1200 * 1000, label: label + ' 第' + (i + 1) + '/' + segs.length + '段' });
    }
  }
  if (!parts.length) parts.push({ file: mp3, offset: 0, label });
  const all = [];
  try {
    for (const part of parts) {
      const taskId = await submitWithRetry(part.file, part.label);
      log('[等待识别结果] ' + part.label);
      let subs = [];
      try { subs = await queryTask(taskId); } catch (e) {
        if (!/识别结果为空/.test(String(e.message || ''))) throw e;
      }
      const before = all.length;
      for (const s of subs) {
        const st = Number(s.start_time) || 0;
        const et = Number(s.end_time || (st + 2000)) || (st + 2000);
        all.push(Object.assign({}, s, { start_time: st + part.offset, end_time: et + part.offset }));
      }
      log('[分段完成] ' + part.label + '：' + (all.length - before) + ' 句');
    }
  } finally {
    for (const part of parts) {
      if (part.file !== mp3) { try { fs.rmSync(part.file, { force: true }); } catch (e) {} }
    }
  }
  return all;
}

async function runDirect(pc, name, title) {
  const t0 = Date.now();
  fs.mkdirSync(WORK, { recursive: true });
  const cacheDir = PATHS.p('cache', 'srt');
  fs.mkdirSync(cacheDir, { recursive: true });
  const stem = localStemOf(name);
  if (!stem) throw new Error('视频名为空');
  const finalSrt = path.join(cacheDir, stem + '.srt');
  let have = false;
  try { have = fs.statSync(finalSrt).size > 200; } catch (e) { have = false; }
  if (have) {
    log('[跳过] 已有本地字幕 ' + path.basename(finalSrt));
    setState({ running: false, state: 'idle', current: '', done: 1, total: 1 });
    return finalSrt;
  }
  const p = readProgress();
  p.done = p.done || {}; p.fail = p.fail || {};
  setState({ running: true, state: 'running', remoteDir: '', total: 1, done: 0, current: name });
  const ext = path.extname(name).toLowerCase() || '.mkv';
  const mp3 = path.join(WORK, 'd-' + pc + '.mp3');
  let haveAudio = false;
  try { haveAudio = fs.statSync(mp3).size > 1024 * 1024; } catch (e) { haveAudio = false; }
  if (haveAudio) {
    log('[续用已抽好的音轨] ' + name + '（' + Math.round(fs.statSync(mp3).size / 1048576) + 'MB）');
  } else {
    log('[下载+抽音轨] ' + name);
    const orig = await N.originalFile(pc);
    if (!orig || !orig.ok || !orig.url) throw new Error('取原片直链失败：' + ((orig && orig.msg) || '115 没返回直链'));
    const proxy = await EMBED.startProxy({ url: orig.url, cookie: orig.cookie, ua: orig.ua, ext });
    try {
      await pexec(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', proxy.url, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', mp3], { timeout: 20 * 60 * 1000, windowsHide: true });
    } finally {
      proxy.close();
    }
  }
  let sz = 0;
  try { sz = fs.statSync(mp3).size; } catch (e) { sz = 0; }
  if (sz < 200 * 1024) { try { fs.rmSync(mp3, { force: true }); } catch (e) {} throw new Error('抽出的音轨为空（' + sz + ' 字节）'); }
  log('[识别] ' + name + '（音轨 ' + Math.max(1, Math.round(sz / 1048576)) + 'MB，已用时 ' + Math.round((Date.now() - t0) / 1000) + 's）');
  let subs = [];
  try {
    subs = await transcribeAudio(mp3, name);
  } catch (e) {
    // 识别失败保留已抽好的音轨（20–45MB），守护重试时直接续用，不再重下整部 2GB 原片
    throw e;
  }
  if (!subs.length) { try { fs.rmSync(mp3, { force: true }); } catch (e) {} throw new Error('识别结果为空'); }
  fs.writeFileSync(finalSrt, '\ufeff' + toSrt(subs), 'utf8');
  fs.rmSync(mp3, { force: true });
  p.done[name] = Date.now(); delete p.fail[name]; writeProgress(p);
  setState({ running: false, state: 'idle', current: '', done: 1, total: 1 });
  log('[完成] ' + name + ' → data/cache/srt/' + stem + '.srt（' + subs.length + ' 句，' + Math.round((Date.now() - t0) / 1000) + 's）');
  return finalSrt;
}

(async () => {
  const directPc = String(process.env.ASR_PC || '').trim();
  const directName = String(process.env.ASR_NAME || '').trim();
  if (directPc && directName) {
    await runDirect(directPc, directName, String(process.env.ASR_TITLE || ''));
    return;
  }
  let remoteDir = String(process.argv[2] || '').trim();
  const limit = Number(process.argv[3]) || 0;
  const only = String(process.argv[4] || '').trim();
  if (!remoteDir) throw new Error('缺少 115 目录');
  // 允许直接传目录 ID（设置面板只知道 cid）
  if (/^\d+$/.test(remoteDir)) {
    const ONLINE = require(path.join(ROOT, 'lib', 'subtitle-online'));
    remoteDir = await ONLINE.resolveRemoteDir(remoteDir, { background: true });
    log('目录 ID 解析成：' + remoteDir);
  }
  fs.mkdirSync(WORK, { recursive: true });
  const ls = await listAll(remoteDir);
  const files = ls;
  const videos = files.filter((f) => VID_RE.test(f.name) && !f.is_dir && !f.isdir);
  const subs = new Set(files.filter((f) => SUB_RE.test(f.name)).map((f) => f.name.replace(SUB_RE, '')));
  const p = readProgress();
  const todo = videos.filter((f) => {
    const stem = f.name.replace(VID_RE, '');
    if (subs.has(stem)) return false;          // 已有同名字幕
    if (p.done[f.name]) return false;
    if (only && !f.name.includes(only)) return false;
    return true;
  });
  log('目录共 ' + videos.length + ' 集，已有字幕 ' + videos.filter((f) => subs.has(f.name.replace(VID_RE, ''))).length + ' 集，待处理 ' + todo.length + ' 集');
  setState({ running: true, state: 'running', remoteDir, total: todo.length, done: 0, current: '' });
  let n = 0;
  let failStreak = 0;
  for (const f of todo) {
    if (limit && n >= limit) break;
    setState({ current: f.name });
    try {
      await oneEpisode(remoteDir, f, p);
      n++;
      failStreak = 0;
      setState({ done: n });
    } catch (e) {
      p.fail[f.name] = { at: Date.now(), msg: e.message.slice(0, 200) };
      writeProgress(p);
      log('[失败] ' + f.name + '：' + e.message);
      // 上游限流/上传地址失败不是这一集的问题：连续两集就走，别把整季都撞一遍
      if (/未返回 task_id|申请上传地址|限流|quota|额度/i.test(String(e.message || ''))) failStreak++;
      else failStreak = 0;
      try { fs.readdirSync(WORK).filter((x) => x.includes(f.name.replace(VID_RE, ''))).forEach((x) => fs.rmSync(path.join(WORK, x), { force: true })); } catch (e2) {}
      if (failStreak >= 2) {
        log('上游连续限流，本轮先停，剩下的下次再补');
        break;
      }
    }
    // 两集之间喘口气：连续提交太快会被服务端限流，越跑越失败
    await new Promise((r) => setTimeout(r, 8000));
  }
  setState({ running: false, state: 'idle', current: '', done: n });
  log('本轮结束，处理 ' + n + ' 集');
})().catch((e) => {
  setState({ running: false, state: 'error', current: '' });
  log('ERR ' + e.message);
  process.exit(1);
});
