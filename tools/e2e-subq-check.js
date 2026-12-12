'use strict';
// 设置页「字幕自动补全」面板验收：打开设置抽屉，看开关/状态/按钮是否真的在、文案是否真实
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 9463;
const BASE = 'http://127.0.0.1:7788';
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), '115-subq-check');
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
    } catch (e) {}
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0; const pending = new Map(); const errs = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') errs.push(String(m.params.exceptionDetails.text || '').slice(0, 120));
  });
  const send = (method, params) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: `${BASE}/?q=${Date.now()}` });
  await sleep(3500);
  console.log('owner：' + await ev('String(!!window.IS_OWNER)'));
  await ev(`(() => { const b=document.querySelector('#setBtn'); if(b) b.click(); return 1; })()`);
  await sleep(1500);
  console.log('抽屉：' + JSON.stringify(await ev(`(() => { const d=document.querySelector('#setDrawer'); return d? {on:d.classList.contains('on'), open:d.getBoundingClientRect().width}:null; })()`)));
  console.log('面板：' + JSON.stringify(await ev(`(() => {
    const g=document.querySelector('#subqGroup'); if(!g) return {miss:1};
    const b=g.getBoundingClientRect();
    return { vis: b.width>0 && b.height>0, rect:{x:Math.round(b.left),y:Math.round(b.top),w:Math.round(b.width),h:Math.round(b.height)},
      on:[...g.querySelectorAll('#segSubq button')].map(x=>x.textContent+(x.classList.contains('on')?'(选中)':'')),
      state:(document.querySelector('#subqState')||{}).textContent||'', tip:(document.querySelector('#subqTip')||{}).textContent||'',
      btn:(document.querySelector('#subqFill')||{}).textContent||'' };
  })()`)));
  const s = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  fs.writeFileSync(path.join(OUT, 'settings-subq.png'), Buffer.from(s.result.data, 'base64'));
  // 点一下「补全库里缺字幕的片」，看它是否真的排队（接口返回要有 queue 数）
  const click = await ev(`(async () => {
    const b=document.querySelector('#subqFill'); if(!b) return 'no-btn';
    b.click();
    await new Promise(r=>setTimeout(r,2500));
    return (document.querySelector('#subqState')||{}).textContent||'';
  })()`);
  console.log('点补全后状态：' + click);
  await sleep(1000);
  const s2 = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  fs.writeFileSync(path.join(OUT, 'settings-subq2.png'), Buffer.from(s2.result.data, 'base64'));
  console.log('JS 错误：' + JSON.stringify(errs));
  console.log('截图：' + OUT);
  ws.close(); child.kill();
  process.exit(0);
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
