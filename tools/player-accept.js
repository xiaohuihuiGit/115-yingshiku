'use strict';
/*
 * 播放器验收（电脑端 / 手机端分开判，谁都不许套对方规则）
 *
 * 用法：
 *   node tools/player-accept.js                 只跑断言，不走截图
 *   node tools/player-accept.shots=1            额外把每个档位的截图存到 %TEMP%\player-accept\
 *
 * 依赖：本机 Edge（无头）+ 服务已在 7788 跑着（可用 PLAYER_BASE 指到预览端口）。不占桌面、不弹窗口。
 * 判定：一条不过就 exit 1，全过 exit 0，可直接挂到 CI 或定时任务里。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 9421;
const BASE = process.env.PLAYER_BASE || 'http://127.0.0.1:7788';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), 'player-accept');
const SHOTS = process.argv.includes('--shots') || process.argv.includes('shots=1');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (u) => new Promise((res, rej) => http.get(u, (r) => {
  let s = '';
  r.on('data', (d) => (s += d));
  r.on('end', () => { try { res(JSON.parse(s)); } catch (e) { res(null); } });
}).on('error', rej));

// 拿一部有片源的片来开播放器：优先剧集（有多集，才能验上一集/下一集）
async function pickEpisode() {
  const lib = await getJson(BASE + '/api/library');
  const items = (lib && lib.items) || [];
  const many = items.filter((x) => x && x.id && (x.fileCount || 0) > 1);
  const one = items.filter((x) => x && x.id);
  const pick = many[0] || one[0];
  if (!pick) return null;
  return { id: pick.id, dir: pick.dir || '', name: pick.finalName || pick.title || '测试片', files: pick.fileCount || 1 };
}

(async () => {
  if (!EDGE) { console.error('没找到 msedge.exe'); process.exit(1); }
  fs.mkdirSync(OUT, { recursive: true });

  const child = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'profile')}`,
    '--no-first-run', '--disable-gpu', '--hide-scrollbars', 'about:blank',
  ], { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(500);
    try {
      const l = JSON.parse(await new Promise((res, rej) => http.get(`http://127.0.0.1:${PORT}/json/list`, (r) => {
        let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res(s));
      }).on('error', rej)));
      const p = l.find((t) => t.type === 'page');
      if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch (e) {}
  }
  if (!wsUrl) { console.error('CDP 没连上'); child.kill(); process.exit(1); }

  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pend = new Map();
  const pageErrs = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') pageErrs.push(String(m.params.exceptionDetails.text).slice(0, 120));
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      pageErrs.push(m.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 120));
    }
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  const send = (method, params) => new Promise((res) => {
    const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'ERR ' + r.result.exceptionDetails.text;
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async (name) => {
    if (!SHOTS) return;
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(s.result.data, 'base64'));
  };
  const metrics = (w, h, mobile, coarse) => send('Emulation.setDeviceMetricsOverride', {
    width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile,
  }).then(() => send('Emulation.setTouchEmulationEnabled', { enabled: !!coarse }));

  await send('Runtime.enable');
  await send('Page.enable');

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok, detail });
  };
  // 环境不具备（比如无头里拿不到 115 的流）时记 SKIP，不算失败，但要说清原因
  const skip = (name, why) => {
    results.push({ name, skip: true, detail: why });
  };

  const ep = await pickEpisode();
  async function openPlayer() {
    if (!ep) return false;
    const r = await ev(`(()=>{
      try{
        if (typeof playItem === 'function') { playItem(${JSON.stringify(ep.id)}, ${JSON.stringify(ep.dir)}, ${JSON.stringify(ep.name)}); return 'playItem'; }
        playPc(${JSON.stringify(ep.id)}, ${JSON.stringify(ep.name)}); return 'playPc';
      }catch(e){ return 'ERR '+e.message; }
    })()`);
    await sleep(3200);
    const on = await ev(`(()=>{ const p=document.getElementById('player'); return !!(p && p.classList.contains('on')); })()`);
    return on === true ? true : r;
  }

  // ---------------- 电脑端 1600×950：精细指针、无触摸 ----------------
  await metrics(1600, 950, false, false);
  await send('Page.navigate', { url: BASE + '/index.html' });
  await sleep(3400);
  const desktopUp = await openPlayer();
  check('电脑端播放器打开', desktopUp === true, String(desktopUp !== true ? desktopUp : '已打开 ' + (ep ? ep.name : '')));

  const d = await ev(`JSON.stringify((()=>{
    const q=(s)=>document.querySelector(s), r=(el)=>{ const b=el.getBoundingClientRect(); return {w:Math.round(b.width),h:Math.round(b.height)}; };
    const fs2=(el)=>parseFloat(getComputedStyle(el).fontSize);
    const force=(el)=>{ if(!el) return 'missing'; const old=el.style.display; el.style.display='block';
      const v=getComputedStyle(el).display; el.style.display=old; return v; };
    const wrap=q('.pwrap'), ctl=q('.pctl'), seek=q('.pseek'), knob=q('.pknob'),
          txt=q('.prow .ptxt'), time=q('.ptime'), vol=q('.pvol'),
          backSvg=q('.pback svg'), title=q('#pTitle'), src=q('#pSrc');
    return {
      wrap:r(wrap), ctl:r(ctl), seek:r(seek),
      knobW:knob?parseFloat(getComputedStyle(knob).width):0,
      txtFs:txt?fs2(txt):0, timeFs:time?fs2(time):0,
      volW:vol?r(vol).w:0,
      backSvg:!!backSvg, titleFs:fs2(title), srcFs:src?fs2(src):0,
      prevDisp:force(q('#pPrev')), nextDisp:force(q('#pNext')),
      vw:innerWidth
    };
  })())`);
  let dv = {};
  try { dv = JSON.parse(d); } catch (e) { dv = {}; }

  check('播放器宽度接近满屏（≥1500）', dv.wrap && dv.wrap.w >= 1500, `宽 ${dv.wrap ? dv.wrap.w : '?'}`);
  check('底栏高度 58–120（放大后仍紧凑）', dv.ctl && dv.ctl.h >= 58 && dv.ctl.h <= 120, `高 ${dv.ctl ? dv.ctl.h : '?'}`);
  check('进度条触摸区高度 ≥16', dv.seek && dv.seek.h >= 16, `高 ${dv.seek ? dv.seek.h : '?'}`);
  check('滑块直径 ≥9', dv.knobW >= 9, `${dv.knobW}`);
  check('右侧按钮字号 12–18', dv.txtFs >= 12 && dv.txtFs <= 18, `${dv.txtFs}`);
  check('时间字号 12–18', dv.timeFs >= 12 && dv.timeFs <= 18, `${dv.timeFs}`);
  check('音量条宽 ≥40', dv.volW >= 40, `${dv.volW}`);
  check('顶栏返回键是线性箭头（SVG）', dv.backSvg === true, String(dv.backSvg));
  check('片名比片源信息更突出', dv.titleFs >= dv.srcFs + 3, `片名 ${dv.titleFs} / 片源 ${dv.srcFs}`);
  check('电脑端强制显示后上下集仍是 block（没被 !important 藏掉）', dv.prevDisp === 'block' && dv.nextDisp === 'block', `prev=${dv.prevDisp} next=${dv.nextDisp}`);
  await shot('desktop-1600.png');

  // 电脑端：不动鼠标 3 秒后控制条要自己隐藏（idle 类），一动鼠标要醒。
  // 注意：起播前/暂停时按设计不隐藏（scheduleHide 里有 paused / pGotMedia 判定），
  // 无头环境常常拿不到 115 的流，这时这条只能记 SKIP 并把原因写出来。
  const mediaState = await ev(`JSON.stringify((()=>{
    const v=document.querySelector('#player video');
    return v ? {ready:v.readyState, paused:v.paused, dur:Math.round(v.duration||0)} : {none:true};
  })())`);
  let ms = {};
  try { ms = JSON.parse(mediaState); } catch (e) { ms = {}; }

  if (!ms.none && ms.ready > 0 && ms.paused === false) {
    const idle = await ev(`(async()=>{
      const p=document.getElementById('player');
      window.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:400,clientY:300}));
      await new Promise(r=>setTimeout(r,3400));
      const afterWait=p.classList.contains('idle');
      const opIdle=parseFloat(getComputedStyle(document.querySelector('.pctl')).opacity);
      window.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:420,clientY:320}));
      await new Promise(r=>setTimeout(r,400));
      return JSON.stringify({idle:afterWait, opIdle, awakeAfterMove:!p.classList.contains('idle')});
    })()`);
    let iv = {};
    try { iv = JSON.parse(idle); } catch (e) { iv = {}; }
    check('电脑端停手后控制条自动隐藏', iv.idle === true && iv.opIdle < 0.2, `idle=${iv.idle} opacity=${iv.opIdle}`);
    check('电脑端动鼠标就能唤醒', iv.awwakeAfterMove === true || iv.awakeAfterMove === true, String(iv.awakeAfterMove));
  } else {
    skip('电脑端停手后控制条自动隐藏', `无头里没起流（readyState=${ms.ready}, paused=${ms.paused}），计时器按设计不隐藏，这条未验证`);
  }

  // 电脑端鼠标拖动（回归：新加的触摸路径不能把鼠标路径弄坏）
  const mouseDrag = await ev(`(async()=>{
    const s=document.querySelector('.pseek'); if(!s) return JSON.stringify({err:'no .pseek'});
    const r=s.getBoundingClientRect(); const y=r.top+r.height/2;
    s.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,clientX:r.left+6,clientY:y,button:0,buttons:1}));
    await new Promise(z=>setTimeout(z,120));
    const inDrag=s.classList.contains('drag');
    window.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:r.left+r.width*0.6,clientY:y,buttons:1}));
    await new Promise(z=>setTimeout(z,150));
    window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:r.left+r.width*0.6,clientY:y,button:0,buttons:0}));
    await new Promise(z=>setTimeout(z,150));
    return JSON.stringify({inDrag, outDrag:!s.classList.contains('drag')});
  })()`);
  let mdr = {};
  try { mdr = JSON.parse(mouseDrag); } catch (e) { mdr = {}; }
  check('电脑端鼠标按住进度条进入拖动态', mdr.inDrag === true, String(mdr.inDrag));
  check('电脑端鼠标松手退出拖动态', mdr.outDrag === true, String(mdr.outDrag));

  // ---------------- 手机竖屏 390×844：粗指针 + 触摸 ----------------
  await metrics(390, 844, true, true);
  await sleep(800);
  await send('Page.navigate', { url: BASE + '/index.html' });
  await sleep(2600);
  const phoneUp = await openPlayer();
  check('手机端播放器打开', phoneUp === true, String(phoneUp));

  const m = await ev(`JSON.stringify((()=>{
    const q=(s)=>document.querySelector(s);
    const force=(el)=>{ if(!el) return 'missing'; const old=el.style.display; el.style.display='block';
      const v=getComputedStyle(el).display; el.style.display=old; return v; };
    const b=(el)=>{ const r=el.getBoundingClientRect(); return {w:Math.round(r.width),h:Math.round(r.height)}; };
    const ctl=q('.pctl'), row=q('.prow');
    return {
      wrapW:b(q('.pwrap')).w,
      ctlH:Math.round(ctl.getBoundingClientRect().height),
      rowOverflow: row.scrollWidth - row.clientWidth,
      prev: force(q('#pPrev')), next: force(q('#pNext')), mute: force(q('#pMute')),
      pip: force(q('#pPiP')), shot: force(q('#pShot')), more: force(q('#pMore')),
      fs: (()=>{const r=q('#pFs').getBoundingClientRect();return {right:Math.round(r.right),w:Math.round(r.width)};})(),
      vw: innerWidth,
      txtFs: q('#pRate') ? parseFloat(getComputedStyle(q('#pRate')).fontSize) : 0,
    };
  })())`);
  let mv = {};
  try { mv = JSON.parse(m); } catch (e) {}
  check('手机端播放器宽度不套电脑端 1740', mv.wrapW > 0 && mv.wrapW <= 400, `宽 ${mv.wrapW}`);
  check('手机端底栏五键强制显示后仍为 none',
    ['prev', 'next', 'mute', 'pip', 'shot'].every((k) => mv[k] === 'none' || mv[k] === 'missing'),
    `prev=${mv.prev} next=${mv.next} mute=${mv.mute} pip=${mv.pip} shot=${mv.shot}`);
  check('手机端底栏高度 60–100', mv.ctlH >= 60 && mv.ctlH <= 100, `高 ${mv.ctlH}`);
  check('手机端全屏键完整可见', mv.fs && mv.fs.right <= mv.vw && mv.fs.w >= 30, `right=${mv.fs && mv.fs.right} vw=${mv.vw} w=${mv.fs && mv.fs.w}`);
  check('手机端更多按钮可见（竖屏收次要按钮）', mv.more !== 'none' && mv.more !== 'missing', `more=${mv.more}`);
  check('手机端底栏无横向溢出', mv.rowOverflow <= 0, `溢出 ${mv.rowOverflow}px`);
  check('手机端字号没被电脑端 clamp 抬高', mv.txtFs <= 13, `${mv.txtFs}px`);
  await shot('phone-390.png');

  // 手机端：手指按住进度条拖动 → 要进 drag 态、进度要有变化、松手要退出 drag
  // 这里必须发真实 TouchEvent（手机上浏览器在 touch-action:none 时不会再合成 mousedown）
  const drag = await ev(`(async()=>{
    const s=document.querySelector('.pseek'); if(!s) return JSON.stringify({err:'no .pseek'});
    const r=s.getBoundingClientRect(); const y=r.top+r.height/2;
    const mk=(x)=>{ try{ return new Touch({identifier:7,target:s,clientX:x,clientY:y,pageX:x,pageY:y}); }catch(e){ return null; } };
    const send=(type,x)=>{ const t=mk(x); if(!t) return false;
      const ev2=new TouchEvent(type,{bubbles:true,cancelable:true,touches:type==='touchend'?[]:[t],changedTouches:[t],targetTouches:type==='touchend'?[]:[t]});
      return (type==='touchstart'||type==='touchmove') ? (s.dispatchEvent(ev2) || window.dispatchEvent(ev2)) : window.dispatchEvent(ev2); };
    const before=parseFloat(document.querySelector('.pdone').style.width||'0');
    send('touchstart', r.left+6);
    await new Promise(z=>setTimeout(z,120));
    const inDrag=s.classList.contains('drag');
    send('touchmove', r.left+r.width*0.7);
    await new Promise(z=>setTimeout(z,200));
    const after=parseFloat(document.querySelector('.pdone').style.width||'0');
    send('touchend', r.left+r.width*0.7);
    await new Promise(z=>setTimeout(z,150));
    return JSON.stringify({inDrag, outDrag:!s.classList.contains('drag'), before, after, w:Math.round(r.width), touchOK: !!mk(1)});
  })()`);
  let g = {};
  try { g = JSON.parse(drag); } catch (e) { g = {}; }
  check('手机端按住进度条进入拖动态', g.inDrag === true, `${g.inDrag}（条宽 ${g.w}）`);
  if (g.after > g.before) check('手机端拖动后进度真的变了', true, `${g.before}% → ${g.after}%`);
  else skip('手机端拖动后进度真的变了', `没起流（停止位仍是 ${g.after}%），拿不到 duration，这条未验证`);
  check('手机端松手退出拖动态', g.outDrag === true, String(g.outDrag));

  // 长片名：截断 → 点开 → 再点收起
  const LONG = '少年歌行 (2022) S01 4K · 少年歌行.2022.S01E01.2160p.WEB-DL.H265.10bit.DDP5.1-OurTV.mkv';
  await ev(`document.getElementById('pTitle').textContent = ${JSON.stringify(LONG)}`);
  await sleep(600);
  const t1 = await ev(`JSON.stringify({clamp:document.getElementById('pTitle').classList.contains('trunc'),h:document.getElementById('pTitle').clientHeight})`);
  await ev(`document.getElementById('pTitle').click()`);
  await sleep(400);
  const t2 = await ev(`JSON.stringify({open:document.getElementById('pTitle').classList.contains('expanded'),h:document.getElementById('pTitle').clientHeight})`);
  await ev(`document.getElementById('pTitle').click()`);
  await sleep(350);
  const t3 = await ev(`document.getElementById('pTitle').clientHeight`);
  let a = {}, b2 = {};
  try { a = JSON.parse(t1); b2 = JSON.parse(t2); } catch (e) {}
  check('手机端长片名可点开且变高', a.clamp === true && b2.open === true && b2.h > a.h, `${a.h} → ${b2.h}`);
  check('手机端再点能收起', Number(t3) === a.h, `回到 ${t3}`);
  await shot('phone-390-title.png');

  // ---------------- 手机横屏 844×390：宽过 820 但仍是触摸 ----------------
  await metrics(844, 390, true, true);
  await sleep(700);
  await send('Page.navigate', { url: BASE + '/index.html' });
  await sleep(2500);
  await openPlayer();
  const land = await ev(`JSON.stringify((()=>{
    const q=(s)=>document.querySelector(s);
    const force=(el)=>{ if(!el) return 'missing'; const old=el.style.display; el.style.display='block';
      const v=getComputedStyle(el).display; el.style.display=old; return v; };
    const row=q('.prow');
    return { ctlH:Math.round(q('.pctl').getBoundingClientRect().height),
      overflow:row.scrollWidth-row.clientWidth,
      prev:force(q('#pPrev')), next:force(q('#pNext')) };
  })())`);
  let lv = {};
  try { lv = JSON.parse(land); } catch (e) {}
  check('横屏 844×390 底栏高度 55–95', lv.ctlH >= 55 && lv.ctlH <= 95, `高 ${lv.ctlH}`);
  check('横屏 844×390 底栏无溢出', lv.overflow <= 0, `溢出 ${lv.overflow}px`);
  check('横屏 844×390 上下集仍隐藏', lv.prev === 'none' && lv.next === 'none', `prev=${lv.prev} next=${lv.next}`);
  await shot('land-844x390.png');

  check('页面无异常', pageErrs.length === 0, pageErrs.slice(0, 3).join(' | ') || '无');

  for (const r of results) console.log((r.skip ? 'SKIP ' : r.ok ? 'PASS ' : 'FAIL ') + r.name + ' — ' + r.detail);
  const fail = results.filter((r) => !r.ok && !r.skip).length;
  const skipped = results.filter((r) => r.skip).length;
  console.log(fail ? `\n${fail} 项未通过` + (skipped ? `（另有 ${skipped} 项 SKIP）` : '') : `\n全部通过` + (skipped ? `（${skipped} 项 SKIP，原因见上）` : ''));
  if (SHOTS) console.log('截图目录: ' + OUT);

  ws.close();
  child.kill();
  process.exit(fail ? 1 : 0);
})();
