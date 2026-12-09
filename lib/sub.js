'use strict';
// 订阅追更：记录在追的剧集/动漫，定期去资源站找「集数更多」的包，只搬缺的那几集
const fs = require('fs');
const path = require('path');
const C = require('./classify');
const P = require('./pack');
const JF = require('./json-safe');

const DATA = require('./paths').DIRS.db;
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'subs.json');

const EMPTY = { items: [] };

function valid(o) { return Array.isArray(o) || (!!o && Array.isArray(o.items)); }

function read() {
  const j = JF.read(FILE, valid);
  if (!j) return JSON.parse(JSON.stringify(EMPTY));
  const items = Array.isArray(j) ? j : Array.isArray(j.items) ? j.items : [];
  return { items };
}

function write(o) {
  JF.write(FILE, o, valid);
}

function all() {
  return read().items.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function get(id) {
  return read().items.find((x) => String(x.id) === String(id)) || null;
}

function find(key) {
  const k = norm(key);
  return read().items.find((x) => norm(x.title) === k) || null;
}

function add(obj) {
  const db = read();
  const id = obj.id || 'sub_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const old = db.items.findIndex((x) => String(x.id) === String(id));
  const item = {
    id,
    title: obj.title || '',
    year: obj.year || null,
    season: obj.season || 1,
    quality: obj.quality || '',
    dir: obj.dir || '剧集',
    folder: obj.folder || '',
    folderCid: obj.folderCid ? String(obj.folderCid) : '',
    eps: Number(obj.eps) || 0,
    mode: obj.mode === 'notify' ? 'notify' : 'auto',
    enabled: obj.enabled !== false,
    ownerUid: obj.ownerUid ? String(obj.ownerUid) : '',
    ownerName: obj.ownerName ? String(obj.ownerName) : '',
    ownerRole: obj.ownerRole ? String(obj.ownerRole) : '',
    createdAt: obj.createdAt || Date.now(),
    lastCheck: 0,
    lastLatest: Number(obj.eps) || 0,
    lastMsg: '',
    pending: null,
    history: [],
  };
  if (old >= 0) db.items[old] = { ...db.items[old], ...item, createdAt: db.items[old].createdAt };
  else db.items.unshift(item);
  write(db);
  return db.items.find((x) => String(x.id) === id);
}

function update(id, patch) {
  const db = read();
  const i = db.items.findIndex((x) => String(x.id) === String(id));
  if (i < 0) return null;
  db.items[i] = { ...db.items[i], ...(patch || {}) };
  write(db);
  return db.items[i];
}

function remove(id) {
  const db = read();
  const before = db.items.length;
  db.items = db.items.filter((x) => String(x.id) !== String(id));
  write(db);
  return before - db.items.length;
}

function log(id, entry) {
  const s = get(id);
  if (!s) return null;
  const h = Array.isArray(s.history) ? s.history : [];
  h.unshift({ at: Date.now(), ...entry });
  return update(id, { history: h.slice(0, 20) });
}

// 归一化：只留字母数字与汉字
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, '');
}

/* ---------------- 标题层面的集数估算 ---------------- */

// 「更新至35集」「全30集」「30集全」「EP125-153」「S01E08」「第12集」
function epsFromTitle(t) {
  const s = String(t || '');
  let n = 0;
  const take = (m) => { if (m) n = Math.max(n, Number(m[1]) || 0); };
  // 区间写法：EP 125-153 / 第01-30集，取大的那头
  const range = s.match(/(?:EP?|E|第)?\s*(\d{1,4})\s*[-~到]\s*(\d{1,4})\s*[集话話期]?/i);
  if (range && Number(range[2]) > Number(range[1]) && Number(range[2]) < 3000) {
    n = Math.max(n, Number(range[2]));
  }
  take(s.match(/更新(?:至|到)?\s*(\d{1,4})\s*[集话話期]/));
  take(s.match(/(?:全|共)\s*(\d{1,4})\s*[集话話期]/));
  take(s.match(/(\d{1,4})\s*[集话話]\s*(?:全|完|完结)/));
  take(s.match(/S\d{1,2}\s*E(\d{1,3})/i));
  take(s.match(/第\s*(\d{1,4})\s*[集话話]/));
  take(s.match(/(?:EP|E)\s*(\d{1,3})\b/i));
  if (n > 0 && n < 3000) return n;
  return 0;
}

// 文件列表里的集号范围：max 用来判断更新到第几集，min 用来判断是不是接得上的连续包
function epsRangeOf(files) {
  let max = 0, min = 0, count = 0;
  (files || []).forEach((f) => {
    const n = typeof f === 'string' ? f : (f && (f.name || f.n));
    if (!n) return;
    if (P.isSample(n) || !P.isVideo(n)) return;
    count++;
    const ep = P.episodeOf(n);
    if (!ep) return;
    if (!min || ep.ep < min) min = ep.ep;
    if (ep.ep > max) max = ep.ep;
  });
  return { max, min, count };
}

// 文件列表里最大的集号 / 视频文件数
function maxEpsOf(files) {
  const r = epsRangeOf(files);
  return { max: r.max, count: r.count };
}

/* ---------------- 匹配：这条资源是不是这部片子 ---------------- */

const LIVE_ACTION = /真人版|真人剧|电视剧|网剧|国产剧|美剧|日剧|韩剧/i;
// 只认明确写出来的动画标记；不能拿片名库判断，否则同一部片的真人版/动画版会互相误杀
const ANIME_MARK = /动画版|動畫版|动漫|動漫|国漫|国创|动画|動畫/i;
const NOISE = /预告|花絮|特辑|制作特辑|OST|原声|主题曲|片头|片尾|彩蛋|解说|reaction|sample/i;

function isAnimeDir(dir) { return /动画/.test(String(dir || '')); }

function matchTitle(title, sub) {
  const t = String(title || '');
  if (!t || NOISE.test(t)) return false;

  const mt = C.cleanTitle(t);
  const nt = norm(mt), ns = norm(sub.title);
  if (!nt || !ns) return false;

  // 片名必须对得上（相等，或一方是另一方的开头）
  const nameOk = nt === ns || nt.startsWith(ns) || ns.startsWith(nt);
  if (!nameOk) return false;

  // 季不能冲突
  const sT = C.seasonOf(t);
  if (sT && sub.season && Number(sT) !== Number(sub.season)) return false;

  // 年份不能冲突（都识别出来时）
  const yT = C.parse(t).year;
  if (yT && sub.year && Math.abs(yT - sub.year) > 1) return false;

  // 真人版 / 动画版 不能串台
  const anime = isAnimeDir(sub.dir);
  const isLive = LIVE_ACTION.test(t);
  if (anime && isLive) return false;
  if (!anime && ANIME_MARK.test(t)) return false;
  return true;
}

/* ---------------- 画质对齐 ---------------- */

// 标题里的年份和订阅年份对得上（±1 年）：连载剧第二年发的资源也能算
function yearHit(title, year) {
  if (!year) return 0;
  const ys = String(title || '').match(/(?:19|20)\d{2}/g);
  if (!ys) return 0;
  return ys.some((y) => Math.abs(Number(y) - Number(year)) <= 1) ? 1 : 0;
}

function qualityScore(title, sub) {
  const q = C.parse(title).resolution;
  if (!sub.quality) return 0;
  if (q === sub.quality) return 30;
  // 1080P 订阅遇到 4K 包：可用但会混版，降权
  if (sub.quality === '1080P' && q === '4K') return -20;
  if (sub.quality === '4K' && q === '1080P') return -10;
  return 0;
}

module.exports = {
  all, get, find, add, update, remove, log,
  epsFromTitle, epsRangeOf, maxEpsOf, matchTitle, yearHit, qualityScore, norm,
};
