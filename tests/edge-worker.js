'use strict';
// edge/worker.js 的调用者鉴权测试：没有签名、签名错、过期、换地址都必须拒绝。
// 用本地 sign 模块签地址，再交给 Worker 校验，顺便保证两边的 canonical 规则没有漂移。
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const ES = require('../lib/edge-sign');

const KEY = 'edge-test-key-0123456789abcdef0123456789abcdef';
const BASE = 'https://edge.example';
const NOW = Math.floor(Date.now() / 1000);
let worker;

function urlFor(pathname, params, ttl, now) {
  return ES.signUrl(BASE, pathname, params, KEY, ttl, now);
}

function mockFetch() {
  const calls = [];
  const old = global.fetch;
  global.fetch = async (u) => {
    const s = String(u);
    calls.push(s);
    if (s.includes('webapi.115.com/files/video')) {
      const vu = s.includes('pickcode=missingaudio') ? 'https://cdn.115.com/audio-missing.m3u8' : 'https://cdn.115.com/master.m3u8';
      return new Response(JSON.stringify({ state: true, video_url: vu }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (s === 'https://cdn.115.com/audio-missing.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=15000000,RESOLUTION=720x540,AUDIO="Audio-Group",NAME="YH"\nhttps://cdn.115.com/missing.m3u8\n', { status: 200 });
    }
    if (s.startsWith('https://cdn.115.com/master.m3u8')) {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=7500000,RESOLUTION=3840x2160\nhttps://cdn.115.com/4k/index.m3u8\n', { status: 200 });
    }
    if (s === 'https://cdn.115.com/4k/index.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nhttps://cdn.115.com/4k/0001.ts\n', { status: 200 });
    }
    if (s === 'https://cdn.115.com/4k/0001.ts') {
      return new Response('TS', { status: 200, headers: { 'content-type': 'video/mp2t', 'content-length': '2' } });
    }
    if (s === 'https://cdn.115.com/redir.m3u8') {
      return new Response('', { status: 302, headers: { location: 'https://evil.example/x.m3u8' } });
    }
    if (s.startsWith('https://evil.example/')) {
      return new Response('should not request', { status: 500 });
    }
    throw new Error('unexpected fetch: ' + s);
  };
  return { calls, restore: () => { global.fetch = old; } };
}

(async () => {
  // Node 18 没有 globalThis.crypto，Worker 里的 crypto.subtle 需要补上；Node 22 已有只读 getter，不能硬赋值。
  if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;
  worker = (await import(pathToFileURL(path.join(__dirname, '..', 'edge', 'worker.js')).href)).default;
  const env = { COOKIE: 'UID=1; CID=2', EDGE_KEY: KEY, ALLOW: '*' };

  // 1) 没配 EDGE_KEY：fail closed，不碰 115
  let m = mockFetch();
  let r = await worker.fetch(new Request(urlFor('/d.m3u8', { pc: 'abc' }, 600, NOW)), { COOKIE: 'x' });
  assert.strictEqual(r.status, 503);
  assert.strictEqual(m.calls.length, 0);
  m.restore();

  // 2) 没有签名 / 签名错 / 链接过期
  r = await worker.fetch(new Request(BASE + '/d.m3u8?pc=abc'), env);
  assert.strictEqual(r.status, 401);
  r = await worker.fetch(new Request(BASE + '/d.m3u8?pc=abc&e=' + (NOW + 600) + '&sig=bad'), env);
  assert.strictEqual(r.status, 403);
  r = await worker.fetch(new Request(urlFor('/d.m3u8', { pc: 'abc' }, 10, NOW - 3600)), env);
  assert.strictEqual(r.status, 401);

  // 3) 有效直连：只签一次，返回 115 绝对地址
  m = mockFetch();
  r = await worker.fetch(new Request(urlFor('/d.m3u8', { pc: 'abc' }, 600, NOW)), env);
  assert.strictEqual(r.status, 200);
  const direct = await r.text();
  assert.ok(direct.includes('https://cdn.115.com/4k/index.m3u8'), '直连列表应保留 115 绝对地址');
  m.restore();

  // 3.1) 115 单音轨 master 悬空 AUDIO="Audio-Group"：必须去掉，否则手机原生 HLS 无声
  m = mockFetch();
  r = await worker.fetch(new Request(urlFor('/d.m3u8', { pc: 'missingaudio' }, 600, NOW)), env);
  assert.strictEqual(r.status, 200);
  const oneAudio = await r.text();
  assert.ok(!/\bAUDIO=/.test(oneAudio), '没有 #EXT-X-MEDIA 对应音轨组时必须去掉悬空 AUDIO 声明');
  assert.ok(oneAudio.includes('RESOLUTION=720x540'), '画质属性不能误删');
  assert.ok(oneAudio.includes('https://cdn.115.com/missing.m3u8'), '子列表地址应保留');
  m.restore();

  // 4) 兼容代理：主列表里的子地址必须重新签成 Worker 地址
  m = mockFetch();
  r = await worker.fetch(new Request(urlFor('/v.m3u8', { pc: 'abc' }, 600, NOW)), env);
  assert.strictEqual(r.status, 200);
  const proxied = await r.text();
  assert.ok(proxied.includes('/l.m3u8?pc=abc&u='), '子列表应指回 Worker');
  assert.ok(proxied.includes('sig='), '子列表应带签名');
  const child = proxied.split('\n').find((x) => x.startsWith('https://edge.example/l.m3u8'));
  assert.ok(child, '应能拿到子列表地址');
  r = await worker.fetch(new Request(child), env);
  assert.strictEqual(r.status, 200);
  const media = await r.text();
  assert.ok(media.includes('/s?u='), '分片应指回 Worker');
  assert.ok(media.includes('sig='), '分片应带签名');
  const seg = media.split('\n').find((x) => x.startsWith('https://edge.example/s'));
  assert.ok(seg, '应能拿到分片地址');
  r = await worker.fetch(new Request(seg, { headers: { Range: 'bytes=0-1' } }), env);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(await r.text(), 'TS');
  m.restore();

  // 4.1) 选 115 音轨：audio 必须参与签名，并落到上游 m3u8 的 audio_track
  m = mockFetch();
  r = await worker.fetch(new Request(urlFor('/v.m3u8', { pc: 'abc', audio: '1' }, 600, NOW)), env);
  assert.strictEqual(r.status, 200);
  assert.ok(m.calls.some((x) => x === 'https://cdn.115.com/master.m3u8?audio_track=1'), '应带上游 audio_track=1');
  m.restore();

  // 5) 签名有效但目标不是 115：仍要被域名白名单挡住
  m = mockFetch();
  r = await worker.fetch(new Request(urlFor('/l.m3u8', { pc: 'abc', u: 'https://evil.example/x.m3u8' }, 600, NOW)), env);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(m.calls.length, 0);
  m.restore();

  // 5.1) 115 的 3xx 跳去外部域名：不能带着 Cookie 跟过去
  m = mockFetch();
  r = await worker.fetch(new Request(urlFor('/l.m3u8', { pc: 'abc', u: 'https://cdn.115.com/redir.m3u8' }, 600, NOW)), env);
  assert.strictEqual(r.status, 502);
  assert.ok(!m.calls.some((x) => x.startsWith('https://evil.example/')), '不能请求外部跳转地址');
  m.restore();

  // 5.2) 非 GET/HEAD 一律 405
  r = await worker.fetch(new Request(urlFor('/d.m3u8', { pc: 'abc' }, 600, NOW), { method: 'POST' }), env);
  assert.strictEqual(r.status, 405);

  // 6) 签名后的 q / _ 只是播放器附加参数，不应影响校验
  m = mockFetch();
  const directUrl = urlFor('/d.m3u8', { pc: 'abc' }, 600, NOW) + '&q=low&_=' + Date.now();
  r = await worker.fetch(new Request(directUrl), env);
  assert.strictEqual(r.status, 200);
  m.restore();

  // 6.1) 重复 pc / u 必须拒绝，不能让校验取值和业务取值分开
  m = mockFetch();
  const dupPc = urlFor('/d.m3u8', { pc: 'abc' }, 600, NOW) + '&pc=B';
  r = await worker.fetch(new Request(dupPc), env);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(m.calls.length, 0);
  m.restore();

  m = mockFetch();
  const dupU = urlFor('/l.m3u8', { pc: 'abc', u: 'https://cdn.115.com/master.m3u8' }, 600, NOW) + '&u=https://evil.example/x.m3u8';
  r = await worker.fetch(new Request(dupU), env);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(m.calls.length, 0);
  m.restore();

  // 6.2) 未签名的额外参数直接拒绝
  m = mockFetch();
  const unknownParam = urlFor('/d.m3u8', { pc: 'abc' }, 600, NOW) + '&x=1';
  r = await worker.fetch(new Request(unknownParam), env);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(m.calls.length, 0);
  m.restore();

  // 6.3) 调换重复参数顺序仍然拒绝；篡改已签名 pc 必须 403
  m = mockFetch();
  const swappedDup = urlFor('/d.m3u8', { pc: 'A' }, 600, NOW).replace('pc=A', 'pc=B&pc=A');
  r = await worker.fetch(new Request(swappedDup), env);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(m.calls.length, 0);

  const tampered = urlFor('/d.m3u8', { pc: 'abc' }, 600, NOW).replace('pc=abc', 'pc=B');
  r = await worker.fetch(new Request(tampered), env);
  assert.strictEqual(r.status, 403);
  assert.strictEqual(m.calls.length, 0);
  m.restore();

  // 7) ping 不泄露 Cookie；没密钥时明确标记 auth missing
  r = await worker.fetch(new Request(BASE + '/ping'), { COOKIE: 'x' });
  assert.strictEqual(r.status, 200);
  assert.ok((await r.text()).includes('auth missing'));

  console.log('edge-worker ok');
})().catch((e) => { console.error(e); process.exit(1); });
