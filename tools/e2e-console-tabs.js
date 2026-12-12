'use strict';
// 逐个点控制台日志页签，确认四个来源都能出内容
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 9445;
const BASE = 'http://127.0.0.1:7788';
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const dir = path.join(os.tmpdir(), '115-console-tabs');
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(dir, 'profile')}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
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
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 950, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: BASE + '/console.html?tabs=1' });
  await sleep(2500);
  const errs = await ev('window.__errs || null');
  for (const tab of ['run', 'access', 'account', 'player']) {
    await ev(`document.querySelector('#logTabs button[data-log="${tab}"]').click(); 1`);
    await sleep(1500);
    const r = await ev(`(() => {
      const rows = document.querySelectorAll('#logBox .lg');
      const first = rows[0] ? rows[0].textContent.replace(/\\s+/g,' ').slice(0, 90) : '';
      const foot = document.querySelector('#logFoot').textContent;
      const stat = document.querySelector('#logStats').textContent;
      return { n: rows.length, first, foot, stat };
    })()`);
    console.log(tab, JSON.stringify(r));
  }
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(path.join(dir, 'tabs.png'), Buffer.from(shot.result.data, 'base64'));
  console.log('shot:' + path.join(dir, 'tabs.png'), 'errs:' + JSON.stringify(errs));
  try { child.kill(); } catch (e) { /* 忽略 */ }
  process.exit(0);
})();
