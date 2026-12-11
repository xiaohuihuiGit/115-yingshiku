'use strict';
// 长跑观察工具：按固定间隔轮询几个只读接口，记录首字节延迟、状态码和失败原因，
// 结束后给出 p50 / p95 / 最大值和错误日志增长量。
//
// 只发 GET，不改数据、不重启服务，可以和正在播放的服务同时跑。
// 用法：
//   node tools/soak.js                     默认 30 分钟，10 秒一次
//   node tools/soak.js --minutes=60 --interval=5
//   node tools/soak.js --base=http://127.0.0.1:7788
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

function argOf(name, def) {
  const hit = process.argv.find((a) => a.indexOf('--' + name + '=') === 0);
  return hit ? hit.slice(name.length + 3) : def;
}

const BASE = String(argOf('base', 'http://127.0.0.1:7788')).replace(/\/+$/, '');
const MINUTES = Number(argOf('minutes', '30'));
const INTERVAL = Math.max(1, Number(argOf('interval', '10')));
const PATHS = ['/', '/api/status', '/api/tasks'];
const LOG_DIR = path.join(__dirname, '..', 'data', 'logs');
const OUT_DIR = path.join(__dirname, '..', 'data', 'soak');

function errLogBytes() {
  try {
    const files = fs.readdirSync(LOG_DIR).filter((f) => f.endsWith('.err.log')).sort();
    return files.reduce((n, f) => n + fs.statSync(path.join(LOG_DIR, f)).size, 0);
  } catch (e) {
    return 0;
  }
}

function hit(url) {
  return new Promise((resolve) => {
    const started = Date.now();
    const lib = url.indexOf('https:') === 0 ? https : http;
    const req = lib.get(url, { timeout: 10000 }, (res) => {
      res.resume();
      res.on('end', () => resolve({ url, ms: Date.now() - started, code: res.statusCode }));
    });
    req.on('timeout', () => { req.destroy(new Error('超时 10s')); });
    req.on('error', (e) => resolve({ url, ms: Date.now() - started, code: 0, error: e.message }));
  });
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))];
}

async function main() {
  const endAt = Date.now() + MINUTES * 60 * 1000;
  const rows = [];
  const err0 = errLogBytes();
  console.log('[soak] 目标 ' + BASE + '，每 ' + INTERVAL + 's 一轮，共 ' + MINUTES + ' 分钟；只读 GET，不影响正在播放的服务。');

  let round = 0;
  while (Date.now() < endAt) {
    round++;
    const batch = await Promise.all(PATHS.map((p) => hit(BASE + p)));
    for (const r of batch) {
      rows.push(Object.assign({ t: Date.now(), round }, r));
      if (r.error || r.code >= 500) console.log('[soak] 第 ' + round + ' 轮异常 ' + r.url + ' -> ' + (r.error || r.code));
    }
    const okCount = batch.filter((r) => r.code >= 200 && r.code < 400).length;
    if (round % 6 === 0) console.log('[soak] 第 ' + round + ' 轮：' + okCount + '/' + batch.length + ' 正常，最慢 ' + Math.max.apply(null, batch.map((r) => r.ms)) + 'ms');
    const wait = INTERVAL * 1000 - (Date.now() % (INTERVAL * 1000));
    await new Promise((r) => setTimeout(r, Math.max(1000, wait)));
  }

  const byPath = {};
  for (const p of PATHS) {
    const list = rows.filter((r) => r.url === BASE + p);
    const okList = list.filter((r) => r.code >= 200 && r.code < 400).map((r) => r.ms);
    byPath[p] = {
      requests: list.length,
      ok: okList.length,
      failed: list.length - okList.length,
      p50: pct(okList, 0.5),
      p95: pct(okList, 0.95),
      max: okList.length ? Math.max.apply(null, okList) : 0,
      errors: list.filter((r) => r.error).map((r) => r.error).slice(0, 5),
    };
  }
  const err1 = errLogBytes();
  const report = {
    base: BASE,
    startedAt: rows.length ? rows[0].t : Date.now(),
    finishedAt: Date.now(),
    minutes: MINUTES,
    intervalSec: INTERVAL,
    errLogBytesBefore: err0,
    errLogBytesAfter: err1,
    errLogGrew: err1 - err0,
    byPath,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(OUT_DIR, 'soak-' + stamp + '.json');
  fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');

  console.log('');
  console.log('[soak] 结果（延迟单位 ms）');
  for (const p of PATHS) {
    const r = byPath[p];
    console.log('  ' + p.padEnd(14) + ' 请求 ' + String(r.requests).padStart(4)
      + '  成功 ' + String(r.ok).padStart(4)
      + '  p50 ' + String(r.p50).padStart(5)
      + '  p95 ' + String(r.p95).padStart(5)
      + '  max ' + String(r.max).padStart(5));
  }
  console.log('  错误日志增长 ' + report.errLogGrew + ' 字节');
  console.log('[soak] 明细已写入 ' + file);
  if (report.errLogGrew > 0) console.log('[soak] 注意：盯一下 data/logs 里最新的 .err.log，看是不是同一类报错在反复出现。');
}

main().catch((e) => {
  console.error(e && e.stack || e);
  process.exitCode = 1;
});
