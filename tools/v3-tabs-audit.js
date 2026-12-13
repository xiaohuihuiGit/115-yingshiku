'use strict';
/*
 * 3.0 控制台四个正式分区巡检：逐个点开，确认对应面板显示、没有接口 4xx/5xx、没有 JS 异常。
 * 只读，不改设置；服务需已在 7790 跑着。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 9429;
const BASE = process.env.BASE || 'http://127.0.0.1:7788';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), 'v3-tabs-audit');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const child = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'profile')}`,
    '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(400);
    try {
      const list = JSON.parse(await new Promise((res, rej) => http.get(`http://127.0.0.1:${PORT}/json/list`, (r) => {
        let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res(s));
      }).on('error', rej)));
      const p = list.find((t) => t.type === 'page');
      if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (e) { /* 等 Edge 起来 */ }
  }
  if (!wsUrl) throw new Error('CDP 没连上');

  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pend = new Map();
  let errs = [];
  let badApi = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') errs.push(String(m.params.exceptionDetails.text).slice(0, 160));
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errs.push(m.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 160));
    }
    if (m.method === 'Network.responseReceived') {
      const r = m.params.response || {};
      if (Number(r.status) >= 400 && !/favicon\.ico/.test(String(r.url || ''))) {
        badApi.push(r.status + ' ' + String(r.url || '').replace(BASE, ''));
      }
    }
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  const send = (method, params) => new Promise((res) => {
    const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'evaluate failed');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 950, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: BASE + '/v3.html' }); await sleep(3600);

  const panes = ['overview', 'private', 'rec', 'people'];
  const rows = [];
  for (const p of panes) {
    errs = []; badApi = [];
    await ev(`(()=>{const b=document.querySelector('#tabs .tab[data-pane="${p}"]');if(b)b.click();return !!b})()`);
    await sleep(1100);
    const info = await ev(`(()=>{
      const pane=document.getElementById('pane-${p}');
      const visible=[...document.querySelectorAll('.tabpane')].filter(x=>getComputedStyle(x).display!=='none').map(x=>x.id);
      return { pane:!!pane, visible, err:(document.getElementById('err')||{}).textContent||'', textLen:pane?pane.innerText.trim().length:0 };
    })()`);
    rows.push({ pane: p, info, errs: [...new Set(errs)].slice(0, 5), badApi: [...new Set(badApi)].slice(0, 5) });
  }
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'v3-people.png'), Buffer.from(shot.result.data, 'base64'));
  console.log(JSON.stringify({ rows, screenshot: path.join(OUT, 'v3-people.png') }, null, 2));
  ws.close(); child.kill();
  const ok = rows.every((r) => r.info.pane && r.info.visible.includes('pane-' + r.pane) && !r.info.err && !r.errs.length && !r.badApi.length && r.info.textLen > 40);
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });

