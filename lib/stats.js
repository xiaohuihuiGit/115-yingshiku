'use strict';
// 影视库体积统计
// 关键：115 的 /files 列表接口不返回文件夹大小，而且高频会被封；
// 但 /files/search 能按文件名（扩展名）递归列出目录下所有文件（带大小），
// 所以按「分类目录 × 常见扩展名」扫一遍就能算出每个分类的真实体积。
const N = require('./n115');

const EXTS = ['.mkv', '.mp4', '.iso', '.ts', '.avi', '.rmvb', '.m2ts', '.wmv', '.mov', '.flv', '.mka', '.m4v', '.vob', '.webm'];

let S = { items: null, total: 0, count: 0, at: 0 };
let building = null;
let prog = '';

function snapshot() {
  return {
    total: S.total,
    count: S.items ? S.items.length : 0,
    unknown: S.unknown || 0,
    bad: [...new Set(S.bad || [])],
    more: false,
    at: S.at,
    building: !!building,
    progress: prog,
  };
}

function clear() { S = { items: null, total: 0, count: 0, at: 0 }; }

// 递归列出 cid 下名字包含 term 的文件
async function searchFiles(cid, term) {
  const out = [];
  let off = 0, guard = 0;
  do {
    const j = await N.get(
      `https://webapi.115.com/files/search?aid=1&cid=${cid}&offset=${off}&limit=200&type=4&format=json&search_value=${encodeURIComponent(term)}`
    );
    const d = (j && j.data) || [];
    out.push(...d);
    off += d.length;
    const cnt = Number(j && j.count) || 0;
    if (!d.length || off >= cnt) break;
  } while (++guard < 12);
  return out;
}

// 先探一次全盘，哪些扩展名真的有文件，只查这些（省一半请求）
let ACTIVE = { list: null, at: 0 };
async function activeExts() {
  if (ACTIVE.list && Date.now() - ACTIVE.at < 60 * 60 * 1000) return ACTIVE.list;
  const list = [];
  for (const ext of EXTS) {
    try {
      const j = await N.get(`https://webapi.115.com/files/search?aid=1&cid=0&offset=0&limit=1&type=4&format=json&search_value=${encodeURIComponent(ext)}`);
      if (Number(j && j.count) > 0) list.push(ext);
    } catch (e) { list.push(ext); }
    await N.sleep(250);
  }
  if (list.length) { ACTIVE = { list, at: Date.now() }; return list; }
  return EXTS;
}

// 一个目录（含所有子目录）的视频体积，同时按「直接父目录」归集
// ok=false 表示有扩展名没查成功，体积偏小，不能拿来当准数
async function dirTotal(cid) {
  let total = 0, ok = true;
  const byParent = {};
  const exts = await activeExts();
  for (const ext of exts) {
    let rows = null;
    try { rows = await searchFiles(cid, ext); } catch (e) { ok = false; }
    if (!rows) { await N.sleep(400); continue; }
    rows.forEach((f) => {
      const s = Number(f.s) || 0;
      total += s;
      const p = String(f.cid || '');
      byParent[p] = (byParent[p] || 0) + s;
    });
    await N.sleep(250);
  }
  return { total, byParent, ok };
}

// 单个条目的体积（条目可能是多层目录，用定向搜索算）
async function itemSize(cid) {
  const { total } = await dirTotal(cid);
  return total;
}

// 父目录 cid -> 该目录下视频总体积（跨分类合并，给多层条目补算用）
let PARENT = {};

async function build(ph, force) {
  if (!force && S.items && Date.now() - S.at < 10 * 60 * 1000) return S;
  if (building) return building;

  building = (async () => {
    const items = [];
    let total = 0, unknown = 0, i = 0;
    const bad = [];
    const allDirs = Object.entries(ph.dirs);
    PARENT = {};
    for (const [dir, cid] of allDirs) {
      let rows = [];
      // 列表接口被限流时也要能把体积算出来（体积走 search 接口）
      try { rows = await N.listAll(cid, { retry: 1 }); } catch (e) { unknown += 1; bad.push(dir); }
      i++;
      prog = `统计中 ${i}/${allDirs.length}：${dir}（${rows.length} 项）`;
      let dt = { total: 0, byParent: {}, ok: false };
      try { dt = await dirTotal(cid); } catch (e) { unknown += 1; }
      if (!dt.ok) {
        unknown += 1;
        bad.push(dir);
        prog = `统计中 ${i}/${allDirs.length}：${dir}（接口被限，稍后自动重算）`;
        await N.sleep(2000);
      }
      total += dt.total;
      Object.entries(dt.byParent).forEach(([p, s]) => { PARENT[p] = (PARENT[p] || 0) + s; });
      rows.forEach((x) => {
        const id = String(x.fid || x.cid);
        let size = 0;
        if (x.fid) size = Number(x.s) || 0;
        else size = Number(dt.byParent[String(x.cid)] || 0);
        items.push({
          id,
          name: x.n,
          dir,
          isDir: !x.fid,
          cid: String(x.cid || ''),
          size,
          time: Number(x.te || x.t) || 0,
          unknown: !x.fid && !size,
        });
        if (!x.fid && !size) unknown++;
      });
      await N.sleep(400);
    }
    items.sort((a, b) => a.time - b.time);
    S = { items, total, count: items.length, at: Date.now(), unknown, bad };
    prog = '';
    return S;
  })();

  try { return await building; } finally { building = null; }
}

// 多层目录的条目：列一次它的子目录，再用 PARENT 表拼出体积（1 个请求）
async function fillSizes(list, limit) {
  let n = 0;
  for (const it of list) {
    if (n >= (limit || 8)) break;
    if (!it.isDir || it.size > 0 || !it.cid) continue;
    prog = '补算体积：' + String(it.name).slice(0, 20);
    let rows = [];
    try { rows = await N.listAll(it.cid, { retry: 1, gap: 200 }); } catch (e) { rows = []; }
    let s = 0;
    rows.forEach((x) => {
      if (x.fid) s += Number(x.s) || 0;
      else s += PARENT[String(x.cid)] || 0;
    });
    it.size = s;
    it.unknown = !s;
    n++;
    await N.sleep(300);
  }
  prog = '';
  return list;
}

module.exports = { build, snapshot, clear, fillSizes, itemSize, get data() { return S; } };
