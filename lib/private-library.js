'use strict';
/*
 * 超级管理员私人片库。
 *
 * 目的：owner 可以把某些片子（恐怖片、私人收藏）从公共影视库里隐藏，
 * 只给自己看，或者定向共享给指定账号；普通管理员和其他成员都看不到。
 *
 * 设计原则：
 *  1. 标记存在独立文件 data/db/private-library.json，不改 115 上的文件，也不改台账。
 *  2. 所有“列表/搜索/推荐/详情/播放”出口统一过这里过滤，不能只靠前端藏。
 *  3. 文件夹标记时把子文件的 pickcode 一并记下来，避免成员知道 pc 后绕过列表直接播放。
 *  4. 普通 admin 不算“自己人”：必须 isOwnerReq 才算 owner；共享只看 shareTo 里的 uid。
 */
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');

const FILE = PATHS.p('db', 'private-library.json');
const MAX_CRAWL = 4000;
const MAX_DEPTH = 4;

let DB = { version: 1, items: [], updatedAt: 0 };
let BROKEN = false;
let CTX = null;

function valid(o) {
  return !!o && typeof o === 'object' && Array.isArray(o.items);
}

function load() {
  try {
    const o = JF.read(FILE, valid);
    if (o) DB = { version: 1, items: Array.isArray(o.items) ? o.items : [], updatedAt: Number(o.updatedAt) || 0 };
  } catch (e) {
    BROKEN = true;
    console.log('[private-library] 文件损坏，已保留原文件并拒绝覆盖：' + e.message);
  }
  return DB;
}

function save() {
  if (BROKEN) throw new Error('私人片库文件损坏，已拒绝覆盖；请先恢复备份');
  DB.version = 1;
  DB.updatedAt = Date.now();
  JF.write(FILE, DB, valid);
}

function configure(ctx) {
  CTX = ctx || {};
  load();
  // 启动时先按上次完整扫到的实时库对账，避免重启后控制台还挂着已经删掉的幽灵条目。
  // 实时库还没准备好时不动，等 readLive 全量扫描成功后再对账。
  try {
    const c = CTX.LIVE && CTX.LIVE.cache;
    if (c && Array.isArray(c.items) && Number(c.at) > 0) reconcile(c, { bump: false });
  } catch (e) { console.log('[私人片库] 启动对账失败：' + e.message); }
  return module.exports;
}

function ownerUid() {
  try {
    const o = CTX && CTX.ownerOf ? CTX.ownerOf() : {};
    return String((o && o.uid) || '');
  } catch (e) { return ''; }
}

function viewer(req) {
  let owner = false;
  try { owner = !!(CTX && CTX.isOwnerReq && CTX.isOwnerReq(req)); } catch (e) { owner = false; }
  let me = null;
  try { me = CTX && CTX.currentUser ? CTX.currentUser(req) : null; } catch (e) { me = null; }
  const uid = me ? String(me.id || '') : (owner ? ownerUid() : '');
  return { owner, uid, role: me ? String(me.role || 'member') : (owner ? 'owner' : '') };
}

function normId(v) { return String(v == null ? '' : v); }
function normPc(v) { return String(v == null ? '' : v).trim().toLowerCase(); }

function itemById(id) {
  const k = normId(id);
  if (!k) return null;
  return DB.items.find((x) => normId(x.id) === k) || null;
}

function itemByPc(pc) {
  const k = normPc(pc);
  if (!k) return null;
  return DB.items.find((x) => (x.pcs || []).some((p) => normPc(p) === k)) || null;
}

function visibleTo(req, item, view) {
  if (!item) return true;
  const v = view || viewer(req);
  if (v.owner) return true;
  if (!v.uid) return false;
  return (item.shareTo || []).map(String).includes(v.uid);
}

function canAccessId(req, id, view) {
  const it = itemById(id);
  if (!it) return true;
  return visibleTo(req, it, view);
}

function canAccessPc(req, pc, view) {
  const it = itemByPc(pc);
  if (!it) return true;
  return visibleTo(req, it, view);
}

// 回收站里的条目是从 115「_回收站」重新扫出来的，可能缺 pc；除了 id/pc，
// 再用「归一化片名 + 原分类」兜底识别私人影片，宁可多藏也不漏给家人。
function privateTrashItemOf(x) {
  if (!x || !Array.isArray(DB.items) || !DB.items.length) return null;
  const probes = [x.id, x.fid, x.itemId, x.pickCode, x.pickcode, x.pc, x.pick_code].map(normPc).filter(Boolean);
  for (const k of probes) {
    const hit = DB.items.find((it) => normPc(it.id) === k || normPc(it.pickCode) === k || (it.pcs || []).some((p) => normPc(p) === k));
    if (hit) return hit;
  }
  const nm = normName(x.name || x.title || x.finalName || '');
  if (!nm) return null;
  const dir = String(x.dir || '').trim();
  return DB.items.find((it) => {
    if (normName(it.name) !== nm) return false;
    const idir = String(it.dir || '').trim();
    return !dir || !idir || dir === idir;
  }) || null;
}

// 回收站记录比影片本身更严：私人影片即使共享给别人，进了回收站也只有 owner 自己能看/操作。
function canSeeTrashItem(req, x, view) {
  const it = privateTrashItemOf(x);
  if (!it) return true;
  const v = view || viewer(req);
  return !!v.owner;
}

function decorate(item, req, view) {
  const v = view || viewer(req);
  const shared = (item.shareTo || []).length > 0;
  return { ...item, private: true, privateShared: shared, privateOwner: v.owner };
}

// 过滤影视库实时目录：owner 能看到全部并带 private 标记；共享账号只看到共享的；
// 其他账号完全看不到。返回新对象，绝不改 LIVE.cache 本体。
function filterCache(req, cache) {
  if (!cache || !Array.isArray(cache.items)) return cache;
  const v = viewer(req);
  const out = [];
  for (const x of cache.items) {
    const it = itemById(x.id);
    if (!it) { out.push(x); continue; }
    if (visibleTo(req, it, v)) out.push(decorate({ ...x, ...pickItemFields(it, x) }, req, v));
  }
  let trash = cache.trash;
  if (Array.isArray(trash)) {
    const outTrash = [];
    for (const x of trash) {
      if (!x) continue;
      const hit = privateTrashItemOf(x);
      if (hit) {
        // 私人影片进回收站后只给 owner 本人看；被共享的账号、管理员、成员都看不到
        if (v.owner) outTrash.push(decorate({ ...x }, req, v));
        continue;
      }
      const pc = String((x.pc || x.pickCode || x.pickcode) || '');
      if (pc) {
        const pit = itemByPc(pc);
        if (pit) {
          if (v.owner) outTrash.push(decorate({ ...x }, req, v));
          continue;
        }
        if (!canAccessPc(req, pc, v)) continue;
      }
      outTrash.push(x);
    }
    trash = outTrash;
  }
  return {
    ...cache,
    items: out,
    trash,
    privateCount: v.owner ? DB.items.length : DB.items.filter((x) => visibleTo(req, x)).length,
  };
}

function pickItemFields(it, fallback) {
  // 私人条目的名字/目录以标记时为准，避免 115 改名后公共缓存还拿旧名；
  // 但播放需要的 pickCode 等仍以实时缓存为准。
  return {
    name: it.name || fallback.name,
    dir: it.dir || fallback.dir,
    isDir: it.isDir != null ? it.isDir : fallback.isDir,
    pickCode: fallback.pickCode || it.pickCode || '',
    shareTo: Array.isArray(it.shareTo) ? it.shareTo.map(String) : [],
  };
}

// 下载记录比影片本身更严：影片可以定向共享，但下载记录只给超级管理员本人看。
// 记录里的 id 往往是 hash，不是影视库条目 id；所以除了 id/fid/文件 pc，还要按片名匹配。
const GENERIC_NAME_TOKENS = new Set([
  '电影', '电视剧', '剧集', '全集', '合集', '国语', '粤语', '中字', '字幕', '高清', '超清',
  '蓝光', '原盘', '重制版', '完整版', 'movie', 'movies', 'series', 'hd', 'fhd', 'uhd',
  '4k', '8k', '1080p', '720p', '2160p', 'web', 'webdl', 'webrip', 'bluray', 'remux',
  'h264', 'h265', 'x264', 'x265', 'hevc', 'aac', 'dts',
]);

function normName(v) {
  return String(v == null ? '' : v)
    .replace(/\.(iso|m2ts|mkv|mp4|ts|avi|mov|rmvb|wmv|flv|m4v)$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

function strongToken(t) {
  if (!t) return false;
  return /^[a-z0-9]+$/.test(t) ? t.length >= 5 : t.length >= 3;
}

function nameTokens(name) {
  const raw = String(name || '')
    .replace(/\.(iso|m2ts|mkv|mp4|ts|avi|mov|rmvb|wmv|flv|m4v)$/i, '')
    .toLowerCase();
  const parts = raw.match(/[a-z0-9]+|[\u4e00-\u9fa5]+/g) || [];
  const out = [];
  for (const t of parts) {
    if (!t || GENERIC_NAME_TOKENS.has(t)) continue;
    if (/^(19|20)\d{2}$/.test(t)) continue;
    if (/^第[一二三四五六七八九十\d]+季$/.test(t)) continue;
    if (/^[a-z0-9]+$/.test(t) && t.length < 3) continue;
    if (/^[\u4e00-\u9fa5]+$/.test(t) && t.length < 2) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

function recordTextOf(r) {
  if (!r) return '';
  const parts = [];
  for (const k of ['finalName', 'title', 'offlineName', 'name', 'pText']) {
    if (r[k]) parts.push(String(r[k]));
  }
  if (r.parsed && r.parsed.title) parts.push(String(r.parsed.title));
  if (Array.isArray(r.files)) {
    r.files.forEach((f) => { if (f && f.name) parts.push(String(f.name)); });
  }
  return parts.map(normName).filter(Boolean).join('|');
}

function textMatchesPrivate(text, item) {
  const it = item || null;
  if (!it) return false;
  const hay = normName(text);
  if (!hay) return false;
  const want = normName(it.name);
  if (want && hay === want) return true;
  const toks = nameTokens(it.name);
  if (!toks.length) return false;
  if (!toks.some(strongToken)) return false;
  return toks.every((t) => hay.includes(t));
}

function recordMatchesItem(r, it) {
  if (!r || !it) return false;
  const ids = new Set();
  [it.id, it.pickCode, ...(it.pcs || [])].forEach((v) => {
    const k = normPc(v);
    if (k) ids.add(k);
  });
  const own = [r.id, r.fid, r.itemId, r.pickCode, r.pickcode, r.pc].map(normPc).filter(Boolean);
  if (own.some((k) => ids.has(k))) return true;
  if (Array.isArray(r.files)) {
    for (const f of r.files) {
      const k = normPc(f && (f.pc || f.pickCode || f.pickcode || f.pick_code || f.id || f.fid));
      if (k && ids.has(k)) return true;
    }
  }
  const want = String(it.name || '').trim().toLowerCase();
  if (want) {
    for (const k of ['finalName', 'name', 'title']) {
      if (String(r[k] || '').trim().toLowerCase() === want) return true;
    }
  }
  const toks = nameTokens(it.name);
  if (!toks.length || !toks.some(strongToken)) return false;
  const hay = recordTextOf(r);
  return !!hay && toks.every((t) => hay.includes(t));
}

function privateItemOfRecord(r) {
  if (!r || !Array.isArray(DB.items) || !DB.items.length) return null;
  for (const it of DB.items) {
    if (recordMatchesItem(r, it)) return it;
  }
  return null;
}

function canAccessRecord(req, r, view) {
  if (!r) return true;
  const v = view || viewer(req);
  // 「私人入库」提交时记录就带 private 标记，此时还没归档进私人片库，也要先只给 owner 看
  if (r.private === true || r.privateOnly === true || r.privateRecord === true) return !!v.owner;
  const it = privateItemOfRecord(r);
  if (!it) return true;
  return !!v.owner; // 管理员和普通成员都看不到；共享了影片也不共享下载记录
}

function textMatchesAnyPrivate(text) {
  if (!Array.isArray(DB.items) || !DB.items.length) return null;
  for (const it of DB.items) {
    if (textMatchesPrivate(text, it)) return it;
  }
  return null;
}

// 按名字过滤「云下载」这类还没入库的记录：owner 保留全部，其他人过滤掉私人影片。
function filterNamed(req, items, textOf) {
  if (!Array.isArray(items)) return items;
  const v = viewer(req);
  return items.filter((x) => {
    if (!x) return true;
    const text = typeof textOf === 'function' ? textOf(x) : ((x && (x.name || x.title)) || '');
    const it = textMatchesAnyPrivate(text);
    if (!it) return true;
    if (!v.owner) return false;
    return true;
  });
}

function filterRecords(req, rows) {
  if (!Array.isArray(rows)) return rows;
  const v = viewer(req);
  const out = [];
  for (const r of rows) {
    if (!r) { out.push(r); continue; }
    const flagged = r.private === true || r.privateOnly === true || r.privateRecord === true;
    const it = flagged ? null : privateItemOfRecord(r);
    if (!flagged && !it) { out.push(r); continue; }
    if (!v.owner) continue;
    out.push({
      ...r,
      private: true,
      privateRecord: true,
      privateRecordName: (it && it.name) || r.privateRecordName || r.finalName || r.title || '',
    });
  }
  return out;
}

function visibleItems(req, items) {
  if (!Array.isArray(items)) return items;
  const v = viewer(req);
  return items.filter((x) => !x || canAccessId(req, x.id, v));
}

function filterNames(req, items) {
  if (!Array.isArray(items)) return items;
  const v = viewer(req);
  return items.filter((x) => !x || canAccessId(req, x.id, v));
}

function libIndexFor(req, DUP, build) {
  const items = visibleItems(req, ((CTX && CTX.LIVE && CTX.LIVE.cache && CTX.LIVE.cache.items) || []));
  return DUP && typeof DUP.buildIndex === 'function' ? DUP.buildIndex(items) : (build ? build() : null);
}

async function crawlPcs(item) {
  const pcs = new Set();
  const add = (pc) => {
    const k = normPc(pc);
    if (k) pcs.add(k);
  };
  add(item.pickCode);
  if (!item.isDir || !CTX || !CTX.N || typeof CTX.N.listAll !== 'function') {
    return Array.from(pcs);
  }
  const seen = new Set();
  let count = 0;
  async function walk(cid, depth) {
    if (depth > MAX_DEPTH || count >= MAX_CRAWL || seen.has(String(cid))) return;
    seen.add(String(cid));
    let rows = [];
    try {
      rows = await CTX.N.listAll(String(cid), { urgent: true, gap: 40, retry: 1 });
    } catch (e) {
      return;
    }
    for (const r of rows) {
      if (count >= MAX_CRAWL) break;
      count++;
      add(r.pc || r.pick_code || r.pickcode || r.pickCode);
      if (r.cid && (r.is_dir || r.isdir || r.file_category === '0' || r.sha === '')) {
        await walk(String(r.cid), depth + 1);
      }
    }
  }
  await walk(String(item.id), 0);
  return Array.from(pcs);
}

function publicItem(x) {
  const shareTo = Array.isArray(x.shareTo) ? x.shareTo.map(String) : [];
  return {
    id: x.id, name: x.name, dir: x.dir, isDir: !!x.isDir, pickCode: x.pickCode || '',
    addedAt: Number(x.addedAt) || 0, updatedAt: Number(x.updatedAt) || 0,
    shareTo, note: x.note || '', pcs: (x.pcs || []).length,
    crawlError: x.crawlError || '',
  };
}

async function add(req, body) {
  const id = normId(body && (body.id || body.cid));
  if (!id) return { ok: false, msg: '缺少影视库条目 id' };
  if (!(CTX && CTX.LIVE && CTX.LIVE.cache)) return { ok: false, msg: '影视库还没读出来，稍后再试' };
  const item = (CTX.LIVE.cache.items || []).find((x) => normId(x.id) === id);
  if (!item) return { ok: false, msg: '影视库里找不到这条，先刷新一次影视库' };
  if (itemById(id)) return { ok: false, msg: '这条已经在私人片库里了' };
  const pcs = await crawlPcs(item);
  const rec = {
    id: item.id,
    name: String(item.name || ''),
    dir: String(item.dir || ''),
    isDir: !!item.isDir,
    pickCode: String(item.pickCode || ''),
    pcs,
    shareTo: [],
    note: String((body && body.note) || '').slice(0, 80),
    addedAt: Date.now(),
    addedBy: viewer(req).uid,
    updatedAt: Date.now(),
    crawlError: pcs.length <= 1 && item.isDir ? '没能读到文件夹里的子文件，先按文件夹 id 隐藏；直接拿子文件 pc 仍可能绕过，建议稍后点“重建保护清单”' : '',
  };
  DB.items.push(rec);
  save();
  bump();
  return { ok: true, item: publicItem(rec), msg: '已设为私人：影视库、搜索、推荐和下载记录都只有你能看到' };
}

// 「私人入库」归档完成后自动调用：不依赖 LIVE.cache 是否已经刷新，直接用归档结果落到私人片库。
// pickCode 主要给单文件条目用（文件夹会通过 N.listAll 递归抓子文件 pc）。
async function addSettled(rec, settled, pickCode) {
  const id = normId(settled && settled.fid);
  if (!id) return { ok: false, msg: '归档后没有条目 id，暂时没法设为私人' };
  const old = itemById(id);
  if (old) return { ok: true, item: publicItem(old), msg: '已经是私人影片' };
  const item = {
    id,
    name: String((settled && settled.finalName) || (rec && (rec.finalName || rec.title)) || ''),
    dir: String((settled && settled.dir) || (rec && rec.dir) || ''),
    isDir: !settled || settled.mode !== 'file',
    pickCode: String(pickCode || (settled && settled.pickCode) || ''),
  };
  const pcs = await crawlPcs(item);
  const recNew = {
    id: item.id,
    name: item.name,
    dir: item.dir,
    isDir: item.isDir,
    pickCode: item.pickCode,
    pcs,
    shareTo: [],
    note: '私人入库自动设为私人',
    addedAt: Date.now(),
    addedBy: ownerUid(),
    updatedAt: Date.now(),
    crawlError: pcs.length <= 1 && item.isDir ? '没能读到文件夹里的子文件，先按文件夹 id 隐藏；建议稍后在私人片库里点“重建保护清单”' : '',
  };
  DB.items.push(recNew);
  save();
  bump();
  return { ok: true, item: publicItem(recNew), msg: '已自动设为私人：归档进私人片库' };
}

async function rebuild(req, body) {
  const id = normId(body && body.id);
  const rec = itemById(id);
  if (!rec) return { ok: false, msg: '私人片库里没有这条' };
  const item = (CTX && CTX.LIVE && CTX.LIVE.cache && (CTX.LIVE.cache.items || []).find((x) => normId(x.id) === id)) || rec;
  const pcs = await crawlPcs(item);
  rec.pcs = pcs;
  rec.crawlError = pcs.length <= 1 && rec.isDir ? '还是没读到子文件，115 可能限流；过一会儿再试' : '';
  rec.updatedAt = Date.now();
  save();
  return { ok: true, item: publicItem(rec), msg: rec.crawlError || ('保护清单已重建，' + pcs.length + ' 个文件') };
}

function remove(req, body) {
  const id = normId(body && body.id);
  const i = DB.items.findIndex((x) => normId(x.id) === id);
  if (i < 0) return { ok: false, msg: '私人片库里没有这条' };
  const old = DB.items[i];
  DB.items.splice(i, 1);
  save();
  bump();
  return { ok: true, item: publicItem(old), msg: '已取消私人，重新回到公共影视库' };
}

// 彻底删除私人影片后清掉保护清单，避免以后同名新片被旧清单误判为私人影片
function forget(id) {
  const k = normId(id);
  const i = DB.items.findIndex((x) => normId(x.id) === k);
  if (i < 0) return false;
  DB.items.splice(i, 1);
  save();
  bump();
  return true;
}

// 全量扫描后按「影视库 + 回收站」对账：已经两边都不在的私人条目清掉。
// 只在完整扫描成功时调用；某个分类扫描失败时调用方不要调，避免把整类误删。
// 只认 id / pickCode，不按片名兜底：同名新片是另一部片，不能自动继承私人属性。
function reconcile(cache, opt) {
  if (!cache || !Array.isArray(cache.items)) return { removed: [], kept: DB.items.length };
  const ids = new Set();
  const pcs = new Set();
  const collect = (x) => {
    if (!x) return;
    const id = normId(x.id != null ? x.id : x.fid);
    if (id) ids.add(id);
    const pc = normPc(x.pickCode || x.pickcode || x.pc || x.pick_code);
    if (pc) pcs.add(pc);
  };
  cache.items.forEach(collect);
  (Array.isArray(cache.trash) ? cache.trash : []).forEach(collect);
  const removed = [];
  const kept = [];
  DB.items.forEach((it) => {
    const idHit = !!normId(it.id) && ids.has(normId(it.id));
    const pcHit = !!normPc(it.pickCode) && pcs.has(normPc(it.pickCode));
    if (idHit || pcHit) kept.push(it);
    else removed.push(it);
  });
  if (!removed.length) return { removed: [], kept: kept.length };
  DB.items = kept;
  save();
  if (!opt || opt.bump !== false) bump();
  console.log('[私人片库] 已同步清理 ' + removed.length + ' 条已不在影视库/回收站的条目');
  return { removed: removed.map(publicItem), kept: kept.length };
}

function share(req, body) {
  const id = normId(body && body.id);
  const rec = itemById(id);
  if (!rec) return { ok: false, msg: '私人片库里没有这条' };
  const raw = Array.isArray(body && body.uids) ? body.uids : [];
  const valid = new Set();
  try {
    for (const u of (CTX && CTX.USERS ? CTX.USERS.all() : [])) {
      if (u && u.status === 'active' && u.id) valid.add(String(u.id));
    }
  } catch (e) { /* 账号模块没准备好就不放行 */ }
  const uids = [...new Set(raw.map(String).filter((x) => valid.has(x)))];
  rec.shareTo = uids;
  rec.updatedAt = Date.now();
  save();
  bump();
  return {
    ok: true, item: publicItem(rec),
    msg: uids.length ? ('已共享给 ' + uids.length + ' 个账号；他们能在自己的影视库里看到，其他人看不到') : '已取消共享，只有你自己能看',
  };
}

function bump() {
  try {
    if (CTX && CTX.LIVE) {
      CTX.LIVE.rev = (Number(CTX.LIVE.rev) || 0) + 1;
      CTX.LIVE.at = Number(CTX.LIVE.at) || Date.now();
    }
    if (CTX && typeof CTX.markLiveDirty === 'function') CTX.markLiveDirty(200);
  } catch (e) { /* 版本号失败不影响保存 */ }
}

function list(req) {
  const v = viewer(req);
  if (!v.owner) return { ok: false, msg: '只有超级管理员能管理私人片库' };
  // 打开控制台时顺手按当前实时库对账，外部 115 删除/回收站清空后不用等下一次全量扫描。
  try {
    const c = CTX && CTX.LIVE && CTX.LIVE.cache;
    if (c && Array.isArray(c.items) && Number(c.at) > 0) reconcile(c, { bump: false });
  } catch (e) { /* 对账失败不影响列表读取 */ }
  let users = [];
  try {
    users = (CTX && CTX.USERS ? CTX.USERS.all() : [])
      .filter((u) => u && u.status === 'active')
      .map((u) => ({ id: String(u.id), name: String(u.nickname || u.name || u.phone || ''), role: String(u.role || 'member') }));
  } catch (e) { users = []; }
  const items = DB.items.slice().sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0)).map(publicItem);
  return {
    ok: true,
    items,
    users,
    ownerUid: ownerUid(),
    count: items.length,
    sharedCount: items.filter((x) => x.shareTo.length).length,
    protectedPcs: items.reduce((a, x) => a + (Number(x.pcs) || 0), 0),
    at: Date.now(),
  };
}

function summary(req) {
  const v = viewer(req);
  const visible = DB.items.filter((x) => visibleTo(req, x));
  return {
    total: DB.items.length,
    visible: visible.length,
    shared: DB.items.filter((x) => (x.shareTo || []).length).length,
    owner: v.owner,
    uid: v.uid,
  };
}

module.exports = {
  configure, viewer, visibleTo, canAccessId, canAccessPc, itemById, itemByPc,
  privateTrashItemOf, canSeeTrashItem,
  recordMatchesItem, privateItemOfRecord, canAccessRecord, textMatchesPrivate, filterNamed,
  filterCache, filterRecords, visibleItems, filterNames, libIndexFor,
  add, addSettled, rebuild, remove, forget, reconcile, share, list, summary, load, FILE,
};
