'use strict';
// 手机横屏播放器体检：量 .pwrap/.pstage/video 的实际盒子，并点一次「全屏」看有没有真进全屏
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 9451;
const BASE = 'http://127.0.0.1:7788';
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), '115-player-fs');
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
    } catch (e) { /* 等待 */ }
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (method, params) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const clickAt = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const clickSel = async (sel) => {
    const box = await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    if (!box) throw new Error('找不到 ' + sel);
    await clickAt(box.x, box.y);
  };
  await send('Runtime.enable'); await send('Page.enable');

  await send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Page.navigate', { url: BASE + '/?fs=' + Date.now() });
  await sleep(3200);
  const dbg = await ev(`(() => ({
    cards: document.querySelectorAll('#library .pcard').length,
    allCards: document.querySelectorAll('.pcard').length,
    dPlay: !!document.querySelector('#dPlay'),
    logged: !!document.querySelector('#loginBox, .login-wrap'),
    body: document.body.className,
    url: location.href
  }))()`);
  console.log('页面状态', JSON.stringify(dbg));
  await ev(`(() => { const c = document.querySelector('#library .pcard') || document.querySelector('.pcard'); if (c) c.click(); return 1; })()`);
  await sleep(1400);
  await ev(`(() => { const b = document.querySelector('#dPlay'); if (b) b.click(); return 1; })()`);
  await sleep(3000);

  const before = await ev(`(() => {
    const q = (s) => document.querySelector(s);
    const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
    const v = q('video');
    return { iw: innerWidth, ih: innerHeight, full: !!document.fullscreenElement,
      pwrap: box(q('#pWrap')), pstage: box(q('.pstage')), video: box(v),
      cls: q('#pWrap') ? q('#pWrap').className : '' };
  })()`);
  console.log('点全屏前', JSON.stringify(before));
  const shot1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'landscape-before.png'), Buffer.from(shot1.result.data, 'base64'));

  await clickSel('#pFs');
  await sleep(2200);
  const after = await ev(`(() => {
    const q = (s) => document.querySelector(s);
    const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
    const v = q('video');
    return { iw: innerWidth, ih: innerHeight, full: !!document.fullscreenElement,
      fsEl: document.fullscreenElement ? document.fullscreenElement.id || document.fullscreenElement.className : '',
      pwrap: box(q('#pWrap')), pstage: box(q('.pstage')), video: box(v),
      cls: q('#pWrap') ? q('#pWrap').className : '', htmlCls: document.documentElement.className,
      fit: v ? getComputedStyle(v).objectFit : '', vw: v ? v.videoWidth : 0, vh: v ? v.videoHeight : 0 };
  })()`);
  console.log('点全屏后', JSON.stringify(after));
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'landscape-after.png'), Buffer.from(shot2.result.data, 'base64'));
  console.log('OUT:' + OUT);
  try { child.kill(); } catch (e) { /* 忽略 */ }
  process.exit(0);
})();
