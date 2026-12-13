'use strict';
/*
 * 3.0 预览接口：远程访问医生 / 字幕全库 / 系统体检。
 * 只读为主；唯一的写操作是「按上限清理缓存」和「重建字幕索引」，都不碰 115 和影视库台账。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const PATHS = require('../paths');
const STORAGE = require('../cache');
const GUARD = require('../subtitle-guard');
const ASR = require('../subtitle-asr');
const FINDER = require('../subtitle-finder');
const LOCAL = require('../local-subs');
const PKG = require('../../package.json');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const PREVIEW = process.env.HUB_PREVIEW === '1';

function pct(n, d) { return d > 0 ? Math.round((n / d) * 1000) / 10 : 0; }
function fmtMB(b) { return Math.round((Number(b) || 0) / MB); }
function fmtDur(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return d + ' 天 ' + h + ' 小时';
  if (h) return h + ' 小时 ' + m + ' 分';
  return m + ' 分';
}
function stateOf(ok, warn, bad) { return bad ? 'bad' : (warn ? 'warn' : (ok ? 'ok' : 'off')); }

function diskFree() {
  try {
    const st = fs.statfsSync(PATHS.ROOT);
    return Number(st.bavail) * Number(st.bsize);
  } catch (e) { return 0; }
}

function configCheck() {
  const files = ['storage.json', 'access.json', 'backup115.json', 'asr.json', 'security.json', 'ops.json'];
  const bad = [];
  for (const name of files) {
    const p = path.join(PATHS.DIRS.config, name);
    if (!fs.existsSync(p)) continue;
    try { JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { bad.push(name); }
  }
  return { ok: !bad.length, bad, checked: files.length };
}

function subCoverage() {
  const g = GUARD.status();
  const f = FINDER.status();
  const a = ASR.status();
  const done = Number(g.doneCount) || 0;
  const missing = Number(f.count) || 0;
  const known = done + missing;
  // finder.scanned=0 表示全库缺字幕清单还没扫过，这时候不能拿 0 缺集算成 100%。
  // count 到 300 是 finder 的单次上限，说明后面还有没列出来的，不能当成全库扫完。
  const capped = missing >= 300;
  const scanned = !!f.at && Number(f.scanned) > 0 && !capped;
  return {
    guard: g,
    finder: f,
    asr: a,
    done,
    missing,
    capped,
    scanned,
    percent: scanned ? pct(done, known) : null,
    missingItems: (FINDER.missing().items || []).slice(0, 12),
  };
}

function shortDir(dir) {
  try {
    const rel = path.relative(PATHS.ROOT, dir);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/');
  } catch (e) { /* 用完整路径兜底 */ }
  return dir;
}

function localRoots(s) {
  return LOCAL.roots().map((r) => {
    let exists = false, files = 0, bytes = 0;
    try {
      exists = fs.existsSync(r.dir) && fs.statSync(r.dir).isDirectory();
    } catch (e) { exists = false; }
    if (r.key === 'sub') { files = s.subtitleDirFiles; bytes = s.subtitleDirBytes; }
    else if (r.key === 'srt') { files = s.srtFiles; bytes = s.srtBytes; }
    else if (r.key === 'asr') { files = s.asrFiles; bytes = s.asrBytes; }
    else if (r.key === 'strm') {
      try {
        const list = fs.readdirSync(r.dir, { withFileTypes: true });
        files = list.filter((x) => x.isFile() && /\.(srt|ass|ssa|vtt)$/i.test(x.name)).length;
      } catch (e) { files = 0; }
    }
    return { key: r.key, label: r.label, dir: r.dir, display: shortDir(r.dir), exists, files, bytes };
  });
}

async function remoteInfo(ctx) {
  const addrs = (() => { try { return ctx.addrs() || []; } catch (e) { return []; } })();
  const lan = addrs.filter((a) => !a.ts && !a.v6).map((a) => ({ ip: a.ip, iface: a.iface, url: 'http://' + a.ip + ':' + ctx.PORT }));
  const v6 = addrs.filter((a) => a.v6).map((a) => ({ ip: a.ip, iface: a.iface, url: 'http://[' + a.ip + ']:' + ctx.PORT }));
  let ts = null;
  try { ts = await ctx.tailscaleInfo(); } catch (e) { ts = null; }
  let tun = { url: '', alive: false };
  try { tun = await ctx.tunnelInfo(); } catch (e) { tun = { url: '', alive: false }; }
  let access = { enabled: false };
  try { access = ctx.ACCESS.state() || access; } catch (e) { /* 忽略 */ }
  const peers = (ts && ts.peers) || [];
  const onlinePeers = peers.filter((p) => p.online);
  const tips = [];
  if (tun.url && !tun.alive) tips.push('固定域名在，但本机 cloudflared 没连上；手机用移动数据走这个入口会超时。');
  else if (!tun.url && !tun.alive) tips.push('没配公网隧道；手机用移动数据时只能走 Tailscale，Tailscale 没开就连不上。');
  else if (tun.alive) tips.push('公网隧道进程是活的；如果手机还是打不开，先查域名解析和 Cloudflare 边缘。');
  if (!ts) tips.push('没读到 Tailscale 状态：可能没装、没登录，或 CLI 不在默认路径。');
  else if (!onlinePeers.length) tips.push('Tailscale 里现在没有在线设备；手机上的 Tailscale 要打开并登录同一个账号。');
  if (!lan.length) tips.push('这台电脑没有局域网 IPv4，手机连同一个 Wi-Fi 也进不来。');
  if (!access.enabled) tips.push('访问密码没开；只要端口被映射出去，别人也能进。');
  if (ctx.HTTPS_PORT && !ctx.isHttpsOn()) tips.push('HTTPS 没开；手机浏览器如果强制 HTTPS，会打不开 http 地址。');
  if (PREVIEW) tips.push('这是 3.0 本地预览（端口 ' + ctx.PORT + '）；公网域名仍指向线上 7788，手机移动数据看到的是旧版，不是 3.0。预览请用局域网或 Tailscale 的 ' + ctx.PORT + ' 地址。');
  return {
    preview: PREVIEW,
    port: ctx.PORT,
    local: 'http://127.0.0.1:' + ctx.PORT,
    lan,
    v6,
    tailscale: ts ? { host: ts.host, self: ts.self || [], peers } : null,
    tunnel: { ...tun, host: tun.url || '' },
    access: { passSet: !!access.enabled },
    https: { on: !!ctx.isHttpsOn(), port: ctx.HTTPS_PORT },
    tips,
  };
}

function healthItems(ctx, s, settings, sub, remote) {
  const cap = settings.cacheCapMB * MB;
  const total = s.cacheBytes;
  const disk = diskFree();
  const cfg = configCheck();
  const memFree = os.freemem();
  const memTotal = os.totalmem();
  const items = [
    {
      key: 'service', label: '服务进程', state: 'ok',
      value: 'PID ' + process.pid + ' · 已运行 ' + fmtDur(process.uptime()),
      detail: '端口 ' + ctx.PORT + ' 正在监听；本机访问 ' + remote.local,
      action: '',
    },
    {
      key: 'access', label: '访问密码', state: remote.access.passSet ? 'ok' : 'warn',
      value: remote.access.passSet ? '已开启' : '未开启',
      detail: remote.access.passSet ? '非本机访问需要密码。' : '建议开启，避免端口被映射后外人直接进。',
      action: '去设置页打开访问密码',
    },
    {
      key: 'lan', label: '局域网', state: remote.lan.length ? 'ok' : 'warn',
      value: remote.lan.length ? (remote.lan.length + ' 个地址') : '没有局域网 IPv4',
      detail: remote.lan.map((x) => x.iface + ' ' + x.ip).join(' · ') || '手机连同一个 Wi-Fi 也进不来。',
      action: '',
    },
    {
      key: 'tailscale', label: 'Tailscale', state: remote.tailscale ? (remote.tailscale.peers.some((p) => p.online) ? 'ok' : 'warn') : 'warn',
      value: remote.tailscale ? (remote.tailscale.self[0] || '已登录') : '没读到',
      detail: remote.tailscale
        ? (remote.tailscale.peers.length + ' 台设备，' + remote.tailscale.peers.filter((p) => p.online).length + ' 台在线')
        : '没装/没登录，或 CLI 不在默认路径；手机用移动数据时就没有回连入口。',
      action: '',
    },
    {
      key: 'tunnel', label: '公网隧道', state: remote.tunnel.alive ? 'ok' : (remote.tunnel.url ? 'bad' : 'off'),
      value: remote.tunnel.alive ? '在线' : (remote.tunnel.url ? '域名在，进程没连上' : '未配置'),
      detail: remote.tunnel.url || '只影响手机用移动数据访问；家里同一 Wi-Fi 不受影响。',
      action: '',
    },
    {
      key: 'subtitle', label: '字幕覆盖', state: sub.guard.paused ? 'warn' : ((sub.percent == null || sub.missing > 0) ? 'warn' : 'ok'),
      value: sub.percent == null ? ('未扫全库 · 队列 ' + sub.guard.queued + ' 集') : (sub.percent + '% · 已补 ' + sub.done + ' 集'),
      detail: sub.percent == null
        ? ('还没跑全库缺字幕扫描；后台队列 ' + sub.guard.queued + ' 集' + (sub.guard.paused ? '，当前暂停中' : '') + '。')
        : (sub.missing ? ('还有 ' + sub.missing + ' 集缺字幕；后台队列 ' + sub.guard.queued + ' 集' + (sub.guard.paused ? '，当前暂停中' : '')) : '缺字幕清单是空的。'),
      action: sub.missing ? '打开字幕面板看缺集' : '',
    },
    {
      key: 'cache', label: '本机缓存', state: total > cap ? 'warn' : 'ok',
      value: fmtMB(total) + ' MB / ' + settings.cacheCapMB + ' MB（' + pct(total, cap) + '%）',
      detail: '字幕缓存 ' + fmtMB(s.subtitleBytes) + ' MB，SRT 缓存 ' + fmtMB(s.srtBytes) + ' MB，AI 临时 ' + fmtMB(s.asrTempBytes) + ' MB。',
      action: total > cap ? '按上限清理' : '',
    },
    {
      key: 'disk', label: '磁盘空间', state: disk && disk < 5 * GB ? 'bad' : (disk && disk < 20 * GB ? 'warn' : 'ok'),
      value: disk ? (Math.round(disk / GB * 10) / 10 + ' GB 可用') : '读不到',
      detail: '项目在 ' + PATHS.ROOT,
      action: '',
    },
    {
      key: 'memory', label: '内存', state: memFree / memTotal < 0.08 ? 'warn' : 'ok',
      value: Math.round(memFree / GB * 10) / 10 + ' / ' + Math.round(memTotal / GB * 10) / 10 + ' GB 空闲',
      detail: '进程 RSS ' + Math.round(process.memoryUsage().rss / MB) + ' MB',
      action: '',
    },
    {
      key: 'config', label: '配置文件', state: cfg.ok ? 'ok' : 'bad',
      value: cfg.ok ? '都能解析' : (cfg.bad.join('、') + ' 解析失败'),
      detail: '检查了 ' + cfg.checked + ' 个配置文件；坏文件不会被静默覆盖。',
      action: cfg.ok ? '' : '先备份坏文件再修',
    },
    {
      key: 'subdir', label: '字幕目录', state: (sub.localRoots.find((x) => x.key === 'sub') || {}).exists ? 'ok' : 'warn',
      value: shortDir(s.subtitleDir || '—'),
      detail: (sub.localRoots.find((x) => x.key === 'sub') || {}).files + ' 个文件，' + fmtMB(s.subtitleDirBytes) + ' MB；只读扫描。',
      action: '',
    },
  ];
  return items;
}

function summary(items) {
  const out = { ok: 0, warn: 0, bad: 0, off: 0 };
  for (const x of items) out[x.state] = (out[x.state] || 0) + 1;
  return out;
}

async function overview(ctx) {
  const s = STORAGE.stats();
  const settings = STORAGE.settings();
  settings.subtitleDirDisplay = shortDir(settings.subtitleDir);
  const remote = await remoteInfo(ctx);
  const sub = subCoverage();
  sub.localRoots = localRoots(s);
  const items = healthItems(ctx, s, settings, sub, remote);
  return {
    ok: true,
    preview: false,
    version: PKG.version,
    node: process.version,
    platform: process.platform,
    at: Date.now(),
    uptime: Math.round(process.uptime()),
    storage: s,
    settings,
    remote,
    subtitle: sub,
    features: {
      privateLibrary: true, multiUser: true, backupRestore: true,
      playerDetails: true, aiFind: true, recommend: true, tvMode: false,
      liveTv: true, voice: false, autoSkipIntro: true, mobileTvGate: false,
    },
    health: { summary: summary(items), items },
  };
}

module.exports = function v3Routes(ctx) {
  const admin = (req) => {
    try { return !!ctx.isAdminReq(req); } catch (e) { return false; }
  };

  return {
    'GET /api/v3/overview': async (req) => {
      if (!admin(req)) return { ok: false, msg: '需要管理员权限' };
      return overview(ctx);
    },

    'GET /api/v3/remote': async (req) => {
      if (!admin(req)) return { ok: false, msg: '需要管理员权限' };
      return { ok: true, ...(await remoteInfo(ctx)) };
    },

    'GET /api/v3/subtitles': async (req) => {
      if (!admin(req)) return { ok: false, msg: '需要管理员权限' };
      const s = STORAGE.stats();
      const sub = subCoverage();
      sub.localRoots = localRoots(s);
      return { ok: true, ...sub, settings: STORAGE.settings(), storage: s };
    },

    // 体检可以重复点：只读检查 + 可选的安全自愈，不重启服务、不动 115。
    'POST /api/v3/selfcheck': async (req, u, body) => {
      if (!admin(req)) return { ok: false, msg: '需要管理员权限' };
      const action = String((body && body.action) || 'check');
      if (action === 'cache') {
        try {
          const r = STORAGE.enforce();
          try { ctx.audit(ctx.ipOf(req), 'v3', '预览：按上限清理缓存，释放 ' + Math.round((r.freed || 0) / MB) + ' MB', ctx.actorOf(req)); } catch (e) { /* 忽略 */ }
          return { ok: true, action, msg: '已按上限清理，释放 ' + Math.round((r.freed || 0) / MB) + ' MB', result: r };
        } catch (e) {
          return { ok: false, msg: '清理失败：' + e.message };
        }
      }
      if (action === 'subtitle-index') {
        LOCAL.invalidate();
        return { ok: true, action, msg: '字幕索引已重建，下次播放会重新扫描本地目录' };
      }
      if (action === 'subtitle-resume') {
        try {
          const st = GUARD.resume();
          return { ok: true, action, msg: PREVIEW ? '预览模式已清掉暂停标记；不会启动 AI 识别，等并入后才会真正续跑' : ('字幕队列已恢复，待补 ' + st.queued + ' 集'), status: st };
        } catch (e) {
          return { ok: false, msg: '恢复队列失败：' + e.message };
        }
      }
      if (action !== 'check') return { ok: false, msg: '不支持的动作；3.0 预览不会自动重启服务' };
      return overview(ctx);
    },
  };
};

