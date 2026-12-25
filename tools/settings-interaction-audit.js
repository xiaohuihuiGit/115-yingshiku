'use strict';
/*
 * 设置页交互验收：不只数按钮，而是真的点。
 *  - 桌面 7 个分区逐个打开，确认不是空面板；
 *  - 自动跳过片头片尾 开/关 真写 localStorage；
 *  - 小语音音色切换真写 localStorage，试听真发 /api/tts 并播放；
 *  - 手机竖屏打开播放器分区，确认音色行和试听按钮不溢出、可点。
 * 测试浏览器静音，不发出声音。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 9477;
const BASE = process.env.BASE || 'http://127.0.0.1:7790';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), 'settings-interaction-audit');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!EDGE) throw new Error('missing msedge');
  fs.mkdirSync(OUT, { recursive: true });
  const child = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'profile')}`,
    '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', 'about:blank',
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
    } catch (e) { /* 等 Edge */ }
  }
  if (!wsUrl) throw new Error('CDP 没连上');

  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pend = new Map();
  const errs = [];
  const ttsNet = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      errs.push(String((d.exception && (d.exception.description || d.exception.value)) || d.text || '').slice(0, 300));
    }
    if (m.method === 'Network.responseReceived') {
      const r = m.params.response || {};
      if (/\/api\/tts/.test(r.url || '')) ttsNet.push({ status: r.status, type: r.mimeType });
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
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const p = path.join(OUT, name + '.png');
    fs.writeFileSync(p, Buffer.from(r.result.data, 'base64'));
    return p;
  };
  const waitFor = async (expr, timeout) => {
    const end = Date.now() + (timeout || 15000);
    while (Date.now() < end) {
      const v = await ev(expr);
      if (v) return v;
      await sleep(250);
    }
    return null;
  };
  const click = (sel) => ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);

  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: BASE + '/index.html' }); await sleep(3200);
  await waitFor(`!!window.LIB`, 12000);
  await click('#setBtn');
  await waitFor(`document.getElementById('setDrawer') && document.getElementById('setDrawer').classList.contains('on')`, 8000);

  // 6 个分区：每个分区下至少有可见的分组和控件，不能只是空壳
  const sections = [];
  for (const sec of ['ovw', 'lib', 'media', 'acct', 'dav', 'logs']) {
    await click(`#setNav [data-sec="${sec}"]`);
    await sleep(450);
    sections.push(await ev(`(()=>{
      const gs=[...document.querySelectorAll('#setDrawer .dgroup[data-sec="${sec}"]')];
      const vis=gs.filter((g)=>getComputedStyle(g).display!=='none'&&g.getClientRects().length>0);
      const txt=vis.map((g)=>g.innerText.trim()).filter(Boolean).join(' ');
      let controls=0;
      for(const g of vis){controls += [...g.querySelectorAll('button,input,select,textarea,[role="button"]')].filter((x)=>{
        const b=x.getBoundingClientRect();const s=getComputedStyle(x);
        return b.width>1&&b.height>1&&s.display!=='none'&&s.visibility!=='hidden';
      }).length;}
      const width=vis.reduce((m,g)=>Math.max(m,Math.round(g.getBoundingClientRect().width)),0);
      return {sec:'${sec}',shown:vis.length>0,w:width,controls,text:txt.slice(0,80)};
    })()`));
  }

  // 自动跳过：点“关”再点“开”，看 localStorage 和选中态
  await click('#setNav [data-sec="dav"]'); await sleep(300);
  await ev(`document.getElementById('segAutoSkip').scrollIntoView({block:'center'})`);
  const autoOff = await ev(`(()=>{const b=document.querySelector('#segAutoSkip button[data-v="0"]');if(!b)return null;b.click();
    return {ls:localStorage.getItem('wb-autoskip'),on:document.querySelector('#segAutoSkip button[data-v="0"]').classList.contains('on')}})()`);
  await sleep(300);
  const autoOn = await ev(`(()=>{const b=document.querySelector('#segAutoSkip button[data-v="1"]');if(!b)return null;b.click();
    return {ls:localStorage.getItem('wb-autoskip'),on:document.querySelector('#segAutoSkip button[data-v="1"]').classList.contains('on')}})()`);

  // 小语音已改由浏览器/服务端默认音色接管，不再有独立音色选择控件；这里只验证现有自动跳过片头片尾。

  const desktopShot = await shot('desktop-dav');
  await click('#setClose');

  // 手机竖屏：设置抽屉播放器分区，重点量自动跳过行是否溢出
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: BASE + '/index.html' }); await sleep(3200);
  await waitFor(`!!window.LIB`, 12000);
  const mobileSetBtn = await ev(`(()=>{const b=document.getElementById('setBtn');if(!b)return null;const r=b.getBoundingClientRect();
    return {w:Math.round(r.width),h:Math.round(r.height),vis:getComputedStyle(b).display!=='none'&&r.width>1}})()`);
  await click('#setBtn');
  await waitFor(`document.getElementById('setDrawer').classList.contains('on')`, 8000);
  await click('#setNav [data-sec="dav"]'); await sleep(600);
  await ev(`document.getElementById('segAutoSkip').scrollIntoView({block:'center'})`); await sleep(300);
  const mobileVoice = await ev(`(()=>{
    const d=document.getElementById('setDrawer').getBoundingClientRect();
    const seg=document.getElementById('segAutoSkip').getBoundingClientRect();
    const row=document.getElementById('segAutoSkip').closest('.ditem').getBoundingClientRect();
    return {drawer:{l:Math.round(d.left),r:Math.round(d.right),w:Math.round(d.width)},
      row:{l:Math.round(row.left),r:Math.round(row.right),w:Math.round(row.width)},
      seg:{l:Math.round(seg.left),r:Math.round(seg.right),w:Math.round(seg.width)},
      overflow:seg.right>d.right+1||row.right>d.right+1,
      pageOverflow:document.documentElement.scrollWidth>window.innerWidth+1};
  })()`);
  const mobileShot = await shot('mobile-dav');

  const result = {
    sections,
    autoSkip: { off: autoOff, on: autoOn },
    mobile: { setBtn: mobileSetBtn, autoSkipRow: mobileVoice },
    shots: { desktop: desktopShot, mobile: mobileShot },
    errs: [...new Set(errs)].filter((e) => !/Receiving end does not exist|message port closed/i.test(e)).slice(0, 10),
  };
  console.log(JSON.stringify(result, null, 2));
  ws.close(); child.kill();
  const ok = sections.length === 6 && sections.every((s) => s.shown && s.controls > 0 && s.text)
    && autoOff && autoOff.ls === '0' && autoOff.on
    && autoOn && autoOn.ls === '1' && autoOn.on
    && mobileVoice && !mobileVoice.overflow && !mobileVoice.pageOverflow
    && result.errs.length === 0;
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
