'use strict';
/*
 * 全站点击巡检（多轮）：把桌面、平板、手机宽度下的主要画面和按钮都实际点一遍。
 *
 * 和 e2e-smoke.js 的分工：
 *  - e2e-smoke.js：上线前关键链路的硬断言（一条不过就退出 1）
 *  - e2e-audit.js：模拟真人反复点，抓「空按钮 / 错位 / 横向溢出 / 卡在读取中 / JS 报错 / 接口 4xx-5xx」
 *
 * 用法：服务在 7788 跑着，执行 node tools/e2e-audit.js [轮数，默认 4]
 * 每轮自动换一种宽度：1600 桌面 → 1366 笔电 → 1024 平板 → 390 手机，循环。
 * 只点只读入口，不点收藏星、不提交订阅/申请、不确认清空记录，避免改动用户数据。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:7788';
const ROUNDS = Math.max(1, Math.min(8, Number(process.argv[2] || 4)));
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));
const PW = path.join(__dirname, '..', 'node_modules', 'playwright-core');
if (!EDGE) { console.error('没找到 msedge.exe'); process.exit(1); }
let chromium;
try { ({ chromium } = require(PW)); } catch (e) { console.error('缺少 playwright-core：' + PW); process.exit(1); }

const VIEWPORTS = [
  { name: '桌面1600', width: 1600, height: 950, mobile: false },
  { name: '笔电1366', width: 1366, height: 800, mobile: false },
  { name: '平板1024', width: 1024, height: 800, mobile: false },
  { name: '手机390', width: 390, height: 844, mobile: true },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: EDGE });
  const allIssues = [];
  const rounds = [];
  for (let ri = 0; ri < ROUNDS; ri++) {
    const vp = VIEWPORTS[ri % VIEWPORTS.length];
    const issues = [];
    const stats = { clicks: 0, views: [], sections: [], notes: [] };
    let clicks = 0;
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      isMobile: vp.mobile,
      hasTouch: vp.mobile,
      deviceScaleFactor: 1,
    });
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    const jsErrs = [];
    const badAPI = [];
    const opsOnOpenSet = { n: 0 };
    page.on('pageerror', (e) => jsErrs.push(String(e.message || e).slice(0, 180)));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      if (/favicon|net::ERR_ABORTED|Failed to load resource: the server responded with a status of 404 \(Not Found\)/.test(t)) return;
      jsErrs.push(t.slice(0, 180));
    });
    page.on('response', (r) => {
      const u = r.url();
      if (r.status() >= 400 && /\/api\//.test(u) && !/\/api\/poster\?/.test(u)) {
        badAPI.push(r.status() + ' ' + u.replace(BASE, '').slice(0, 110));
      }
    });
    page.on('request', (r) => {
      if (/\/api\/ops(?:\?|$)/.test(r.url())) opsOnOpenSet.n += 1;
    });

    const ev = (fn, arg) => page.evaluate(fn, arg);
    const clickSel = async (sel, wait = 220) => {
      const ok = await page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; el.click(); return true; }, sel);
      clicks += 1; stats.clicks = clicks;
      if (!ok) issues.push('找不到可点元素：' + sel);
      await sleep(wait);
      return ok;
    };
    const clickText = async (sel, text, wait = 220) => {
      const ok = await page.evaluate(([s, t]) => {
        const el = [...document.querySelectorAll(s)].find((x) => x.textContent.trim().includes(t) && x.offsetParent !== null);
        if (!el) return false; el.click(); return true;
      }, [sel, text]);
      clicks += 1; stats.clicks = clicks;
      if (!ok) issues.push('找不到可点元素：' + sel + ' / ' + text);
      await sleep(wait);
      return ok;
    };
    // 单步异常不能中断后续巡检；出错后尽量把抽屉/弹窗关回去再继续
    const runStep = async (name, fn) => {
      try { await fn(); }
      catch (e) { issues.push(name + '巡检异常：' + String((e && e.message) || e).slice(0, 180)); }
      try {
        await page.evaluate(() => {
          const sc = document.querySelector('#setDrawer.on #setClose'); if (sc) sc.click();
          const dx = document.querySelector('#detail.on #dClose'); if (dx) dx.click();
          const mx = document.querySelector('.modal.on .mclose, .modal.on .m-close, .modal.on [data-close], .modal.on .btn-ghost, .modal.on .ghost'); if (mx) mx.click();
          const qc = document.querySelector('#qrModal.on #qrClose'); if (qc) qc.click();
        });
      } catch (e) { /* 清理失败不报错 */ }
      await sleep(120);
    };
    const panelOn = async (sel) => ev((s) => {
      const el = document.querySelector(s);
      if (!el) return false;
      return el.classList.contains('on') || getComputedStyle(el).display !== 'none';
    }, sel);
    const goView = async (v) => { await clickSel(`#vnav button[data-v="${v}"]`, 360); stats.views.push(v); };
    const checkLayout = async (where) => {
      const r = await ev(() => {
        const w = innerWidth;
        const sw = document.documentElement.scrollWidth;
        const vis = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
        const main = document.querySelector('main') || document.body;
        const over = [...document.querySelectorAll('main button, main .card, #vnav button, .hdr-search .search, .hdr-search #q')]
          .filter((e) => vis(e) && !e.closest('.drawer') && !e.closest('.modal') && !e.closest('.notif-panel') && !e.closest('.detail'))
          .map((e) => ({ e, b: e.getBoundingClientRect() }))
          .filter((x) => x.b.width > 0 && (x.b.right > w + 2 || x.b.left < -2))
          .slice(0, 3)
          .map((x) => (x.e.id ? '#' + x.e.id : x.e.className.toString().split(' ')[0]) + `(${Math.round(x.b.left)}..${Math.round(x.b.right)})`);
        const emptyBtns = [...document.querySelectorAll('main button, #vnav button, .hdr button')]
          .filter((e) => vis(e) && !e.closest('.drawer') && !e.closest('.modal'))
          .filter((e) => !e.textContent.trim() && !e.getAttribute('aria-label') && !e.getAttribute('title') && !e.querySelector('svg,img,span,i'))
          .map((e) => e.id || e.className.toString().slice(0, 24)).slice(0, 4);
        return { sw, w, over, emptyBtns };
      });
      if (r.sw > r.w + 3) issues.push(`${where} 横向溢出：scrollWidth=${r.sw} > ${r.w}`);
      if (r.over.length) issues.push(`${where} 元素超出可视区：` + r.over.join(' , '));
      if (r.emptyBtns.length) issues.push(`${where} 空按钮：` + r.emptyBtns.join(' , '));
    };
    const headerCheck = async (where) => {
      const r = await ev(() => {
        const qEl = document.querySelector('#q');
        const webEl = document.querySelector('#goWeb');
        const hdrEl = document.querySelector('header');
        if (!qEl || !webEl || !hdrEl) return null;
        const q = qEl.getBoundingClientRect();
        const web = webEl.getBoundingClientRect();
        const hdr = hdrEl.getBoundingClientRect();
        return { qx: q.x, qw: q.width, qy: q.y, qr: q.right, wx: web.x, wy: web.y, ww: web.width, wr: web.right, hr: hdr.right, iw: innerWidth };
      });
      if (!r) { issues.push(`${where} 顶栏缺少 #q/#goWeb/header，无法检查搜索框`); return; }
      const narrow = vp.width <= 1199;
      if (narrow) {
        if (r.qw < r.iw * 0.72) issues.push(`${where} 窄屏搜索框没撑满：宽 ${Math.round(r.qw)} / 屏 ${r.iw}`);
        if (r.wr > r.iw + 2) issues.push(`${where} 窄屏「全网找」出界：right=${Math.round(r.wr)} > ${r.iw}`);
              } else {
        if (r.qw < 170) issues.push(`${where} 桌面搜索框太窄：宽 ${Math.round(r.qw)}`);
        if (r.wr > r.hr + 2) issues.push(`${where} 桌面「全网找」出界`);
      }
    };

    await runStep('打开首页', async () => {
      await page.goto(BASE + '/index.html?audit=' + ri + '-' + Date.now(), { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(vp.mobile ? 2600 : 2200);
      await headerCheck(vp.name + '/首屏');
      await checkLayout(vp.name + '/首屏');
    });

    // 1) 影视库：分类、地区筛选、排序、搜索、列表/海报切换、详情
    await runStep('影视库', async () => {
      await goView('lib');
      const cats = await ev(() => [...document.querySelectorAll('#tabs .tab')].filter((x) => x.offsetParent !== null && x.dataset.f !== '__fav').map((x) => x.dataset.f));
      for (const f of cats) {
        const ok = await page.evaluate((v) => { const b = document.querySelector(`#tabs .tab[data-f="${v}"]`); if (!b) return false; b.click(); return true; }, f);
        clicks += 1;
        await sleep(240);
        const st = await ev(() => ({ on: document.querySelector('#tabs .tab.on')?.dataset.f, n: document.querySelectorAll('#library .pcard,#library .row').length, txt: document.querySelector('#libCount')?.textContent || '' }));
        if (ok && st.on !== f) issues.push(`影视库分类点击没生效：${f} -> ${st.on}`);
        stats.sections.push('cat:' + f + '=' + st.n);
      }
      await clickSel('#tabs .tab[data-f="all"]', 260);
      const regions = await ev(() => [...document.querySelectorAll('#fRegion option')].map((o) => o.value).filter(Boolean));
      for (const val of regions) {
        await ev((v) => { const s = document.querySelector('#fRegion'); s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); }, val); clicks += 1;
        await sleep(220);
        const n = await ev(() => document.querySelectorAll('#library .pcard,#library .row').length);
        const txt = await ev(() => document.querySelector('#fRegion')?.value);
        if (txt !== val) issues.push(`地区筛选没选中：${val}`);
        stats.sections.push('region:' + val + '=' + n);
        if (val !== 'all' && n === 0) { /* 其他地区可能真为空，只记录 */ }
      }
      await ev(() => { const s = document.querySelector('#fRegion'); s.value = 'all'; s.dispatchEvent(new Event('change', { bubbles: true })); }); clicks += 1; await sleep(260);
      const allN = await ev(() => document.querySelectorAll('#library .pcard,#library .row').length);
      if (allN < 100) issues.push(`清空地区筛选后条目异常：${allN}`);
      // 列表/海报切换
      const toggleId = await ev(() => document.querySelector('#libMode,#viewToggle,#libToggle')?.id || '');
      if (toggleId) {
        const before = await ev(() => document.querySelector('#library')?.className || '');
        await clickSel('#' + toggleId, 300);
        const after = await ev(() => document.querySelector('#library')?.className || '');
        if (before === after) issues.push('列表/海报切换没有变化：#' + toggleId);
        await clickSel('#' + toggleId, 250);
      } else stats.notes.push('未找到列表/海报切换按钮 id（跳过）');
      // 库内搜索
      await ev(() => { const q = document.querySelector('#q'); q.value = '熊'; q.dispatchEvent(new Event('input', { bubbles: true })); }); clicks += 1;
      await sleep(650);
      const sn = await ev(() => document.querySelectorAll('#library .pcard,#library .row').length);
      if (sn === 0) issues.push('库内搜索「熊」没有结果');
      await clickSel('#qClear', 550);
      const cleared = await ev(() => document.querySelector('#q').value);
      if (cleared) issues.push('清空搜索按钮没清掉输入：' + cleared);
      // 详情打开/关闭
      const openedD = await page.evaluate(() => { const b = document.querySelector('#library [data-detail]'); if (!b) return false; b.click(); return true; }); clicks += 1;
      await sleep(520);
      const det = await ev(() => ({ on: document.querySelector('#detail')?.classList.contains('on'), play: !!document.querySelector('#dPlay') }));
      if (!openedD || !det.on || !det.play) issues.push('第一位条目详情/播放入口没打开');
      await clickSel('#dClose', 350);
      await checkLayout(vp.name + '/影视库');
    });

    // 2) 找片：搜索 / 下载列表 / 每日推荐 / AI 找片
    await runStep('找片', async () => {
      await goView('find');
      const fts = await ev(() => [...document.querySelectorAll('#findTabs button')].map((b) => b.dataset.ft));
      for (const ft of fts) {
        await clickSel(`#findTabs button[data-ft="${ft}"]`, 420);
        const on = await ev(() => document.querySelector('#findTabs button.on')?.dataset.ft);
        if (on !== ft) issues.push(`找片子页签没切过去：${ft} -> ${on}`);
        if (ft === 'daily') {
          const dts = await ev(() => [...document.querySelectorAll('#dailyTabs button')].filter((b) => b.offsetParent !== null).map((b) => b.dataset.dt));
          for (const dt of ['list', 'rules']. filter((x) => dts.includes(x))) {
            await clickSel(`#dailyTabs button[data-dt="${dt}"]`, 320);
            const dtOn = await ev(() => document.querySelector('#dailyTabs button.on')?.dataset.dt);
            if (dtOn !== dt) issues.push(`每日推荐子页签没切换：${dt}`);
          }
          await clickSel('#dailyTabs button[data-dt="list"]', 260);
        }
        if (ft === 'ai') {
          await ev(() => { const i = document.querySelector('#aiQ'); i.value = '流浪地球'; i.dispatchEvent(new Event('input', { bubbles: true })); });
          await clickSel('#aiGo', 120);
          let ai = { running: true, rows: 0, note: '' };
          for (let t = 0; t < 60; t++) {
            ai = await ev(() => {
              const bots = [...document.querySelectorAll('#aiThread .ai-turn.bot')];
              const b = bots[bots.length - 1];
              if (!b || b.classList.contains('is-running')) return { running: true, rows: 0, note: '' };
              const txt = (sel) => (b.querySelector(sel)?.textContent || '').trim();
              return { running: false, rows: b.querySelectorAll('.ai-row').length, note: txt('.ai-answer') || txt('.ai-err') || txt('.ai-atext') };
            });
            if (!ai.running) break;
            await sleep(250);
          }
          if (ai.running) issues.push('AI 找片「流浪地球」超时没有返回结果');
          else if (ai.rows === 0) issues.push('AI 找片「流浪地球」本地没结果：' + ai.note.slice(0, 50));
          stats.sections.push('aiRows=' + ai.rows);
        }
        await checkLayout(vp.name + '/找片-' + ft);
      }
      await clickSel('#findTabs button[data-ft="queue"]', 300);
      if (await page.locator('#refreshQ').isVisible().catch(() => false)) await clickSel('#refreshQ', 450);
    });

    // 3) 追更：订阅列表 / 更新日历 / 想看申请
    await runStep('追更', async () => {
      await goView('sub');
      const sts = await ev(() => [...document.querySelectorAll('#subTabs button')].map((b) => b.dataset.st));
      for (const st of sts) {
        await clickSel(`#subTabs button[data-st="${st}"]`, 320);
        const on = await ev(() => document.querySelector('#subTabs button.on')?.dataset.st);
        const pane = await ev(() => ['subPaneList', 'subPaneCal', 'subPaneReq'].map((id) => document.getElementById(id)).filter((e) => e && e.offsetParent !== null).map((e) => e.id));
        if (on !== st) issues.push(`追更子页签没切换：${st}`);
        if (!pane.length) issues.push(`追更子页签切换后没有可见面板：${st}`);
        stats.sections.push('sub:' + st + '=' + pane.join('|'));
      }
      await clickSel('#subTabs button[data-st="list"]', 250);
      // 空订阅直接点「订阅」应给提示，不报错
      const subq = await ev(() => document.querySelector('#subq')?.value || '');
      if (!subq) {
        await clickSel('#subAdd', 380);
        const toast = await ev(() => document.querySelector('#appToast .at')?.textContent.trim() || document.querySelector('.at')?.textContent.trim() || '');
        if (!toast) issues.push('空订阅点「＋订阅」没有提示');
      }
      await checkLayout(vp.name + '/追更');
    });

    // 4) 我的：所有可见入口逐个点，弹确认就取消，打开抽屉/页面就退回
    await runStep('我的', async () => {
      await goView('me');
      const links = await ev(() => [...document.querySelectorAll('#viewMe .me-link')].filter((x) => x.offsetParent !== null).map((x) => ({ id: x.id, href: x.getAttribute('href') || '', text: x.textContent.trim().slice(0, 12) })));
      for (const l of links) {
        if (l.href) { stats.sections.push('me-link:' + (l.id || l.text) + '=href:' + l.href); clicks += 1; continue; }
        const ok = await page.evaluate(([sel, id, text]) => {
          const el = (id && document.getElementById(id)) || [...document.querySelectorAll(sel)].find((x) => x.textContent.includes(text));
          if (!el) return false; el.click(); return true;
        }, ['#viewMe .me-link', l.id, l.text]);
        clicks += 1;
        if (!ok) issues.push('我的入口找不到：' + (l.id || l.text));
        await sleep(260);
        const state = await ev(() => ({
          set: !!document.querySelector('#setDrawer.on'),
          modal: !!document.querySelector('.modal.on') || !!document.querySelector('#modal.on'),
          detail: !!document.querySelector('#detail.on'),
          view: document.body.dataset.v,
        }));
        stats.notes.push('me.' + (l.id || l.text) + '->' + state.view + (state.set ? '+set' : '') + (state.modal ? '+modal' : ''));
        // 把打开的抽屉/弹窗关回去，避免挡住下一个入口
        await page.evaluate(() => {
          const sc = document.querySelector('#setDrawer.on #setClose, #setDrawer.on #setClose'); if (sc) sc.click();
          const dx = document.querySelector('#detail.on #dClose'); if (dx) dx.click();
          const mx = document.querySelector('.modal.on .mclose, .modal.on .m-close, .modal.on [data-close], .modal.on .btn-ghost, .modal.on .ghost'); if (mx) mx.click();
        });
        await sleep(170);
      }
      await goView('me');
      await checkLayout(vp.name + '/我的');
    });

    // 5) 顶栏通知与设置（六个分区）。旧版顶栏工具面板已从页面移除，不再巡检。
    await runStep('顶栏与设置', async () => {
      await clickSel('#notifBtn', 260);
      const notifOn = await panelOn('#notifPanel');
      if (!notifOn) issues.push('通知面板点不开');
      if (await page.locator('#notifMask').isVisible().catch(() => false)) { await page.locator('#notifMask').click({ position: { x: 5, y: 5 }, force: true }).catch(() => {}); clicks += 1; await sleep(200); }

      await goView('lib');
      const opsBefore = opsOnOpenSet.n;
      await clickSel('#setBtn', 900);
      const setState = await ev(() => ({
        open: !!document.querySelector('#setDrawer.on'),
        nav: [...document.querySelectorAll('#setNav button')].map((b) => b.dataset.sec),
      }));
      if (!setState.open) issues.push('设置抽屉打不开');
      if (setState.nav.length !== 6) issues.push('设置分区不是 6 项：' + setState.nav.join(','));
      if (opsOnOpenSet.n > opsBefore) issues.push('打开设置概览仍然并发请求了 /api/ops（会堵住状态接口）');
      // 给状态/空间接口最多 3 秒落值；正常 0.3 秒内出来，卡在「读取中」超过 3 秒才算问题
      let settledMs = 0, lastVals = [];
      for (let k = 0; k < 15; k++) {
        lastVals = await ev(() => ['d115txt', 'ovw115', 'ovwCache'].map((id) => (document.getElementById(id)?.textContent || '').trim().slice(0, 26)));
        if (!lastVals.some((t) => /检测中|读取中|加载中/.test(t))) { settledMs = 900 + k * 200; break; }
        await sleep(200);
      }
      if (!settledMs) {
        const stuck = lastVals.filter((t) => /检测中|读取中|加载中/.test(t));
        issues.push('设置概览 3 秒后仍卡着：' + stuck.join(' / '));
      } else stats.notes.push('设置概览 ' + (settledMs / 1000).toFixed(1) + ' 秒内落值');
      for (const sec of setState.nav) {
        await clickSel(`#setNav button[data-sec="${sec}"]`, sec === 'acct' ? 420 : 260);
        const sv = await ev(() => ({
          on: document.querySelector('#setNav button.on')?.dataset.sec,
          vis: [...document.querySelectorAll('.dbody > .dgroup[data-sec]')].filter((g) => getComputedStyle(g).display !== 'none').map((g) => g.dataset.sec),
        }));
        if (sv.on !== sec || !sv.vis.includes(sec)) issues.push(`设置分区没生效：${sec}（on=${sv.on}, vis=${sv.vis.join('|')}）`);
        if (sec === 'lib') {
          // 媒体库分区会按需加载本机占用，最多等 2.5 秒
          let okLib = false, last = '';
          for (let k = 0; k < 12; k++) {
            last = await ev(() => (document.getElementById('storageTotal')?.textContent || '').trim());
            if (last && !/读取中|加载中/.test(last)) { okLib = true; break; }
            await sleep(200);
          }
          if (!okLib) issues.push('设置-媒体库本机占用一直卡着：' + last);
        }
        stats.sections.push('set:' + sec);
      }
      await clickSel('#setNav button[data-sec="ovw"]', 220);
      await clickSel('#setClose', 320);
      await checkLayout(vp.name + '/设置后');
    });

    // 6) 播放器入口（只验证详情与播放器界面打开，不长时间占带宽）
    await runStep('播放器', async () => {
      // 优先用《九门》剧集（稳定可播），不要拿 4K原盘/ISO 这种本来就播不了的条目来测播放器
      const opened = await page.evaluate(() => {
        const b = document.querySelector('#library [data-detail="3514871782970492050"]') || document.querySelector('#library [data-detail]');
        if (!b) return false; b.click(); return true;
      }); clicks += 1;
      await sleep(420);
      const dOn = await ev(() => !!document.querySelector('#detail.on') && !!document.querySelector('#dPlay'));
      if (dOn) {
        await clickSel('#dPlay', 1800);
        const pOn = await ev(() => ({ on: !!document.querySelector('#player.on'), title: document.querySelector('#pTitle')?.textContent || '', subs: !!document.querySelector('#pSubBtn') }));
        if (!pOn.on) issues.push('第一位条目点播放没打开播放器');
        else stats.sections.push('player=' + pOn.title.slice(0, 20));
        await clickSel('#pClose', 250);
        await page.evaluate(() => { const dx = document.querySelector('#detail.on #dClose'); if (dx) dx.click(); });
        await sleep(220);
      } else issues.push('播放器入口检查时详情没打开');
    });

    if (jsErrs.length) issues.push('JS 报错：' + [...new Set(jsErrs)].slice(0, 3).join(' | '));
    if (badAPI.length) issues.push('接口异常：' + [...new Set(badAPI)].slice(0, 4).join(' | '));

    rounds.push({ round: ri + 1, vp: vp.name, clicks, issues: [...new Set(issues)], sections: stats.sections });
    for (const x of issues) allIssues.push(`R${ri + 1} ${vp.name}: ${x}`);
    console.log(`第 ${ri + 1} 轮 · ${vp.name} · 点击 ${clicks} 次 · 问题 ${new Set(issues).size} 项` + (new Set(issues).size ? '\n  - ' + [...new Set(issues)].join('\n  - ') : ''));
    await ctx.close();
  }
  await browser.close();
  const report = { at: new Date().toISOString(), base: BASE, rounds, issueCount: allIssues.length, issues: [...new Set(allIssues)] };
  const outDir = path.join(os.tmpdir(), '115-e2e-audit');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'report-' + Date.now() + '.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(`\n共 ${ROUNDS} 轮，去重问题 ${report.issues.length} 项；报告：${outFile}`);
  process.exit(report.issues.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });