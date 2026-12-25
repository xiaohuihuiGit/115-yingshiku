'use strict';
// 只读 WebDAV 网关：给「网易爆米花」「Infuse」这类支持 WebDAV 的播放器挂我们影视库用。
// 只读、独立密码、只暴露影视库目录、GET 支持 Range（能拖进度条）。
// 文件流走 115 原文件直链（不经过 115 转码），音画由客户端自己解码。
//
// 1.0.20 补的基础：
//  - OPTIONS：客户端先问支持哪些方法，没有它会连目录都列不出来
//  - PROPFIND Depth：0 只回自己，1 回自己和下一层；不再无视客户端的递归请求
//  - 只列可播放条目：下载失败、已删除、回收站里的不暴露
//  - 分类用库里的真实 dir，4K 原盘不会再因为「4K 原盘 / 4K原盘电影」名字对不上而消失
//  - 文件夹条目直接列 115 实际文件：每集 pc 一次拿准，不再用库里可能被改过的文件名去猜
//  - 每集 pickcode 缓存：播放时不再每次 searchFiles，减少 115 查询
//  - 超限大文件回退 115 origin_file_url，由本机代拉并转发 Range，保证能拖进度

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const N = require('../n115');
const JF = require('../json-safe');
const DAVCACHE = require('../dav-cache');
const DAVDIRS = require('../dav-dirs');
const { directList } = require('../hls-direct');
const { ipOf } = require('../client-ip');

function rel(p) { return path.join(__dirname, '..', '..', p); }
const CFG = process.env.HUB115_DAV_CFG || rel('data/config/dav.json');
const LIB = process.env.HUB115_DAV_LIBRARY || rel('data/db/library.json');
// 页面和 /strm 用同一份「当前真实库」；data/db/library.json 只是台账备份，不能拿来当播放源。
const LIVE = process.env.HUB115_DAV_LIVE || rel('data/cache/library-live.json');
const VIDEO_RE = /\.(mkv|mp4|m4v|ts|m2ts|avi|mov|wmv|flv|webm|rmvb|iso)$/i;
const SUB_RE = /\.(srt|ass|ssa|sup|vtt)$/i;
// 115 分享包里常见的“更多剧集下载”广告小视频，别让它们混进播放器目录
const JUNK_RE = /BTHDTV|更多(电视剧集|高清剧集|剧集打包|电影).*下载|更多剧集打包|更多无水印.*(电影|蓝光|高清)|www\.(WHATMV|BBQDDQ)\.com/i;

function valid(o) { return !!o && typeof o === 'object' && typeof o.password === 'string'; }
function cfg() {
  try { return JF.read(CFG, valid); } catch (e) {
    console.log('[webdav] 配置损坏：' + e.message);
    return null;
  }
}
function newPassword() { return 'dav' + crypto.randomBytes(9).toString('base64url'); }
function ensureCfg() {
  const c = cfg();
  if (c && c.password) return c;
  const o = { password: newPassword(), createdAt: new Date().toISOString() };
  try {
    // 文件存在但没读出可用密码：先留档，再生成新密码，避免把坏文件直接覆盖掉
    if (fs.existsSync(CFG)) {
      const d = new Date();
      const z = (n) => String(n).padStart(2, '0');
      const stamp = d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
      const bad = CFG + '.corrupt-' + stamp;
      fs.renameSync(CFG, bad);
      console.log('[webdav] 旧配置不可用，已留档为 ' + bad + '，重新生成访问密码');
    }
    JF.write(CFG, o, valid);
  } catch (e) { console.log('[webdav] 配置保存失败：' + e.message); }
  return o;
}
function resetCfg() {
  const c = ensureCfg();
  c.password = newPassword();
  c.createdAt = new Date().toISOString();
  JF.write(CFG, c, valid);
  return c;
}
// WebDAV Basic 密码尝试限速：同 IP 10 分钟失败 5 次就锁 10 分钟，成功登录清空计数。
// 和网页登录保持同一口径；/dav 与 /strm 共用这一份，避免从任一路口绕过。
const AUTH_FAIL_MAX = 5;
const AUTH_FAIL_WINDOW = 10 * 60 * 1000;
const AUTH_FAIL_DELAY = 200;
const authFails = new Map();
let authFailSweep = null;
function authFailKey(req) {
  const key = String(ipOf(req) || '').trim();
  return key || 'unknown';
}
function authCheck(req) {
  const now = Date.now();
  const key = authFailKey(req);
  const f = authFails.get(key);
  if (f && f.lockedUntil && now < f.lockedUntil) {
    return { ok: false, blocked: true, retryAfter: Math.max(1, Math.ceil((f.lockedUntil - now) / 1000)) };
  }
  const h = req.headers.authorization || '';
  const m = /^Basic\s+([a-z0-9+/=]+)$/i.exec(h);
  // 没带 Basic 凭据的普通探测（WebDAV/STRM 客户端先探 401 很常见）只返回认证要求，不计失败、不延迟
  if (!m) return { ok: false, blocked: false, noCred: true };
  const c = ensureCfg();
  let s = '';
  try { s = Buffer.from(m[1], 'base64').toString('utf8'); } catch (e) { s = ''; }
  const i = s.indexOf(':');
  const given = Buffer.from(i > 0 ? s.slice(i + 1) : '');
  const want = Buffer.from(c.password || '');
  const good = given.length === want.length && given.length > 0 && crypto.timingSafeEqual(given, want);
  if (good) {
    authFails.delete(key);
    return { ok: true };
  }
  let cur;
  if (f && now - f.first <= AUTH_FAIL_WINDOW && (!f.lockedUntil || now < f.lockedUntil)) cur = f;
  else cur = { n: 0, first: now, lockedUntil: 0 };
  cur.n += 1;
  // 达到上限时从第 5 次失败这一刻起锁满 10 分钟，不是从第 1 次失败算
  if (cur.n >= AUTH_FAIL_MAX) cur.lockedUntil = now + AUTH_FAIL_WINDOW;
  authFails.set(key, cur);
  if (!authFailSweep) {
    authFailSweep = setInterval(() => {
      const t = Date.now();
      for (const [k, v] of authFails) if (t > Math.max((v.first || 0) + AUTH_FAIL_WINDOW, v.lockedUntil || 0)) authFails.delete(k);
    }, AUTH_FAIL_WINDOW);
    if (authFailSweep.unref) authFailSweep.unref();
  }
  return { ok: false, blocked: false };
}
function auth(req) {
  return authCheck(req).ok;
}
async function reject(req, res) {
  const r = authCheck(req);
  if (r.ok) return false;
  if (r.blocked) {
    res.writeHead(429, {
      'WWW-Authenticate': 'Basic realm="MovieHub115"',
      'Retry-After': String(r.retryAfter),
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('密码试太多次了，' + r.retryAfter + ' 秒后再试');
    return true;
  }
  if (!r.noCred && AUTH_FAIL_DELAY > 0) await new Promise((resolve) => setTimeout(resolve, AUTH_FAIL_DELAY));
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="MovieHub115"', 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('需要密码');
  return true;
}
function readLibrary(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(o.items) ? o.items : [];
  } catch (e) { return []; }
}
function library() {
  const live = readLibrary(LIVE);
  if (live.length) return live;
  return readLibrary(LIB);
}
function normDir(it) {
  const d = String((it && it.dir) || '').trim();
  return d || '其他';
}
function itemId(it) {
  return String((it && (it.fid || it.id || it.cid)) || '');
}
function itemName(it) {
  return String((it && (it.name || it.title || it.finalName)) || '').trim();
}
function pickcodeOf(it) {
  return String((it && (it.pickCode || it.pickcode || it.pc)) || '');
}
function titleOf(it) {
  return itemName(it);
}
function playable(it) {
  if (!it || typeof it !== 'object' || it.deletedAt) return false;
  if (/回收站/.test(normDir(it))) return false;
  const st = String(it.state || '').toLowerCase();
  if (st && st !== 'done' && st !== 'settled' && st !== 'completed') return false;
  if (typeof it.percent === 'number' && it.percent > 0 && it.percent < 100 && st !== 'done') return false;
  const nm = itemName(it);
  if (isVideo(nm)) return true;
  if (filesOf(it).some((f) => isVideo(f.name))) return true;
  const id = itemId(it);
  if (!id) return false;
  // 当前真实库里的目录先信任；点进去时再按需列 115 文件，避免每次 PROPFIND 把 100 多个目录全扫一遍。
  if (it.isDir === true) return Number(it.size) > 0;
  if (it.fid && !isMedia(nm)) return true;
  return false;
}
function items() { return library().filter(playable).filter(publicOnly); }
function publicOnly(it) {
  // DAV 只有一条 Basic 密码，分不出 owner / 家人账号；私人片一律不进 DAV/STRM，
  // 否则家人用 Infuse/爆米花 一挂库就能看到 owner 藏起来的片。私人片在网页/TV 里看。
  try {
    const P = require('../private-library');
    return !(P && typeof P.itemById === 'function' && P.itemById(it && it.id));
  } catch (e) { return true; }
}
function labelDir(d) { return d === '4K原盘电影' ? '4K 原盘' : d; }
function dirOrder(d) {
  const order = ['电影', '剧集', '动画', '4K原盘电影', '4K 原盘', '其他'];
  const i = order.indexOf(d);
  return i < 0 ? 90 : i;
}
function categories() {
  const set = new Set(items().map(normDir));
  return [...set].sort((a, b) => dirOrder(a) - dirOrder(b) || a.localeCompare(b, 'zh'));
}
function isVideo(name) { return VIDEO_RE.test(String(name || '')); }
function isMedia(name) { return isVideo(name) || SUB_RE.test(String(name || '')); }
function filesOf(it) {
  const raw = Array.isArray(it.files) ? it.files : [];
  const out = raw
    .map((f) => (typeof f === 'string' ? { name: f } : f))
    .filter((f) => f && f.name && isMedia(f.name) && !JUNK_RE.test(String(f.name)))
    .map((f) => ({ name: String(f.name), size: Number(f.size) || 0, pc: String(f.pc || '') }));
  if (out.length) return out;
  // 当前真实库的单文件条目没有 files，只有 name / finalName / size / pickCode。
  // 注意 title 可能是「4K测试」这种显示名，不能拿它判断扩展名；先看 finalName。
  const nm = itemName(it);
  if (nm && isMedia(nm)) return [{ name: nm, size: Number(it.size) || 0, pc: pickcodeOf(it) }];
  const fn = String((it && it.finalName) || '').split('/').pop();
  if (fn && isMedia(fn)) return [{ name: fn, size: Number(it.size) || 0, pc: pickcodeOf(it) }];
  return [];
}
const DIR_CACHE = new Map();
const DIR_TTL = 5 * 60 * 1000;
// 多季剧/合集常见 10+ 个子目录；国漫甚至一集一个子目录（76 集=76 个子目录）。
// 优先走 N.searchTree 一次递归取全，逐目录翻只是搜索通道不可用时的兜底；预算留大一点。
const DEEP_DIR_BUDGET = 220;
function isFolder(it) {
  if (!it || !itemId(it)) return false;
  if (it.isDir === true) return true;
  if (Array.isArray(it.files) && it.files.length > 1) return true;
  return !!it.fid && !isMedia(itemName(it));
}
function mediaRows(rows) {
  return (rows || [])
    .filter((x) => x && x.fid && isMedia(x.n) && !JUNK_RE.test(String(x.n || '')))
    .map((x, i) => ({ name: String(x.n), size: Number(x.s) || 0, pc: String(x.pc || ''), order: i,
      ...(x.rel ? { rel: String(x.rel) } : {}) }));
}
function flattenNames(files) {
  const counts = new Map();
  for (const f of files) {
    const b = String(f.name || '').split('/').pop();
    counts.set(b, (counts.get(b) || 0) + 1);
  }
  return files.map((f) => {
    const b = String(f.name || '').split('/').pop();
    const name = counts.get(b) > 1 && f.rel ? `${f.rel} - ${b}` : b;
    return {
      name,
      size: Number(f.size) || 0,
      pc: String(f.pc || ''),
      ...(Number.isInteger(f.order) ? { order: f.order } : {}),
    };
  });
}

// 115 的 /files 列表接口被 WAF 挡住时，/files/search 往往还活着。
// 它支持按 cid 限定目录，返回结果里带 fid/cid/pc，正好能还原目录里的视频文件。
// 这是「目录能点开、分集能播」的最后一条可用通道，不能只依赖旧缓存。
const SEARCH_FALLBACK_TOKENS = ['第', '1080P', '4K', '2160P', '.mkv', '.mp4', '.iso', '.m2ts', '原盘'];
async function searchRowsInFolder(cid) {
  const want = String(cid || '');
  if (!want || !N.get) return [];
  const out = [];
  const seen = new Set();
  const fetchToken = async (token) => {
    let offset = 0;
    for (let page = 0; page < 3; page++) {
      let j;
      try {
        j = await N.get('https://webapi.115.com/files/search?search_value=' + encodeURIComponent(token) +
          '&limit=200&offset=' + offset + '&cid=' + encodeURIComponent(want), 0);
      } catch (e) { break; }
      const rows = (j && Array.isArray(j.data) ? j.data : [])
        .filter((x) => x && x.fid && String(x.cid) === want && !seen.has(String(x.fid)));
      if (!rows.length) break;
      rows.forEach((x) => { seen.add(String(x.fid)); out.push(x); });
      const total = Number(j && j.count) || 0;
      if (total && offset + 200 < total) offset += 200;
      else break;
    }
  };
  // 115 的搜索把「.」当通配符：一次就能把这个目录里所有带扩展名的文件捞出来，
  // 比挨个试「第/1080P/4K/mkv」快得多。先用它，失败再退回关键词。
  await fetchToken('.');
  if (!out.length) {
    for (const token of SEARCH_FALLBACK_TOKENS) {
      await fetchToken(token);
      if (out.length) break;
    }
  }
  return out;
}
async function actualFiles(it) {
  if (!isFolder(it)) return filesOf(it);
  const key = itemId(it);
  const hit = DIR_CACHE.get(key);
  if (hit && Date.now() - hit.at < DIR_TTL) return hit.files;
  let rows = [];
  let searched = false;
  if (N.listAll) {
    try {
      rows = await N.listAll(key, { urgent: true, gap: 120 });
    } catch (e) {
      // 115 限流时会返回 HTML / state:false。不能把这次失败当成“空目录”缓存 5 分钟，
      // 否则一次抖动就会让整个剧集/动画目录在爆米花里凭空消失。
      // 先试 /files/search 按 cid 找子文件（它能绕过 /files 的 WAF），
      // 再退回上次完整目录、已经拿过 pickcode 的集数，最后才报错。
      DIR_CACHE.delete(key);
      try {
        const sr = await searchRowsInFolder(key);
        if (sr.length && mediaRows(sr).length) {
          rows = sr;
          searched = true;
        }
      } catch (e2) { /* 搜索也失败，继续走缓存 */ }
      if (!searched) {
        const cached = DAVDIRS.get(it);
        if (cached.length) {
          DIR_CACHE.set(key, { at: Date.now(), files: cached });
          return cached;
        }
        const picked = DAVCACHE.list(it);
        if (picked.length) {
          DIR_CACHE.set(key, { at: Date.now(), files: picked });
          return picked;
        }
        throw e;
      }
    }
  }
  let files = mediaRows(rows);
  let deepFailed = false;
  let bdmv = rows.some((x) => !x.fid && /^BDMV$/i.test(String(x.n || '')));
  // 目录里全是子文件夹（每集一个目录 / 多季合集）时，先用递归搜索一次拿全；
  // 逐目录翻 76 个目录又慢又容易漏，只在搜索通道失败时兜底。
  if (!files.length && !searched && typeof N.searchTree === 'function') {
    try {
      const tree = await N.searchTree(key, { timeout: 9000, maxPages: 10 });
      if (tree.length) {
        let tr = tree.map((x) => ({ ...x, name: x.n, size: x.s }));
        const baseOf = (f) => String(f.name || '').split('/').pop();
        const counts = new Map();
        tr.forEach((f) => counts.set(baseOf(f), (counts.get(baseOf(f)) || 0) + 1));
        if (tr.some((f) => counts.get(baseOf(f)) > 1)) {
          const parentMap = new Map();
          tr.forEach((f) => { if (f.parent) parentMap.set(String(f.cid || ''), String(f.parent)); });
          if (tr.some((f) => !f.parent && counts.get(baseOf(f)) > 1)) {
            try {
              const top = await N.listAll(key, { urgent: true, gap: 0, retry: 0, timeout: 5000 });
              top.filter((x) => !x.fid && x.cid).forEach((x) => parentMap.set(String(x.cid), String(x.n || '')));
            } catch (e) { /* 拿不到父目录名就按原名显示 */ }
          }
          tr = tr.map((f) => {
            const p = f.parent || parentMap.get(String(f.cid || '')) || '';
            if (p && counts.get(baseOf(f)) > 1) return { ...f, rel: p };
            return f;
          });
        }
        const got = mediaRows(tr);
        if (got.length) {
          files = got;
          if (tr.some((x) => /^BDMV$/i.test(String(x.parent || '')))) bdmv = true;
        }
      }
    } catch (e) { /* 搜索被限流时继续走下面的逐目录深扫 */ }
  }
  if (!files.length && !searched) {
    // 剧集/原盘常常多套一层：片名/Season 1/01.mkv、片名/BDMV/STREAM/00001.m2ts。
    // 只按需往下翻 3 层、最多 6 个目录，避免一次点开把 115 请求打爆。
    const queue = rows
      .filter((x) => !x.fid && x.cid)
      .map((x) => ({ cid: String(x.cid), rel: String(x.n || ''), depth: 1 }));
    const found = [];
    let budget = DEEP_DIR_BUDGET;
    while (queue.length && budget-- > 0) {
      const cur = queue.shift();
      let sub = [];
      try {
        sub = await N.listAll(cur.cid, { urgent: true, gap: 120 });
      } catch (e) {
        deepFailed = true;
        continue;
      }
      if (/^BDMV$/i.test(cur.rel) || sub.some((x) => !x.fid && /^BDMV$/i.test(String(x.n || '')))) bdmv = true;
      mediaRows(sub).forEach((v) => found.push({ ...v, rel: cur.rel }));
      if (cur.depth < 3) {
        sub
          .filter((x) => !x.fid && x.cid)
          .sort((a, b) => (/stream|bdmv|video|season|s\d/i.test(String(a.n || '')) ? -1 : 0) -
            (/stream|bdmv|video|season|s\d/i.test(String(b.n || '')) ? -1 : 0))
          .slice(0, 3)
          .forEach((x) => queue.push({
            cid: String(x.cid),
            rel: cur.rel ? `${cur.rel}/${x.n}` : String(x.n || ''),
            depth: cur.depth + 1,
          }));
      }
    }
    files = found;
  }
  if (bdmv && files.length) {
    // 原盘 BDMV 里几十个 m2ts（正片 + 花絮），只把最大的正片挂成一个虚拟文件，别让播放器看花眼。
    const best = files.slice().sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))[0];
    files = [{
      ...best,
      name: (itemName(it) || best.name).replace(/\.[^.]+$/, '') + '.m2ts',
      rel: '',
    }];
  } else {
    files = flattenNames(files);
  }
  files.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
  // 搜索接口返回的顺序是“最新在前”，不能拿它当集号；排序后重排 order，
  // 剧集在没有 SxxExx 时才会按文件名顺序生成 S01E01、S01E02。
  files = files.map((f, i) => ({ ...f, order: i }));
  // 深扫中途遇到 115 限流：可以先把已拿到的部分给客户端，但不能缓存成“完整目录”，
  // 下一次请求要继续重试，不能把缺集状态锁死 5 分钟。
  if (deepFailed) {
    DIR_CACHE.delete(key);
    return files;
  }
  DIR_CACHE.set(key, { at: Date.now(), files });
  DAVDIRS.set(it, files);
  if (DIR_CACHE.size > 200) {
    const oldest = [...DIR_CACHE.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) DIR_CACHE.delete(oldest[0]);
  }
  return files;
}
let FOLDER_WARM = null;
let FOLDER_WARM_AT = 0;
function needsFolderWarm(it) {
  if (!it || it.deletedAt) return false;
  // 当前真实库的目录不预热：/strm 只列目录，点进去再按需列 115 文件。
  // 否则光打开根目录就会把所有剧集/动画目录各扫一遍，115 很容易限流。
  if (it.isDir === true) return false;
  const st = String(it.state || '').toLowerCase();
  if (st && st !== 'done' && st !== 'settled' && st !== 'completed') return false;
  return !!(it.fid || it.id) && !(Array.isArray(it.files) && it.files.length);
}
async function warmFolderCache(force) {
  const fresh = FOLDER_WARM && Date.now() - FOLDER_WARM_AT < 4 * 60 * 1000;
  if (!force && fresh) return FOLDER_WARM;
  FOLDER_WARM_AT = Date.now();
  FOLDER_WARM = (async () => {
    const rows = library().filter(needsFolderWarm);
    // 只补 library.json 里缺文件清单的文件夹；115 列目录结果会进 DIR_CACHE，后面列表直接命中
    await Promise.all(rows.map((it) => actualFiles(it).catch(() => [])));
  })();
  return FOLDER_WARM;
}
function findItem(dir, title) {
  return items().find((x) => normDir(x) === dir && titleOf(x) === title);
}
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function encPath(p) { return String(p).split('/').map((s) => encodeURIComponent(s)).join('/'); }
function xmlList(base, entries) {
  const body = entries.map((e) => `<D:response><D:href>${esc(base + e.href)}</D:href><D:propstat><D:prop>` +
    `${e.dir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>'}` +
    `${e.name ? `<D:displayname>${esc(e.name)}</D:displayname>` : ''}` +
    `<D:getcontentlength>${e.size || 0}</D:getcontentlength>` +
    `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>` +
    `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`;
}

async function pickcodeFor(it, fileName, force) {
  if (!force) {
    const cached = DAVCACHE.get(it, fileName);
    if (cached) return cached;
  }
  // 文件夹条目直接列 115 实际文件，拿每集 pc；不要拿整部一个 pc 顶所有集
  if (isFolder(it)) {
    if (force) DIR_CACHE.delete(itemId(it));
    const files = await actualFiles(it).catch(() => []);
    const hit = files.find((f) => f.name === fileName);
    if (hit && hit.pc) return DAVCACHE.set(it, fileName, hit.pc);
  }
  // 单文件条目可能直接带 pickcode；多文件必须按集查，不能拿整部的一个 pc 顶所有集
  const onePc = pickcodeOf(it);
  if (onePc && filesOf(it).length === 1) {
    return DAVCACHE.set(it, fileName, onePc);
  }
  if (!N.searchFiles) return '';
  const arr = await N.searchFiles(fileName).catch(() => []);
  const list = Array.isArray(arr) ? arr : (arr && (arr.items || arr.files || arr.list)) || [];
  const base = fileName.split('/').pop();
  const hit = list.find((f) => f && f.pc && (String(f.name) === fileName || String(f.name) === base)) || null;
  if (!hit) return '';
  return DAVCACHE.set(it, fileName, hit.pc);
}

// 把 115 的直链当上游，原样转发 Range / Content-Type / Content-Length
async function pipeFile(req, res, url, ck, ua, headOnly, fileName, retry) {
  // 客户端一断开（拖进度条、切集、爆米花取消预加载）就必须掐掉 115 的上游连接。
  if (res.destroyed || res.writableEnded) return;
  const ac = new AbortController();
  let closed = false;
  const onClose = () => {
    if (res.writableEnded && !res.destroyed) return;
    closed = true;
    try { ac.abort(); } catch (e) { /* 忽略 */ }
  };
  res.once('close', onClose);

  let r;
  const headerTimer = setTimeout(() => { try { ac.abort(); } catch (e) { /* 忽略 */ } }, 20000);
  try {
    r = await fetch(url, {
      method: headOnly ? 'HEAD' : 'GET',
      headers: {
        Range: req.headers.range || '',
        'User-Agent': ua || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        Referer: 'https://115.com/',
        ...(ck ? { Cookie: ck } : {}),
      },
      redirect: 'follow',
      signal: ac.signal,
    });
  } catch (e) {
    res.off('close', onClose);
    if (closed || res.destroyed) return;
    throw e;
  } finally {
    clearTimeout(headerTimer);
  }
  if (closed || res.destroyed) {
    res.off('close', onClose);
    if (r.body) r.body.cancel().catch(() => {});
    return;
  }
  // 115 的 pmt user 5-4 是并发限制：播放器一上来会并发开几个 Range，
  // 退一下再试一次，通常前一个请求已经释放，不要直接把 502 甩给播放器。
  if ((r.status === 403 || r.status === 429) && !retry) {
    if (r.body) r.body.cancel().catch(() => {});
    res.off('close', onClose);
    await new Promise((ok) => setTimeout(ok, 1600));
    if (closed || res.destroyed) return;
    return pipeFile(req, res, url, ck, ua, headOnly, fileName, true);
  }
  if (!r.ok && r.status !== 206) {
    res.off('close', onClose);
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('上游返回 ' + r.status);
    return;
  }
  const mt = mediaTypeOf(fileName);
  const h = { 'Content-Type': mt || r.headers.get('content-type') || 'application/octet-stream' };
  const disp = inlineName(fileName);
  if (disp) h['Content-Disposition'] = disp;
  for (const k of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = r.headers.get(k);
    if (v) h[k] = v;
  }
  res.writeHead(r.status, h);
  if (headOnly) {
    res.off('close', onClose);
    if (r.body) r.body.cancel().catch(() => {});
    res.end();
    return;
  }
  if (!r.body) { res.off('close', onClose); res.end(); return; }
  const reader = r.body.getReader();
  try {
    for (;;) {
      if (closed || res.destroyed) break;
      const { done, value } = await reader.read();
      if (done || closed) break;
      if (!res.write(value)) {
        await new Promise((ok) => {
          const wake = () => { res.off('drain', wake); res.off('close', wake); ok(); };
          res.once('drain', wake);
          res.once('close', wake);
        });
      }
    }
  } catch (e) {
    if (!closed && !res.destroyed) console.log('[dav] 转发中断：' + (e && e.message ? e.message : e));
  } finally {
    res.off('close', onClose);
    try { await reader.cancel(); } catch (e) { /* 上游已断开 */ }
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

// 115 的 HLS 不是每部都带齐音轨：有的 master 写了 AUDIO="Audio-Group"，
// 却没有对应的 #EXT-X-MEDIA 音轨行，播放器就会“有画面没声音”。
// 这种列表不能交给客户端硬播，必须回退原片，原片里的 DTS/AC3 和内嵌字幕才在。
function hlsHasDeclaredAudio(txt) {
  const s = String(txt || '');
  if (!/#EXT-X-STREAM-INF/i.test(s)) return true;
  const declared = [];
  for (const m of s.matchAll(/#EXT-X-STREAM-INF:[^\r\n]*\bAUDIO="([^"]+)"/gi)) declared.push(m[1]);
  if (!declared.length) return true;
  const groups = new Set();
  for (const m of s.matchAll(/#EXT-X-MEDIA:[^\r\n]*\bTYPE=AUDIO[^\r\n]*\bGROUP-ID="([^"]+)"/gi)) groups.add(m[1]);
  return declared.every((g) => groups.has(g));
}

function prefersOriginal(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  return /Filmly|爆米花|Infuse|VLC|Kodi|nPlayer|IINA|PotPlayer|MX\s*Player|\bmpv\b/i.test(ua);
}

// 115 的 origin_file_url 偶尔会因并发限制回 403/pmt user 5-4。
// 原生播放器一上来就会连开几个请求，第一次失败很常见；这里退 1.6 秒再问一次，
// 不要把“暂时排队”当成“这部片不能播”，更不要让它掉到 /files/download 的 HTML 上。
async function originalFileRetry(pc) {
  const first = await N.originalFile(pc).catch((e) => ({ ok: false, msg: e.message }));
  if (first && first.ok && first.url) return first;
  await new Promise((ok) => setTimeout(ok, 1600));
  return N.originalFile(pc).catch((e) => ({ ok: false, msg: e.message }));
}

// 把「某一个库条目里的某一个文件」交给客户端：
//  - 普通 DAV GET 和 STRM token 播放共用这一套取 pc / 换直链 / 大文件代拉逻辑
//  - 默认 302 到 115 直链，客户端自己拉，服务端不占带宽
//  - 超过 115 /files/download 限额时，回退 origin_file_url 由本机代拉，Range 仍可用
async function serveFile(req, res, it, fileName, opts) {
  const headOnly = !!(opts && opts.head);
  let pc = await pickcodeFor(it, fileName).catch(() => '');
  // 爆米花走 115 转码 HLS：直接用播放器的 UA 换一份直连列表，列表里的分片地址
  // 全部指向 115 CDN，播放器自己拉，不再经过服务端 / Tailscale 中继。
  // 没有在线转码流（例如 ISO / 杜比视界原盘）再回退原片直链，不能把能播的片直接判死。
  if (opts && opts.hls && pc) {
    const v = await N.videoInfo(pc).catch(() => null);
    if (v && v.video_url) {
      try {
        const ua = String(req.headers['user-agent'] || '').slice(0, 400);
        const txt = await N.hlsText(v.video_url, ua || undefined);
        if (txt && /#EXTM3U/.test(txt) && hlsHasDeclaredAudio(txt)) {
          const out = directList(txt, v.video_url, 'low');
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-store',
          });
          if (headOnly) res.end(); else res.end(out);
          return true;
        }
        console.log('[strm] 115 转码列表缺音轨，回退原片');
      } catch (e) {
        console.log('[strm] 115 转码列表失败，回退原片：' + (e && e.message ? e.message : e));
      }
    }
  }
  let d = null;
  // 原生播放器要的是原片里的多音轨和内嵌字幕。先换原片直链，不要先去撞
  // /files/download：大文件会被它判“超出限制”，这一来一回还会把 115 的并发额度吃满。
  if (pc && opts && opts.preferOriginal && N.originalFile) {
    const o = await originalFileRetry(pc);
    if (o && o.ok && o.url) {
      await pipeFile(req, res, o.url, o.cookie, o.ua, headOnly, fileName);
      return true;
    }
    d = { ok: false, msg: (o && o.msg) || '原片直链没有返回' };
  }
  if (!d) d = pc ? await N.fileDownloadUrl(pc).catch((e) => ({ ok: false, msg: e.message })) : { ok: false, msg: '拿不到 pickcode' };
  const sizeLimit = /大小超出限制|超出限制|请使用115电脑端/.test(String(d.msg || ''));
  if (!d.ok && pc && !sizeLimit) {
    DAVCACHE.del(it, fileName);
    pc = await pickcodeFor(it, fileName, true).catch(() => '');
    if (pc) d = await N.fileDownloadUrl(pc).catch((e) => ({ ok: false, msg: e.message }));
  }
  if (!d.ok && pc && N.originalFile) {
    const o = await originalFileRetry(pc);
    if (o && o.ok && o.url) {
      await pipeFile(req, res, o.url, o.cookie, o.ua, headOnly, fileName);
      return true;
    }
    d = { ok: false, msg: (d.msg || '取直链失败') + '；原片直链：' + ((o && o.msg) || '没有返回') };
  }
  if (!d.ok) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('115 没给直链：' + (d.msg || fileName));
    return true;
  }
  if (opts && opts.proxy) {
    let ck = '';
    try {
      const c = await N.loadCookie();
      if (c && c.uid) ck = 'UID=' + c.uid + '; CID=' + c.cid + '; SEID=' + (c.seid || c.se) + '; KID=' + c.kid;
    } catch (e) { /* 忽略 */ }
    await pipeFile(req, res, d.url, ck, '', headOnly, fileName);
  } else {
    res.writeHead(302, { Location: d.url, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' });
    res.end();
  }
  return true;
}

module.exports = function davRoutes({ cfg: appCfg } = {}) {
  const routes = {};

  // 客户端挂载前会先问支持哪些方法；不需要密码，也不暴露库内容
  routes['OPTIONS /dav'] = async (req, _u, _body, res) => {
    res.writeHead(200, {
      'DAV': '1,2',
      'Allow': 'OPTIONS, PROPFIND, GET, HEAD',
      'MS-Author-Via': 'DAV',
      'Content-Length': '0',
    });
    res.end();
    return true;
  };

  routes['PROPFIND /dav'] = async (req, _u, _body, res) => {
    if (await reject(req, res)) return true;
    await warmFolderCache();
    const u = new URL(req.url, 'http://x');
    const p = decodeURIComponent(u.pathname.replace(/^\/dav/, '')) || '/';
    const parts = p.split('/').filter(Boolean);
    const depth = String(req.headers.depth || '1').trim().toLowerCase();
    const wantChildren = depth !== '0';
    let self;
    let children = [];

    if (!parts.length) {
      self = { href: '/', dir: true, name: '影视库' };
      children = categories().map((d) => ({ href: '/' + encodeURIComponent(d) + '/', dir: true, name: labelDir(d) }));
    } else if (parts.length === 1) {
      const dir = parts[0];
      const list = items().filter((x) => normDir(x) === dir);
      if (!list.length) { res.writeHead(404); res.end(); return true; }
      self = { href: '/' + encodeURIComponent(dir) + '/', dir: true, name: labelDir(dir) };
      children = list.map((it) => ({ href: '/' + encodeURIComponent(dir) + '/' + encodeURIComponent(titleOf(it)) + '/', dir: true, name: titleOf(it) }));
    } else if (parts.length === 2) {
      const dir = parts[0];
      const title = parts[1];
      const it = findItem(dir, title);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const base = '/' + encodeURIComponent(dir) + '/' + encodeURIComponent(title);
      self = { href: base + '/', dir: true, name: title };
      const list = await actualFiles(it).catch(() => []);
      children = list.map((f) => ({ href: base + '/' + encPath(f.name), size: f.size, name: f.name }));
    } else {
      const dir = parts[0];
      const title = parts[1];
      const fileName = parts.slice(2).join('/');
      const it = findItem(dir, title);
      if (!it) { res.writeHead(404); res.end(); return true; }
      const list = await actualFiles(it).catch(() => []);
      const f = list.find((x) => x.name === fileName);
      if (!f) { res.writeHead(404); res.end(); return true; }
      self = { href: '/' + encodeURIComponent(dir) + '/' + encodeURIComponent(title) + '/' + encPath(fileName), size: f.size, name: f.name };
      children = [];
    }

    const list = wantChildren ? [self].concat(children) : [self];
    const body = xmlList('/dav', list);
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'DAV': '1,2', 'Cache-Control': 'no-store' });
    res.end(body);
    return true;
  };

  routes['GET /dav'] = async (req, _u, _body, res) => {
    if (await reject(req, res)) return true;
    await warmFolderCache();
    const u = new URL(req.url, 'http://x');
    const parts = decodeURIComponent(u.pathname.replace(/^\/dav/, '')).split('/').filter(Boolean);
    if (parts.length < 3) { res.writeHead(404); res.end(); return true; }
    const it = findItem(parts[0], parts[1]);
    if (!it) { res.writeHead(404); res.end(); return true; }
    const fileName = parts.slice(2).join('/');
    const list = await actualFiles(it).catch(() => []);
    if (!list.some((x) => x.name === fileName)) { res.writeHead(404); res.end(); return true; }
    // 不代理：默认把客户端 302 到 115 的直链，让客户端自己拉；proxy=1 才本机转发。
    await serveFile(req, res, it, fileName, {
      proxy: u.searchParams.get('proxy') === '1',
      head: req.method === 'HEAD',
      preferOriginal: prefersOriginal(req),
    });
    return true;
  };

  routes['HEAD /dav'] = routes['GET /dav'];

  return routes;
};

module.exports.ensureCfg = ensureCfg;
module.exports.resetCfg = resetCfg;
module.exports.CFG = CFG;
// STRM 路由复用同一套库、目录、鉴权和播放逻辑，避免两套代码各写一遍
module.exports.auth = auth;
module.exports.reject = reject;
module.exports._authFailClear = () => authFails.clear();
module.exports.items = items;
module.exports.allItems = () => library().filter(publicOnly);
module.exports.categories = categories;
module.exports.findItem = findItem;
module.exports.actualFiles = actualFiles;
module.exports.isFolder = isFolder;
module.exports.warmFolderCache = warmFolderCache;
module.exports.normDir = normDir;
module.exports.titleOf = titleOf;
module.exports.labelDir = labelDir;
module.exports.isVideo = isVideo;
module.exports.isMedia = isMedia;
module.exports.serveFile = serveFile;
module.exports.encPath = encPath;