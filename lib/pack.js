'use strict';
// 整包入库：把「一堆散落文件」识别成一个资源，收进独立文件夹并按集号规范命名
//
// 关键点：
//  1. 115 离线下载时，如果种子根目录下直接是 30 个文件（没有顶层文件夹），
//     文件会一个个散落在「云下载」里 —— 本模块负责把它们重新聚合。
//  2. 聚合优先用资源站给的 filelist（最准），拿不到就按「指纹」聚类。
//  3. 命名单一来源：资源站资料页的 pText（如「凡人修仙传 (2025)」）优先。

const C = require('./classify');

const VIDEO_EXT = /\.(mkv|mp4|avi|ts|m2ts|rmvb|mov|wmv|flv|webm|iso)$/i;
const SUB_EXT = /\.(srt|ass|ssa|vtt|sub|idx|sup)$/i;

const TECH = /\b(2160p|1080p|1080i|720p|576p|480p|4k|uhd|hdr10\+?|hdr|dovi|dolby|bluray|blu-ray|bdrip|brrip|web-?dl|webrip|hdtv|remux|repack|proper|imax|x264|x265|h264|h265|hevc|avc|aac|ac3|dts|dts-hd|truehd|atmos|ddp|10bit|8bit|60fps|30fps|50fps|flac)\b/gi;
const CN_LABEL = /(国语中字无水印|国语中字|国英双语|国粤双语|中英字幕|中文字幕|简繁字幕|国日双语|多音轨|多字幕|简繁英|简繁|国语|粤语|日语|英语|双语|中字|无水印|全集打包|完整版|未删减|加长版|导演剪辑版|高码版|高清|超清|蓝光|原盘|合集|全\d+集|更新至\d+|第[一二三四五六七八九十\d]{1,2}季|全\d+话)/g;

const isVideo = (n) => VIDEO_EXT.test(String(n || ''));
const isSub = (n) => SUB_EXT.test(String(n || ''));
const extOf = (n) => (String(n || '').match(/\.[a-z0-9]{2,5}$/i) || [''])[0];

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[\s\-_.\[\]【】()（）]+/g, '');
}

// ---------- 指纹：同一资源的多集文件应得到同一个指纹 ----------

function strictSig(name) {
  let s = String(name || '').replace(VIDEO_EXT, '').replace(SUB_EXT, '');
  s = s.replace(/[\[【（(][^\]】）)]{0,48}[\]】）)]/g, ' ');   // 去掉 [最新电影5266ys] 这类水印
  s = s.replace(/S\d{1,2}\s*E\d{1,3}/gi, ' ');
  s = s.replace(/\bEP?\d{1,4}\b/gi, ' ');
  s = s.replace(/第\s*\d{1,4}\s*[集话話]/g, ' ');
  s = s.replace(/^\s*\d{1,3}\s*[.、\-_ ]/, ' ');             // 前导集号 01.
  s = s.replace(TECH, ' ');
  s = s.replace(CN_LABEL, ' ');
  s = s.replace(/[^0-9a-zA-Z\u4e00-\u9fa5\u3040-\u30ff]+/g, '');
  return s.toLowerCase().slice(0, 60);
}

// 严格指纹被清空时（例如 01.1080p.国语中字.mp4 这种纯标签名），退回只剥集号
function looseSig(name) {
  let s = String(name || '').replace(VIDEO_EXT, '').replace(SUB_EXT, '');
  s = s.replace(/^\s*\d{1,3}\s*[.、\-_ ]/, ' ');
  s = s.replace(/S\d{1,2}\s*E\d{1,3}|第\s*\d{1,4}\s*[集话話]|\bEP?\d{1,4}\b/gi, ' ');
  s = s.replace(/[^0-9a-zA-Z\u4e00-\u9fa5\u3040-\u30ff]+/g, '');
  return s.toLowerCase().slice(0, 60);
}

function signature(name) {
  const s = strictSig(name);
  return s.length >= 4 ? s : looseSig(name);
}

// 最长公共子串长度（用于判断文件名与资源名是不是同一部片）
function lcsLen(a, b) {
  a = String(a); b = String(b);
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

// ---------- 集号 ----------

// 返回 { ep, season } 或 null
function episodeOf(name) {
  const s = String(name || '').replace(VIDEO_EXT, '').replace(SUB_EXT, '');

  // 纯数字文件名：01 / 12 / 176（动漫压制组很常见）
  let m = s.match(/^\s*(\d{1,4})\s*$/);
  if (m) {
    const n = Number(m[1]);
    if (n > 0 && n < 1000) return { season: null, ep: n };
  }

  m = s.match(/S(\d{1,2})\s*E(\d{1,3})/i);
  if (m) return { season: Number(m[1]), ep: Number(m[2]) };

  m = s.match(/第\s*(\d{1,4})\s*[集话話]/);
  if (m) return { season: null, ep: Number(m[1]) };

  m = s.match(/\bEP?\s*(\d{1,3})\b/i);
  if (m) return { season: null, ep: Number(m[1]) };

  // 前导集号：01.xxx / 01 xxx / [01]xxx / 第01 xxx
  m = s.match(/^\s*[\[【（(]?\s*(\d{1,3})\s*[\]】）)]?\s*[.、\-_ ]\s*/);
  if (m) {
    const n = Number(m[1]);
    if (n > 0 && n < 1000) return { season: null, ep: n };
  }
  // 纯数字开头 01.1080p 这种没有分隔符的
  m = s.match(/^\s*(\d{2,3})(?=[.\-_ ]|\D{2})/);
  if (m) {
    const n = Number(m[1]);
    if (n > 0 && n < 1000) return { season: null, ep: n };
  }

  // 尾部集号：xxx.01 / xxx_01 / xxx 第01
  m = s.match(/[\s._\-](?:EP)?(\d{1,3})\s*$/i);
  if (m) {
    const n = Number(m[1]);
    if (n > 0 && n < 1000) return { season: null, ep: n };
  }
  return null;
}

// ---------- 元信息 ----------

// "凡人修仙传 (2025)" -> { title:'凡人修仙传', year:2025 }
function parsePText(s) {
  const t = String(s || '').trim();
  const m = t.match(/^(.*?)\s*[\(（]\s*((?:19|20)\d{2})\s*[\)）]\s*$/);
  if (m && m[1].trim()) return { title: m[1].trim(), year: Number(m[2]) };
  return { title: t, year: null };
}

// 已知是整包（多集）时，修正分类字段
function asPack(meta) {
  const m = { ...meta };
  if (!m.isSeries) m.isSeries = true;
  if (!m.season) m.season = 1;
  return m;
}

// 文件夹名：沿用库内既有规范「片名 (年份) S01 1080P」
function folderName(meta) {
  const n = C.buildName(meta);
  return n.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

// 单集文件名：片名 (年份) S01E01.mkv
function episodeName(meta, ep, season, ext) {
  const title = String(meta.title || '').replace(/[\\/:*?"<>|]/g, ' ').trim();
  const y = meta.year ? ` (${meta.year})` : '';
  const s = String(season || meta.season || 1).padStart(2, '0');
  const e = String(ep).padStart(2, '0');
  return `${title}${y} S${s}E${e}${ext}`;
}

const isSample = (n) => /sample|trailer|预告|花絮|特典|映像|making|behind|menu|sample\./i.test(String(n || ''));

// ---------- 聚合：从云下载列表里挑出「这一个任务」的落点 ----------

function clusterFiles(files) {
  const map = new Map();
  files.forEach((f) => {
    const g = signature(f.n);
    if (!g) return;
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(f);
  });
  return [...map.values()];
}

/**
 * 目录名与资源名的相似度打分（0 = 不像）
 * 115 建的文件夹名常常是种子名截断，甚至带尾随空格，所以用最长公共子串 + 覆盖率判断
 */
function dirScore(dirName, rec) {
  const dn = norm(dirName);
  if (!dn) return 0;
  const cands = [rec.title, rec.pText, rec.offlineName, C.parse(rec.title || '').title].filter(Boolean);
  let best = 0;
  cands.forEach((t) => {
    const tn = norm(t);
    if (!tn) return;
    const l = Math.max(lcsLen(dn, tn), lcsLen(signature(dirName), signature(t)));
    const base = Math.min(dn.length, tn.length);
    const ratio = base ? l / base : 0;
    let s = 0;
    if (dn.length <= 3) s = ratio >= 0.99 ? 40 : 0;        // 沙丘 / 繁花 这种两字名：整名命中才算
    else if (l >= 6) s = Math.round(l * (0.6 + ratio));
    else if (l >= 4 && ratio >= 0.8) s = Math.round(l * (0.4 + ratio));
    if (s > best) best = s;
  });
  // 广告名兜底：文件夹名和片名主干（去掉站点广告后）一致/互为前缀，也算命中
  const dc = norm(C.cleanTitle(dirName));
  if (dc) {
    for (const t of cands) {
      const tc = norm(C.cleanTitle(t));
      if (!tc) continue;
      if (dc === tc) best = Math.max(best, 100);
      else if (dc.startsWith(tc) || tc.startsWith(dc)) best = Math.max(best, 70);
    }
  }
  return best;
}

/**
 * rec: { title, pText, files:[{name,size}], hash }
 * rows: 云下载目录列表（115 /files 返回，!fid = 目录，fid = 文件）
 * 返回 { mode:'dir'|'loose'|'file'|'wait'|'none', items:[row], note }
 */
function pickPack(rec, rows) {
  const all = Array.isArray(rows) ? rows : [];
  const dirs = all.filter((x) => !x.fid);
  const files = all.filter((x) => x.fid);
  // offlineName 是 115 里落地文件的真实名字（资源站常塞广告词），匹配时一并参考
  const title = [rec.pText, rec.title, rec.offlineName].filter(Boolean).join(' ');
  const tSig = signature(rec.title || '');
  // 片名主干：剥掉站点广告后再比，解决「罗斯.6v电影 地址发布页…收藏不迷路」这类对不上的情况
  const coreOf = (s) => norm(C.cleanTitle(s));
  const cores = [...new Set([rec.offlineName, rec.pText, rec.title].filter(Boolean).map(coreOf).filter((x) => x.length >= 2))];
  const coreHit = (n) => {
    const c = coreOf(n);
    if (!c) return 0;
    let s = 0;
    for (const t of cores) {
      if (c === t) s = Math.max(s, 100);
      else if (c.startsWith(t) || t.startsWith(c)) s = Math.max(s, 70 + Math.min(c.length, t.length));
      else s = Math.max(s, lcsLen(c, t));
    }
    return s;
  };

  const bestDir = () => dirs
    .map((x) => ({ x, s: dirScore(x.n, rec) }))
    .sort((a, b) => b.s - a.s)[0];

  // 1) 资源站给了文件清单 —— 按名字精确圈定
  const want = (rec.files || []).map((f) => (typeof f === 'string' ? f : f && f.name)).filter(Boolean);
  if (want.length) {
    const wantSet = new Set(want.map(norm));
    const hit = files.filter((x) => wantSet.has(norm(x.n)));
    // 115 还在落地时会挂 .td 临时后缀，这时先别动手，等下一轮
    const pending = all.filter((x) => /\.td$/i.test(x.n || ''));
    if (hit.length < want.length && pending.length) {
      return { mode: 'wait', items: hit, note: `还有 ${want.length - hit.length} 个文件在落地` };
    }
    if (hit.length) {
      if (hit.length === 1 && want.length === 1) return { mode: 'file', items: hit, note: '清单命中（单文件）' };
      // 115 有时会改写长文件名，用指纹把漏网的兄弟文件补回来
      const sigs = new Set(hit.map((x) => signature(x.n)).filter(Boolean));
      const extra = files.filter((x) => {
        if (wantSet.has(norm(x.n))) return false;
        const s = signature(x.n);
        return s && sigs.has(s);
      });
      const items = hit.concat(extra);
      return { mode: 'loose', items, note: `清单命中 ${hit.length}/${want.length} 个文件` + (extra.length ? `（补 ${extra.length}）` : ''), byList: true };
    }
    // 115 有时会自行加顶层文件夹，名字接近任务名
    const d1 = bestDir();
    if (d1 && d1.s > 0) return { mode: 'dir', items: [d1.x], note: '清单命中（顶层文件夹）' };
  }

  // 2) 顶层文件夹落点
  if (dirs.length) {
    const d = bestDir();
    if (d && d.s > 0) return { mode: 'dir', items: [d.x], note: '文件夹落点' };
  }

  // 3) 松散文件聚类
  const groups = clusterFiles(files).filter((g) => g.length >= 2);
  if (groups.length) {
    const scored = groups
      .map((g) => {
        const s1 = Math.max(lcsLen(norm(g[0].n), norm(title)), coreHit(g[0].n));
        const s2 = lcsLen(signature(g[0].n), tSig);
        return { g, s: g.length * 3 + Math.max(s1, s2) };
      })
      .sort((a, b) => b.s - a.s);
    const best = scored[0];
    const common = Math.max(lcsLen(norm(best.g[0].n), norm(title)), coreHit(best.g[0].n), lcsLen(signature(best.g[0].n), tSig));
    if (groups.length === 1 || common >= 5) {
      return { mode: 'loose', items: best.g, note: `聚类命中 ${best.g.length} 个文件` };
    }
  }

  // 4) 单个文件
  if (files.length === 1) return { mode: 'file', items: files, note: '仅一个文件' };

  // 5) 兜底：按名字找最像的一个
  const cand = files
    .map((x) => ({ x, s: Math.max(lcsLen(norm(x.n), norm(title)), coreHit(x.n)) }))
    .sort((a, b) => b.s - a.s)[0];
  if (cand && cand.s >= 5) return { mode: 'file', items: [cand.x], note: '按名字匹配' };

  return { mode: 'none', items: [], note: '没有找到对应条目' };
}

/**
 * 为一个包生成 rename 计划
 * meta 需含 title / year / season / resolution
 * 返回 [{ fid, from, to, kind }]
 */
function namePlan(meta, items) {
  const out = [];
  // 整个包里只有一个视频 → 当单片处理，不硬套集号（避免「2.0.2018」被当成第 2 集）
  const onlyVids = items.filter((x) => isVideo(x.n) && !isSample(x.n) && !isSub(x.n));
  if (onlyVids.length === 1) {
    const base = folderName(meta);
    out.push({ fid: it2fid(onlyVids[0]), from: onlyVids[0].n, to: base + extOf(onlyVids[0].n), kind: 'video' });
    items.filter((x) => isSub(x.n)).forEach((s) => {
      out.push({ fid: it2fid(s), from: s.n, to: base + extOf(s.n), kind: 'sub' });
    });
    return out;
  }

  const seen = new Map();      // 防止集号重复
  const eps = [];
  const rest = [];
  items.forEach((it) => {
    const n = it.n || '';
    if (isSample(n)) { rest.push(it); return; }
    if (isVideo(n) || isSub(n)) {
      const ep = episodeOf(n);
      if (ep) eps.push({ it, ep });
      else rest.push(it);
    } else rest.push(it);
  });

  // 先给视频定集号，字幕跟随
  const epByKey = new Map();
  eps.filter((x) => isVideo(x.it.n)).forEach((x) => {
    const k = String(x.ep.ep);
    const dup = (seen.get(k) || 0) + 1;
    seen.set(k, dup);
    const name = episodeName(meta, x.ep.ep, x.ep.season, extOf(x.it.n));
    const final = dup === 1 ? name : name.replace(/(\.[a-z0-9]{2,5})$/i, `-${dup}$1`);
    epByKey.set(k, final);
    out.push({ fid: it2fid(x.it), from: x.it.n, to: final, kind: 'video', ep: x.ep.ep });
  });
  eps.filter((x) => isSub(x.it.n)).forEach((x) => {
    const k = String(x.ep.ep);
    const base = epByKey.get(k);
    const name = base ? base.replace(/\.[a-z0-9]{2,5}$/i, extOf(x.it.n)) : episodeName(meta, x.ep.ep, x.ep.season, extOf(x.it.n));
    out.push({ fid: it2fid(x.it), from: x.it.n, to: name, kind: 'sub', ep: x.ep.ep });
  });

  const videos = rest.filter((x) => isVideo(x.n));
  const others = rest.filter((x) => !isVideo(x.n));
  // 整包只有一个视频（典型：电影 mkv + nfo + 海报）→ 用文件夹同名，去掉压制组长串
  if (videos.length === 1 && out.length === 0) {
    const v = videos[0];
    out.push({ fid: it2fid(v), from: v.n, to: folderName(meta) + extOf(v.n), kind: 'video' });
  } else {
    videos.forEach((x) => {
      if (isSample(x.n)) return;              // 样片原样留在文件夹里
      out.push({ fid: it2fid(x), from: x.n, to: x.n, kind: 'other' });
    });
  }
  others.forEach((x) => {
    if (!isSub(x.n)) return;                  // nfo/png/txt 不动
    out.push({ fid: it2fid(x), from: x.n, to: x.n, kind: 'other' });
  });
  return out;
}

function it2fid(x) { return String(x.fid || x.file_id || x.cid || ''); }

module.exports = {
  isVideo, isSub, extOf, norm, signature, episodeOf, parsePText, asPack,
  folderName, episodeName, pickPack, namePlan, clusterFiles, lcsLen, isSample,
};
