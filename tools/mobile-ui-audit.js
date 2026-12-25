'use strict';
/*
 * 手机端巡检：390×844 下网页版不出现 TV 入口、没有横向溢出、继续观看不露脏文件名；
 * 旧版独立页 /tv.html 已下线，确认访问返回 404。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 9430;
const BASE = process.env.BASE || 'http://127.0.0.1:7788';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), 'mobile-ui-audit');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const child = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'profile')}`,
    '--no-first-run', '--disable-gpu', '--hide-scrollbars', 'about:blank',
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
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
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
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  await send('Page.navigate', { url: BASE + '/index.html?mobile=1' }); await sleep(3800);
  const home = await ev(`(()=>{
    const tv=[...document.querySelectorAll('.tv-entry,[data-tv-entry]')].map(x=>({display:getComputedStyle(x).display,vis:!!(x.getClientRects().length)}));
    const sw=document.documentElement.scrollWidth, iw=innerWidth;
    const stack=document.elementsFromPoint(195,740).slice(0,8).map(x=>({tag:x.tagName,cls:String(x.className||'').slice(0,60),txt:(x.innerText||'').replace(/\\s+/g,' ').slice(0,50)}));
    const cont=[...document.querySelectorAll('#recentRow .ccard')].slice(0,6).map(x=>({name:(x.querySelector('.cname')||{}).innerText||'',time:(x.querySelector('.ctime')||{}).innerText||''}));
    return {tv,scrollWidth:sw,innerWidth:iw,overflow:sw>iw+2,stack,cont};
  })()`);
  const shot1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'mobile-home.png'), Buffer.from(shot1.result.data, 'base64'));

  const tvRes = await fetch(BASE + '/tv.html').then((r) => r.status).catch(() => 0);
  const tv = { removed: tvRes >= 400, status: tvRes };

  console.log(JSON.stringify({ home, tv, screenshots: [path.join(OUT, 'mobile-home.png')] }, null, 2));
  ws.close(); child.kill();
  const dirty = home.cont.some((x) => /\.(mkv|mp4|avi|ts|rmvb)$/i.test(x.name + ' ' + x.time) || /Dying|Survive|BluRay|1080p/i.test(x.name + ' ' + x.time));
  const ok = home.tv.every((x) => x.display === 'none' && !x.vis) && !home.overflow && !dirty && tv.removed;
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
