'use strict';
/*
 * 字幕补齐（轻量版）：
 *  - 先扫影视库里「视频同目录没有字幕」的条目，生成缺字幕清单；
 *  - 用户点“找字幕”时，在 115 全部文件里按片名搜 .srt/.ass/.ssa/.vtt；
 *  - 选中候选后，只做「复制到视频所在目录」，不删除、不改名原文件。
 *
 * 为什么不做自动下载站外字幕：
 *  字幕站大多要登录/验证码，自动抓很容易失效；先把“缺哪些、库里有现成的能不能复用”跑通，
 *  后面要接 OpenSubtitles 之类的源再单独加。
 */
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');
const N = require('./n115');

const CACHE = PATHS.p('cache', 'subtitle-missing.json');
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt|sub)$/i;

let running = false;
let last = { at: 0, scanned: 0, count: 0, msg: '', items: [] };

function load() {
  try {
    const d = JF.read(CACHE, (o) => !!o && typeof o === 'object' && Array.isArray(o.items));
    if (d) last = { ...last, ...d };
  } catch (e) { /* 首次 */ }
  return last;
}
function save() {
  try { JF.write(CACHE, last, (o) => !!o && typeof o === 'object' && Array.isArray(o.items)); } catch (e) { /* 忽略 */ }
}
load();

function msgText(s) {
  return String(s || '')
    .replace(/扫完：(\d+) 个条目，缺字幕 (\d+) 个/, '扫完：$1 个文件夹，缺外挂字幕 $2 集')
    .replace(/已扫 (\d+) 个条目，缺字幕 (\d+) 个/, '已扫 $1 个文件夹，缺外挂字幕 $2 集');
}
function status() {
  return { ok: true, running, at: last.at, scanned: last.scanned, count: last.items.length, msg: msgText(last.msg) };
}
function missing() {
  return { ok: true, ...status(), items: last.items };
}

function cleanTitle(s) {
  return String(s || '')
    .replace(/\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts|srt|ass|ssa|vtt|sub)$/i, '')
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)/g, ' ')
    .replace(/\b(2160p|1080p|720p|480p|4k|uhd|hdr|dv|web-dl|webrip|bluray|bdrip|remux|x265|x264|h\.?265|h\.?264|hevc|aac|ddp?5\.1|dts|10bit|8bit|60fps|50fps|30fps)\b/gi, ' ')
    .replace(/\bS\d{1,2}E\d{1,3}\b/gi, ' ')
    .replace(/\bS\d{1,2}\b/gi, ' ')
    .replace(/[._\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function epToken(s) {
  const n = String(s || '');
  let m = n.match(/S\d{1,2}E(\d{1,3})/i);
  if (!m) m = n.match(/(?:^|[^\d])E(?:P)?(\d{1,3})(?:[^\d]|$)/i);
  return m ? 'e' + Number(m[1]) : '';
}
function stemKey(s) {
  // 注意：cleanTitle 会把 S01E05 整段去掉，不能直接拿它做“这一集有没有字幕”的键，
  // 否则同一部剧只要有一集字幕，所有集都会被误判成已有字幕。
  const base = cleanTitle(s).toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, '');
  const ep = epToken(s);
  return base + (ep ? '#' + ep : '');
}

function hasSubFor(video, subs, subStem) {
  const vk = stemKey(subStem ? subStem(video.n) : video.n);
  if (!vk) return false;
  return subs.some((s) => {
    if (String(s.cid) !== String(video.cid)) return false;
    const sk = stemKey(subStem ? subStem(s.n) : s.n);
    if (!sk) return false;
    return sk === vk || sk.startsWith(vk) || vk.startsWith(sk);
  });
}

async function walk(cid, depth, out) {
  let rows = [];
  try { rows = await N.listAll(String(cid), { gap: 200 }); } catch (e) { return; }
  for (const x of rows) {
    const name = String(x.n || '');
    if (x.fid && VIDEO_RE.test(name)) {
      out.videos.push({ fid: String(x.fid), pc: String(x.pc || ''), n: name, s: Number(x.s) || 0, cid: String(cid) });
    } else if (x.fid && SUB_RE.test(name)) {
      out.subs.push({ fid: String(x.fid), pc: String(x.pc || ''), n: name, s: Number(x.s) || 0, cid: String(cid) });
    } else if (!x.fid && depth < 2) {
      // 剧集的 Season 子目录 / 合集子目录再下一层
      const sub = x.cid || x.id;
      if (sub) await walk(sub, depth + 1, out);
    }
  }
}

async function scan(opts) {
  if (running) return { ok: false, msg: '已经在扫了，等这一轮结束' };
  const o = opts || {};
  const limit = Math.max(1, Math.min(200, Number(o.limit) || 60));
  const items = ((o.items || (o.live && o.live.cache && o.live.cache.items) || [])).filter((x) => x && x.name);
  running = true;
  last = { at: Date.now(), scanned: 0, count: 0, msg: '正在扫…', items: [] };
  save();
  try {
    const list = [];
    let scanned = 0;
    for (const it of items) {
      if (scanned >= limit) break;
      if (!it.isDir) continue;
      const out = { videos: [], subs: [] };
      try { await walk(String(it.id), 0, out); } catch (e) { /* 单条失败不影响其他 */ }
      scanned++;
      for (const v of out.videos) {
        if (!v.pc) continue;
        if (hasSubFor(v, out.subs, o.subStem)) continue;
        list.push({
          id: String(it.id), title: String(it.name || ''), dir: String(it.dir || ''),
          name: v.n, pc: v.pc, cid: v.cid, size: v.s,
        });
        if (list.length >= 300) break;
      }
      last.scanned = scanned;
      last.count = list.length;
      last.items = list;
      last.msg = '已扫 ' + scanned + ' 个文件夹，缺外挂字幕 ' + list.length + ' 集';
      if (scanned % 5 === 0) save();
      if (list.length >= 300) break;
      if (Number(o.delayMs) > 0) await new Promise((r) => setTimeout(r, Number(o.delayMs)));
    }
    last.at = Date.now();
    last.scanned = scanned;
    last.count = list.length;
    last.items = list;
    last.msg = '扫完：' + scanned + ' 个文件夹，缺外挂字幕 ' + list.length + ' 集';
    running = false;
    save();
    return { ok: true, ...status() };
  } catch (e) {
    last.msg = '扫描失败：' + e.message;
    save();
    return { ok: false, msg: last.msg };
  } finally {
    running = false;
  }
}

async function search115(kw, limit) {
  const q = String(kw || '').trim();
  if (!q) return [];
  const url = 'https://webapi.115.com/files/search?search_value=' + encodeURIComponent(q) + '&limit=' + (limit || 60) + '&offset=0&cid=0';
  const j = await N.get(url).catch(() => null);
  const rows = (j && Array.isArray(j.data)) ? j.data : [];
  return rows.map((x) => ({
    id: String(x.fid || ''),
    name: String(x.n || ''),
    pc: String(x.pc || x.pickcode || ''),
    cid: String(x.cid || x.pid || ''),
    size: Number(x.s) || 0,
    isDir: !x.fid,
  })).filter((x) => x.id && !x.isDir && SUB_RE.test(x.name));
}

async function find(item) {
  const title = cleanTitle(item && (item.title || item.name));
  if (!title) return { ok: false, msg: '缺少片名' };
  const queries = [title, title + ' 字幕', title + ' 中字'];
  const seen = new Set();
  const out = [];
  for (const q of queries) {
    const rows = await search115(q, 60);
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const sk = stemKey(r.name);
      const tk = stemKey(title);
      let score = 0;
      if (sk && tk && (sk === tk || sk.startsWith(tk) || tk.startsWith(sk))) score += 8;
      if (/中字|简中|繁中|双语|字幕/i.test(r.name)) score += 3;
      if (/\.ass$/i.test(r.name)) score += 1;
      r.score = score;
      r.url = '/api/subtitle/text?pc=' + encodeURIComponent(r.pc);
      out.push(r);
    }
    if (out.length >= 30) break;
  }
  out.sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)));
  return { ok: true, title, items: out.slice(0, 30), msg: out.length ? '找到 ' + Math.min(out.length, 30) + ' 个候选' : '115 里没搜到同名字幕，建议到字幕站手动下' };
}

async function attach(videoCid, subId) {
  if (!videoCid || !subId) return { ok: false, msg: '缺少目录或字幕文件' };
  try {
    await N.copyFiles([subId], videoCid);
    return { ok: true, msg: '已复制到视频同目录；刷新字幕列表就能看到' };
  } catch (e) {
    return { ok: false, msg: '复制失败：' + e.message };
  }
}

module.exports = { status, missing, scan, find, attach, cleanTitle, stemKey };
