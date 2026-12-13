'use strict';
/*
 * 远程省流转码（低码率起播）
 *
 * 背景：外网走 Cloudflare 隧道时，家里出口常被绕到洛杉矶，实际只有 1~3Mbps；
 * 115 最低档 1080P 首片 2.4MB，物理上就要十几秒。这里用本机显卡把 1080P 转成
 * 720P / 600K 的 HLS，首片约 180KB，1Mbps 也能 5 秒内出画面。
 *
 * 只给远程（window.IS_LOCAL === false）用；本机/局域网还是原画质。
 * 转码不按实时速度，而是尽快转完（实测约 8 倍速），播到的永远在已生成范围内。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const FFMPEG = process.env.FFMPEG_PATH || path.join(ROOT, 'tools', 'ffmpeg.exe');
const CACHE = path.join(ROOT, 'data', 'cache', 'low');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const SEG_RE = /^seg\d{5}\.ts$/;
const IDLE_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 3;

const SESS = new Map();
const STARTING = new Map();

function pickLowVariant(master) {
  const lines = String(master || '').split(/\r?\n/);
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#EXT-X-STREAM-INF:.*BANDWIDTH=(\d+)/i);
    if (!m) continue;
    const url = (lines[i + 1] || '').trim();
    if (!url || url.startsWith('#')) continue;
    const bw = Number(m[1]) || 0;
    if (!best || bw < best.bw) best = { bw, url };
  }
  return best ? best.url : String(master || '').split(/\r?\n/).find((x) => x && !x.startsWith('#')) || '';
}

// 4K 片的音轨常常不在视频分片里，而是 #EXT-X-MEDIA 单独一条（7.1/5.1/stereo）。
// 只读视频变体就会转出「有画面没声音」，所以这里单独挑一条音轨一起转。
function pickAudio(master, baseUrl) {
  const lines = String(master || '').split(/\r?\n/);
  const list = [];
  for (const line of lines) {
    if (!/^#EXT-X-MEDIA:/i.test(line) || !/TYPE=AUDIO/i.test(line)) continue;
    const uri = (line.match(/URI="([^"]+)"/i) || [])[1];
    if (!uri) continue;
    const name = (line.match(/NAME="([^"]*)"/i) || [])[1] || '';
    const lang = (line.match(/LANGUAGE="([^"]*)"/i) || [])[1] || '';
    const def = /DEFAULT=YES/i.test(line);
    const stereo = /stereo/i.test(name);
    let score = 0;
    // 115 的语言码不统一：chi、zh、zho、cmn、yue 都可能是中文；光认 chi 会选到英语。
    if (/^(chi|zho|zh|cmn|yue)/i.test(lang)) score += 4;
    if (/国语|中文|普通话|mandarin|chinese|粤语|cantonese/i.test(name)) score += 4;
    if (def) score += 2;
    if (stereo) score += 1;
    list.push({ uri, name, lang, score });
  }
  list.sort((a, b) => b.score - a.score);
  const pick = list[0];
  if (!pick) return null;
  let u = pick.uri;
  if (!/^https?:\/\//i.test(u)) {
    try { u = new URL(u, baseUrl).toString(); } catch (e) { return null; }
  }
  return { uri: u, name: pick.name, lang: pick.lang };
}

function touch(s) { if (s) s.lastAt = Date.now(); }

function killSession(s, removeDir) {
  if (!s) return;
  try { if (s.proc && !s.proc.killed) s.proc.kill(); } catch (e) { /* 忽略 */ }
  try { clearTimeout(s.killT); } catch (e) { /* 忽略 */ }
  SESS.delete(s.sid);
  if (removeDir && s.dir) {
    const dir = s.dir;
    // 一个转码目录里可能有几千个分片，rmSync 会把整个 Node 事件循环卡住几十秒，
    // 看门狗就误判“服务挂了”把正在播放的进程杀掉。改成异步删，慢一点没关系。
    setTimeout(() => { fs.rm(dir, { recursive: true, force: true }, () => {}); }, 1200).unref();
  }
}

function finishPlaylist(dir) {
  try {
    const p = path.join(dir, 'index.m3u8');
    if (!fs.existsSync(p)) return;
    const txt = fs.readFileSync(p, 'utf8');
    if (/#EXT-X-ENDLIST/.test(txt)) return;
    fs.writeFileSync(p, txt.replace(/\s*$/, '\n#EXT-X-ENDLIST\n'), 'utf8');
  } catch (e) { /* 忽略 */ }
}

function waitFirst(dir, ms, state) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (state && state.spawnError) { clearInterval(timer); resolve(false); return; }
      let ok = false;
      try {
        const pl = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
        ok = /#EXTINF:/.test(pl) && fs.readdirSync(dir).some((x) => SEG_RE.test(x));
      } catch (e) { ok = false; }
      if (ok) { clearInterval(timer); resolve(true); return; }
      if (Date.now() - t0 > ms) { clearInterval(timer); resolve(false); }
    }, 80);
  });
}

// 省流三档：720/480/360。外网链路慢到 720 也拉不动时，往下掉一档还能出画面。
// 每档给的是「够看就行」的码率，按 1 秒一片切，弱网也能边下边播。
const Q_PROFILES = {
  720: { scale: 720, v: '600k', max: '700k', buf: '1200k', a: '64k' },
  480: { scale: 480, v: '320k', max: '380k', buf: '700k', a: '48k' },
  360: { scale: 360, v: '200k', max: '240k', buf: '450k', a: '40k' },
};
function normQ(q) {
  const n = Number(q) || 0;
  return Q_PROFILES[n] ? n : 720;
}

function makeService(N) {
  async function start(pc, pos, q) {
    pc = String(pc || '');
    pos = Math.max(0, Math.floor(Number(pos) || 0));
    q = normQ(q);
    const key = pc + '|' + pos + '|' + q;
    if (STARTING.has(key)) return STARTING.get(key);
    const task = start0(pc, pos, q);
    STARTING.set(key, task);
    try { return await task; } finally { STARTING.delete(key); }
  }

  async function start0(pc, pos, q) {
    q = normQ(q);
    const prof = Q_PROFILES[q];
    const tStart = Date.now();
    pc = String(pc || '');
    if (!/^[a-z0-9]+$/i.test(pc)) return { ok: false, msg: '缺少 pc' };
    pos = Math.max(0, Math.floor(Number(pos) || 0));

    // 同一部片只保留一个转码会话：换集/重试先把旧的停掉，别占着显卡
    for (const s of [...SESS.values()]) {
      if (s.pc === pc) {
        if (Math.abs(s.pos - pos) <= 2 && !s.done && s.q === q) { touch(s); return { ok: true, sid: s.sid, url: s.url, dur: s.dur, pos: s.pos, q: s.q, reused: true }; }
        killSession(s, true);
      }
    }
    if (SESS.size >= MAX_SESSIONS) {
      const oldest = [...SESS.values()].sort((a, b) => a.lastAt - b.lastAt)[0];
      killSession(oldest, true);
    }

    const v = await N.videoInfo(pc).catch(() => null);
    const tInfo = Date.now();
    if (!v || !v.video_url) return { ok: false, msg: '115 没给出可在线转码的流' };
    let master = '';
    try { master = await N.hlsText(v.video_url); } catch (e) { return { ok: false, msg: '取播放列表失败：' + (e.message || e) }; }
    const src = pickLowVariant(master);
    const tMaster = Date.now();
    if (!src) return { ok: false, msg: '没有可转码的分片地址' };

    const c = await N.loadCookie();
    const cookie = `UID=${c.uid}; CID=${c.cid}; SEID=${c.seid || c.se}; KID=${c.kid}`;
    const sid = require('crypto').randomBytes(8).toString('hex');
    const dir = path.join(CACHE, sid);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { ok: false, msg: '建缓存目录失败' }; }

    const dur = Number(v.play_long) || 0;
    if (dur > 10 && pos > dur - 8) pos = Math.max(0, dur - 8);
    const audio = pickAudio(master, v.video_url);
    const hdr = `Cookie: ${cookie}\r\nReferer: https://115.com/\r\n`;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-user_agent', UA,
      '-headers', hdr,
      '-probesize', '200000', '-analyzeduration', '200000',
      ...(pos > 0 ? ['-ss', String(pos)] : []),
      '-i', src,
      ...(audio ? ['-user_agent', UA, '-headers', hdr, '-probesize', '200000', '-analyzeduration', '200000', ...(pos > 0 ? ['-ss', String(pos)] : []), '-i', audio.uri] : []),
      '-map', '0:v:0',
      ...(audio ? ['-map', '1:a:0?'] : ['-map', '0:a:0?']),
      '-c:v', 'h264_nvenc', '-preset', 'p1', '-rc', 'cbr', '-forced-idr', '1',
      '-b:v', prof.v, '-maxrate', prof.max, '-bufsize', prof.buf,
      '-vf', 'scale=-2:' + prof.scale, '-g', '48', '-keyint_min', '1', '-sc_threshold', '0', '-force_key_frames', 'expr:gte(t,n_forced*1)',
      '-c:a', 'aac', '-b:a', prof.a, '-ac', '2', '-shortest',
      ...(pos > 0 ? ['-output_ts_offset', String(pos)] : []),
      '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
      '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments',
      '-hls_segment_filename', path.join(dir, 'seg%05d.ts'),
      path.join(dir, 'index.m3u8'),
    ];
    const proc = spawn(FFMPEG, args, { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => { err += String(d); if (err.length > 4000) err = err.slice(-4000); });

    const s = { sid, pc, pos, q, dir, proc, dur, audio: audio ? (audio.name + '/' + audio.lang) : '', at: Date.now(), lastAt: Date.now(), done: false, err: () => err, url: '/api/play/low.m3u8?sid=' + sid };
    SESS.set(sid, s);
    proc.once('error', (e) => {
      s.done = true;
      s.spawnError = (e && e.message) || String(e);
      s.exitCode = -1;
    });
    proc.on('close', (code) => {
      s.done = true;
      if (code === 0) finishPlaylist(dir);
      else s.exitCode = code;
    });

    const ok = await waitFirst(dir, 15000, s);
    if (!ok) {
      const detail = s.spawnError || err.split(/\r?\n/).filter(Boolean).slice(-2).join('；') || '转码没有出片';
      killSession(s, true);
      return { ok: false, msg: '低码率转码失败：' + String(detail).slice(0, 160) };
    }
    return { ok: true, sid, url: s.url, dur, pos, q, audio: s.audio, ms: { info: tInfo - tStart, master: tMaster - tInfo, first: Date.now() - tMaster } };
  }

  function playlist(req, u, res) {
    const sid = String(u.searchParams.get('sid') || '');
    const s = SESS.get(sid);
    if (!s) { send(res, 404, 'no session'); return; }
    touch(s);
    let txt = '';
    try { txt = fs.readFileSync(path.join(s.dir, 'index.m3u8'), 'utf8'); }
    catch (e) { send(res, 404, 'not ready'); return; }
    // 转码比播放快很多：全量列表会涨到一千多行，手机每 2 秒拉一次就把带宽吃光了。
    // 未转完时只下发前 150 段（约 5 分钟），转完后是 VOD，可以一次给全量。
    // 直接合成 VOD 列表：总时长已知（115 的 play_long），每段固定 2 秒。
    // 这样播放器一开始就知道总时长，进度条能拖，也不会像直播那样往“最新”跳。
    // 还没转出来的段会 404，但转码比播放快 ~8 倍，正常播放永远追不上。
    let out;
    // 列表按「整部片」的时间轴给全量：从 0 到总时长。
    // 第 i 段实际对应文件 seg(i-pos)，这样播放器拖到 300 秒时请求 seg00300，
    // 服务端映射到本次转码的第 0 段（PTS 已用 -output_ts_offset 抬到 300），进度条和时长才是对的。
    const total = Math.max(0, Number(s.dur) || 0);
    if (total > 4) {
      const count = Math.max(1, Math.ceil(total / 1));
      const lines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:1', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS'];
      for (let i = 0; i < count; i++) {
        const d = i === count - 1 ? Math.max(0.2, total - i) : 1;
        lines.push('#EXTINF:' + d.toFixed(3) + ',');
        lines.push('/api/play/low/seg.ts?sid=' + sid + '&f=seg' + String(i).padStart(5, '0') + '.ts');
      }
      lines.push('#EXT-X-ENDLIST');
      out = lines.join('\n') + '\n';
    } else {
      const lines = [];
      for (const line of txt.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        if (t.startsWith('#')) { lines.push(line); continue; }
        lines.push('/api/play/low/seg.ts?sid=' + sid + '&f=' + encodeURIComponent(t));
      }
      out = lines.join('\n') + '\n';
    }
    // 两小时的电影有 5000 多个 2 秒分片，明文列表 300 多 KB，1Mbps 下光下列表就要 3 秒。
    // gzip 后一般只剩 20~30KB，手机浏览器都带 Accept-Encoding: gzip。
    const buf = Buffer.from(out);
    const gz = /gzip/i.test(String(req.headers['accept-encoding'] || ''));
    const body = gz ? zlib.gzipSync(buf) : buf;
    const head = { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' };
    if (gz) { head['Content-Encoding'] = 'gzip'; head['Vary'] = 'Accept-Encoding'; }
    send(res, 200, body, head);
  }

  // 统一出口：请求已断/已被别的代码写过响应时绝不再写，避免 ERR_HTTP_HEADERS_SENT 把整个服务打崩。
  function send(res, code, body, headers) {
    if (!res || res.headersSent || res.writableEnded || res.destroyed) return false;
    try { res.writeHead(code, headers || {}); res.end(body); return true; } catch (e) { return false; }
  }

  async function seg(req, u, res) {
    try {
      const sid = String(u.searchParams.get('sid') || '');
      const f = String(u.searchParams.get('f') || '');
      const s = SESS.get(sid);
      if (!s || !SEG_RE.test(f)) { send(res, 404, 'no seg'); return; }
      touch(s);
      // 播放器按整片时间轴请求：seg00300 要映射到本次从 300 秒开始转的第 0 段
      const reqIdx = Number(f.slice(3, 8));
      const idx = reqIdx - (Number(s.pos) || 0);
      if (idx < 0) { send(res, 404, 'no seg'); return; }
      const file = 'seg' + String(idx).padStart(5, '0') + '.ts';
      const p = path.join(s.dir, file);
      // 用户拖进度条时，目标片可能还在转：最多等 8 秒，别立刻 404 让播放器报错
      const t0 = Date.now();
      while (!s.done && !fs.existsSync(p) && Date.now() - t0 < 8000 && !res.destroyed && !res.writableEnded) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!p.startsWith(s.dir + path.sep) || !fs.existsSync(p)) { send(res, 404, 'no seg'); return; }
      const buf = fs.readFileSync(p);
      send(res, 200, buf, { 'Content-Type': 'video/mp2t', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400, immutable' });
    } catch (e) {
      console.log('[low seg]', e && e.message);
      send(res, 500, 'seg error');
    }
  }

  return { start, playlist, seg, SESS };
}

setInterval(() => {
  const now = Date.now();
  for (const s of [...SESS.values()]) {
    const idle = now - s.lastAt;
    if (idle > IDLE_MS || (s.done && idle > 5 * 60 * 1000)) killSession(s, true);
  }
}, 30 * 1000).unref();

// 老会话目录（服务重启/异常退出留下的）也要清，不然 data/cache/low 会越积越大。
// 只删 2 小时没动过、且不在当前会话里的目录，避免碰到正在播的那一份。
function pruneLowCache() {
  const cut = Date.now() - 2 * 60 * 60 * 1000;
  const active = new Set([...SESS.values()].map((s) => s.dir).filter(Boolean));
  fs.readdir(CACHE, { withFileTypes: true }, (err, list) => {
    if (err || !Array.isArray(list)) return;
    for (const ent of list) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(CACHE, ent.name);
      if (active.has(dir)) continue;
      fs.stat(dir, (e, st) => {
        if (e || !st || !st.isDirectory() || st.mtimeMs >= cut) return;
        fs.rm(dir, { recursive: true, force: true }, () => {});
      });
    }
  });
}
setTimeout(pruneLowCache, 60 * 1000).unref();
setInterval(pruneLowCache, 30 * 60 * 1000).unref();

module.exports = makeService;
module.exports._pickAudio = pickAudio;
