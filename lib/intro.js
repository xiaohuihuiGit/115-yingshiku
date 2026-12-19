// 自动片头 / 片尾识别 v3
// 思路：同一部剧的多集，片头歌 / 片尾曲会重复出现。
// 抽开头和结尾的音频，先算「频谱形状 + 变化速度」特征，再在两条曲线上找
// 重复出现的连续区间。不靠固定 90 秒，也不要求片头一定在前 60 秒。
//
// v3 的变化：
// 1. 开头/结尾各看 5 分钟，能抓冷开场 2-3 分钟后的片头；
// 2. 不再只对齐开头 60 秒，而是多偏移搜索重复区间；
// 3. 多集投票，至少两对以上互相对上才给自动跳过；证据不足就只给按钮；
// 4. 支持单集校准（拿当前集和参考集比），同一季每集片头长度不同也能跟上；
// 5. 所有结果带 conf / votes / source，前端只在 conf 足够高时才自动跳。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// 6：抽样集取不到音频时自动从其余集补抽，避免片头证据刚好落在失败那集时被误判“没片头”。
const VERSION = 6;
const FS = 8000;
const FRAME = 2000;          // 0.25s 一帧
const FREQS = [100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 3500, 3800];
const HEAD_SEC = 300;        // 开头最多看 5 分钟，覆盖冷开场
const TAIL_SEC = 300;        // 结尾最多看 5 分钟
const MIN_HEAD = 15;
const MIN_TAIL = 12;
const MAX_HEAD_START = 300;  // 片头最晚从第 5 分钟开始
const MAX_TAIL_END_GAP = 45; // 片尾结束后最多再留 45 秒（预告/彩蛋）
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
// 注意：4K/原盘的 HLS 常把音轨拆成独立的 EXT-X-MEDIA（TYPE=AUDIO），
// 视频 variant 本身没有音频；直接拿 variant 给 ffmpeg 会抽到 0 字节。
async function lowestVariant(base, pc) {
  const root = String(base || '').replace(/\/+$/, '');
  const resolve = (u) => {
    const s = String(u || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    try { return new URL(s, root + '/').href; } catch (e) { return root + (s.startsWith('/') ? s : '/' + s); }
  };
  const master = await fetchText(root + '/api/play/m3u8?pc=' + encodeURIComponent(pc));
  const lines = master.split('\n');
  let best = null;
  let audioUrl = '';
  let audioDefault = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXT-X-MEDIA') && /TYPE=AUDIO/i.test(l)) {
      const au = (l.match(/URI="([^"]+)"/) || [])[1];
      if (!au) continue;
      const isDef = /DEFAULT=YES/i.test(l);
      if (!audioUrl || (isDef && !audioDefault)) {
        audioUrl = resolve(au);
        audioDefault = isDef;
      }
      continue;
    }
    if (!l.startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = Number((l.match(/BANDWIDTH=(\d+)/) || [])[1] || 9e9);
    const next = (lines[i + 1] || '').trim();
    if (!next || next.startsWith('#')) continue;
    if (!best || bw < best.bw) best = { bw, url: resolve(next) };
  }
  const url = best ? best.url : root + '/api/play/m3u8?pc=' + encodeURIComponent(pc);
  // 用分片表累加出时长（45 分钟这种，比 ffmpeg 读整段头快得多）
  let duration = 0;
  try {
    const media = await fetchText(url);
    for (const m of media.matchAll(/#EXTINF:([0-9.]+)/g)) duration += Number(m[1]);
  } catch (e) { /* 忽略 */ }
  return { url, audioUrl, duration };
}

function readPcm(url, opts) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (opts.tail) args.push('-sseof', '-' + opts.sec);
    else args.push('-ss', String(opts.start || 0), '-t', String(opts.sec));
    args.push('-i', url, '-map', '0:a:0?', '-vn', '-ac', '1', '-ar', String(FS), '-f', 's16le', 'pipe:1');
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
    setTimeout(() => { try { ps.kill(); } catch (e) { /* 忽略 */ } finish(-2); }, 120000);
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

// 在所有偏移里找「最长、最像」的重复连续段。
// 这样片头前面有 2 分钟冷开场也不会被「只对齐开头 60 秒」害死。
function bestRun(A, B, opts) {
  const maxShift = opts.maxShift == null ? 160 : opts.maxShift;
  const minLen = opts.minLen || 60;
  const thr = opts.thr == null ? 0.5 : opts.thr;
  const startMaxFrames = opts.startMax == null ? Infinity : Math.round(opts.startMax / 0.25);
  const endGapMaxFrames = opts.endGapMax == null ? Infinity : Math.round(opts.endGapMax / 0.25);
  const runAt = (s) => {
    const sm = curve(A, B, s, A.length);
    let best = null;
    for (const [a, b] of runs(sm, thr, minLen)) {
      if (a > startMaxFrames) continue;
      if (A.length - 1 - b > endGapMaxFrames) continue;
      let sum = 0; for (let i = a; i <= b; i++) sum += sm[i];
      const avg = sum / (b - a + 1);
      const len = b - a + 1;
      // 长区间优先，但不要让 4 分钟的超长匹配压过真正的片头
      const score = avg * Math.min(len, 480);
      if (!best || score > best.score) best = { a, b, avg, len, s, score };
    }
    return best;
  };
  // 偏移最大可能到整段 5 分钟，逐帧全扫太慢：先 1 秒粗扫，再在最优的几个偏移附近 0.25 秒精扫。
  const coarse = 4;
  const coarseHits = [];
  for (let s = -maxShift; s <= maxShift; s += coarse) {
    const r = runAt(s);
    if (r) coarseHits.push(r);
  }
  coarseHits.sort((x, y) => y.score - x.score);
  let best = null;
  const seen = new Set();
  for (const c of coarseHits.slice(0, 3)) {
    for (let ds = -coarse + 1; ds < coarse; ds++) {
      const s = c.s + ds;
      if (s < -maxShift || s > maxShift || seen.has(s)) continue;
      seen.add(s);
      const r = runAt(s);
      if (r && (!best || r.score > best.score)) best = r;
    }
  }
  if (coarseHits[0] && (!best || coarseHits[0].score > best.score)) best = coarseHits[0];
  return best;
}

// 两集开头对比 → 返回第一集的片头区间（秒）
function headOf(A, B) {
  // 两个采样集的开头片段可能相差最多整个 5 分钟窗口（一边冷开场长，一边直接进片头）。
  const run = bestRun(A, B, { thr: 0.5, minLen: 60, startMax: MAX_HEAD_START, maxShift: Math.round(HEAD_SEC / 0.25) });
  if (!run || run.avg < 0.48) return null;
  const from = Math.round((run.a * 0.25) * 2) / 2;
  const to = Math.round((run.b * 0.25) * 2) / 2;
  if (to - from < MIN_HEAD) return null;
  if (from > MAX_HEAD_START || to > HEAD_SEC + 5) return null;
  return { from, to, conf: Math.min(1, Math.round(run.avg * 100) / 100), votes: 1 };
}

// 两集结尾对比 → 返回片尾长度（秒，从文件末尾往前算）
function tailOf(A, B) {
  const run = bestRun(A, B, { thr: 0.48, minLen: 48, endGapMax: MAX_TAIL_END_GAP, maxShift: Math.round(TAIL_SEC / 0.25) });
  if (!run || run.avg < 0.46) return null;
  const outLen = Math.round(((A.length - run.a) * 0.25) * 2) / 2;
  if (outLen < MIN_TAIL || outLen > TAIL_SEC + 5) return null;
  return {
    outLen,
    conf: Math.min(1, Math.round(run.avg * 100) / 100),
    votes: 1,
    endGap: Math.round(((A.length - 1 - run.b) * 0.25) * 2) / 2,
  };
}

function median(nums) {
  const a = nums.slice().sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

function cluster(items, tol, pick) {
  if (!items.length) return [];
  const sorted = items.slice().sort((a, b) => pick(a) - pick(b));
  const groups = [];
  for (const it of sorted) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(pick(it) - pick(g[g.length - 1])) <= tol) g.push(it);
    else groups.push([it]);
  }
  return groups.sort((a, b) => b.length - a.length);
}

function aggregateHead(list, sampleCount) {
  if (!list.length) return null;
  const groups = cluster(list, 6, (x) => x.from);
  for (const g of groups) {
    const votes = g.length;
    const conf = Math.min(...g.map((x) => x.conf));
    if (votes < 2 && conf < 0.62) continue;
    const from = median(g.map((x) => x.from));
    const to = median(g.map((x) => x.to));
    if (to - from < MIN_HEAD) continue;
    return {
      from, to, conf,
      votes,
      source: 'audio',
      // 三集以上要两集投票且 >=0.60（和前端 INTRO_AUTO_CONF 对齐）；只有两集时门槛提高。
      auto: conf >= (sampleCount >= 3 ? 0.6 : 0.7) && votes >= (sampleCount >= 3 ? 2 : 1),
    };
  }
  return null;
}

function aggregateTail(list, sampleCount) {
  if (!list.length) return null;
  const groups = cluster(list, 8, (x) => x.outLen);
  for (const g of groups) {
    const votes = g.length;
    const conf = Math.min(...g.map((x) => x.conf));
    if (votes < 2 && conf < 0.6) continue;
    const outLen = median(g.map((x) => x.outLen));
    const endGap = median(g.map((x) => Number(x.endGap) || 0));
    if (outLen < MIN_TAIL) continue;
    return {
      outLen, conf, votes,
      endGap,
      source: 'audio',
      // 片尾只用来倒计时进下一集，不切正片；多集投票命中时门槛放到 0.46。
      auto: conf >= (sampleCount >= 3 ? 0.46 : 0.68) && votes >= (sampleCount >= 3 ? 2 : 1),
    };
  }
  return null;
}

function pickSamples(pcs, max) {
  const uniq = [...new Set(pcs.filter(Boolean))];
  if (uniq.length <= max) return uniq;
  const out = [];
  for (let i = 0; i < max; i++) out.push(uniq[Math.round(i * (uniq.length - 1) / (max - 1))]);
  return [...new Set(out)];
}

async function sampleEpisode(base, pc) {
  const v = await lowestVariant(base, pc);
  const audio = v.audioUrl || v.url;
  const readWithFallback = async (opts) => {
    let r = await readPcm(audio, opts);
    if (!r.ok && v.audioUrl) r = await readPcm(v.url, opts);
    return r;
  };
  const head = await readWithFallback({ start: 0, sec: HEAD_SEC });
  let tail = { ok: false, pcm: Buffer.alloc(0) };
  if (v.duration > 60) {
    tail = await readWithFallback({ start: Math.max(0, v.duration - TAIL_SEC), sec: TAIL_SEC, tail: true });
  }
  return {
    pc,
    duration: v.duration,
    head: head.ok ? features(head.pcm) : null,
    tail: tail.ok ? features(tail.pcm) : null,
  };
}

async function analyze(base, pcs, opts = {}) {
  const maxSamples = Math.max(2, Math.min(5, Number(opts.maxSamples) || 3));
  const uniq = [...new Set(pcs.filter(Boolean))];
  const picks = pickSamples(uniq, maxSamples);
  if (picks.length < 2) return { ok: false, ver: VERSION, msg: '至少需要两集才能对比' };

  // 三集并发取音频，别一集一集排队等
  let samples = (await Promise.all(picks.map((pc) => sampleEpisode(base, pc).catch(() => null))))
    .filter((x) => x && x.head && x.head.length);
  // 抽样的某一集取不到音频时（偶发 115 限流/个别集没音轨），从其余集里补抽，
  // 不能只拿剩下两集凑合；否则像片头证据刚好落在失败那集时会被误判成“没有片头”。
  if (samples.length < maxSamples && uniq.length > picks.length) {
    const tried = new Set(picks);
    const rest = uniq.filter((pc) => !tried.has(pc));
    const extra = pickSamples(rest, Math.min(2, maxSamples - samples.length + 1));
    for (const pc of extra) {
      if (samples.length >= maxSamples) break;
      const r = await sampleEpisode(base, pc).catch(() => null);
      if (r && r.head && r.head.length) samples.push(r);
    }
  }
  if (samples.length < 2) return { ok: false, ver: VERSION, msg: '取不到两集音频（可能是原盘/ISO 或没有音轨）' };

  const heads = [], tails = [], byPc = {};
  const pairs = [];
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) pairs.push([i, j]);
  }
  for (const [i, j] of pairs) {
    const A = samples[i], B = samples[j];
    const h = headOf(A.head, B.head);
    if (h) {
      heads.push(h);
      byPc[A.pc] = byPc[A.pc] || {};
      if (!byPc[A.pc].head || h.conf >= byPc[A.pc].head.conf) byPc[A.pc].head = h;
    }
    const hi = headOf(B.head, A.head);
    if (hi) {
      heads.push(hi);
      byPc[B.pc] = byPc[B.pc] || {};
      if (!byPc[B.pc].head || hi.conf >= byPc[B.pc].head.conf) byPc[B.pc].head = hi;
    }
    const t = tailOf(A.tail || [], B.tail || []);
    if (t) {
      tails.push(t);
      byPc[A.pc] = byPc[A.pc] || {};
      if (!byPc[A.pc].tail || t.conf >= byPc[A.pc].tail.conf) byPc[A.pc].tail = t;
    }
    const tj = tailOf(B.tail || [], A.tail || []);
    if (tj) {
      tails.push(tj);
      byPc[B.pc] = byPc[B.pc] || {};
      if (!byPc[B.pc].tail || tj.conf >= byPc[B.pc].tail.conf) byPc[B.pc].tail = tj;
    }
  }

  const out = {
    ok: true,
    ver: VERSION,
    at: Date.now(),
    eps: samples.map((x) => x.pc),
    headSec: HEAD_SEC,
    tailSec: TAIL_SEC,
    // 用「每集自己的反向对比结果」投票，比拿所有两两组合更容易压掉离群值
    head: aggregateHead(Object.values(byPc).map((x) => x.head).filter(Boolean), samples.length),
    tail: aggregateTail(Object.values(byPc).map((x) => x.tail).filter(Boolean), samples.length),
    byPc,
  };
  // byPc 里的单集结果是“两两对比”的原始证据，本身没有 auto 字段。
  // 不能只把整剧 auto 直接盖下来：整剧可信，不代表每一集都可信。
  // 单集必须自己达到自动跳过阈值才给 auto=true，否则只留按钮。
  // 不再拿 0.72 去卡单集：整剧投票已经过 0.60 + 两集同意，单集只要跟整剧同区间且 >=0.60 就可信。
  const epHeadMin = samples.length >= 3 ? 0.6 : 0.7;
  const epTailMin = samples.length >= 3 ? 0.46 : 0.68;
  for (const pc of Object.keys(byPc)) {
    if (byPc[pc].head && byPc[pc].head.auto === undefined) {
      byPc[pc].head.auto = !!(out.head && out.head.auto && Number(byPc[pc].head.conf) >= epHeadMin);
    }
    if (byPc[pc].tail && byPc[pc].tail.auto === undefined) {
      byPc[pc].tail.auto = !!(out.tail && out.tail.auto && Number(byPc[pc].tail.conf) >= epTailMin);
    }
  }
  // 抽到的第一集/其他集如果自己有反向结果，优先用；没有就用总结果兜底显示，
  // 但这种“兜底”没有本集自己的证据，auto 必须锁 false，不能拿整剧置信度替这一集做决定。
  for (const s of samples) {
    byPc[s.pc] = byPc[s.pc] || {};
    if (!byPc[s.pc].head && out.head) byPc[s.pc].head = { ...out.head, auto: false, fromTop: true };
    if (!byPc[s.pc].tail && out.tail) byPc[s.pc].tail = { ...out.tail, auto: false, fromTop: true };
  }
  const missing = picks.length - samples.length;
  if (!out.head && !out.tail && missing > 0) {
    // 有集数没抽到音频时不能把“没识别出来”锁 7 天；按失败处理，10 分钟后可重试。
    out.ok = false;
    out.msg = '只取到 ' + samples.length + '/' + picks.length + ' 集音频，开头/结尾没对上';
  } else {
    out.msg = out.head || out.tail ? 'ok' : '这几集的开头/结尾没有明显重复段';
    if (missing > 0) out.partial = true;
  }
  return out;
}

// 单集校准：拿当前集和某一集参考比，得到「这一集自己的」片头/片尾。
// 同一部剧每集片头长度不一样时，用这个补齐没抽到的集。
async function analyzeEpisode(base, pc, refPc) {
  if (!pc || !refPc || pc === refPc) return { ok: false, msg: '缺少当前集或参考集' };
  const [a, b] = await Promise.all([
    sampleEpisode(base, pc).catch(() => null),
    sampleEpisode(base, refPc).catch(() => null),
  ]);
  if (!a || !b) return { ok: false, msg: '取不到音频' };
  const head = headOf(a.head || [], b.head || []);
  const tail = tailOf(a.tail || [], b.tail || []);
  // 单集校准只有一对证据，门槛比整剧投票更高；路由层还会按整剧结论继承。
  if (head) head.auto = Number(head.conf) >= 0.7;
  if (tail) tail.auto = Number(tail.conf) >= 0.5;
  return { ok: true, ver: VERSION, pc, refPc, head, tail, at: Date.now() };
}

// 电影只有一个文件，没有「集与集」可比。这里不猜片头（容易把正片开头切掉），
// 只在最后 10 分钟找「长时间黑场」：绝大多数电影的片尾字幕都是从一段黑场之后开始。
// 找到就只给一个高置信度的片尾标记，前端仍然先显示「跳过片尾」，不偷偷替用户切走。
function movieTailFromLog(log, base, duration) {
  const sec = Math.min(600, Math.max(0, Number(duration) || 0));
  if (sec < 60) return null;
  const re = /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g;
  const list = [];
  let m;
  while ((m = re.exec(String(log || '')))) {
    const s = Number(m[1]), e = Number(m[2]), d = Number(m[3]);
    if (!(d >= 8 && s >= 15 && e <= sec - 15)) continue;
    list.push({ s, e, d });
  }
  if (!list.length) return null;
  // 取最长的一段黑场。片尾字幕前的黑场通常比普通转场黑场长得多。
  list.sort((a, b) => b.d - a.d);
  const hit = list[0];
  const outLen = Math.round((duration - (base + hit.e)) * 2) / 2;
  if (!(outLen >= 60 && outLen <= 540)) return null;
  const conf = Math.min(0.9, Math.round((0.55 + hit.d / 120) * 100) / 100);
  return {
    outLen,
    conf,
    votes: 1,
    endGap: 0,
    source: 'black',
    // 电影按产品规则只给“跳过片尾”按钮，永远不自动跳。
    auto: false,
  };
}

async function analyzeMovie(base, pc, duration) {
  const d = Number(duration) || 0;
  if (!pc || d < 60) return { ok: false, ver: VERSION, msg: '电影时长不够，无法识别片尾' };
  const sec = Math.min(600, d);
  const start = Math.max(0, d - sec);
  const url = String(base).replace(/\/+$/, '') + '/api/play/m3u8?pc=' + encodeURIComponent(pc);
  const log = await new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'info', '-nostdin', '-ss', String(start), '-i', url,
      '-t', String(sec), '-vf', 'blackdetect=d=2:pix_th=0.10', '-an', '-f', 'null', '-'];
    const ps = spawn(ffmpegPath(), args, { windowsHide: true });
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { ps.kill(); } catch (e) { /* 忽略 */ }
      resolve(buf);
    };
    ps.stderr.on('data', (x) => { buf += x.toString(); if (buf.length > 200000) buf = buf.slice(-200000); });
    ps.on('error', finish);
    ps.on('close', finish);
    setTimeout(finish, 90000);
  });
  const tail = movieTailFromLog(log, start, d);
  if (!tail) return { ok: false, ver: VERSION, at: Date.now(), pc, msg: '没有找到明显的片尾黑场，保留手动跳过片尾' };
  return {
    ok: true,
    ver: VERSION,
    at: Date.now(),
    pc,
    duration: d,
    head: null,
    tail,
    byPc: { [pc]: { tail } },
    msg: 'ok',
  };
}

module.exports = {
  VERSION,
  analyze,
  analyzeEpisode,
  analyzeMovie,
  headOf,
  tailOf,
  features,
  _ffmpegPath: ffmpegPath,
  _aggregateHead: aggregateHead,
  _aggregateTail: aggregateTail,
  _movieTailFromLog: movieTailFromLog,
};
