// 115 影视库助手 · 边缘加速 Worker
// 作用：
//   1) /d.m3u8  秒播直连：替浏览器向 115 换一张「按浏览器 UA 签名」的播放列表，
//      之后分片由手机直接连 115 CDN（国内直连，不经本机、不经隧道）。
//   2) /v.m3u8 /l.m3u8 /s  兼容代理：不支持原生 HLS 的浏览器仍由 Worker 代持 Cookie 转发。
//
// 安全：Worker 手里有 115 Cookie，所有播放接口都必须带本机服务端签发的 HMAC 签名。
//   - EDGE_KEY 是 Cloudflare Secret，和本机 data/config/edge-key.txt 保持一致；
//   - 签名绑定路径和必要参数，带 12 小时上限的过期时间；
//   - 没有 EDGE_KEY 时直接拒绝播放，避免出现「裸奔 Worker」。
//
// 115 的 CDN 签名带 se=u,ua（绑定 UA），所以所有对 115 的请求都必须使用「浏览器的 UA」，
// 否则会返回 403 invalid signature。这是直连能成立、也是旧版代理偶发失败的关键。
//
// 部署：CF_EMAIL / CF_KEY + node tools/deploy-edge.js
// 变量：COOKIE = 115 整串 Cookie；EDGE_KEY = 本机生成的签名密钥；ALLOW = 允许的站点来源（只管 CORS，不是鉴权）

const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_TTL = 12 * 60 * 60;
const SUB_TTL = 2 * 60 * 60;   // 子列表/分片只签 2 小时，够一部电影；泄露窗口比 12 小时小
const SIGN_KEYS = {
  '/d.m3u8': ['pc'],
  '/v.m3u8': ['pc', 'audio'],
  '/l.m3u8': ['pc', 'u'],
  '/s': ['u'],
};
const ALLOWED_PARAMS = {
  '/d.m3u8': ['pc', 'q', '_', 'e', 'sig'],
  '/v.m3u8': ['pc', 'audio', 'e', 'sig'],
  '/l.m3u8': ['pc', 'u', 'e', 'sig'],
  '/s': ['u', 'e', 'sig'],
};

function cors(env) {
  const allow = (env.ALLOW || '*').trim();
  return {
    'Access-Control-Allow-Origin': allow === '*' ? '*' : (allow.split(',')[0] || '*'),
    'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
    'Access-Control-Allow-Headers': 'Range,Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length,Content-Range,Accept-Ranges',
    'Access-Control-Max-Age': '86400',
  };
}

function is115(u) {
  try {
    const x = new URL(u);
    const h = x.hostname;
    return x.protocol === 'https:' && (h === '115.com' || h.endsWith('.115.com'));
  } catch (e) { return false; }
}

// 115 的 m3u8 用 audio_track 选音轨；audio 来自 Worker 签名参数，必须是纯数字下标。
function withAudioTrack(url, audio) {
  const n = String(audio == null ? '' : audio);
  if (!/^\d+$/.test(n)) return url;
  try {
    const x = new URL(String(url));
    x.searchParams.set('audio_track', n);
    return x.href;
  } catch (e) {
    return url;
  }
}

function clientUA(request) {
  return request.headers.get('User-Agent') || FALLBACK_UA;
}

async function fetch115(url, env, range, ua, depth) {
  const h = { 'User-Agent': ua || FALLBACK_UA, Referer: 'https://115.com/', Cookie: env.COOKIE || '' };
  if (range) h.Range = range;
  const r = await fetch(url, { headers: h, redirect: 'manual' });
  // 只跟 115 域名内的跳转；带 Cookie 的请求绝不能跟着 3xx 跑到外部域名
  if (r.status >= 300 && r.status < 400) {
    const loc = r.headers.get('location');
    const d = Number(depth) || 0;
    if (!loc || d >= 3) return new Response('too many 115 redirects', { status: 502 });
    let next;
    try { next = new URL(loc, url).href; } catch (e) { return new Response('bad 115 redirect', { status: 502 }); }
    if (!is115(next)) return new Response('bad 115 redirect host', { status: 502 });
    return fetch115(next, env, range, ua, d + 1);
  }
  return r;
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function canonical(pathname, params) {
  const keys = SIGN_KEYS[pathname] || [];
  return [String(pathname)]
    .concat(keys.filter((k) => params[k] != null && params[k] !== '').map((k) => k + '=' + String(params[k])))
    .join('\n');
}

async function hmac(key, text) {
  const k = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(String(key)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(String(text)));
  return b64url(new Uint8Array(sig));
}

function safeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length) return false;
  let out = 0;
  for (let i = 0; i < x.length; i++) out |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return out === 0;
}

function parseSignedParams(url) {
  const allowed = ALLOWED_PARAMS[url.pathname];
  if (!allowed) return { ok: true, p: {} };
  const p = {};
  const seen = new Set();
  for (const [k, v] of url.searchParams) {
    if (seen.has(k)) return { ok: false, status: 400, msg: '重复播放参数' };
    seen.add(k);
    if (!allowed.includes(k)) return { ok: false, status: 400, msg: '未签名的播放参数' };
    p[k] = v;
  }
  for (const k of allowed) { if (p[k] == null) p[k] = ''; }
  return { ok: true, p };
}

async function checkAuth(request, env, url) {
  const key = String(env.EDGE_KEY || '').trim();
  if (!key) return { ok: false, status: 503, msg: 'worker 未配置 EDGE_KEY，已拒绝播放请求' };
  if (!SIGN_KEYS[url.pathname]) return { ok: true, p: {} };

  const parsed = parseSignedParams(url);
  if (!parsed.ok) return { ok: false, status: parsed.status, msg: parsed.msg };
  const p = parsed.p;

  const e = Number(p.e || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(e) || e < now || e > now + MAX_TTL) {
    return { ok: false, status: 401, msg: '播放链接已过期，请回影视库重新打开' };
  }
  const sig = p.sig || '';
  if (!sig) return { ok: false, status: 401, msg: '缺少播放签名' };

  const want = await hmac(key, canonical(url.pathname, p));
  if (!safeEqual(sig, want)) return { ok: false, status: 403, msg: '播放签名不对' };
  return { ok: true, p };
}

async function signEdge(origin, pathname, params, env, ttlSec) {
  const key = String(env.EDGE_KEY || '');
  const e = String(Math.floor(Date.now() / 1000) + Math.max(1, Math.min(MAX_TTL, Number(ttlSec) || MAX_TTL)));
  const p = { ...(params || {}), e };
  const sig = await hmac(key, canonical(pathname, p));
  const q = new URLSearchParams();
  Object.keys(params || {}).forEach((k) => {
    if (params[k] != null && params[k] !== '') q.set(k, String(params[k]));
  });
  q.set('e', e);
  q.set('sig', sig);
  return String(origin || '').replace(/\/+$/, '') + pathname + '?' + q.toString();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const c = cors(env);
    const ua = clientUA(request);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: c });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('method not allowed', { status: 405, headers: c });
    }

    if (url.pathname === '/ping') {
      return new Response('edge ok · ' + new Date().toISOString() + (env.EDGE_KEY ? ' · auth on' : ' · auth missing'), {
        headers: { ...c, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    if (!env.COOKIE) {
      return new Response('worker 还没设置 COOKIE 变量', { status: 500, headers: c });
    }

    const auth = await checkAuth(request, env, url);
    if (!auth.ok) {
      return new Response(auth.msg, {
        status: auth.status,
        headers: { ...c, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    const p = auth.p || {};

    // 秒播直连：换一张按浏览器 UA 签名的 master 列表，原样返回（地址已是绝对 CDN 链接）
    if (url.pathname === '/d.m3u8') {
      const pc = p.pc || '';
      if (!/^[a-z0-9]{1,128}$/i.test(pc)) return new Response('bad pc', { status: 400, headers: c });
      try {
        const r = await fetch115('https://webapi.115.com/files/video?pickcode=' + encodeURIComponent(pc), env, null, ua);
        const j = await r.json();
        if (!j || j.state !== true || !j.video_url) return new Response('取播放地址失败', { status: 502, headers: c });
        const m = await fetch115(j.video_url, env, null, ua);
        if (!m.ok) return new Response('播放列表 ' + m.status, { status: 502, headers: c });
        const txt = await m.text();
        return new Response(directList(txt, j.video_url, p.q || ''), {
          headers: { ...c, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' },
        });
      } catch (e) { return new Response('直连取流失败：' + String(e), { status: 502, headers: c }); }
    }

    // 兼容代理：主播放列表 ?pc=pickcode
    if (url.pathname === '/v.m3u8') {
      const pc = p.pc || '';
      if (!/^[a-z0-9]{1,128}$/i.test(pc)) return new Response('bad pc', { status: 400, headers: c });
      const r = await fetch115('https://webapi.115.com/files/video?pickcode=' + encodeURIComponent(pc), env, null, ua);
      if (!r.ok) return new Response('115 api ' + r.status, { status: 502, headers: c });
      const j = await r.json();
      if (!j || j.state !== true || !j.video_url) return new Response('取播放地址失败', { status: 502, headers: c });
      const playUrl = withAudioTrack(j.video_url, p.audio);
      const m = await fetch115(playUrl, env, null, ua);
      const txt = await m.text();
      return new Response(await rewrite(txt, playUrl, pc, url.origin, env), {
        headers: { ...c, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' },
      });
    }

    // 兼容代理：子列表 ?u=<绝对地址>
    if (url.pathname === '/l.m3u8') {
      const u = p.u || '';
      if (!is115(u)) return new Response('bad url', { status: 400, headers: c });
      const r = await fetch115(u, env, null, ua);
      if (!r.ok) return new Response('upstream ' + r.status, { status: 502, headers: c });
      const txt = await r.text();
      return new Response(await rewrite(txt, u, p.pc || '', url.origin, env), {
        headers: { ...c, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' },
      });
    }

    // 兼容代理：分片 ?u=<绝对地址>
    if (url.pathname === '/s') {
      const u = p.u || '';
      if (!is115(u)) return new Response('bad url', { status: 400, headers: c });
      const r = await fetch115(u, env, request.headers.get('Range'), ua);
      const h = new Headers(c);
      h.set('Content-Type', r.headers.get('content-type') || 'video/mp2t');
      ['content-length', 'content-range', 'accept-ranges'].forEach((k) => {
        const v = r.headers.get(k);
        if (v) h.set(k, v);
      });
      h.set('Cache-Control', 'public, max-age=86400, immutable');
      return new Response(r.body, { status: r.status, headers: h });
    }

    return new Response('115-yingshiku edge worker', { status: 404, headers: c });
  },
};

// 直连列表：地址保持绝对（手机原生 HLS 直接拉 115 CDN，不走 CORS 的 XHR）
// 画质默认保留全部档位（含 4K），只有 q=low 才降到 1080P；音轨全部保留，
// 立体声设为默认，多声道 / 杜比留给播放器手动选。与本机 server.js 的 directList 保持一致。
function directList(txt, baseUrl, q) {
  const base = new URL(baseUrl);
  const abs = (s) => { try { return new URL(s, base).href; } catch (e) { return s; } };
  const lines = txt.split('\n');
  const idxOf = (re) => lines.map((l, i) => (/^#/.test(l.trim()) && re.test(l) ? i : -1)).filter((i) => i >= 0);
  const audioIdx = idxOf(/#EXT-X-MEDIA.*TYPE=AUDIO/);
  // 列表里真实声明过的音轨组；STREAM-INF 的 AUDIO= 只能指向这些组。
  const audioGroups = new Set();
  for (const i of audioIdx) {
    const m = /GROUP-ID="([^"]+)"/.exec(lines[i]);
    if (m) audioGroups.add(m[1]);
  }
  const stereoIdx = audioIdx.filter((i) => /stereo|AAC2\.0/i.test(lines[i]));
  const preferAudio = new Set(stereoIdx.length ? stereoIdx : (audioIdx.length ? [audioIdx[0]] : []));
  const streamIdx = idxOf(/#EXT-X-STREAM-INF/);
  const hiIdx = streamIdx.filter((i) => /RESOLUTION=3840|BANDWIDTH=7500000|NAME="BD"|4k/i.test(lines[i]));
  const hasChoice = hiIdx.length > 0 && hiIdx.length < streamIdx.length;
  const dropHi = q === 'low' && hasChoice;
  const dropLow = q === 'max' && hasChoice;
  const out = [];
  let skipNext = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const s = line.trim();
    if (skipNext) { skipNext = false; continue; }
    if (audioIdx.includes(i)) {
      let t = s.replace(/URI="([^"]+)"/, (m0, uri) => `URI="${abs(uri)}"`);
      if (preferAudio.has(i)) {
        t = t.replace(/DEFAULT=NO/, 'DEFAULT=YES').replace(/AUTOSELECT=NO/, 'AUTOSELECT=YES');
      } else if (/AUTOSELECT=YES/.test(t)) {
        t = t.replace(/DEFAULT=YES/, 'DEFAULT=NO').replace(/AUTOSELECT=YES/, 'AUTOSELECT=NO');
      }
      out.push(t);
      continue;
    }
    if (s.startsWith('#EXT-X-STREAM-INF')) {
      if ((dropHi && hiIdx.includes(i)) || (dropLow && !hiIdx.includes(i))) { skipNext = true; continue; }
      // 115 的单音轨转码会把音频混在 TS 里，却在 STREAM-INF 写 AUDIO="Audio-Group"
      // 而不给任何 #EXT-X-MEDIA 行。手机原生 HLS 会按外置音轨去找这个空组 → 有画面没声音。
      // 只清理指向不存在音轨组的 AUDIO 属性；真实多音轨组（如白蛇）保持不变。
      const am = /\bAUDIO="([^"]*)"/.exec(s);
      let t = line;
      if (am && !audioGroups.has(am[1])) {
        t = t.replace(/,\s*AUDIO="[^"]*"/i, '').replace(/\bAUDIO="[^"]*",?\s*/i, '');
      }
      out.push(t);
      continue;
    }
    if (s && !s.startsWith('#')) { out.push(abs(s)); continue; }
    out.push(line);
  }
  return out.join('\n');
}

// 兼容代理：把所有子列表 / 分片都改回 Worker，并给每个子地址重新签名。
async function rewrite(txt, baseUrl, pc, origin, env) {
  const master = /#EXT-X-STREAM-INF/.test(txt);
  const base = new URL(baseUrl);
  const out = [];
  for (const line of txt.split('\n')) {
    const s = line.trim();
    if (!s) { out.push(line); continue; }
    // 115 的 master 列表把音轨单独放在 #EXT-X-MEDIA:...URI="..." 里。
    // 以前「# 开头一律跳过」会让浏览器直连 cpats01.115.com（没 Cookie + 跨域）→ audioTrackLoadError
    if (s.startsWith('#EXT-X-MEDIA') && /URI="[^"]+"/.test(s)) {
      const m = s.match(/URI="([^"]+)"/);
      let a;
      try { a = new URL(m[1], base).href; } catch (e) { out.push(line); continue; }
      const signed = await signEdge(origin, '/l.m3u8', { pc, u: a }, env, SUB_TTL);
      out.push(line.replace(/URI="([^"]+)"/, `URI="${signed}"`));
      continue;
    }
    if (s.startsWith('#')) { out.push(line); continue; }
    const a = new URL(s, base).href;
    const signed = master
      ? await signEdge(origin, '/l.m3u8', { pc, u: a }, env, SUB_TTL)
      : await signEdge(origin, '/s', { u: a }, env, SUB_TTL);
    out.push(signed);
  }
  return out.join('\n');
}
