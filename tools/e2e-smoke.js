'use strict';
/*
 * 浏览器冒烟：不依赖桌面鼠标，也不弹窗。
 *
 * 覆盖：
 * 1) index 只加载唯一 app.build.js，并带版本 query
 * 2) 影视库分类、库内搜索
 * 3) 设置页四个主入口 + 高级设置展开
 * 4) 播放器打开、选集、切下一集后标题/面板/进度入口
 *
 * 用法：服务已在 7788 跑着，执行 node tools/e2e-smoke.js
 * 依赖：本机 Edge（无头）。一条不过 exit 1。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 9422;
const BASE = process.env.BASE || 'http://127.0.0.1:7788';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));
const OUT = path.join(os.tmpdir(), '115-e2e-smoke');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!EDGE) {
  console.error('没找到 msedge.exe');
  process.exit(1);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const child = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'profile')}`,
    '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    'about:blank',
  ], { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(500);
    try {
      const list = await new Promise((res, rej) => http.get(`http://127.0.0.1:${PORT}/json/list`, (r) => {
        let s = ''; r.on('data', (d) => (s += d)); r.on('end', () => res(JSON.parse(s)));
      }).on('error', rej));
      const page = list.find((t) => t.type === 'page');
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch (e) { /* 等 Edge 起来 */ }
  }
  if (!wsUrl) {
    child.kill();
    console.error('CDP 没连上');
    process.exit(1);
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0;
  const pending = new Map();
  const pageErrs = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') {
      pageErrs.push(String(m.params.exceptionDetails.text || '').slice(0, 180));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      pageErrs.push(m.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 180));
    }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params) => new Promise((res) => {
    const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async (expr) => {
    // 允许直接写 “xxx.click(); return 1” 的短句，统一包成箭头函数再执行。
    const expression = !/^\s*\(/.test(expr) && /\breturn\b/.test(expr) ? `(()=>{${expr}})()` : expr;
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'evaluate failed');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 950, deviceScaleFactor: 1, mobile: false,
  });
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });

  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail: String(detail == null ? '' : detail) });
  const skip = (name, why) => results.push({ name, skip: true, detail: String(why) });

  await send('Page.navigate', { url: BASE + '/index.html?e2e=1' });
  await sleep(3200);

  const boot = await ev(`(()=>{
    const script=[...document.scripts].map((s)=>s.src).filter(Boolean);
    return {script, rows:document.querySelectorAll('#library .pcard,#library .row').length,
      tabs:document.querySelectorAll('#tabs .tab').length,
      nav:[...document.querySelectorAll('#vnav button')].map((b)=>b.textContent.trim())};
  })()`);
  const appScripts = boot.script.filter((s) => /\/js\/app[^/]*\.js(?:\?|$)/.test(s));
  check('构建产物唯一且带版本号', appScripts.length === 1 && /app\.build\.js\?v=/.test(appScripts[0]), appScripts.join(', '));
  check('没有加载旧的 app.20261121f.js', !boot.script.some((s) => /app\.20261121f\.js/.test(s)), boot.script.join(', '));
  check('影视库首屏有内容', boot.rows > 0, '卡片 ' + boot.rows);
  check('分类标签存在', boot.tabs >= 8, '标签 ' + boot.tabs);
  check('主导航仍是四个入口', boot.nav.length === 4, boot.nav.join(' / '));

  // 分类切换：电影 → 全部
  await ev(`document.querySelector('#tabs .tab[data-f="电影"]').click(); return 1`);
  await sleep(550);
  const catState = await ev(`(()=>{
    const on=document.querySelector('#tabs .tab.on');
    return {f:on&&on.dataset.f, rows:document.querySelectorAll('#library .pcard,#library .row').length};
  })()`);
  check('分类切到电影', catState.f === '电影', '当前 ' + catState.f + '，' + catState.rows + ' 条');
  await ev(`document.querySelector('#tabs .tab[data-f="all"]').click(); return 1`);
  await sleep(500);
  const allState = await ev(`(()=>{
    const on=document.querySelector('#tabs .tab.on');
    return {f:on&&on.dataset.f, rows:document.querySelectorAll('#library .pcard,#library .row').length};
  })()`);
  check('分类切回全部', allState.f === 'all' && allState.rows > 0, '当前 ' + allState.f + '，' + allState.rows + ' 条');

  // 库内搜索：输入“熊”，等待 debounce 后至少有条目
  await ev(`(()=>{const q=document.querySelector('#q');q.value='熊';q.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  await sleep(900);
  const searchState = await ev(`(()=>{
    const rows=document.querySelectorAll('#library .pcard,#library .row');
    const first=rows[0]&&rows[0].textContent.replace(/\\s+/g,' ').trim().slice(0,'80');
    return {n:rows.length, first:first||''};
  })()`);
  check('库内搜索有结果', searchState.n > 0, searchState.n + ' 条 / ' + searchState.first);
  await ev(`(()=>{const q=document.querySelector('#q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));
    const c=document.querySelector('#qClear'); if(c) c.style.display='none'; return 1})()`);
  await sleep(900);

  // 设置：七个分区，切换后对应分组可见
  await ev(`document.querySelector('#setBtn').click(); return 1`);
  await sleep(500);
  const set0 = await ev(`(()=>{
    const d=document.querySelector('#setDrawer');
    const nav=[...document.querySelectorAll('#setNav button')].map((b)=>b.dataset.sec);
    return {on:!!d&&d.classList.contains('on'), nav};
  })()`);
  check('设置抽屉打开', set0.on === true, JSON.stringify(set0.nav));
  check('设置分区为七项', set0.nav.length === 7 && ['ovw','lib','media','acct','acc','dav','logs'].every((x)=>set0.nav.includes(x)), set0.nav.join(','));
  await ev(`document.querySelector('#setNav button[data-sec="acc"]').click(); return 1`);
  await sleep(500);
  const adv0 = await ev(`(()=>{
    const on=document.querySelector('#setNav button.on');
    const vis=[...document.querySelectorAll('.dbody > .dgroup[data-sec]')].filter((g)=>getComputedStyle(g).display!=='none').map((g)=>g.dataset.sec);
    return {active:on&&on.dataset.sec, vis};
  })()`);
  check('访问与安全分区生效', adv0.active === 'acc' && adv0.vis.includes('acc'), 'active=' + adv0.active + ' / ' + adv0.vis.join(','));
  await ev(`document.querySelector('#setClose').click(); return 1`);
  await sleep(350);

  // 播放器：打开剧集详情 → 播放 → 选集第 6 集 → 面板重绘
  const item = await ev(`(()=>{
    const row=document.querySelector('#library [data-detail="3564567484885370059"]') || document.querySelector('#library [data-detail]');
    return row ? {id:row.dataset.detail, name:row.dataset.n, tag:row.className} : null;
  })()`);
  if (!item) skip('播放器选集状态', '没有可点的影视库条目');
  else {
    await ev(`(()=>{
      const rows=[...document.querySelectorAll('#library [data-detail]')];
      const row=rows.find((x)=>x.dataset.detail===${JSON.stringify(String(item.id))}) || rows[0];
      if(!row) return 'no-row';
      row.click(); return 'clicked:' + row.dataset.detail;
    })()`);
    await sleep(600);
    const detail = await ev(`(()=>{const d=document.querySelector('#detail');return {on:!!d&&d.classList.contains('on'), hasPlay:!!document.querySelector('#dPlay')}})()`);
    check('详情页打开且有播放入口', detail.on && detail.hasPlay, item.name);
    if (!detail.on || !detail.hasPlay) skip('播放器选集状态', '详情没有播放入口');
    else {
      await ev(`document.querySelector('#dPlay').click(); return 1`);
      await sleep(2600);
      const player = await ev(`(()=>{
        const p=document.querySelector('#player'); const t=document.querySelector('#pTitle');
        const eps=document.querySelector('#pEps .epi');
        return {on:!!p&&p.classList.contains('on'), title:t&&t.textContent, eps:document.querySelectorAll('#pEps .epi').length};
      })()`);
      check('播放器打开', player.on === true, player.title || '未打开');
      if (player.on && player.eps > 1) {
        await ev(`document.querySelector('#pEpsBtn').click(); return 1`);
        await sleep(350);
        const before = await ev(`(()=>{const h=document.querySelector('#pEps .eph');return h?h.textContent.trim():''})()`);
        await ev(`(()=>{const x=document.querySelectorAll('#pEps .epi')[5]; if(x){x.click();return 1} return 0})()`);
        await sleep(1100);
        const after = await ev(`(()=>{
          const t=document.querySelector('#pTitle');
          return {title:t&&t.textContent, panel:document.querySelector('#pEps').classList.contains('on')};
        })()`);
        check('切到第6集标题更新', /第6集/.test(after.title || ''), (before + ' -> ' + after.title).slice(0, 180));
        await ev(`document.querySelector('#pEpsBtn').click(); return 1`);
        await sleep(300);
        const panel = await ev(`(()=>{
          const h=document.querySelector('#pEps .eph'), on=document.querySelector('#pEps .epi.on');
          return {header:h?h.textContent.trim():'', on:on?on.textContent.trim():''};
        })()`);
        // 表头文案是「正在看第6集」（可带关闭 ✕）；高亮项可能只显示集号「6」
        check('切集后选集面板按当前集重绘', /正在看\s*第\s*6\s*集/.test(panel.header) && (/第\s*6\s*集/.test(panel.on) || /^6$/.test(panel.on)), panel.header + ' / ' + panel.on);
        await ev(`document.querySelector('#pNext') && document.querySelector('#pNext').click(); return 1`);
        await sleep(900);
        const next = await ev(`(()=>{const t=document.querySelector('#pTitle');return t&&t.textContent})()`);
        check('下一集仍由同一状态更新标题', /第7集/.test(next || ''), next || '');
        await ev(`document.querySelector('#pClose') && document.querySelector('#pClose').click(); return 1`);
      } else {
        skip('播放器选集状态', '该片不是多集，或选集列表没加载出来');
      }
    }
  }

  // 每日推荐：上一次跑过但 0 条入库时，不能显示成“还没跑过”
  await send('Page.navigate', { url: BASE + '/index.html?e2e=1#view=find&ft=daily&dt=rules' });
  await sleep(1000);
  let dailyHint = '';
  for (let i = 0; i < 24; i++) {
    dailyHint = await ev(`(()=>{const h=document.querySelector('#dailyHint');return h?h.textContent.trim():''})()`);
    if (/上次/.test(dailyHint)) break;
    await sleep(500);
  }
  // 跑过的真实结果有两种合法文案：本批有入库时显示「本批已入库 N 项」，
  // 本批 0 条但有上次记录时显示「上次 … · 入库 N 项」。两种都算通过，只要不是「还没跑过」。
  check('每日推荐显示上次真实结果', /本批已入库 \d+ 项|上次.*入库 \d+ 项/.test(dailyHint) && !/还没跑过/.test(dailyHint), dailyHint.slice(0, 220));

  check('页面无 JS 异常', pageErrs.length === 0, pageErrs.slice(0, 3).join(' | ') || '无');

  for (const r of results) {
    console.log((r.skip ? 'SKIP ' : r.ok ? 'PASS ' : 'FAIL ') + r.name + ' — ' + r.detail);
  }
  const failed = results.filter((r) => !r.ok && !r.skip).length;
  const skipped = results.filter((r) => r.skip).length;
  console.log(failed ? `\n${failed} 项未通过` + (skipped ? `（另有 ${skipped} 项 SKIP）` : '') : `\n全部通过` + (skipped ? `（${skipped} 项 SKIP，原因见上）` : ''));
  ws.close();
  child.kill();
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
