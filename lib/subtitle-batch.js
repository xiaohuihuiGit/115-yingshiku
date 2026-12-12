'use strict';
/*
 * 整季字幕包
 *
 * 起因：老番（迪迦这种）字幕站整站都没有，自动找永远找不到。
 * 那就让人把一季的字幕包（zip/文件夹）丢进 data/subtitle-inbox，
 * 这里按「集号」把每份字幕配到 115 对应的那一集，改名成视频同名再传回同目录。
 * 不依赖任何外站，配一次整季都能用。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const PATHS = require('./paths');
const N = require('./n115');
const BACKUP115 = require('./backup115');
const ONLINE = require('./subtitle-online');

const INBOX = PATHS.p('data', 'subtitle-inbox');
const WORK = PATHS.p('cache', 'subtitle-batch');
const VIDEO_RE = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|ts|webm|rmvb|m2ts)$/i;
const SUB_RE = /\.(srt|ass|ssa|vtt)$/i;

// 从文件名里抠集号：第12集 / 第12话 / EP12 / E12 / S01E12 / [12] / 12.
function epNo(name) {
  const s = String(name || '');
  let m = s.match(/第\s*(\d{1,4})\s*[集话話期]/);
  if (m) return Number(m[1]);
  m = s.match(/\bS\d{1,2}\s*E(?:P)?\s*(\d{1,4})\b/i);
  if (m) return Number(m[1]);
  m = s.match(/\bE(?:P)?\s*(\d{1,4})\b/i);
  if (m) return Number(m[1]);
  m = s.match(/\[(\d{1,4})(?:v\d)?\]/);
  if (m) return Number(m[1]);
  m = s.match(/(?:^|[^\d])(\d{1,3})(?:v\d)?(?:[^\d]|$)/);
  if (m && Number(m[1]) > 0 && Number(m[1]) < 1000) return Number(m[1]);
  return 0;
}

function listSubFiles(dir, out) {
  const arr = out || [];
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return arr; }
  for (const d of ents) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) listSubFiles(p, arr);
    else if (SUB_RE.test(d.name) && !/[\\/]__MACOSX[\\/]/.test(p)) arr.push(p);
  }
  return arr;
}

// 把 inbox 里的 zip 全部解到工作目录（Windows 自带 tar 能解 zip），文件夹直接用
function expandInbox() {
  fs.mkdirSync(INBOX, { recursive: true });
  fs.mkdirSync(WORK, { recursive: true });
  const files = [];
  let entries = [];
  try { entries = fs.readdirSync(INBOX, { withFileTypes: true }); } catch (e) { entries = []; }
  for (const d of entries) {
    const p = path.join(INBOX, d.name);
    if (d.isDirectory()) { listSubFiles(p, files); continue; }
    if (/\.zip$/i.test(d.name)) {
      const out = path.join(WORK, 'z-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5));
      fs.mkdirSync(out, { recursive: true });
      const r = spawnSync('tar', ['-xf', p, '-C', out], { timeout: 120000, windowsHide: true });
      if (r.status !== 0) { files.push({ err: '解压失败：' + d.name }); continue; }
      listSubFiles(out, files);
    } else if (SUB_RE.test(d.name)) {
      files.push(p);
    }
  }
  return files;
}

let JOB = { state: 'idle', msg: '', at: 0, total: 0, done: 0, items: [] };
function status() { return { ok: true, ...JOB, inbox: INBOX }; }

async function prepare(folderCid, dryRun) {
  const cid = String(folderCid || '');
  if (!cid) throw new Error('缺少剧集目录');
  const rows = await N.listAll(cid, { urgent: true, gap: 150 });
  const eps = [];
  for (const x of rows) {
    if (!x.fid || !VIDEO_RE.test(String(x.n || ''))) continue;
    const n = epNo(x.n);
    if (n) eps.push({ ep: n, name: String(x.n), pc: String(x.pc || '') });
  }
  if (!eps.length) throw new Error('这个目录里没认出集号，文件名里得带「第X集」或 E01');
  const subs = expandInbox().filter((p) => typeof p === 'string');
  if (!subs.length) throw new Error('没找到字幕文件：把 .zip 或 .srt/.ass 放进 inbox 再点一次');
  const plan = [];
  const used = new Set();
  for (const s of subs) {
    const base = path.basename(s);
    const n = epNo(base);
    if (!n) continue;                       // 整包里没集号的（样式、字体、总集字幕）跳过
    if (used.has(n)) continue;              // 一集只配一份，先来的优先
    const v = eps.find((e) => e.ep === n);
    if (!v) continue;
    used.add(n);
    plan.push({ ep: n, video: v.name, sub: base, file: s, ok: null, msg: '' });
  }
  plan.sort((a, b) => a.ep - b.ep);
  if (!plan.length) throw new Error('字幕包的集号跟这个目录对不上，先确认是不是同一季');
  if (dryRun) { plan.forEach((x) => { x.ok = true; x.msg = '预览（没传）'; }); return plan; }

  const remoteDir = await ONLINE.resolveRemoteDir(cid);
  for (const x of plan) {
    const v = eps.find((e) => e.name === x.video);
    const stem = path.basename(String(x.video).replace(VIDEO_RE, ''));
    const ext = (String(x.sub).match(SUB_RE) || ['.srt'])[0].toLowerCase();
    const out = path.join(path.dirname(x.file), '__x__' + stem + ext);
    try {
      fs.copyFileSync(x.file, out);
      await BACKUP115.cli(['upload', out, remoteDir], { timeout: 120000 });
      x.ok = true; x.msg = '已挂：' + stem + ext;
    } catch (e) {
      x.ok = false; x.msg = '失败：' + ((e && e.message) || '').slice(0, 60);
    } finally {
      try { fs.unlinkSync(out); } catch (e) {}
    }
  }
  return plan;
}

function startBatch(folderCid, dryRun) {
  if (JOB.state === 'running') return status();
  JOB = { state: 'running', msg: '正在按集配字幕…', at: Date.now(), total: 0, done: 0, items: [] };
  (async () => {
    try {
      const plan = await prepare(folderCid, dryRun);
      JOB.total = plan.length;
      for (const x of plan) { JOB.items.push(x); JOB.done++; JOB.msg = '已处理 ' + JOB.done + '/' + plan.length; }
      const ok = plan.filter((x) => x.ok).length;
      JOB.state = 'done';
      JOB.msg = '配好 ' + ok + '/' + plan.length + ' 集' + (dryRun ? '（预览，没真传）' : '');
    } catch (e) {
      JOB.state = 'error';
      JOB.msg = (e && e.message) || '配字幕失败';
    }
  })();
  return status();
}

module.exports = { status, startBatch, prepare, epNo, INBOX };
