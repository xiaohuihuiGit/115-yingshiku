'use strict';
// 多网盘分享链接：先识别，能转存的直接转存到自己的网盘。
// 目前真正打通的是夸克 / UC（同一套 clouddrive 接口）；123、天翼、光鸭只做识别，
// 因为它们没有稳定公开的转存接口，硬编一个地址只会把用户的 cookie 发错地方。
const fs = require('fs');
const PATHS = require('./paths');

const FILE = PATHS.p('config', 'cloud-drives.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const DEF = {
  quark: { cookie: '', folderId: '' },
  uc: { cookie: '', folderId: '' },
  pan123: { cookie: '' },
  tianyi: { cookie: '' },
  guangya: { cookie: '' },
  lastAt: 0,
  lastMsg: '',
};

const PROVIDERS = {
  quark: {
    name: '夸克', base: 'https://drive-pc.quark.cn/1/clouddrive',
    re: /https?:\/\/(?:pan\.quark\.cn|drive\.quark\.cn)\/s\/([A-Za-z0-9]+)/i,
  },
  uc: {
    name: 'UC', base: 'https://drive-pc.uc.cn/1/clouddrive',
    re: /https?:\/\/(?:drive\.uc\.cn|fast\.uc\.cn)\/s\/([A-Za-z0-9]+)/i,
  },
  pan123: { name: '123 云盘', re: /https?:\/\/(?:www\.)?123pan\.com\/s\/([A-Za-z0-9_-]+)/i },
  tianyi: { name: '天翼云盘', re: /https?:\/\/cloud\.189\.cn\/t\/([A-Za-z0-9_-]+)/i },
  guangya: { name: '光鸭云盘', re: /https?:\/\/(?:www\.)?guangyapan\.com\/s\/([A-Za-z0-9_-]+)/i },
};

function normalize(raw) {
  const o = Object.assign({}, DEF, raw || {});
  for (const k of ['quark', 'uc', 'pan123', 'tianyi', 'guangya']) {
    o[k] = Object.assign({}, DEF[k], (raw && raw[k]) || {});
    o[k].cookie = String(o[k].cookie || '').trim();
    if ('folderId' in o[k]) o[k].folderId = String(o[k].folderId || '').trim();
  }
  o.lastAt = Number(o.lastAt) || 0;
  o.lastMsg = String(o.lastMsg || '').slice(0, 300);
  return o;
}
function load() {
  try { return normalize(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { return normalize({}); }
}
function save(patch) {
  const cur = load();
  const next = Object.assign({}, cur);
  for (const k of ['quark', 'uc', 'pan123', 'tianyi', 'guangya']) {
    if (patch && patch[k]) next[k] = Object.assign({}, cur[k], patch[k]);
  }
  if (patch && patch.lastAt != null) next.lastAt = Number(patch.lastAt) || 0;
  if (patch && patch.lastMsg != null) next.lastMsg = String(patch.lastMsg || '').slice(0, 300);
  const o = normalize(next);
  fs.mkdirSync(PATHS.DIRS.config, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(o, null, 2), 'utf8');
  return o;
}
function status() {
  const c = load();
  const providers = {};
  for (const k of Object.keys(PROVIDERS)) {
    const p = c[k] || {};
    providers[k] = {
      name: PROVIDERS[k].name,
      configured: !!p.cookie,
      transferable: k === 'quark' || k === 'uc',
      folderId: p.folderId || '',
    };
  }
  return { ok: true, providers, lastAt: c.lastAt, lastMsg: c.lastMsg };
}

function parseShare(url) {
  const s = String(url || '').trim();
  for (const [k, p] of Object.entries(PROVIDERS)) {
    const m = s.match(p.re);
    if (!m) continue;
    let passcode = '';
    try {
      const u = new URL(s);
      passcode = u.searchParams.get('pwd') || u.searchParams.get('password') || u.searchParams.get('passcode') || '';
    } catch (e) { /* 不是完整 URL 时下面用正则兜底 */ }
    if (!passcode) {
      const pm = s.match(/(?:pwd|password|passcode|提取码)[=:：\s]+([A-Za-z0-9]{3,8})/i);
      if (pm) passcode = pm[1];
    }
    return { ok: true, provider: k, name: p.name, shareId: m[1], passcode: passcode, url: s };
  }
  return { ok: false, msg: '没认出这是哪个网盘的分享链接' };
}

function headers(cookie) {
  return {
    'User-Agent': UA,
    'Accept': 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'Cookie': String(cookie || ''),
    'Referer': 'https://pan.quark.cn/',
  };
}
async function jsonFetch(url, opt) {
  const r = await fetch(url, Object.assign({}, opt || {}, { signal: AbortSignal.timeout(20000) }));
  const text = await r.text();
  let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch (e) { throw new Error('网盘返回的不是 JSON（HTTP ' + r.status + '）'); }
  if (!r.ok) throw new Error((j && (j.message || j.msg)) || ('HTTP ' + r.status));
  return j;
}
function okData(j) {
  return j && (j.status === 200 || j.code === 0 || j.code === 200) && j.data;
}

async function quarkTransfer(cfg, p, passcode) {
  const base = PROVIDERS[p.provider].base;
  if (!cfg.cookie) throw new Error('还没填 ' + PROVIDERS[p.provider].name + ' 的 Cookie');
  const h = headers(cfg.cookie);
  const tok = await jsonFetch(base + '/share/sharepage/token?pr=ucpro&fr=pc', {
    method: 'POST', headers: h, body: JSON.stringify({ pwd_id: p.shareId, passcode: passcode || '' }),
  });
  if (!okData(tok) || !tok.data.stoken) throw new Error((tok && (tok.message || tok.msg)) || '拿不到分享 token，Cookie 可能过期了');
  const stoken = tok.data.stoken;
  const q = new URLSearchParams({
    pr: 'ucpro', fr: 'pc', pwd_id: p.shareId, stoken: stoken,
    pdir_fid: '0', force: '0', _page: '1', _size: '100',
  });
  const det = await jsonFetch(base + '/share/sharepage/detail?' + q.toString(), { headers: h });
  const rows = (okData(det) && det.data && (det.data.list || det.data.share_list)) || [];
  if (!rows.length) throw new Error('分享里没读到文件，可能链接失效或提取码不对');
  const fidList = [];
  const tokList = [];
  for (const x of rows) {
    const fid = String(x.fid || x.file_id || '');
    const ft = String(x.share_fid_token || x.fid_token || '');
    if (fid && ft) { fidList.push(fid); tokList.push(ft); }
  }
  if (!fidList.length) throw new Error('分享文件缺少转存凭证（fid_token）');
  const to = String(cfg.folderId || '0') || '0';
  const body = {
    fid_list: fidList, fid_token_list: tokList, to_pdir_fid: to,
    pwd_id: p.shareId, stoken: stoken, pdir_fid: '0', scene: 'link',
  };
  const sv = await jsonFetch(base + '/share/sharepage/save?pr=ucpro&fr=pc', {
    method: 'POST', headers: h, body: JSON.stringify(body),
  });
  if (!okData(sv)) throw new Error((sv && (sv.message || sv.msg)) || '转存失败');
  save({ [p.provider]: { cookie: cfg.cookie, folderId: to }, lastAt: Date.now(), lastMsg: '已转存 ' + fidList.length + ' 个文件' });
  return {
    ok: true, provider: p.provider, name: PROVIDERS[p.provider].name,
    count: fidList.length, taskId: (sv.data && (sv.data.task_id || sv.data.taskId)) || '',
    msg: '已转存 ' + fidList.length + ' 个文件到自己的' + PROVIDERS[p.provider].name,
  };
}

async function transfer(url, opts) {
  const o = opts || {};
  const p = parseShare(url);
  if (!p.ok) return p;
  if (p.provider !== 'quark' && p.provider !== 'uc') {
    save({ lastAt: Date.now(), lastMsg: '识别到' + p.name + '链接，但该网盘未开放转存' });
    return {
      ok: false, provider: p.provider, name: p.name, shareId: p.shareId,
      msg: '已识别' + p.name + '链接；这个网盘没有稳定转存接口，请在网页端转存后再用本工具整理',
      url: p.url,
    };
  }
  const c = load();
  const cfg = Object.assign({}, c[p.provider] || {});
  if (o.cookie) cfg.cookie = String(o.cookie).trim();
  if (o.folderId != null) cfg.folderId = String(o.folderId || '');
  try {
    return await quarkTransfer(cfg, p, o.passcode || p.passcode);
  } catch (e) {
    save({ [p.provider]: cfg, lastAt: Date.now(), lastMsg: e.message });
    return { ok: false, provider: p.provider, name: p.name, msg: e.message };
  }
}

module.exports = { load, save, status, parseShare, transfer, PROVIDERS };
