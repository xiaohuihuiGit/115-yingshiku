'use strict';
/*
 * 原片硬字幕（烧录进画面的字幕）识别
 *
 * 背景：115 的在线转码流（HLS）不会把 MKV 内封文字轨渲染出来；原片画面里已经烧录的硬字幕
 * 是唯一会直接显示在网页播放器里的“原片字幕”。如果这时再自动挂一份外挂字幕，就会出现
 * 两组字幕叠在一起。这个模块负责判断“画面底部是不是已经有字幕”，结果按 pc 缓存在
 * data/cache/hardsub.json，前端据此跳过默认自动挂外挂字幕（用户仍可在字幕菜单里手动打开）。
 *
 * 判定方法（纯本地像素分析，不依赖 OCR / 联网）：
 *  - 有外挂字幕正文时，按字幕 cue 的时间中点抽 4 帧（对白在屏幕上的时刻最容易看到硬字幕）；
 *  - 没有外挂字幕正文时，按片长均匀抽 8 帧（每 1/9 处一帧）；
 *  - 只检查画面底部 22% 区域，找“亮色（白/黄）且带深色描边、居中、宽度像一行字”的连续字块带；
 *  - 4 帧里 ≥2 帧命中 → 有硬字幕；8 帧里 ≥2 帧命中 → 有硬字幕；否则无硬字幕；
 *  - 有效帧不足 2 帧（网络失败/超时）→ 不缓存、返回未知，前端按原逻辑正常挂外挂字幕，避免误关。
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const N115 = require('./n115');

const FF = process.env.FFMPEG_PATH || path.join(PATHS.ROOT, 'tools', 'ffmpeg.exe');
const CACHE_FILE = PATHS.p('cache', 'hardsub.json');
const CACHE_VERSION = 1;
const MAX_FRAMES = 8;
const FRAME_CONC = 3;
const CHECK_DEADLINE_MS = Number(process.env.HARDSUB_DEADLINE_MS || 12000);

let cache = null;
const inflight = new Map();

function loadCache() {
  if (cache) return cache;
  cache = { v: CACHE_VERSION, items: {} };
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const j = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (j && j.v === CACHE_VERSION && j.items && typeof j.items === 'object') cache = j;
    }
  } catch (e) { /* 缓存坏了就重建 */ }
  return cache;
}
function saveCache() {
  try {
    const c = loadCache();
    const keys = Object.keys(c.items);
    if (keys.length > 3000) {
      keys.sort((a, b) => Number(c.items[a].at || 0) - Number(c.items[b].at || 0));
      for (const k of keys.slice(0, keys.length - 2500)) delete c.items[k];
    }
    const tmp = CACHE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, CACHE_FILE);
  } catch (e) { /* 写缓存失败不影响本次判定 */ }
}

// 已缓存结果：true=有硬字幕 / false=没有硬字幕 / null=还没测过
function peek(pc) {
  const k = String(pc || '');
  if (!k) return null;
  const it = loadCache().items[k];
  if (!it || typeof it.hardsub !== 'boolean') return null;
  return it.hardsub;
}
function metaOf(pc) {
  return loadCache().items[String(pc || '')] || null;
}
function remember(pc, rec) {
  const c = loadCache();
  c.items[String(pc)] = { ...rec, at: Date.now() };
  saveCache();
}

/* ---------------- 字幕 cue 解析（SRT/VTT 转出来的 VTT 文本） ---------------- */
function parseTime(s) {
  const m = String(s || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return null;
  return (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + (+String(m[4]).padEnd(3, '0') / 1000);
}
function parseVttCues(text) {
  const out = [];
  const blocks = String(text || '').split(/\r?\n\r?\n+/);
  for (const blk of blocks) {
    const lines = blk.split(/\r?\n/).map((x) => x.trim());
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, b] = lines[ti].split('-->');
    const st = parseTime(a);
    const en = parseTime(String(b || '').trim().split(/\s+/)[0]);
    if (st == null || en == null || en <= st) continue;
    const body = lines.slice(ti + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\{[^}]+\}/g, '').trim();
    const plain = body.replace(/\s+/g, '');
    if (plain.length < 2) continue;
    if (/(字幕|翻译|校对|时间轴|压制|后期|合成|出品|监制|导演|主演|片名)/.test(plain)) continue;
    out.push({ st, en, mid: (st + en) / 2, dur: en - st });
  }
  return out;
}

/* ---------------- 画面检测：底部亮色描边字块 ---------------- */
function analyzeFrame({ buf, W, H }) {
  const y0 = Math.floor(H * 0.78);
  const x0 = Math.floor(W * 0.03), x1 = Math.ceil(W * 0.97);
  const lum = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < W * H; i += 1, p += 3) {
    lum[i] = (buf[p] * 77 + buf[p + 1] * 150 + buf[p + 2] * 29) >> 8;
  }
  const ink = new Uint8Array(W * H);
  for (let y = y0; y < H; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const p = (y * W + x) * 3;
      const r = buf[p], g = buf[p + 1], b = buf[p + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const white = mn >= 165 && (mx - mn) <= 70 && mx >= 190;
      const yellow = r >= 200 && g >= 185 && b <= 110 && (r - g) <= 50 && (g - b) >= 80;
      if (!white && !yellow) continue;
      let dark = false;
      for (let dy = -3; dy <= 3 && !dark; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -3; dx <= 3; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          if (lum[yy * W + xx] <= 75) { dark = true; break; }
        }
      }
      if (dark) ink[y * W + x] = 1;
    }
  }
  const bh = H - y0;
  const rowCnt = new Int32Array(bh);
  for (let y = y0; y < H; y += 1) {
    let c = 0;
    for (let x = x0; x < x1; x += 1) c += ink[y * W + x];
    rowCnt[y - y0] = c;
  }
  const bands = [];
  let st = -1, gap = 0;
  for (let i = 0; i <= bh; i += 1) {
    const on = i < bh && rowCnt[i] >= 3;
    if (on) {
      if (st < 0) st = i;
      gap = 0;
    } else if (st >= 0) {
      gap += 1;
      if (gap > 5 || i === bh) {
        const a = st, b = i - gap;
        if (b > a) bands.push([a, b]);
        st = -1; gap = 0;
      }
    }
  }
  const maxH = Math.max(46, Math.round(H * 0.12));
  const minH = 12;
  const cands = [];
  for (const [a, b] of bands) {
    const h = b - a + 1;
    if (h < minH || h > maxH) continue;
    let inkN = 0, minX = W, maxX = -1, runs = 0, longPix = 0, cols = 0;
    const colHit = new Uint8Array(W);
    for (let yy = a; yy <= b; yy += 1) {
      const y = y0 + yy;
      let run = 0;
      for (let x = x0; x < x1; x += 1) {
        if (ink[y * W + x]) {
          inkN += 1; colHit[x] = 1;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          run += 1;
        } else if (run) {
          runs += 1;
          if (run > Math.round(W * 0.055)) longPix += run;
          run = 0;
        }
      }
      if (run) {
        runs += 1;
        if (run > Math.round(W * 0.055)) longPix += run;
      }
    }
    if (maxX < minX) continue;
    for (let x = x0; x < x1; x += 1) cols += colHit[x];
    const w = maxX - minX + 1;
    const density = inkN / (w * h);
    const cx = (minX + maxX) / 2 / W;
    const colCov = cols / w;
    const longFrac = longPix / Math.max(1, inkN);
    const ok = inkN >= 25 && w >= W * 0.025 && w <= W * 0.92 && w >= h * 0.85 && colCov >= 0.45
      && cx >= 0.25 && cx <= 0.75 && runs >= 10 && longFrac <= 0.35
      && density >= 0.07 && density <= 0.65 && !(density < 0.11 && (runs < 40 || colCov < 0.65));
    if (ok) {
      cands.push({
        yStart: y0 + a, yEnd: y0 + b, h, w, wh: +(w / W).toFixed(3),
        colCov: +colCov.toFixed(2), density: +density.toFixed(2), cx: +cx.toFixed(2),
      });
    }
  }
  return { hit: cands.length > 0, cands, y0, W, H };
}

/* ---------------- 抽帧 ---------------- */
function grabFrame(pc, t, base, headers, deadline) {
  return new Promise((resolve) => {
    const left = deadline - Date.now();
    if (left < 500) return resolve({ ok: false, err: 'deadline' });
    const args = ['-v', 'error', '-nostdin'];
    if (headers) args.push('-headers', headers);
    args.push('-ss', String(Number(t).toFixed(2)), '-i', `${base}/api/play/m3u8?pc=${encodeURIComponent(pc)}`,
      '-frames:v', '1', '-vf', 'scale=960:-2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
    const timeout = Math.max(1500, Math.min(left, 12000));
    execFile(FF, args, { encoding: 'buffer', maxBuffer: 80 * 1024 * 1024, timeout, windowsHide: true }, (e, so, se) => {
      if (e || !so || so.length < 1000) {
        return resolve({ ok: false, err: e ? String(se || e.message).slice(-140) : 'empty frame' });
      }
      const W = 960;
      const H = Math.round(so.length / (W * 3));
      if (H < 50 || Math.abs(so.length - W * H * 3) > W * 3) return resolve({ ok: false, err: 'bad frame size' });
      const a = analyzeFrame({ buf: so, W, H });
      resolve({ ok: true, hit: a.hit, cands: a.cands, H });
    });
  });
}

async function localJson(base, headers, pathname, timeoutMs = 8000) {
  const r = await fetch(base + pathname, {
    headers: headers ? { Cookie: headers.cookie } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  return r.json();
}

function planTimes(dur, cues) {
  if (cues.length >= 8) {
    const primary = [];
    for (const target of [0.12, 0.35, 0.58, 0.74].map((f) => dur * f)) {
      let best = null;
      for (const c of cues) {
        if (primary.some((t) => Math.abs(t - c.mid) < 12)) continue;
        if (!best || Math.abs(c.mid - target) < Math.abs(best.mid - target)) best = c;
      }
      primary.push(best && Math.abs(best.mid - target) < dur * 0.14 ? Math.round(best.mid) : Math.round(target));
    }
    // 首轮只命中 1 帧时追加的 4 个 cue（避开已用时刻，只挑真实存在的 cue 中点）
    const extra = [];
    for (const target of [0.22, 0.42, 0.62, 0.70].map((f) => dur * f)) {
      const used = primary.concat(extra);
      let best = null;
      for (const c of cues) {
        if (used.some((t) => Math.abs(t - c.mid) < 12)) continue;
        if (!best || Math.abs(c.mid - target) < Math.abs(best.mid - target)) best = c;
      }
      if (best) { const t = Math.round(best.mid); if (!extra.includes(t) && !primary.includes(t)) extra.push(t); }
    }
    return { mode: 'cue', times: primary, extra };
  }
  // 避开片头片尾演职员表：主抽样落在片长 12%～74% 区间
  const fracs = [0.12, 0.2086, 0.2971, 0.3857, 0.4743, 0.5629, 0.6514, 0.74];
  const primary = [];
  for (const f of fracs) primary.push(Math.round(dur * f));
  // 1 帧命中后追加的相邻中点（用于极端情况下的复核）
  const extra = [];
  for (let i = 0; i < fracs.length - 1; i += 1) extra.push(Math.round(dur * ((fracs[i] + fracs[i + 1]) / 2)));
  return { mode: 'uniform', times: primary, extra };
}

async function doCheck(pc, req) {
  const base = `http://127.0.0.1:${Number(process.env.PORT) || 7788}`;
  const cookie = req && req.headers && req.headers.cookie ? String(req.headers.cookie).replace(/[\r\n]/g, '') : '';
  const ffHeaders = cookie ? `Cookie: ${cookie}\r\n` : '';
  const headers = cookie ? { cookie } : null;

  let v = null;
  try { v = await N115.videoInfo(pc); } catch (e) { v = null; }
  if (!v || !v.video_url) return { ok: false, hardsub: null, msg: '暂时拿不到可在线播放的流，无法确认原片是否自带字幕' };
  const dur = Number(v.play_long) || 0;
  if (!(dur > 60)) return { ok: false, hardsub: null, msg: '时长太短，无法抽帧确认' };

  let sub = null;
  try { sub = await localJson(base, headers, '/api/subtitle/list?pc=' + encodeURIComponent(pc), 8000); } catch (e) { sub = null; }
  const entries = (sub && sub.ok && Array.isArray(sub.list)) ? sub.list : [];
  const withVtt = entries.find((e) => e && typeof e.text === 'string' && e.text.includes('-->'));
  const cues = withVtt
    ? parseVttCues(withVtt.text).filter((c) => c.mid > Math.min(45, dur * 0.05) && c.mid < dur - 20)
    : [];
  const { mode, times } = planTimes(dur, cues);
  const deadline = Date.now() + CHECK_DEADLINE_MS;
  let hitN = 0, okN = 0, done = 0;
  let decided = null;
  while (done < times.length) {
    if (Date.now() > deadline) break;
    const batch = times.slice(done, done + FRAME_CONC);
    const res = await Promise.all(batch.map((t) => grabFrame(pc, t, base, ffHeaders, deadline)));
    for (const r of res) {
      if (r.ok) {
        okN += 1;
        if (r.hit) hitN += 1;
      }
    }
    done += batch.length;
    if (hitN >= 1) { decided = true; break; } // 命中一帧即确认有硬字幕，不用再抽
    if (done === times.length && okN >= 2 && hitN === 0) { decided = false; break; }
  }
  const planned = times.length;
  if (decided === null && done >= planned && okN >= 2) decided = hitN >= 1;
  if (decided === true) {
    const rec = { hardsub: true, hitN, okN, mode, planned };
    remember(pc, rec);
    return { ok: true, hardsub: true, ...rec, cached: false };
  }
  if (decided === false) {
    const rec = { hardsub: false, hitN, okN, mode, planned };
    remember(pc, rec);
    return { ok: true, hardsub: false, ...rec, cached: false };
  }
  return { ok: false, hardsub: null, hitN, okN, mode, planned, msg: '抽帧不够（可能网络慢），暂时无法确认' };
}

// 对外：查缓存，没有就跑一次（同一 pc 并发请求共用一次检测）
function check(pc, req) {
  const k = String(pc || '');
  if (!/^[a-z0-9]+$/i.test(k)) return Promise.resolve({ ok: false, hardsub: null, msg: '缺少或错误的 pc' });
  const hit = peek(k);
  if (hit !== null) return Promise.resolve({ ok: true, hardsub: hit, ...(metaOf(k) || {}), cached: true });
  if (inflight.has(k)) return inflight.get(k);
  const p = doCheck(k, req).catch((e) => ({ ok: false, hardsub: null, msg: String((e && e.message) || e).slice(0, 120) }))
    .finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

module.exports = {
  peek, metaOf, check, analyzeFrame, parseVttCues, planTimes,
  _cacheFile: CACHE_FILE,
  // 供批测/迁移脚本写入已知结果
  seed(records) {
    const c = loadCache();
    for (const r of records) {
      if (!r || !r.pc || typeof r.hardsub !== 'boolean') continue;
      c.items[String(r.pc)] = {
        hardsub: r.hardsub, hitN: Number(r.hitN) || 0, okN: Number(r.okN) || 0,
        mode: r.mode || '', planned: Number(r.planned) || 0, at: Number(r.at) || Date.now(), source: r.source || 'seed',
      };
    }
    saveCache();
  },
};