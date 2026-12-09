'use strict';
/*
 * subtitle/text 的写出路径（不需要 115、不联外网）
 *
 * 这个 handler 是四参的：它自己 res.writeHead() + res.end()，返回值是 undefined。
 * 搬迁到 lib/routes/subtitles.js 之后，最怕的就是「拿不到 res」或「忘了 return undefined」，
 * 那样请求会挂住或返回两次。这里用假 res 把四条分支钉死：
 *   1) 允许的地址 → 200 + text/vtt，内容经过 toVtt(decodeSub(...))
 *   2) 不允许的地址 → 直接拒，不碰 res
 *   3) 超过 8MB → 拒绝，不写头
 *   4) 只给 pc → 先换成下载地址，再 HLS 取流
 */
const path = require('path');

let pass = 0;
const fails = [];
function ok(cond, label) {
  if (cond) pass++;
  else fails.push(label);
}

// 极简的依赖替身：只实现 handler 用到的形状
const calls = { writeHead: [], end: [], streams: [] };
function fakeRes() {
  return {
    writeHead(code, headers) { calls.writeHead.push([code, headers]); },
    end(body) { calls.end.push(body); },
  };
}

const makeCtx = (opts = {}) => ({
  N: {
    getUrgent: async (url) => (opts.downloadUrl ? { file_url: opts.downloadUrl } : null),
    hlsStream: async (url) => {
      calls.streams.push(url);
      if (opts.streamFail) return { ok: false, status: 404 };
      const buf = opts.buf || Buffer.from('1\n00:00:01,000 --> 00:00:03,000\n你好\n');
      return { ok: true, status: 200, arrayBuffer: async () => buf };
    },
  },
  is115SubUrl: (u) => /^https:\/\/(sub|webapi)\.115\.com\//.test(String(u || '')),
  subStem: (n) => String(n || '').replace(/\.[^.]+$/, ''),
  toVtt: (txt) => 'WEBVTT\n\n' + String(txt).replace(/,/g, '.'),
  decodeSub: (buf) => buf.toString('utf8'),
});

const routes = require(path.join(__dirname, '..', 'lib', 'routes', 'subtitles'))(makeCtx());
const handlerOf = (key) => routes[key];

(async () => {
  // 1) 正常：允许的地址 → 写出 vtt
  {
    calls.writeHead.length = 0; calls.end.length = 0; calls.streams.length = 0;
    const res = fakeRes();
    const u = new URL('http://x/api/subtitle/text?u=' + encodeURIComponent('https://sub.115.com/a.srt'));
    const r = await handlerOf('GET /api/subtitle/text')({ headers: {} }, u, {}, res);
    ok(r === undefined, '正常路径应返回 undefined（不要返回对象，否则会二次响应）');
    ok(calls.writeHead.length === 1 && calls.writeHead[0][0] === 200, '应写 200');
    ok(String(calls.writeHead[0] && calls.writeHead[0][1]['Content-Type']).startsWith('text/vtt'), 'Content-Type 应是 text/vtt');
    ok(calls.end.length === 1 && /^WEBVTT/.test(calls.end[0]), '写出的内容应是 WEBVTT 头');
    ok(calls.end[0].includes('00:00:01.000'), 'SRT 的逗号应已转成点（toVtt 生效）');
  }

  // 2) 不允许的地址 → 拒，不写任何响应
  {
    calls.writeHead.length = 0; calls.end.length = 0;
    const res = fakeRes();
    const u = new URL('http://x/api/subtitle/text?u=' + encodeURIComponent('https://evil.example.com/a.srt'));
    const r = await handlerOf('GET /api/subtitle/text')({ headers: {} }, u, {}, res);
    ok(r && r.ok === false && /不允许/.test(r.msg), '非 115 地址应被拒');
    ok(calls.writeHead.length === 0 && calls.end.length === 0, '拒绝时不应碰 res');
  }

  // 3) 超过 8MB → 拒绝
  {
    calls.writeHead.length = 0; calls.end.length = 0;
    const res = fakeRes();
    const big = Buffer.alloc(8 * 1024 * 1024 + 1, 0x31);
    const bigRoutes = require(path.join(__dirname, '..', 'lib', 'routes', 'subtitles'))(makeCtx({ buf: big }));
    const u = new URL('http://x/api/subtitle/text?u=' + encodeURIComponent('https://sub.115.com/big.srt'));
    const r = await bigRoutes['GET /api/subtitle/text']({ headers: {} }, u, {}, res);
    ok(r && r.ok === false && /太大/.test(r.msg), '超过 8MB 应拒');
    ok(calls.writeHead.length === 0, '超限时不应写头');
  }

  // 4) 只给 pc → 先换下载地址再取流
  {
    calls.writeHead.length = 0; calls.end.length = 0; calls.streams.length = 0;
    const res = fakeRes();
    const dl = 'https://webapi.115.com/files/get?pickcode=abc';
    const pcRoutes = require(path.join(__dirname, '..', 'lib', 'routes', 'subtitles'))(makeCtx({ downloadUrl: dl }));
    const u = new URL('http://x/api/subtitle/text?pc=abc');
    const r = await pcRoutes['GET /api/subtitle/text']({ headers: {} }, u, {}, res);
    ok(r === undefined, 'pc 路径也应直接写响应');
    ok(calls.streams.length === 1 && calls.streams[0] === dl, '应按换来的下载地址取流');
    ok(calls.end.length === 1, '应写出内容');
  }

  // 5) 清单：无 pc → 空列表（不发任何 115 请求）
  {
    const r = await handlerOf('GET /api/subtitle/list')({ headers: {} }, new URL('http://x/api/subtitle/list'), {});
    ok(r && r.ok === true && Array.isArray(r.list) && r.list.length === 0, '无 pc 应回空列表');
  }

  if (fails.length) {
    console.error('subtitle-text FAIL');
    fails.forEach((f) => console.error('  - ' + f));
    process.exit(1);
  }
  console.log('subtitle-text PASS（' + pass + ' 项断言）');
})();
