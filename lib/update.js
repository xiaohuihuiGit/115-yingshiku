'use strict';
// 在线更新：查清单 → 下载 → 校验 sha256 → 解压 → 语法自检 → 备份 → 覆盖 → 退出由启动脚本拉起新版。
//
// 几条硬规矩（改之前先读）：
// 1. 只覆盖代码，data/（账号、密钥、台账、缓存）、.git/、日志、用户的 .bat 一律不碰。
// 2. sha256 对不上就不落地，半截文件写 .part，校验通过才改名。
// 3. 覆盖前把「将被替换的文件」逐份备份到 _update_backup/<版本>-<时间>，出问题能手工放回去。
// 4. 覆盖前对每个 .js 做一次语法编译（vm.Script，不执行），语法错的新包直接拒绝。
// 5. 本模块不自己 kill 进程：覆盖完由调用方退出，启动脚本的循环会把新版拉起来。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const vm = require('vm');
const { spawnSync } = require('child_process');
const P = require('./paths');

const ROOT = process.env.HUB115_UPDATE_ROOT || P.ROOT;
const DIR = process.env.HUB115_UPDATE_DIR || path.join(P.DIRS.data, 'update');
const STATE_FILE = path.join(DIR, 'state.json');
const BACKUP_ROOT = path.join(ROOT, '_update_backup');
const CACHE_MS = 6 * 60 * 60 * 1000;      // 清单缓存 6 小时
const SKIP_TOP = new Set(['data', '.git', '_update_backup', 'node_modules', 'dist']);
const SKIP_FILE = /(^\.|\.log$|\.bak-|^AUTHOR\.json$|\.bat$|\.cmd$|\.exe$)/i;

const DEFAULT_SOURCES = [
  'https://hub.xiaohuihui001.xyz/update/version.json',
  'https://raw.githubusercontent.com/xiaohuihuiGit/115-yingshiku/main/version.json',
  'https://cdn.jsdelivr.net/gh/xiaohuihuiGit/115-yingshiku@main/version.json',
];

// 后台任务的可观察进度，前端轮询 /api/update/state 读它。
const prog = { phase: 'idle', percent: 0, msg: '', at: 0 };
function setPhase(phase, percent, msg) {
  prog.phase = phase;
  prog.percent = Math.max(0, Math.min(100, Math.round(percent || 0)));
  prog.msg = String(msg || '');
  prog.at = Date.now();
}

// 本机自带的清单：public/update/version.json 是随包发出去的，装完就是最新的，
// 比等 CDN 刷新（jsDelivr 能把 @main 缓存好几个小时）靠谱得多。
function localManifest() {
  for (const rel of ['public/update/version.json', 'version.json']) {
    try {
      const p = path.join(ROOT, rel);
      if (!fs.existsSync(p)) continue;
      const v = validateManifest(JSON.parse(fs.readFileSync(p, 'utf8')));
      if (v.ok) return { m: v.manifest, url: 'file:' + rel };
    } catch (e) { /* 读坏了就当没有 */ }
  }
  return null;
}

function sources() {
  const env = String(process.env.HUB115_UPDATE_MANIFEST || '').trim();
  if (env) return env.split(',').map((s) => s.trim()).filter(Boolean);
  return DEFAULT_SOURCES.slice();
}

function currentVersion() {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0');
  } catch (e) { return '0.0.0'; }
}

// 2.1.0 比 2.0.10 大：按段比数字，缺段当 0，预发布后缀（-beta）按小于正式版处理。
function compare(a, b) {
  const split = (v) => {
    const s = String(v || '').trim().replace(/^v/i, '');
    const m = s.match(/^(\d+(?:\.\d+)*)(?:-([0-9a-z.-]+))?/i);
    return m ? { nums: m[1].split('.').map((x) => parseInt(x, 10) || 0), pre: m[2] || '' } : { nums: [0], pre: '' };
  };
  const x = split(a);
  const y = split(b);
  const n = Math.max(x.nums.length, y.nums.length);
  for (let i = 0; i < n; i++) {
    const l = x.nums[i] || 0;
    const r = y.nums[i] || 0;
    if (l !== r) return l > r ? 1 : -1;
  }
  if (x.pre && !y.pre) return -1;
  if (!x.pre && y.pre) return 1;
  if (x.pre === y.pre) return 0;
  return x.pre > y.pre ? 1 : -1;
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeState(patch) {
  fs.mkdirSync(DIR, { recursive: true });
  const next = Object.assign({}, readState(), patch || {});
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 1), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
  return next;
}

async function fetchJson(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'cache-control': 'no-cache' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// 清单只认这些字段，少一个都不当成有效版本，宁可报“检查失败”也不弹更新。
function validateManifest(o) {
  if (!o || typeof o !== 'object') return { ok: false, msg: '清单不是对象' };
  if (!/^\d+\.\d+\.\d+/.test(String(o.version || ''))) return { ok: false, msg: '版本号格式不对' };
  if (!/^[0-9a-f]{64}$/i.test(String(o.sha256 || ''))) return { ok: false, msg: '缺少 sha256' };
  const list = Array.isArray(o.sources) ? o.sources.filter((u) => /^https?:\/\//i.test(String(u))) : [];
  if (!list.length) return { ok: false, msg: '没有可用的下载地址' };
  if (!(Number(o.size) > 0)) return { ok: false, msg: '缺少包大小' };
  return {
    ok: true,
    manifest: {
      version: String(o.version),
      minVersion: String(o.minVersion || ''),
      channel: String(o.channel || 'stable'),
      releasedAt: String(o.releasedAt || ''),
      notes: String(o.notes || ''),
      size: Number(o.size),
      sha256: String(o.sha256).toLowerCase(),
      sources: list,
    },
  };
}

async function check(force) {
  const st = readState();
  const cur = currentVersion();
  // 缓存还有个坑：本地版本已经比清单新（刚手动升过/自己发包）时，旧缓存会一直说「发现新版本 2.1.2」，
  // 点了下载又因为 hasUpdate=false 什么都不做，看着像按钮坏了。这种情况直接当缓存失效，重新拉一次。
  const cached = st.manifest && st.checkedAt && (Date.now() - st.checkedAt < CACHE_MS) && compare(st.manifest.version, cur) >= 0;
  let manifest = cached ? st.manifest : null;
  const tried = [];

  if (!manifest || force) {
    const list = sources();
    // jsDelivr 这类 CDN 会把 @main 缓存好几个小时，排在最前面就会一直读到旧清单（刚发完版却提示旧版本号）。
    // 所以几个源都问一遍，谁报的版本号最高就用谁；拿到比本地新的就提前收工。
    const found = [];
    const loc = localManifest();
    if (loc) found.push(loc);
    const newer = () => found.some((f) => compare(f.m.version, cur) > 0);
    for (const url of list) {
      if (newer()) break;
      try {
        const raw = await fetchJson(url, 10000);
        const v = validateManifest(raw);
        if (!v.ok) { tried.push({ url, error: v.msg }); continue; }
        found.push({ m: v.manifest, url });
        if (compare(v.manifest.version, cur) > 0) break;
      } catch (e) {
        tried.push({ url, error: String((e && e.message) || e) });
      }
    }
    if (found.length) {
      let best = found[0];
      for (const f of found) if (compare(f.m.version, best.m.version) > 0) best = f;
      manifest = best.m;
      writeState({ manifest, checkedAt: Date.now(), manifestFrom: best.url, checkError: '' });
    }
  }

  if (!manifest) {
    // 任意一个源明确 404：说明仓库里还没放 version.json，也就是我们还没正式发过新版。
    // 另一个源超时不能把结论翻成“失败”，否则国内源一慢，用户就看到红字。
    const any404 = tried.some((t) => /\b404\b/.test(String(t.error)));
    if (any404) {
      writeState({ manifest: null, checkedAt: Date.now(), checkError: '', checkTried: tried });
      return { ok: true, upToDate: true, current: cur, latest: cur, hasUpdate: false, notes: '', at: Date.now() };
    }
    const msg = '检查失败，两个源都拿不到清单';
    writeState({ checkError: msg, checkTried: tried, checkedAt: Date.now() });
    return { ok: false, msg, current: cur, tried, at: Date.now() };
  }

  // 清单比本地还旧（自己刚发过更高的版、几个源还没刷）：对外就说“已是最新，就是本地这版”，
  // 不然界面会出现「当前 2.1.5 / 发现新版本 2.1.2」这种自相矛盾的提示。
  const behind = compare(manifest.version, cur) < 0;
  const latestOut = behind ? cur : manifest.version;
  return {
    ok: true,
    current: cur,
    latest: latestOut,
    hasUpdate: compare(latestOut, cur) > 0,
    notes: manifest.notes,
    releasedAt: manifest.releasedAt,
    size: manifest.size,
    sha256: manifest.sha256,
    sources: manifest.sources,
    from: st.manifestFrom || '',
    at: st.checkedAt || Date.now(),
    stale: !!cached && !force,
  };
}

async function downloadOne(url, file, expectedSha, expectedSize) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5 * 60 * 1000);
  const part = file + '.part';
  const hash = crypto.createHash('sha256');
  let got = 0;
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('content-length') || 0) || expectedSize || 0;
    const out = fs.createWriteStream(part);
    try {
      for await (const chunk of res.body) {
        hash.update(chunk);
        got += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        if (total) setPhase('downloading', (got / total) * 100, '正在下载 ' + Math.round(got / 1048576) + '/' + Math.round(total / 1048576) + ' MB');
      }
    } finally {
      await new Promise((r) => out.end(r));
    }
    if (expectedSize && got !== expectedSize) throw new Error('大小不对：' + got + ' ≠ ' + expectedSize);
    const sha = hash.digest('hex');
    if (sha !== expectedSha) throw new Error('sha256 对不上，包可能被改过或没下完');
    fs.renameSync(part, file);
    return { sha, size: got };
  } catch (e) {
    try { fs.rmSync(part, { force: true }); } catch (err) { /* 忽略 */ }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function download() {
  const info = await check(false);
  if (!info.ok) throw new Error(info.msg);
  if (!info.hasUpdate) return { ok: true, upToDate: true, version: info.current };

  const st = readState();
  const ver = info.latest;
  const file = path.join(DIR, '115-yingshiku-' + ver + '.zip');

  if (st.downloaded && st.downloaded.version === ver && st.downloaded.sha256 === info.sha256 && fs.existsSync(file)) {
    const size = fs.statSync(file).size;
    if (size === info.size) {
      try { stage(); } catch (e) { /* 上次解压失败，下面重下 */ }
      setPhase('done', 100, '已就绪，点一下重启就能更新');
      return { ok: true, upToDate: false, version: ver, file, reused: true };
    }
  }

  fs.mkdirSync(DIR, { recursive: true });
  setPhase('downloading', 0, '准备下载');
  const tried = [];
  let got = null;
  for (const url of info.sources) {
    try {
      got = await downloadOne(url, file, info.sha256, info.size);
      writeState({ downloaded: { version: ver, sha256: got.sha, size: got.size, at: Date.now(), from: url } });
      break;
    } catch (e) {
      tried.push({ url, error: String((e && e.message) || e) });
    }
  }
  if (!got) {
    const brief = tried.map((t) => t.error).join(' / ').slice(0, 140);
    setPhase('error', 0, '下载失败：' + brief);
    throw new Error('下载失败：' + brief);
  }
  // 下完就地解压校验：以前没人调 stage()，点了「立即重启并更新」会报“没有已解压的新版本”，
  // 现在下载完成的那一刻就把它准备好，按钮点下去就能直接换文件。
  try { stage(); } catch (e) {
    setPhase('error', 0, '解压校验失败：' + ((e && e.message) || e));
    throw e;
  }
  setPhase('done', 100, '已就绪，点一下重启就能更新');
  return { ok: true, upToDate: false, version: ver, file, size: got.size };
}

// 解压：Windows 自带 Expand-Archive，不为一个 zip 引第三方依赖。
function unzip(zipFile, outDir) {
  try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  fs.mkdirSync(outDir, { recursive: true });
  const ps = spawnSync('powershell', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    'Expand-Archive -LiteralPath ' + JSON.stringify(zipFile).replace(/"/g, "'") +
    ' -DestinationPath ' + JSON.stringify(outDir).replace(/"/g, "'") + ' -Force',
  ], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  if (ps.error) throw new Error('解压失败：' + ps.error.message);
  if (ps.status !== 0) throw new Error('解压失败：' + String(ps.stderr || ps.stdout || '').slice(0, 300));
}

// zip 里可能多套一层同名目录，找到一个「有 server.js」的目录当根。
function findRoot(dir) {
  if (fs.existsSync(path.join(dir, 'server.js'))) return dir;
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return ''; }
  for (const d of names) {
    if (!d.isDirectory()) continue;
    const sub = path.join(dir, d.name);
    if (fs.existsSync(path.join(sub, 'server.js'))) return sub;
  }
  return '';
}

function walk(dir, base, out) {
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const it of items) {
    const abs = path.join(dir, it.name);
    const rel = base ? base + '/' + it.name : it.name;
    if (it.isDirectory()) {
      if (!base && SKIP_TOP.has(it.name)) continue;
      walk(abs, rel, out);
    } else {
      out.push({ abs, rel });
    }
  }
  return out;
}

// 覆盖前先编译一遍：语法错的新包直接拒绝，别等重启才发现起不来。
// 注意 edge/worker.js 这类是 ES Module（import/export），vm.Script 按脚本解析必然报错，
// 不能因此把整个包判死——看到 ESM 语法就跳过，不当语法错。
const ESM_HINT = /(^|\n)\s*(?:import\s|export\s+(?:default|const|function|class|async|\{|\*))/;
function syntaxCheck(dir) {
  const bad = [];
  for (const f of walk(dir, '', [])) {
    if (!/\.(js|cjs|mjs)$/.test(f.rel)) continue;
    if (f.rel.split('/')[0] === 'node_modules') continue;
    if (/\.mjs$/.test(f.rel) || /^edge\//.test(f.rel)) continue;
    let code = '';
    try { code = fs.readFileSync(f.abs, 'utf8'); } catch (e) { continue; }
    if (ESM_HINT.test(code)) continue;
    try {
      new vm.Script(code, { filename: f.rel });
    } catch (e) {
      bad.push(f.rel + ': ' + e.message);
      if (bad.length >= 5) break;
    }
  }
  return bad;
}

function stage() {
  const st = readState();
  const info = st.manifest;
  if (!info) throw new Error('还没检查到新版本');
  const zip = path.join(DIR, '115-yingshiku-' + info.version + '.zip');
  if (!fs.existsSync(zip)) throw new Error('安装包不在本地，先下载');
  const out = path.join(DIR, 'staged', info.version);
  setPhase('staging', 0, '正在解压');
  unzip(zip, out);
  const root = findRoot(out);
  if (!root) throw new Error('包里没有 server.js，不像安装包');
  const bad = syntaxCheck(root);
  if (bad.length) throw new Error('新包有语法错误，已拒绝：' + bad.join('；'));
  setPhase('staging', 100, '解压完成');
  return { ok: true, dir: root, version: info.version };
}

// 只备份「这次会被覆盖」的文件，保持相对路径，回滚就是原样拷回去。
function apply() {
  const info = readState().manifest;
  if (!info) throw new Error('还没检查到新版本');
  // 老版本下载后没人解压，防一手：staged 里没有就先解压一次再说
  if (!findRoot(path.join(DIR, 'staged', info.version))) stage();
  const stagedRoot = path.join(DIR, 'staged', info.version);
  const root = findRoot(stagedRoot) || stagedRoot;
  if (!fs.existsSync(path.join(root, 'server.js'))) throw new Error('没有已解压的新版本');

  const files = walk(root, '', []).filter((f) => {
    const top = f.rel.split('/')[0];
    if (SKIP_TOP.has(top)) return false;
    if (f.rel.split('/').some((seg) => SKIP_FILE.test(seg))) return false;
    return true;
  });
  if (!files.length) throw new Error('新版本是空的');

  const stamp = info.version + '-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backupDir = path.join(BACKUP_ROOT, stamp);
  let replaced = 0;
  let backedUp = 0;

  for (const f of files) {
    const dst = path.join(ROOT, f.rel);
    try {
      if (fs.existsSync(dst)) {
        const bak = path.join(backupDir, f.rel);
        fs.mkdirSync(path.dirname(bak), { recursive: true });
        fs.copyFileSync(dst, bak);
        backedUp++;
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(f.abs, dst);
      replaced++;
    } catch (e) {
      writeState({ applyError: f.rel + ': ' + e.message, applyAt: Date.now() });
      throw new Error('覆盖 ' + f.rel + ' 失败：' + e.message + '（旧文件已备份在 _update_backup/' + stamp + '）');
    }
  }

  writeState({
    applied: { version: info.version, at: Date.now(), backupDir: backupDir, files: replaced },
    applyError: '',
  });
  setPhase('done', 100, '已更新到 ' + info.version + '，重启后生效');
  return { ok: true, version: info.version, files: replaced, backedUp, backupDir };
}

let checking = false;
// 给铃铛用：只读缓存，不在这个请求里等网络；缓存过期就在后台悄悄刷一次。
function notifyState() {
  const st = readState();
  const cur = currentVersion();
  const latest = st.manifest ? st.manifest.version : '';
  const hasUpdate = !!latest && compare(latest, cur) > 0;
  const stale = !st.checkedAt || Date.now() - st.checkedAt > CACHE_MS;
  if (stale && !checking) {
    checking = true;
    check(false)
      .catch(() => { /* 拉不到就算了，铃铛这一轮不提示 */ })
      .then(() => { checking = false; });
  }
  return {
    ok: true,
    current: cur,
    latest: latest,
    hasUpdate: hasUpdate,
    notes: st.manifest ? st.manifest.notes : '',
    checkedAt: st.checkedAt || 0,
    checking: stale,
  };
}

function status() {
  const st = readState();
  const cur = currentVersion();
  // 清单比本地还旧（自己刚发过新版、清单缓存还没刷）：按“已是最新”报，同时后台悄悄重新拉一次清单
  const behind = !!(st.manifest && compare(st.manifest.version, cur) < 0);
  if (behind && !checking) {
    checking = true;
    check(false).catch(() => {}).then(() => { checking = false; });
  }
  // 没有清单但上一次检查是成功的（两个源都 404 = 还没发过新版）：也按“已是最新”显示，不红着脸报错
  const latest = behind ? cur : (st.manifest ? st.manifest.version : (st.checkedAt && !st.checkError ? cur : ''));
  return {
    ok: true,
    current: cur,
    latest: latest,
    hasUpdate: !!latest && compare(latest, cur) > 0,
    notes: st.manifest ? st.manifest.notes : '',
    size: st.manifest ? st.manifest.size : 0,
    checkedAt: st.checkedAt || 0,
    downloaded: st.downloaded || null,
    applied: st.applied || null,
    progress: prog,
    canApply: !!(st.manifest && st.downloaded && st.downloaded.version === st.manifest.version
      && !(st.applied && st.applied.version === st.manifest.version)
      && compare(st.manifest.version, cur) > 0
      && !!findRoot(path.join(DIR, 'staged', st.manifest.version))),
    error: st.checkError || st.applyError || '',
    platform: os.platform(),
  };
}

module.exports = {
  currentVersion, compare, check, download, stage, apply, status, validateManifest, notifyState,
  sources, DIR, ROOT,
  __test: { setPhase, findRoot, syntaxCheck, walk },
};
