'use strict';
// 115 通道：登录态、目录、离线下载、移动、改名、回收站
const fs = require('fs');

const P = require('./paths');
const JF = require('./json-safe');
const SF = require('./single-flight');
const OB = require('./submit-outbox');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// 登录态放在项目里（data/secrets/），不再写用户主目录，整个文件夹拷走就能继续用
const COOKIE_PATH = process.env.HUB115_COOKIE_PATH || P.p('secrets', '115-cookie.json');
const ROOT = 'https://webapi.115.com';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 所有请求都带超时：115 偶尔连接挂住不返回，没有超时会让接口/页面一直转圈
async function timedFetch(url, opt, ms = 15000) {
  const ctrl = new AbortController();
  const outer = opt && opt.signal;
  const onAbort = () => ctrl.abort();
  if (outer) {
    if (outer.aborted) ctrl.abort();
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opt, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
    // 注意：这里不摘 outer 监听。hlsStream 返回的响应体还要继续读，
    // 客户端拖进度/关页面时必须还能把正在传输的 115 body 一起掐掉。
  }
}

// 要读正文的请求统一走这里：超时覆盖「连接 + 响应头 + 读完正文」全过程。
// 只在 fetch 返回响应头时 clearTimeout，后面的 r.json()/r.text() 一旦卡住就没人管了。
async function timedRead(url, opt, ms, kind) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    const r = await fetch(url, { ...opt, signal: ctrl.signal });
    let body;
    if (kind === 'buffer') body = Buffer.from(await r.arrayBuffer());
    else if (kind === 'json') {
      // 先读文本再自己解析：115 被限流时会回 405 的 HTML 拦截页，
      // 直接 r.json() 会抛「Unexpected token '<'」，让上面的 405 冷却逻辑永远走不到。
      const text = await r.text();
      try { body = JSON.parse(text); } catch (e) { body = null; }
    } else body = await r.text();
    return { r, body };
  } finally {
    clearTimeout(t);
  }
}

let _cookie = null;
function validCookie(o) { return !!o && typeof o === 'object' && !!o.uid; }

// 115 风控/设备验证：Cookie 还在、空间接口也正常，但播放/直链接口会返回「账号异常，请登录手机App验证激活」。
// 单独记一个短时状态，状态栏据此明确提示去手机 App 激活，而不是继续显示「已登录」。
const AUTH_RISK_RE = /账号异常|请登录手机App|验证激活/;
const AUTH_RISK_TTL = 10 * 60 * 1000;
let authRisk = null;
function noteAuthRisk(msg) {
  const text = String(msg || '');
  if (!AUTH_RISK_RE.test(text)) return;
  authRisk = { at: Date.now(), msg: '115 账号异常，请在手机 115 App 验证激活' };
}
function clearAuthRisk() { authRisk = null; }
function authRiskNow() {
  if (!authRisk) return null;
  if (Date.now() - authRisk.at > AUTH_RISK_TTL) { authRisk = null; return null; }
  return authRisk;
}

function saveCookie(cookie) {
  try { JF.write(COOKIE_PATH, cookie, validCookie); return; } catch (e) {
    // 只有「当前文件已损坏、没有备份」这一种情况才留档后写入新登录态。
    // 其他失败（磁盘满/权限）不允许动旧文件。
    if (!/已损坏|拒绝覆盖|结构不对/.test(e.message) || !fs.existsSync(COOKIE_PATH)) throw e;
    const d = new Date();
    const z = (n) => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
    const bad = COOKIE_PATH + '.corrupt-' + stamp;
    fs.renameSync(COOKIE_PATH, bad);
    console.log('[数据] 115 Cookie 损坏，已留档为 ' + bad + '，写入新的登录态');
    JF.write(COOKIE_PATH, cookie, validCookie);
  }
}

async function loadCookie() {
  if (_cookie) return _cookie;
  let text = '';
  try { text = fs.readFileSync(COOKIE_PATH, 'utf8'); } catch (e) { text = ''; }
  if (text) {
    let raw = null;
    try { raw = JSON.parse(text); } catch (e) { /* 不是 JSON，往下走 */ }
    if (raw && raw.uid) { _cookie = raw; return raw; }
  }
  // 文件损坏时先找 .bak / 手工备份恢复；找不到就明确报错，不把「空」当成「未登录」
  try {
    const recovered = JF.read(COOKIE_PATH, validCookie);
    if (recovered && recovered.uid) { _cookie = recovered; return recovered; }
  } catch (e) {
    throw new Error('115 登录态文件损坏且没有可用备份，请重新扫码登录（原文件已保留）：' + e.message);
  }
  throw new Error('115 尚未登录（没有可用的 Cookie），请先扫码登录');
}

async function headers(extra) {
  const c = await loadCookie();
  return {
    'User-Agent': UA,
    Cookie: `UID=${c.uid}; CID=${c.cid}; SEID=${c.seid || c.se}; KID=${c.kid}`,
    Referer: 'https://115.com/',
    'X-Requested-With': 'XMLHttpRequest',
    ...(extra || {}),
  };
}

// 全局限速：115 对高频请求会返回 405（拦截页），撞上就整体冷却
// gate       = 后台批量任务的「排队预约」（刮削 / 统计 / 列全目录会把它排到几十秒后）
// cooldownAt = 真正的限流冷却，所有请求都必须遵守
// 两者必须分开：以前播放请求也走 gate，用户点播放得排在后台刮削后面，实测被堵 7~45 秒。
let gate = 0, cooldownAt = 0, urgentGate = 0;
const MIN_GAP = 900;
const URGENT_GAP = 120;
const MAX_WAIT = 90 * 1000;          // 后台排队最长等 90 秒

function blockedMs() { return Math.max(0, cooldownAt - Date.now()); }
function queueMs() { return Math.max(blockedMs(), gate - Date.now()); }

// 排队：一直等到轮到自己，而不是一看有人排队就报错
async function waitTurn() {
  const deadline = Date.now() + MAX_WAIT;
  let w = queueMs();
  while (w > 0) {
    if (Date.now() + w > deadline) {
      throw new Error('115 排队中（约 ' + Math.ceil(w / 1000) + ' 秒），稍后再试');
    }
    await sleep(Math.min(w + 120, 2500));
    w = queueMs();
  }
}

async function pace() {
  await waitTurn();
  gate = Math.max(Date.now(), gate) + MIN_GAP;
}
function cooldown(ms) {
  cooldownAt = Date.now() + ms;
  gate = Math.max(gate, cooldownAt);
}

// 交互请求（点播放）专用快速通道：不等后台任务排队，只遵守限流冷却；
// 彼此之间留 120ms 的小间隔，避免一瞬间打爆 115 触发 405。
async function paceUrgent() {
  const cd = blockedMs();
  if (cd) await sleep(Math.min(cd, 2500));
  const w = Math.max(0, urgentGate - Date.now());
  if (w) await sleep(w);
  urgentGate = Math.max(Date.now(), urgentGate) + URGENT_GAP;
}

async function getUrgent(url, retry = 1, timeout = 20000) {
  for (let i = 0; i <= retry; i++) {
    await paceUrgent();
    try {
      const { r, body } = await timedRead(url, { headers: await headers() }, timeout, 'json');
      if (r.status === 405 || r.status === 429) {
        cooldown(30000 + i * 30000);
        // 405 是 115 的限流拦截页，等 30 秒再打一次通常还是 405；
        // 这里立即返回人话，让上层用缓存/换线路，别把整个页面挂住。
        const e405 = new Error('115 限流了，约 30 秒后恢复');
        e405.noRetry = true;
        throw e405;
      }
      if (!body) throw new Error('115 返回非 JSON（HTTP ' + r.status + '），可能被拦截');
      noteAuthRisk((body && (body.msg || body.error)) || (body && body.code === 911 ? '账号异常' : ''));
      return body;
    } catch (e) {
      if (e.noRetry || i === retry) throw e;
      await sleep(400);
    }
  }
  throw new Error('115 接口繁忙（已重试），稍后再试');
}

async function get(url, retry = 1, timeout = 20000) {
  for (let i = 0; i <= retry; i++) {
    await pace();
    try {
      const { r, body } = await timedRead(url, { headers: await headers() }, timeout, 'json');
      if (r.status === 405 || r.status === 429) {
        cooldown(30000 + i * 30000);
        // 405 是 115 的限流拦截页，等 30 秒再打一次通常还是 405；
        // 这里立即返回人话，让上层用缓存/换线路，别把整个页面挂住。
        const e405 = new Error('115 限流了，约 30 秒后恢复');
        e405.noRetry = true;
        throw e405;
      }
      if (!body) throw new Error('115 返回非 JSON（HTTP ' + r.status + '），可能被拦截');
      noteAuthRisk((body && (body.msg || body.error)) || (body && body.code === 911 ? '账号异常' : ''));
      return body;
    } catch (e) {
      if (e.noRetry || i === retry) throw e;
      await sleep(1500);
    }
  }
  throw new Error('115 接口繁忙（已重试），稍后再试');
}

// 写操作（建目录/移动/改名/删除/离线任务/转存）默认不自动重试：
// 第一次可能已经在 115 执行成功，只是响应回程断了；本地当失败再发一次，就会重复建任务/重复转存。
// 只有「明确没执行」的两种情况才等待后重试：405/429（被限流拒绝）、990009（上一个操作还没做完）。
// 真要重试的调用方显式传 { retry: 1 }；GET 不受影响。
async function post(url, params, opt) {
  const o = typeof opt === 'number' ? { retry: opt } : (opt || {});
  const retry = Math.max(0, Math.min(2, Number.isFinite(Number(o.retry)) ? Number(o.retry) : 0));
  const body = params instanceof URLSearchParams ? params : new URLSearchParams(params);
  let waitedLimit = 0;
  let waitedBusy = 0;
  for (let i = 0; i <= retry; i++) {
    await pace();
    try {
      const { r, body: j } = await timedRead(url, {
        method: 'POST',
        headers: await headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: body.toString(),
      }, 15000, 'json');
      if (r.status === 405 || r.status === 429) {
        cooldown(30000);
        if (waitedLimit < 1) { waitedLimit++; await sleep(30000); i--; continue; }
        throw new Error('115 限流了，约 30 秒后恢复');
      }
      // 990009 = 上一个操作尚未完成，这次没执行，等一下再发是安全的
      if (!j) throw new Error('115 返回非 JSON（HTTP ' + r.status + '），可能被拦截');
      if (j.errno === 990009) {
        if (waitedBusy < 2) { waitedBusy++; await sleep(3000 * waitedBusy); i--; continue; }
        throw new Error('115 上一个操作还没完成，稍后再试');
      }
      return j;
    } catch (e) {
      if (i === retry) throw e;
      await sleep(1500);
    }
  }
  throw new Error('115 接口繁忙（已重试），稍后再试');
}

// ---------- 基础 ----------

async function space() {
  const j = await get('https://webapi.115.com/files/index_info');
  if (j && j.state === false) {
    throw new Error('115 登录已失效（Cookie 过期），请扫码重新登录');
  }
  const sp = (j.data || {}).space_info || {};
  const b = (o) => (o && (o.size || o)) || 0;
  return {
    total: Number(b(sp.all_total)) || 0,
    used: Number(b(sp.all_use)) || 0,
    remain: Number(b(sp.all_remain)) || 0,
  };
}

// 登录态检查（状态栏用）：Cookie 过期时明确报「掉线」，而不是显示 0 空间
async function checkLogin() {
  try {
    const j = await get('https://webapi.115.com/files/index_info');
    if (j && j.state === false) return { ok: false, msg: 'Cookie 已过期' };
    return { ok: true };
  } catch (e) { return { ok: false, msg: e.message }; }
}

// ---------- 扫码登录（115 官方开放接口） ----------
// 流程：token → 二维码 → 轮询 get/status → 确认后换 cookie
const QR_API = 'https://qrcodeapi.115.com';

async function qrStart() {
  const { r, body: j } = await timedRead(QR_API + '/api/1.0/web/1.0/token/', { headers: { 'User-Agent': UA } }, 20000, 'json');
  if (!r.ok) throw new Error('取二维码失败：HTTP ' + r.status);
  const d = (j && j.data) || {};
  if (!d.uid || !d.sign) throw new Error('二维码 token 不完整');
  return { uid: d.uid, sign: d.sign, time: d.time, url: d.qrcode, startedAt: Date.now() };
}

// status: 0 未扫 1 已扫待确认 2 已登录 -1 过期 -2 已取消
async function qrStatus(t) {
  const { r, body: j } = await timedRead(`${QR_API}/get/status/?uid=${t.uid}&time=${t.time}&sign=${t.sign}`, {
    headers: { 'User-Agent': UA },
  }, 20000, 'json');
  if (!r.ok) throw new Error('查询扫码状态失败：HTTP ' + r.status);
  const d = (j && j.data) || {};
  const st = Number(d.status) || 0;
  return { status: st, msg: String(d.msg || (j && j.message) || '') };
}

// 二维码 PNG（dataURL，直接塞 <img>）
async function qrImage(t) {
  const { r, body: buf } = await timedRead(`${QR_API}/api/1.0/web/1.0/qrcode/?sign=${t.sign}&uid=${t.uid}`, {
    headers: { 'User-Agent': UA },
  }, 20000, 'buffer');
  if (!r.ok) throw new Error('取二维码图片失败：HTTP ' + r.status);
  return 'data:image/png;base64,' + buf.toString('base64');
}

// 扫码确认后换 cookie 并落盘（kid 可能为空，旧格式兼容）
async function qrLogin(t) {
  const body = new URLSearchParams();
  body.set('app', 'web');
  body.set('account', t.uid);
  let j = {};
  try {
    const out = await timedRead('https://passportapi.115.com/app/1.0/web/1.0/login/qrcode/', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    }, 20000, 'json');
    j = out.body || {};
  } catch (e) { j = {}; }
  const c = (j.data || {}).cookie || {};
  if (!c.UID || !c.SEID) throw new Error(j.message || j.msg || '扫码登录失败（没拿到 Cookie）');
  const cookie = { uid: c.UID, cid: c.CID, seid: c.SEID, kid: c.KID || '' };
  saveCookie(cookie);
  _cookie = cookie;                    // 内存里的旧会话立即替换
  return cookie;
}

// /files 目录接口被 115 风控回 405 时，整个接口会连续拦很多分钟；
// 这期间所有后台/播放器请求都直接跳过，避免每几秒撞一次把风控越拖越久。
let filesBlockedUntil = 0;

function filesBlockedMinutes() {
  return Math.max(0, Math.ceil((filesBlockedUntil - Date.now()) / 60000));
}

async function listAll(cid, opts) {
  const urgent = !!(opts && opts.urgent);
  const getter = urgent ? getUrgent : get;
  const gap = opts && opts.gap != null ? opts.gap : (urgent ? 0 : 450);
  const rtry = opts && opts.retry != null ? opts.retry : 1;
  const timeout = opts && opts.timeout != null ? opts.timeout : 20000;
  if (Date.now() < filesBlockedUntil && !(opts && opts.probe)) {
    throw new Error('115 限流冷却中（约 ' + Math.max(1, filesBlockedMinutes()) + ' 分钟），先跳过目录读取');
  }
  let rows = [], off = 0, total = 0, guard = 0;
  do {
    let j;
    try {
      j = await getter(`${ROOT}/files?aid=1&cid=${cid}&offset=${off}&show_dir=1&limit=200&format=json`, rtry, timeout);
    } catch (e) {
      if (/115\s*限流|115\s*排队|405|429/i.test(String((e && e.message) || ''))) {
        filesBlockedUntil = Math.max(filesBlockedUntil, Date.now() + 5 * 60 * 1000);
      }
      throw e;
    }
    // 115 偶发会返回 state:false / data:null（限流的软拦截），绝不能当成「目录是空的」
    if (!j || j.state === false) throw new Error('115 目录读取异常：' + ((j && (j.error || j.errno || j.msg)) || '未知原因'));
    if (!Array.isArray(j.data)) throw new Error('115 目录返回格式异常');
    const d = j.data;
    rows = rows.concat(d);
    off += d.length;
    total = Number(j.count) || 0;
    if (!d.length) break;
    // count 缺失时不能第一页就当成读完了，按「这页是否满 200 条」继续翻
    if (total > 0 ? off >= total : d.length < 200) break;
    if (gap) await sleep(gap);
  } while (++guard < 60);
  return rows;
}

// 递归列出目录树里的所有文件（含子文件夹里的）。
// 国漫/合集常见「片名 / S01E01 / 正片.mp4」一层套一层，/files 只能一层层列，
// 76 集就要 76 次请求；而 /files/search 带 cid 能把整个目录树一次性搜出来。
// 只返回文件（fid），并带上父目录名 parent，供同名剧集区分集数。
async function searchTree(cid, opts) {
  const id = String(cid || '');
  if (!id) return [];
  const retry = opts && opts.retry != null ? opts.retry : 0;
  const timeout = (opts && opts.timeout) || 15000;
  const gap = opts && opts.gap != null ? opts.gap : 120;
  const maxPages = Math.min(30, Math.max(1, Number(opts && opts.maxPages) || 10));
  const files = [];
  const folders = new Map();
  const seen = new Set();
  let off = 0;
  for (let page = 0; page < maxPages; page++) {
    // limit=1000 实测有效：合集类目录（几百个视频+几千张图）三页就能扫完，不用一页页磨十几秒
    const j = await get(`${ROOT}/files/search?search_value=.&limit=1000&offset=${off}&cid=${encodeURIComponent(id)}`, retry, timeout);
    if (!j || j.state === false) throw new Error('115 目录搜索异常：' + ((j && (j.error || j.msg)) || '未知原因'));
    const d = Array.isArray(j.data) ? j.data : [];
    for (const x of d) {
      if (!x) continue;
      if (!x.fid && x.cid) {
        folders.set(String(x.cid), String(x.n || ''));
        continue;
      }
      if (!x.fid) continue;
      const fid = String(x.fid);
      if (seen.has(fid)) continue;
      seen.add(fid);
      files.push({
        fid,
        cid: String(x.cid || ''),
        n: String(x.n || ''),
        pc: String(x.pc || x.pickcode || ''),
        s: Number(x.s) || 0,
      });
    }
    off += d.length;
    const total = Number(j.count) || 0;
    if (!d.length) break;
    if (total > 0 ? off >= total : d.length < 1000) break;
    if (gap) await sleep(gap);
  }
  // 搜索没返回文件夹时，父目录名可能是空的；同名文件交给上层按父目录名兜底区分
  return files.map((f) => ({ ...f, parent: folders.get(f.cid) || '' }));
}

// 影视库根目录 / 云下载目录允许在设置页指定：别人的网盘不一定叫「影视库」「云下载」。
// 没指定就仍按名字找，老用户和刚下载的人都不用先配置。
const ROUTES = { libCid: null, libName: '' };
function setRoutes(o) {
  const s = o || {};
  ROUTES.libCid = s.libCid ? String(s.libCid) : null;
  ROUTES.libName = s.libName ? String(s.libName) : '';
}
function getRoutes() { return { ...ROUTES }; }

async function resolvePlayHouse() {
  // 找到 影视库 及其分类子目录：优先用设置里选的目录，其次按名字找（不写死 ID）
  // 目录读取失败时上层有缓存兜底，这里不重试，避免 405 限流时首屏白等 30 秒。
  const root = await listAll(0, { retry: 0 });
  let lib = null;
  let why = '';
  if (ROUTES.libCid) {
    lib = root.find((x) => !x.fid && String(x.cid) === ROUTES.libCid) || null;
    if (!lib) {
      // 允许选的是二级目录：顶层没命中，就直接按 cid 读一次，读得到照样当库根
      try {
        await listAll(ROUTES.libCid, { retry: 0 });
        lib = { cid: ROUTES.libCid, n: ROUTES.libName || '已选目录' };
      } catch (e) {
        why = '设置里选的影视库目录读不到了（可能被移动或删除），到「设置 → 网盘目录」重新选一个';
      }
    }
  }
  if (!lib) lib = root.find((x) => !x.fid && x.n === '影视库');
  if (!lib) {
    throw new Error(why || '115 里没有「影视库」文件夹。到「设置 → 网盘目录」点「一键建库」，或先选一个现成的文件夹');
  }
  const subs = await listAll(lib.cid, { retry: 0 });
  const map = {};
  // 下划线开头的是内部目录（_回收站），不当分类；「软件备份」是本工具放快照的目录，也不当影视分类
  subs.filter((x) => !x.fid && !x.n.startsWith('_') && !/回收站/.test(x.n) && !/^(软件备份|115影视库备份)$/.test(x.n)).forEach((x) => { map[x.n] = String(x.cid); });
  return { libCid: String(lib.cid), libName: lib.n || '', dirs: map };
}

async function mkdir(parentCid, name) {
  const j = await post(`${ROOT}/files/add`, { pid: parentCid, cname: name });
  if (j.state && j.cid) return String(j.cid);
  // 已存在则回读找
  const rows = await listAll(parentCid);
  const hit = rows.find((x) => !x.fid && x.n === name);
  return hit ? String(hit.cid) : null;
}

async function move(fid, targetCid) {
  const b = new URLSearchParams();
  b.set('fid[0]', String(fid));
  b.set('pid', String(targetCid));
  const j = await post(`${ROOT}/files/move`, b);
  return !!(j.state === true || j.state === 1);
}

// 批量移动
async function moveMany(fids, targetCid) {
  const list = (Array.isArray(fids) ? fids : [fids]).filter(Boolean);
  if (!list.length) return false;
  let ok = true;
  for (let i = 0; i < list.length; i += 30) {
    const b = new URLSearchParams();
    list.slice(i, i + 30).forEach((f, n) => b.set(`fid[${n}]`, String(f)));
    b.set('pid', String(targetCid));
    const j = await post(`${ROOT}/files/move`, b);
    if (!(j.state === true || j.state === 1)) ok = false;
    await sleep(600);
  }
  return ok;
}

// 建目录树，返回末级 cid。路径形如 ['_回收站','电影']
async function mkdirPath(parentCid, segs) {
  let cid = String(parentCid);
  for (const name of segs) {
    const rows = await listAll(cid);
    const hit = rows.find((x) => !x.fid && x.n === name);
    if (hit) { cid = String(hit.cid); continue; }
    const j = await post(`${ROOT}/files/add`, { pid: cid, cname: name });
    if (j.state && j.cid) { cid = String(j.cid); }
    else {
      const again = await listAll(cid);
      const h2 = again.find((x) => !x.fid && x.n === name);
      if (!h2) throw new Error('创建目录失败：' + name);
      cid = String(h2.cid);
    }
    await sleep(500);
  }
  return cid;
}

async function rename(fid, newName) {
  const b = new URLSearchParams();
  b.set(`files_new_name[${fid}]`, newName);
  const j = await post(`${ROOT}/files/batch_rename`, b);
  return !!(j.data && j.data[fid]);
}

// 批量改名：{ fid: '新名字' }，一次请求最多 20 个，减少限流风险
async function renameMany(pairs) {
  const list = (pairs || []).filter((p) => p && p.fid && p.to && p.fid !== p.to);
  if (!list.length) return { ok: true, done: 0, failed: [] };
  let done = 0;
  const failed = [];
  for (let i = 0; i < list.length; i += 20) {
    const chunk = list.slice(i, i + 20);
    const b = new URLSearchParams();
    chunk.forEach((p) => b.set(`files_new_name[${p.fid}]`, String(p.to).slice(0, 200)));
    let j = await post(`${ROOT}/files/batch_rename`, b);
    if (!(j && j.data)) {
      // 一次性失败就退化成逐个改，避免整批丢失
      await sleep(800);
      j = { data: {} };
      for (const p of chunk) {
        const one = await rename(p.fid, String(p.to).slice(0, 200));
        if (one) { j.data[p.fid] = true; done++; } else failed.push(p.fid);
        await sleep(500);
      }
    } else {
      chunk.forEach((p) => { if (j.data[p.fid]) done++; else failed.push(p.fid); });
    }
    await sleep(700);
  }
  return { ok: failed.length === 0, done, failed };
}

async function trash(fid, pid) {
  const b = new URLSearchParams();
  b.set('fid[0]', String(fid));
  if (pid) b.set('pid', String(pid));
  b.set('ignore_warn', '1');
  // 只发一次：移入回收站不是幂等操作，重发可能重复处理；
  // 限流（405/429）已经由 post() 内部等 30 秒再试一次，不需要在这里再包一层。
  try {
    const j = await post(`${ROOT}/rb/delete`, b);
    if (j.state === true || j.state === 1) return true;
    if (j && j.error && /选择|不存在|无权限/.test(String(j.error))) return false;
    return false;
  } catch (e) {
    return false;
  }
}

// ---------- 回收站（彻底删除） ----------
// 注意：/rb/delete 只是「移入回收站」，不释放空间；
// 真正彻底删除是 /rb/clean + rid[n] + 6 位安全密钥（实测已打通，空间立即释放）

async function rbList(limit = 64) {
  const out = [];
  let off = 0;
  for (let page = 0; page < 20; page++) {
    const j = await get(`${ROOT}/rb?aid=7&cid=0&offset=${off}&limit=${limit}&source=&format=json`);
    if (!j || j.state === false) throw new Error('回收站读取异常：' + ((j && (j.error || j.errno)) || '未知'));
    const d = Array.isArray(j.data) ? j.data : [];
    out.push(...d.map((x) => ({
      rid: String(x.id),
      name: x.file_name || '',
      size: Number(x.file_size) || 0,
      type: String(x.type || ''),
      dtime: Number(x.dtime) || 0,
      cid: String(x.cid || ''),
      parent: x.parent_name || '',
    })));
    off += d.length;
    const total = Number(j.count) || 0;
    if (!d.length || off >= total) break;
    await sleep(400);
  }
  return out;
}

// 彻底删除指定 rid（只删传进来的，绝不碰其它）；password 为 6 位安全密钥
async function rbClean(rids, password) {
  const list = (Array.isArray(rids) ? rids : [rids]).map(String).filter(Boolean);
  if (!list.length) return { ok: true, done: 0 };
  if (!password) return { ok: false, msg: '缺少回收站安全密钥' };
  let done = 0;
  const failed = [];
  for (let i = 0; i < list.length; i += 20) {
    const chunk = list.slice(i, i + 20);
    const b = new URLSearchParams();
    chunk.forEach((r, n) => b.set(`rid[${n}]`, r));
    b.set('password', String(password));
    let j;
    try { j = await post(`${ROOT}/rb/clean`, b); } catch (e) {
      // 网络断在回程时，115 可能已经删了；这里只报「结果未知」，让用户先刷新回收站核对，避免重复删
      j = { state: false, error: '网络中断，结果未知：先刷新回收站核对，别急着重删（' + e.message + '）' };
    }
    if (j && (j.state === true || j.state === 1)) done += chunk.length;
    else {
      failed.push(...chunk);
      lastCleanError = (j && (j.error || j.msg)) || '未知错误';
    }
    await sleep(600);
  }
  return { ok: failed.length === 0, done, failed, msg: failed.length ? lastCleanError : '' };
}
let lastCleanError = '';

// ---------- 全盘搜索（用于「下载前查重」） ----------
// 115 的 /files/search 会搜整个网盘（不限于影视库），所以用户在别处手动存的片也能查到。
// 复制文件到指定目录（字幕补进视频同目录时用；只复制、不动原文件）
async function copyFiles(fids, pid) {
  const list = (Array.isArray(fids) ? fids : [fids]).map(String).filter(Boolean);
  const target = String(pid || '');
  if (!list.length || !target) throw new Error('复制参数不完整');
  const body = new URLSearchParams();
  list.forEach((f, i) => body.append('fid[' + i + ']', f));
  body.set('pid', target);
  const j = await post('https://webapi.115.com/files/copy', body);
  if (!j || j.state === false) throw new Error((j && (j.message || j.msg)) || '115 复制失败');
  return j;
}

async function searchFiles(kw, limit = 40, opts = {}) {
  const q = String(kw || '').trim();
  if (!q) return [];
  const out = [];
  try {
    const j = await get('https://webapi.115.com/files/search?search_value=' + encodeURIComponent(q) +
      '&limit=' + limit + '&offset=0&cid=0', opts.retry == null ? 1 : opts.retry, opts.timeout || 20000);
    const rows = Array.isArray(j.data) ? j.data : [];
    rows.forEach((x) => out.push({
      id: String(x.fid || x.cid || ''),
      fid: String(x.fid || ''),
      cid: String(x.cid || ''),
      name: String(x.n || ''),
      isFile: !!x.fid,
      pc: String(x.pc || x.pickcode || ''),
      size: Number(x.s) || 0,
    }));
  } catch (e) { /* 查不到就当没有，交给后面的流程 */ }
  return out;
}

// 目录内容备用通道：/files 列表被风控时，用 /files/search 限定 cid 仍能读到这个目录里的文件。
// 返回结构与 listAll 对齐（n / fid / cid / pc / s），供每日推荐和字幕守护兜底使用。
async function listBySearch(cid, kw, opts) {
  const id = String(cid || '');
  const q = String(kw || '').trim();
  if (!id || !q) throw new Error('缺少目录或搜索词');
  const retry = opts && opts.retry != null ? opts.retry : 0;
  const timeout = (opts && opts.timeout) || 15000;
  const out = [];
  let off = 0;
  for (let page = 0; page < 10; page++) {
    const j = await get('https://webapi.115.com/files/search?search_value=' + encodeURIComponent(q) +
      '&limit=200&offset=' + off + '&cid=' + encodeURIComponent(id), retry, timeout);
    const d = Array.isArray(j.data) ? j.data : [];
    d.forEach((x) => out.push({
      fid: String(x.fid || ''),
      cid: String(x.cid || x.pid || ''),
      n: String(x.n || ''),
      pc: String(x.pc || x.pickcode || ''),
      s: Number(x.s) || 0,
    }));
    const cnt = Number(j.count);
    if (d.length < 200) break;
    if (Number.isFinite(cnt) && out.length >= cnt) break;
    off += d.length;
    await sleep(300);
  }
  return out;
}

// ---------- 离线下载 ----------

async function offlineSpace() {
  const j = await get('https://115.com/?ct=offline&ac=space');
  return {
    sign: j.sign,
    time: j.time,
    remain: j.size,
    singleLimit: Number(j.limit) || 0,
  };
}

async function offlineTasks(page = 1, size = 100) {
  const j = await get(`https://115.com/web/lixian/?ct=lixian&ac=task_lists&page=${page}&page_size=${size}`);
  return {
    total: Number(j.count) || 0,
    quota: Number(j.quota) || 0,
    quotaTotal: Number(j.total) || 0,
    tasks: (j.tasks || []).map((t) => ({
      hash: t.info_hash,
      name: t.name,
      size: Number(t.size) || 0,
      percent: Number(t.percentDone) || 0,
      rate: Number(t.rateDownload) || 0,
      leftTime: Number(t.left_time) || 0,
      status: t.status,
      statusText: t.status_text,
      fileId: t.file_id,
      addTime: Number(t.add_time) || 0,
      taskUpdatedAt: Number(t.last_update) ? Number(t.last_update) * 1000 : 0,
      url: t.url,
      actions: t.available_actions,
    })),
  };
}

// 添加离线任务（magnet / ed2k / http）
// ---------- 在线播放（115 转码 HLS） ----------
// 直接下原文件对大于 2G 的会报「文件大小超出限制」，所以走 115 自己的转码播放：
// /files/video 返回 m3u8 地址（带 1080P 等多档），m3u8 和分片都要带 Cookie 才能取。
// 播放信息缓存：hls 每次取播放列表都会问一次，缓存起来省掉 115 的一次往返（远程访问时差别很明显）
const _vinfo = new Map();
async function videoInfo(pickcode, force) {
  const k = String(pickcode || '');
  const hit = _vinfo.get(k);
  if (!force && hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  // 播放是「用户正在等」的交互请求，走快速通道，不跟后台刮削排队
  const j = await getUrgent('https://webapi.115.com/files/video?pickcode=' + encodeURIComponent(pickcode));
  if (!j || j.state !== true) throw new Error((j && (j.msg || j.error)) || '取播放地址失败');
  clearAuthRisk();
  const data = { ...j };
  _vinfo.set(k, { at: Date.now(), data });
  if (_vinfo.size > 200) _vinfo.delete(_vinfo.keys().next().value);
  return data;
}

// 原文件直链（不转码）：115 的 origin_file_url 需要当次 /files/video 响应里下发的
// 播放 Cookie，单独拿 URL 去请求会 403 "no cookie value"。这里把 URL 和 Cookie 一起缓存，
// Cookie 只在服务端内部使用，绝不能发给浏览器。
const _origin = new Map();
async function originalFile(pickcode) {
  const k = String(pickcode || '');
  const hit = _origin.get(k);
  if (hit && Date.now() - hit.at < 2 * 60 * 1000) return hit.data;
  const h = await headers();
  const { r, body: j } = await timedRead('https://webapi.115.com/files/video?pickcode=' + encodeURIComponent(k), { headers: h }, 20000, 'json');
  if (!r.ok) return { ok: false, msg: '取原片信息失败：' + r.status };
  if (!j || j.state !== true || !j.origin_file_url) {
    const msg = (j && (j.msg || j.error)) || '115 没给原文件直链（这类片请用网易爆米花打开）';
    noteAuthRisk(msg);
    return { ok: false, msg };
  }
  clearAuthRisk();
  const c = await loadCookie();
  const base = `UID=${c.uid}; CID=${c.cid}; SEID=${c.seid || c.se}; KID=${c.kid}`;
  const sc = typeof r.headers.getSetCookie === 'function'
    ? r.headers.getSetCookie()
    : String(r.headers.get('set-cookie') || '').split(/,\s*(?=[^;=]+=)/);
  const extra = sc.map((x) => String(x).split(';')[0]).filter((x) => /^[^=]+=/.test(x)).join('; ');
  const data = {
    ok: true,
    url: j.origin_file_url,
    cookie: base + (extra ? '; ' + extra : ''),
    ua: UA,
    name: j.file_name || '',
    size: Number(j.file_size) || 0,
    at: Date.now(),
  };
  _origin.set(k, { at: Date.now(), data });
  if (_origin.size > 40) _origin.delete(_origin.keys().next().value);
  return data;
}

// 播放用的请求不走 pace 排队（分片很密集，排队会把播放卡死）
// ua 可覆盖：115 的 CDN 签名带 se=u,ua（绑定 User-Agent），
// 想让手机直连 115 CDN，就必须用「手机的 UA」去换播放列表，否则签出来的地址手机一请求就 403。
async function hlsText(url, ua) {
  const h = await headers();
  if (ua) h['User-Agent'] = ua;
  const { r, body } = await timedRead(url, { headers: h }, 15000, 'text');
  if (!r.ok) throw new Error('播放列表 ' + r.status);
  return body;
}

async function hlsStream(url, range, signal) {
  const extra = range ? { Range: range } : {};
  return timedFetch(url, { headers: await headers(extra), signal });
}

// 近期已提交：成功 60 秒、结果未知 30 秒内不再重复发同一条链接。
// 这和并发锁是两层：锁防「同时」，这里防「刚成功又点一次」。
function recentBusy(k, label) {
  const r = SF.recentBlock(k);
  if (!r.blocked) return null;
  const sec = Math.max(1, Math.ceil(r.remainMs / 1000));
  return {
    ok: false,
    busy: true,
    recent: true,
    msg: label + (r.state === 'unknown' ? '上次提交结果未知，' : '刚刚提交成功，')
      + sec + ' 秒内不重复提交；先到 115 任务列表核对，别急着重发',
  };
}

function magnetHashOf(url) {
  const m = /btih:([0-9a-fA-F]{40})/i.exec(String(url || ''));
  return m ? m[1].toLowerCase() : '';
}

// 115 的离线任务列表会一直留着已完成的任务记录；片删掉想重下时，同一种子会被 115 判「任务已存在」。
// 找到旧任务：还在跑就挂上去复用；只有已结束（成功/失败）的才允许清掉旧记录后重提。
async function findOfflineTaskByUrl(url, maxPages = 10) {
  const wantHash = magnetHashOf(url);
  const wantUrl = String(url || '');
  for (let p = 1; p <= maxPages; p++) {
    let tl;
    try { tl = await offlineTasks(p, 100); } catch (e) { return null; }
    const arr = tl.tasks || [];
    const hit = arr.find((t) => (wantHash && String(t.hash || '').toLowerCase() === wantHash) ||
      (t.url && String(t.url) === wantUrl));
    if (hit) return hit;
    if (arr.length < 100 || (tl.total && p * 100 >= tl.total)) break;
    await sleep(250);
  }
  return null;
}

function offlineTaskIsDone(t) {
  const st = Number(t && t.status);
  return st === 2 || /成功/.test(String(t && t.statusText || '')) || Number(t && t.percent) >= 99.5;
}

async function offlineAdd(url) {
  if (!/^(magnet:|ed2k:|https?:\/\/|ftp:\/\/)/i.test(url)) {
    return { ok: false, msg: '不支持的链接格式' };
  }
  const k = 'offline:' + SF.key(url);
  const rb = recentBusy(k, '这条链接');
  if (rb) return rb;
  // 同一条链接只允许一个提交在飞：双击、两个人同时点「入库」时，第二下直接回 busy，
  // 不会各建一个离线任务。锁只包住「提交」这一段，提交成功后马上释放。
  const lock = SF.enter(k);
  if (!lock.ok) return { ok: false, busy: true, msg: '这个任务正在提交，稍等几秒，别重复点' };
  try {
    const ob = OB.recentBlock(k);
    if (ob.blocked) {
      const sec = Math.max(1, Math.ceil(ob.remainMs / 1000));
      return {
        ok: false,
        busy: true,
        recent: true,
        msg: '这条链接' + (ob.status === 'unknown' ? '上次提交结果未知，' : '刚刚提交成功，')
          + sec + ' 秒内不重复提交；先到 115 任务列表核对，别急着重发',
      };
    }
    OB.record(k, url, 'offline');
    let sp;
    try {
      sp = await offlineSpace();
    } catch (e) {
      SF.markDone(k, 'unknown');
      OB.mark(k, 'unknown');
      throw e;
    }
    if (!sp.sign) {
      OB.mark(k, 'failed');
      return { ok: false, msg: '取不到离线签名，登录态可能失效' };
    }
    const b = new URLSearchParams();
    b.set('url', url);
    b.set('sign', sp.sign);
    b.set('time', String(sp.time));
    let j;
    try {
      j = await post('https://115.com/web/lixian/?ct=lixian&ac=add_task_url', b);
    } catch (e) {
      // 网络断在回程、限流重试后仍失败：115 可能已经建了任务，先记 30 秒「结果未知」
      SF.markDone(k, 'unknown');
      OB.mark(k, 'unknown');
      throw e;
    }
    if (j.state === true || j.state === 1) {
      SF.markDone(k, 'ok');
      OB.mark(k, 'submitted', { hash: j.info_hash || '', name: j.name || '' });
      return { ok: true, hash: j.info_hash || '', name: j.name || '' };
    }
    let errMsg = String(j.error_msg || JSON.stringify(j).slice(0, 160));
    if (/已存在|重复的链接|duplicate/i.test(errMsg)) {
      // 115 说「任务已存在 / 请勿输入重复的链接地址」时，先看旧任务的状态：
      // 还在跑 → 直接复用旧任务；已结束（比如凌晨下完、片子已经删了）→ 只清掉完成记录再重提一次。
      let oldTask = null;
      try { oldTask = await findOfflineTaskByUrl(url); } catch (e) { oldTask = null; }
      if (oldTask && !offlineTaskIsDone(oldTask)) {
        const eh = String(oldTask.hash || magnetHashOf(url) || '').toLowerCase();
        SF.markDone(k, 'ok');
        OB.mark(k, 'submitted', { hash: eh, name: String(oldTask.name || '') });
        return { ok: true, hash: eh, name: String(oldTask.name || ''), attached: true, existing: true };
      }
      const oldHash = String((oldTask && oldTask.hash) || magnetHashOf(url) || '').toLowerCase();
      if (oldHash) {
        let cleared = false;
        try { cleared = await offlineClear([oldHash]); } catch (e) { cleared = false; }
        if (cleared) {
          let sp2 = null;
          try { sp2 = await offlineSpace(); } catch (e) { sp2 = null; }
          if (sp2 && sp2.sign) {
            const b2 = new URLSearchParams();
            b2.set('url', url);
            b2.set('sign', sp2.sign);
            b2.set('time', String(sp2.time));
            let j2;
            try {
              j2 = await post('https://115.com/web/lixian/?ct=lixian&ac=add_task_url', b2);
            } catch (e) {
              SF.markDone(k, 'unknown');
              OB.mark(k, 'unknown');
              throw e;
            }
            if (j2.state === true || j2.state === 1) {
              SF.markDone(k, 'ok');
              OB.mark(k, 'submitted', { hash: j2.info_hash || oldHash, name: j2.name || '' });
              return { ok: true, hash: j2.info_hash || oldHash, name: j2.name || '', recovered: true };
            }
            errMsg = String(j2.error_msg || errMsg);
          }
        } else {
          errMsg = '115 里还留着之前那条离线任务记录，刚才没清掉（可能限流），过几秒再点一次';
        }
      }
    }
    OB.mark(k, 'failed');
    return { ok: false, msg: errMsg, errno: j.errno };
  } finally {
    lock.leave();
  }
}

// 清理已完成的任务记录（只删记录，不动文件）
async function offlineClear(hashes) {
  const sp = await offlineSpace();
  const b = new URLSearchParams();
  b.set('sign', sp.sign);
  b.set('time', String(sp.time));
  hashes.forEach((h, i) => b.set(`hash[${i}]`, h));
  const j = await post('https://115.com/web/lixian/?ct=lixian&ac=task_del', b);
  return !!(j.state === true || j.state === 1);
}

// ---------- 分享转存 ----------

async function transferShare(shareUrl, targetCid) {
  // 支持 https://115.com/s/xxxx?password=yyyy 或 115cdn.com/s/xxxx
  const m = String(shareUrl).match(/\/(?:s|share)\/([a-z0-9]+)/i);
  if (!m) return { ok: false, msg: '识别不出分享码' };
  // 锁和近期记录都带上目标目录：同一个分享转到不同目录是两件正常的事，不能互相拦。
  const k = 'transfer:' + SF.key(shareUrl) + ':' + String(targetCid || '');
  const rb = recentBusy(k, '这个分享');
  if (rb) return rb;
  const lock = SF.enter(k);
  if (!lock.ok) return { ok: false, busy: true, msg: '这个分享正在转存，稍等几秒，别重复点' };
  try {
    const code = m[1];
    const pm = String(shareUrl).match(/password=([a-z0-9]{4})/i);
    const pwd = pm ? pm[1] : '';
    const b = new URLSearchParams();
    b.set('share_code', code);
    if (pwd) b.set('receive_code', pwd);
    b.set('cid', String(targetCid));
    let j;
    try {
      j = await post('https://webapi.115.com/share/receive', b);
    } catch (e) {
      SF.markDone(k, 'unknown');
      throw e;
    }
    const ok = !!(j.state === true || j.state === 1);
    if (ok) SF.markDone(k, 'ok');
    return { ok: ok, msg: j.error_msg || '', data: j };
  } finally {
    lock.leave();
  }
}

// 原文件直链：WebDAV / 本地播放器要的是真文件，不是转码 HLS
async function fileDownloadUrl(pickcode) {
  if (!pickcode) return { ok: false, msg: '缺少 pickcode' };
  const j = await get('https://webapi.115.com/files/download?pickcode=' + encodeURIComponent(pickcode));
  const u = (j && j.file_url) || (j && j.data && (j.data.file_url || (j.data.url && j.data.url.url))) || '';
  if (!u) return { ok: false, msg: (j && (j.error_msg || j.msg)) || '115 没给直链（可能需要会员或该文件被限制）', raw: j };
  clearAuthRisk();
  return { ok: true, url: u };
}

// 直接把小文件（字幕这类）拉下来：115 的下载 CDN 除了 UID 那组 Cookie，
// 还认 /files/download 这次响应里下发的防刷 Cookie（带路径），少一个就 403 no cookie value。
// 以前只拿直链不带这组 Cookie，一定失败，只能退回 115driver；而 driver 得先扫目录树找路径，
// 冷启动要十几秒，用户看到的就是「字幕一直载入中」。
async function downloadFileBuffer(pickcode, timeoutMs) {
  const pc = String(pickcode || '');
  if (!pc) throw new Error('缺少 pickcode');
  const h = await headers({ Accept: 'application/json, text/plain, */*' });
  const r = await fetch('https://webapi.115.com/files/download?pickcode=' + encodeURIComponent(pc), {
    headers: h, signal: AbortSignal.timeout(Number(timeoutMs) || 20000),
  });
  if (!r.ok) throw new Error('115 下载接口 HTTP ' + r.status);
  const j = await r.json().catch(() => null);
  const url = (j && (j.file_url || (j.data && (j.data.file_url || (j.data.url && j.data.url.url))))) || '';
  if (!url) {
    const m = (j && (j.error_msg || j.msg)) || '115 没给下载直链';
    noteAuthRisk(m);
    throw new Error(m);
  }
  clearAuthRisk();
  const c = await loadCookie();
  const base = `UID=${c.uid}; CID=${c.cid}; SEID=${c.seid || c.se}; KID=${c.kid}`;
  const sc = typeof r.headers.getSetCookie === 'function'
    ? r.headers.getSetCookie()
    : String(r.headers.get('set-cookie') || '').split(/,\s*(?=[^;=]+=)/);
  const extra = sc.map((x) => String(x).split(';')[0]).filter((x) => /^[^=]+=/.test(x)).join('; ');
  const rr = await fetch(url, {
    headers: { 'User-Agent': UA, Cookie: base + (extra ? '; ' + extra : ''), Referer: 'https://115.com/' },
    signal: AbortSignal.timeout(Number(timeoutMs) || 20000),
  });
  if (!rr.ok) throw new Error('115 下载直链 HTTP ' + rr.status);
  const len = Number(rr.headers.get('content-length') || 0);
  if (len > 8 * 1024 * 1024) throw new Error('文件太大');
  const buf = Buffer.from(await rr.arrayBuffer());
  if (buf.length > 8 * 1024 * 1024) throw new Error('文件太大');
  return buf;
}

module.exports = {
  loadCookie, space, checkLogin, authRiskNow, qrStart, qrStatus, qrImage, qrLogin,
  listAll, searchTree, resolvePlayHouse, setRoutes, getRoutes, mkdir, mkdirPath, move, moveMany, rename, renameMany, trash,
  copyFiles,
  rbList, rbClean, searchFiles, listBySearch, videoInfo, originalFile, hlsText, hlsStream,
  offlineSpace, offlineTasks, offlineAdd, offlineClear, transferShare, sleep, get, post,
  getUrgent, fileDownloadUrl, downloadFileBuffer,
};
