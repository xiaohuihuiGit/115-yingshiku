// 自动片头 / 片尾识别
// 思路：抽同一部剧若集的开头 / 结尾音频，比较「频谱随时间变化的曲线」。
// 同一段片头歌在每一集重复出现，曲线会高度重合；正片内容各不相同，重合度会掉下来。
// 找到重合区间 = 片头区间 / 片尾区间。不需要用户手动标记，也不靠固定 90 秒。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const FS = 8000;
const FRAME = 2000;          // 0.25s 一帧
const FREQS = [100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 3500, 3800];
const HEAD_SEC = 150;
const TAIL_SEC = 150;
const FF_CANDIDATES = [
  process.env.WB_FFMPEG,
  path.join(__dirname, '..', 'tools', 'pyenv', 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v9.0.2.exe'),
  path.join(__dirname, '..', 'tools', 'ffmpeg.exe'),
  'ffmpeg',
].filter(Boolean);

function ffmpegPath() {
  for (const p of FF_CANDIDATES) {
    try { if (p === 'ffmpeg' || fs.existsSync(p)) return p; } catch (e) { /* 忽略 */ }
  }
  return 'ffmpeg';
}

function fetchText(url, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    fetch(url, { signal: ctrl.signal })
      .then((r) => r.text())
      .then((s) => { clearTimeout(t); resolve(s); })
      .catch((e) => { clearTimeout(t); reject(e); });
  });
}

// 从多码率列表里挑最低的一路：分析音频不需要 4K，省流量也更快
async function lowestVariant(base, pc) {
  const master = await fetchText(base + '/api/play/m3u8?pc=' + encodeURIComponent(pc));
  const lines = master.split('\n');
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l.startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = Number((l.match(/BANDWIDTH=(\d+)/) || [])[1] || 9e9);
    const next = (lines[i + 1] || '').trim();
    if (!next || next.startsWith('#')) continue;
    if (!best || bw < best.bw) best = { bw, url: next.startsWith('http') ? next : base + next };
  }
  const url = best ? best.url : base + '/api/play/m3u8?pc=' + encodeURIComponent(pc);
  // 用分片表累加出时长（45 分钟这种，比 ffmpeg 读整段头快得多）
  let duration = 0;
  try {
    const media = await fetchText(url);
    for (const m of media.matchAll(/#EXTINF:([0-9.]+)/g)) duration += Number(m[1]);
  } catch (e) { /* 忽略 */ }
  return { url, duration };
}

function readPcm(url, opts) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (opts.tail) args.push('-sseof', '-' + opts.sec);
    else args.push('-ss', String(opts.start || 0), '-t', String(opts.sec));
    args.push('-i', url, '-vn', '-ac', '1', '-ar', String(FS), '-f', 's16le', 'pipe:1');
    const ps = spawn(ffmpegPath(), args, { windowsHide: true });
    const chunks = [];
    let done = false;
    const finish = (code) => {
      if (done) return; done = true;
      const buf = Buffer.concat(chunks);
      // -sseof 会落到前面最近的关键帧，多出来的几秒在开头；
      // 片尾必须保留「真正的结尾」，所以从尾部裁，不能从头部裁。
      const want = opts.sec * FS * 2;
      let pcm = buf;
      if (buf.length > want) pcm = opts.tail ? buf.subarray(buf.length - want) : buf.subarray(0, want);
      resolve({ ok: buf.length >= want * 0.7, pcm, code });
    };
    ps.stdout.on('data', (d) => chunks.push(d));
    ps.on('error', () => finish(-1));
    ps.on('close', (code) => finish(code));
    setTimeout(() => { try { ps.kill(); } catch (e) { /* 忽略 */ } finish(-2); }, 90000);
  });
}

function goertzel(buf, off, len, freq) {
  const coeff = 2 * Math.cos(2 * Math.PI * freq / FS);
  let s0 = 0, s1 = 0, s2 = 0;
  for (let i = 0; i < len; i++) {
    const idx = off + i * 2;
    if (idx + 1 >= buf.length) break;
    const x = buf.readInt16LE(idx);
    s0 = x + coeff * s1 - s2;
    s2 = s1; s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return power > 0 ? power : 0;
}

// 每 0.25 秒算一组频带能量；整体响度归一化，避免音量/码率不同影响判断
function features(pcm) {
  const n = Math.floor(pcm.length / (FRAME * 2));
  const out = [];
  for (let f = 0; f < n; f++) {
    const off = f * FRAME * 2;
    let rms = 0;
    for (let i = 0; i < FRAME; i++) {
      const idx = off + i * 2;
      if (idx + 1 >= pcm.length) break;
      const x = pcm.readInt16LE(idx);
      rms += x * x;
    }
    rms = Math.sqrt(rms / FRAME);
    if (rms < 260) { out.push(null); continue; }
    const v = [];
    for (const q of FREQS) v.push(Math.log1p(goertzel(pcm, off, FRAME, q)));
    let mean = 0; for (const x of v) mean += x;
    mean /= v.length;
    let norm = 0; for (const x of v) norm += (x - mean) * (x - mean);
    norm = Math.sqrt(norm) || 1;
    const fv = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) fv[i] = (v[i] - mean) / norm;
    out.push(fv);
  }
  // 再加一阶差分（声音随时间的变化），单看频谱形状区分度不够，
  // 尤其片尾曲和正片配乐容易撞脸；加上节奏变化后，同一段片头/片尾才真正对得上。
  for (let i = 1; i < out.length; i++) {
    const a = out[i], b = out[i - 1];
    if (!a || !b) continue;
    const d = new Float32Array(a.length);
    for (let k = 0; k < a.length; k++) d[k] = a[k] - b[k];
    let norm = 0; for (const x of d) norm += x * x;
    norm = Math.sqrt(norm) || 1;
    for (let k = 0; k < d.length; k++) d[k] /= norm;
    out[i] = Float32Array.from([...a, ...d]);
  }
  if (out[0]) out[0] = Float32Array.from([...out[0], ...new Float32Array(out[0].length)]);
  return out;
}

function cos(a, b) {
  if (!a || !b) return 0;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (!na || !nb) return 0;
  return d / Math.sqrt(na * nb);
}

function align(A, B, maxShift = 80, limit = 240) {
  let best = { s: 0, score: -1 };
  for (let s = -20; s <= maxShift; s++) {
    let sum = 0, n = 0;
    for (let i = 0; i < limit && i < A.length; i++) {
      const j = i + s;
      if (j < 0 || j >= B.length) continue;
      const c = cos(A[i], B[j]);
      sum += c; n++;
    }
    if (!n) continue;
    const score = sum / n;
    if (score > best.score) best = { s, score };
  }
  return best;
}

function curve(A, B, s, len) {
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const j = i + s;
    out[i] = (j >= 0 && j < B.length) ? cos(A[i], B[j]) : 0;
  }
  // 平滑 1 秒，去掉单帧抖动
  const sm = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    let sum = 0, n = 0;
    for (let k = -4; k <= 4; k++) {
      const q = i + k;
      if (q >= 0 && q < len) { sum += out[q]; n++; }
    }
    sm[i] = sum / n;
  }
  return sm;
}

function runs(sm, thr, minLen) {
  const found = [];
  let start = -1, gap = 0;
  for (let i = 0; i < sm.length; i++) {
    if (sm[i] >= thr) {
      if (start < 0) start = i;
      gap = 0;
    } else if (start >= 0) {
      gap++;
      if (gap > 12) {
        if (i - gap - start + 1 >= minLen) found.push([start, i - gap]);
        start = -1; gap = 0;
      }
    }
  }
  if (start >= 0 && sm.length - start >= minLen) found.push([start, sm.length - 1]);
  return found;
}

function pickRun(sm, opts) {
  const minLen = opts.minLen;
  const list = runs(sm, opts.thr, minLen);
  let best = null;
  for (const [a, b] of list) {
    let sum = 0; for (let i = a; i <= b; i++) sum += sm[i];
    const avg = sum / (b - a + 1);
    if (!best || avg > best.avg) best = { a, b, avg };
  }
  return best;
}

// 两集开头对比 → 返回第一集的片头区间（秒）
function headOf(A, B) {
  const al = align(A, B, 80, 240);
  if (al.score < 0.35) return null;
  const sm = curve(A, B, al.s, Math.min(A.length, B.length + Math.abs(al.s)));
  const run = pickRun(sm, { thr: 0.45, minLen: 80 });   // 至少 20 秒
  if (!run || run.avg < 0.45) return null;
  if (run.a > 60) return null;                          // 片头不在开头就别乱跳
  return {
    from: Math.round((run.a * 0.25) * 2) / 2,
    to: Math.round((run.b * 0.25) * 2) / 2,
    conf: Math.min(1, Math.round(run.avg * 100) / 100),
  };
}

// 两集结尾对比 → 返回片尾长度（秒，从文件末尾往前算）
function tailOf(A, B) {
  const len = Math.min(A.length, B.length);
  let best = { s: 0, score: -1 };
  for (let s = -40; s <= 40; s++) {
    let sum = 0, n = 0;
    for (let i = Math.max(0, len - 480); i < len; i++) {
      const j = i + s;
      if (j < 0 || j >= B.length) continue;
      sum += cos(A[i], B[j]); n++;
    }
    if (!n) continue;
    const score = sum / n;
    if (score > best.score) best = { s, score };
  }
  if (best.score < 0.35) return null;
  const sm = curve(A, B, best.s, Math.min(A.length, B.length + Math.abs(best.s)));
  const run = pickRun(sm, { thr: 0.45, minLen: 60 });   // 至少 15 秒
  if (!run || run.avg < 0.45) return null;
  // 片尾一般贴到文件结尾；如果重合段结束得早很多，说明可能不是片尾
  const endGap = sm.length - 1 - run.b;
  if (endGap > 80) return null;                          // 结尾 20 秒内必须还重合
  return {
    outLen: Math.round(((sm.length - run.a) * 0.25) * 2) / 2,
    conf: Math.min(1, Math.round(run.avg * 100) / 100),
  };
}

function median(nums) {
  const a = nums.slice().sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

async function analyze(base, pcs) {
  const picks = [];
  if (pcs.length >= 3) picks.push(pcs[0], pcs[Math.floor(pcs.length / 2)], pcs[pcs.length - 1]);
  else picks.push(...pcs.slice(0, 2));
  const uniq = [...new Set(picks)].slice(0, 3);
  if (uniq.length < 2) return { ok: false, msg: '至少需要两集才能对比' };

  const samples = [];
  for (const pc of uniq) {
    const v = await lowestVariant(base, pc);
    const head = await readPcm(v.url, { start: 0, sec: HEAD_SEC });
    let tail = { ok: false, pcm: Buffer.alloc(0) };
    if (v.duration > 60) {
      tail = await readPcm(v.url, { start: Math.max(0, v.duration - TAIL_SEC), sec: TAIL_SEC, tail: true });
    }
    if (!head.ok || !tail.ok) return { ok: false, msg: '有一集取不到音频（可能是原盘/ISO）' };
    samples.push({ pc, head: features(head.pcm), tail: features(tail.pcm) });
  }

  const heads = [], tails = [];
  const byPc = {};
  for (let i = 1; i < samples.length; i++) {
    const h = headOf(samples[0].head, samples[i].head);
    if (h && h.to - h.from >= 20) heads.push(h);
    // 反向再算一次：得到「这一集自己的」片头区间。每集片头长度可能不同，
    // 抽到的那几集就用自己的，没抽到的才用中位数兜底。
    const hi = headOf(samples[i].head, samples[0].head);
    if (hi && hi.to - hi.from >= 20) {
      byPc[samples[i].pc] = byPc[samples[i].pc] || {};
      byPc[samples[i].pc].head = { from: hi.from, to: hi.to, conf: hi.conf };
    }
  }
  // 第一集经常没有片尾（首集加长），片尾优先用后面几集互相比
  for (let i = 1; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const t = tailOf(samples[i].tail, samples[j].tail);
      if (t && t.outLen >= 15) {
        tails.push(t);
        byPc[samples[i].pc] = byPc[samples[i].pc] || {};
        byPc[samples[i].pc].tail = { outLen: t.outLen, conf: t.conf };
      }
      const tj = tailOf(samples[j].tail, samples[i].tail);
      if (tj && tj.outLen >= 15) {
        byPc[samples[j].pc] = byPc[samples[j].pc] || {};
        byPc[samples[j].pc].tail = { outLen: tj.outLen, conf: tj.conf };
      }
    }
  }

  const out = { ok: true, at: Date.now(), eps: uniq, head: null, tail: null };
  if (heads.length >= 1) {
    const h = heads.length >= 2
      ? { from: median(heads.map((x) => x.from)), to: median(heads.map((x) => x.to)), conf: Math.min(...heads.map((x) => x.conf)) }
      : heads[0];
    if (h.to - h.from >= 20 && h.conf >= 0.45) out.head = { from: h.from, to: h.to, conf: h.conf };
  }
  if (tails.length >= 1) {
    const t = tails.length >= 2
      ? { outLen: median(tails.map((x) => x.outLen)), conf: Math.min(...tails.map((x) => x.conf)) }
      : tails[0];
    if (t.outLen >= 15 && t.conf >= 0.45) out.tail = { outLen: t.outLen, conf: t.conf };
  }
  // 抽到的第一集没有反向对比，用中位数兜底；其余集自己有值就优先用
  if (out.head) {
    byPc[uniq[0]] = byPc[uniq[0]] || {};
    if (!byPc[uniq[0]].head) byPc[uniq[0]].head = out.head;
  }
  if (out.tail && samples[0]) {
    byPc[uniq[0]] = byPc[uniq[0]] || {};
    if (!byPc[uniq[0]].tail) byPc[uniq[0]].tail = out.tail;
  }
  out.byPc = byPc;
  out.msg = out.head || out.tail ? 'ok' : '这几集的开头/结尾没有明显重复段';
  return out;
}

module.exports = { analyze, headOf, tailOf, features, _ffmpegPath: ffmpegPath };
