'use strict';
// 竖屏点「全屏」应转成视觉横屏；横屏点「全屏」应铺满视口
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 9453;
const BASE = 'http://127.0.0.1:7788';
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), '115-player-fs2');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const child = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(OUT, 'profile')}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(500);
    try {
      const list = await new Promise((res, rej) => http.get(`http://127.0.0.1:${PORT}/json/list`, (r) => { let s = ''; r.on('data', (d) => s += d); r.on('end', () => res(JSON.parse(s))); }).on('error', rej));
      const p = list.find((t) => t.type === 'page'); if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (e) { /* 等待 */ }
  }
  const ws = new WebSocket(wsUrl); await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (m, p) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method: m, params: p })); });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300)); return r.result && r.result.result ? r.result.result.value : undefined; };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Page.navigate', { url: BASE + '/?pfs=' + Date.now() });
  await sleep(3200);
  await ev(`(() => { const c = document.querySelector('#library .pcard'); if (c) c.click(); return 1; })()`);
  await sleep(1400);
  await ev(`(() => { const b = document.querySelector('#dPlay'); if (b) b.click(); return 1; })()`);
  await sleep(2800);
  const dump = () => ev(`(() => {
    const q=(s)=>document.querySelector(s), b=(el)=>{ if(!el) return null; const r=el.getBoundingClientRect(); return {x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)}; };
    return { cls:q('#pWrap').className, htmlCls:document.documentElement.className, pwrap:b(q('#pWrap')), stage:b(q('.pstage')), vp:[innerWidth,innerHeight] };
  })()`);
  console.log('竖屏·点前', JSON.stringify(await dump()));
  await ev(`document.querySelector('#pFs').click(); 1`);
  await sleep(2000);
  console.log('竖屏·点后', JSON.stringify(await dump()));
  const s = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'portrait-fs.png'), Buffer.from(s.result.data, 'base64'));
  console.log('OUT:' + OUT);
  try { child.kill(); } catch (e) { /* 忽略 */ }
  process.exit(0);
})();
