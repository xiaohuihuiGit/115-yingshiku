// 115 影视库助手 · 边缘加速 Worker
// 作用：
//   1) /d.m3u8  秒播直连：替浏览器向 115 换一张「按浏览器 UA 签名」的播放列表，
//      之后分片由手机直接连 115 CDN（国内直连，不经本机、不经隧道）。
//   2) /v.m3u8 /l.m3u8 /s  兼容代理：不支持原生 HLS 的浏览器仍由 Worker 代持 Cookie 转发。
//
// 115 的 CDN 签名带 se=u,ua（绑定 UA），所以所有对 115 的请求都必须使用「浏览器的 UA」，
// 否则会返回 403 invalid signature。这是直连能成立、也是旧版代理偶发失败的关键。
//
// 部署：CF_EMAIL / CF_KEY + node tools/deploy-edge.js
// 变量：COOKIE = 115 整串 Cookie；ALLOW = 允许的站点来源

const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
    const h = new URL(u).hostname;
    return h === '115.com' || h.endsWith('.115.com');
  } catch (e) { return false; }
}

function clientUA(request) {
  return request.headers.get('User-Agent') || FALLBACK_UA;
}

async function fetch115(url, env, range, ua) {
  const h = { 'User-Agent': ua || FALLBACK_UA, Referer: 'https://115.com/', Cookie: env.COOKIE || '' };
  if (range) h.Range = range;
  return fetch(url, { headers: h, redirect: 'follow' });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const c = cors(env);
    const ua = clientUA(request);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: c });

    if (url.pathname === '/ping') {
      return new Response('edge ok · ' + new Date().toISOString(), { headers: { ...c, 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    if (!env.COOKIE) {
      return new Response('worker 还没设置 COOKIE 变量', { status: 500, headers: c });
    }

    // 秒播直连：换一张按浏览器 UA 签名的 master 列表，原样返回（地址已是绝对 CDN 链接）
    if (url.pathname === '/d.m3u8') {
      const pc = url.searchParams.get('pc') || '';
      if (!/^[a-z0-9]+$/i.test(pc)) return new Response('bad pc', { status: 400, headers: c });
      try {
        const r = await fetch115('https://webapi.115.com/files/video?pickcode=' + encodeURIComponent(pc), env, null, ua);
        const j = await r.json();
        if (!j || j.state !== true || !j.video_url) return new Response('取播放地址失败', { status: 502, headers: c });
        const m = await fetch115(j.video_url, env, null, ua);
        if (!m.ok) return new Response('播放列表 ' + m.status, { status: 502, headers: c });
        const txt = await m.text();
        return new Response(directList(txt, j.video_url, url.searchParams.get('q') || ''), {
          headers: { ...c, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' },
        });
      } catch (e) { return new Response('直连取流失败：' + String(e), { status: 502, headers: c }); }
    }

    // 兼容代理：主播放列表 ?pc=pickcode
    if (url.pathname === '/v.m3u8') {
      const pc = url.searchParams.get('pc') || '';
      if (!/^[a-z0-9]+$/i.test(pc)) return new Response('bad pc', { status: 400, headers: c });
      const r = await fetch115('https://webapi.115.com/files/video?pickcode=' + encodeURIComponent(pc), env, null, ua);
      if (!r.ok) return new Response('115 api ' + r.status, { status: 502, headers: c });
      const j = await r.json();
      if (!j || j.state !== true || !j.video_url) return new Response('取播放地址失败', { status: 502, headers: c });
      const m = await fetch115(j.video_url, env, null, ua);
      const txt = await m.text();
      return new Response(rewrite(txt, j.video_url, pc, url.origin), {
        headers: { ...c, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' },
      });
    }

    // 兼容代理：子列表 ?u=<绝对地址>
    if (url.pathname === '/l.m3u8') {
      const u = url.searchParams.get('u') || '';
      if (!is115(u)) return new Response('bad url', { status: 400, headers: c });
      const r = await fetch115(u, env, null, ua);
      if (!r.ok) return new Response('upstream ' + r.status, { status: 502, headers: c });
      const txt = await r.text();
      return new Response(rewrite(txt, u, url.searchParams.get('pc') || '', url.origin), {
        headers: { ...c, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' },
      });
    }

    // 兼容代理：分片 ?u=<绝对地址>
    if (url.pathname === '/s') {
      const u = url.searchParams.get('u') || '';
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

    return new Response('115-yingshiku edge worker', { headers: c });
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
      out.push(line);
      continue;
    }
    if (s && !s.startsWith('#')) { out.push(abs(s)); continue; }
    out.push(line);
  }
  return out.join('\n');
}

// 兼容代理：把所有子列表 / 分片都改回 Worker，浏览器只连 Worker
function rewrite(txt, baseUrl, pc, origin) {
  const master = /#EXT-X-STREAM-INF/.test(txt);
  const base = new URL(baseUrl);
  return txt.split('\n').map((line) => {
    const s = line.trim();
    if (!s) return line;
    // 115 的 master 列表把音轨单独放在 #EXT-X-MEDIA:...URI="..." 里。
    // 以前「# 开头一律跳过」会让浏览器直连 cpats01.115.com（没 Cookie + 跨域）→ audioTrackLoadError
    if (s.startsWith('#EXT-X-MEDIA') && /URI="[^"]+"/.test(s)) {
      return line.replace(/URI="([^"]+)"/, (m0, uri) => {
        let a;
        try { a = new URL(uri, base).href; } catch (e) { return m0; }
        return `URI="${origin}/l.m3u8?pc=${encodeURIComponent(pc)}&u=${encodeURIComponent(a)}"`;
      });
    }
    if (s.startsWith('#')) return line;
    const a = new URL(s, base).href;
    return master
      ? `${origin}/l.m3u8?pc=${encodeURIComponent(pc)}&u=${encodeURIComponent(a)}`
      : `${origin}/s?u=${encodeURIComponent(a)}`;
  }).join('\n');
}
