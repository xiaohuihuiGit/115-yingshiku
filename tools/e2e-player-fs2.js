'use strict';
// 手机全屏体检（横屏 + 竖屏）：量 pwrap/pstage/video，并试「画面 铺满」这个开关
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 9453;
const BASE = 'http://127.0.0.1:7788';
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), '115-player-fs3');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const child = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(OUT, 'profile')}`, '--no-first-run', '--disable-gpu', '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(500);
    try {
      const list = await new Promise((res, rej) => http.get(`http://127.0.0.1:${PORT}/json/list`, (r) => { let s = ''; r.on('data', (d) => s += d); r.on('end', () => res(JSON.parse(s))); }).on('error', rej));
      const p = list.find((t) => t.type === 'page'); if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (e) { /* 等 */ }
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (method, params) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable');

  const box = `(el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; }`;
  const measure = `(() => {
    const b = ${box}; const q = (s) => document.querySelector(s); const v = q('video');
    return { iw: innerWidth, ih: innerHeight, full: !!document.fullscreenElement,
      cls: q('#pWrap') ? q('#pWrap').className : '',
      head: b(q('.phead')), ctl: b(q('#pCtl')), seek: b(q('#pSeek')),
      pwrap: b(q('#pWrap')), pstage: b(q('#pStage') || q('.pstage')), video: b(v),
      fsbtn: (() => { const f = q('#pFs'); if (!f) return null; const s = getComputedStyle(f, '::after'); const r = f.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), ws: s.whiteSpace, fs: s.fontSize, content: s.content, disp: s.display }; })(),
      fit: v ? getComputedStyle(v).objectFit : '', vw: v ? v.videoWidth : 0, vh: v ? v.videoHeight : 0 };
  })()`;

  async function openPlayer(w, h) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Page.navigate', { url: `${BASE}/?fs=${Date.now()}` });
    await sleep(3000);
    await ev(`(() => { const c = document.querySelector('#library .pcard') || document.querySelector('.pcard'); if (c) c.click(); return 1; })()`);
    await sleep(1200);
    await ev(`(() => { const b = document.querySelector('#dPlay'); if (b) b.click(); return 1; })()`);
    await sleep(2600);
  }

  // ---------- 横屏 ----------
  await openPlayer(844, 390);
  console.log('横屏 点全屏前', JSON.stringify(await ev(measure)));
  await ev(`(() => { document.querySelector('#pFs').click(); return 1; })()`);
  await sleep(1500);
  console.log('横屏 点全屏后', JSON.stringify(await ev(measure)));
  const s1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'land-contain.png'), Buffer.from(s1.result.data, 'base64'));

  // 铺满
  await ev(`(() => { document.querySelector('#pMore').click(); return 1; })()`);
  await sleep(400);
  await ev(`(() => { document.querySelector('#pmsFit').click(); return 1; })()`);
  await sleep(600);
  console.log('横屏 铺满后', JSON.stringify(await ev(measure)));
  const s2 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'land-cover.png'), Buffer.from(s2.result.data, 'base64'));

  // ---------- 竖屏 ----------
  await ev(`(() => { document.querySelector('#pFs').click(); return 1; })()`);   // 先退出
  await sleep(500);
  await openPlayer(390, 844);
  console.log('竖屏 点全屏前', JSON.stringify(await ev(measure)));
  await ev(`(() => { document.querySelector('#pFs').click(); return 1; })()`);
  await sleep(1500);
  console.log('竖屏 点全屏后', JSON.stringify(await ev(measure)));
  const s3 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'portrait-fs.png'), Buffer.from(s3.result.data, 'base64'));
  console.log('OUT:' + OUT);
  try { child.kill(); } catch (e) { /* 忽略 */ }
  process.exit(0);
})();
