'use strict';
// 控制台布局体检：两端量一下有没有横向溢出、卡片留白，并截图
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 9441;
const BASE = 'http://127.0.0.1:7788';
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), '115-console-shot');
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
    } catch (e) { /* 等浏览器起来 */ }
  }
  if (!wsUrl) { console.log('浏览器没起来'); process.exit(1); }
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

  const probe = async (w, h, mobile) => {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
    await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 5 });
    await send('Page.navigate', { url: BASE + '/console.html?check=' + w });
    await sleep(2600);
    const r = await ev(`(() => {
      const de = document.documentElement;
      const out = { w: innerWidth, h: innerHeight, scrollW: de.scrollWidth, bodyScrollW: document.body.scrollWidth, offenders: [] };
      const all = document.querySelectorAll('body *');
      for (const el of all) {
        const b = el.getBoundingClientRect();
        if (b.right > innerWidth + 1 && b.width > 0 && getComputedStyle(el).visibility !== 'hidden') {
          out.offenders.push((el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ').slice(0, 2).join('.') : '')) + ' → ' + Math.round(b.width) + 'px @' + Math.round(b.left));
          if (out.offenders.length > 8) break;
        }
      }
      const cards = [...document.querySelectorAll('.card')].map((c) => {
        const h2 = c.querySelector('h2');
        let bottom = 0;
        for (const ch of c.children) { if (ch === h2) continue; const b = ch.getBoundingClientRect(); bottom = Math.max(bottom, b.bottom); }
        const cb = c.getBoundingClientRect();
        return { t: (h2 ? h2.textContent.trim().slice(0, 12) : '?'), pad: Math.round(cb.bottom - bottom) };
      });
      out.cards = cards;
      const kp = [...document.querySelectorAll('.kpi')].map((k) => Math.round(k.getBoundingClientRect().width));
      out.kpiWidths = kp;
      return out;
    })()`);
    console.log(w + 'x' + h, JSON.stringify(r));
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(OUT, w + 'x' + h + '.png'), Buffer.from(shot.result.data, 'base64'));
  };

  await probe(1440, 1000, false);
  await probe(390, 844, true);
  console.log('OUT:' + OUT);
  try { child.kill(); } catch (e) { /* 忽略 */ }
  process.exit(0);
})();
