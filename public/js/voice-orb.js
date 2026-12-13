/* 网页版小语音：一只会呼吸、会听、会思考的悬浮小玩偶。
   复用 TV 端同一套「短按开面板 / 按住说话」交互；不依赖构建，主站直接加载。 */
(function () {
  'use strict';
  if (window.__voiceOrbLoaded) return;
  window.__voiceOrbLoaded = true;

  const root = document.createElement('div');
  root.id = 'voiceOrbRoot';
  root.innerHTML = `
    <div class="vo-panel" id="voPanel" role="dialog" aria-label="小语音" aria-modal="false">
      <div class="vo-head">
        <b class="vo-title">小语音</b>
        <span class="vo-state" id="voState">在线</span>
        <button class="vo-close" id="voClose" type="button" aria-label="关闭小语音">×</button>
      </div>
      <div class="vo-reply" id="voReply" aria-live="polite">按一下话筒，或者直接打字。比如：我想看还珠格格。</div>
      <div class="vo-bar" id="voBar"><i></i></div>
      <div class="vo-results" id="voResults"></div>
      <div class="vo-confirm" id="voConfirm">
        <button type="button" data-vo-yes="1">要，下这个</button>
        <button type="button" class="no" data-vo-no="1">不要，换一个</button>
      </div>
      <div class="vo-row">
        <input class="vo-input" id="voInput" type="text" maxlength="60" placeholder="我想看还珠格格" autocomplete="off">
        <button class="vo-send" id="voSend" type="button">发送</button>
      </div>
      <div class="vo-actions">
        <button class="vo-talk" id="voTalk" type="button"><span class="dot"></span>按住说话</button>
        <span class="vo-hint">短按小玩偶打开，按住直接说</span>
      </div>
    </div>
    <button class="vo-orb" id="voOrb" type="button" aria-label="打开小语音" aria-expanded="false">
      <span class="vo-halo" aria-hidden="true"></span>
      <span class="vo-shadow" aria-hidden="true"></span>
      <span class="vo-body" aria-hidden="true">
        <span class="vo-ring r1"></span><span class="vo-ring r2"></span>
        <span class="vo-core"><i></i><i></i><i></i><i></i><i></i></span>
        <span class="vo-mic">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="3" width="8" height="12" rx="4"></rect><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"></path></svg>
        </span>
      </span>
      <span class="vo-label" id="voLabel">小语音</span>
    </button>`;
  document.body.appendChild(root);

  const $ = (id) => document.getElementById(id);
  const orb = $('voOrb'), panel = $('voPanel'), input = $('voInput');
  const replyEl = $('voReply'), stateEl = $('voState'), labelEl = $('voLabel');
  const bar = $('voBar'), resultsEl = $('voResults'), confirmEl = $('voConfirm');
  const talkBtn = $('voTalk');
  let open = false, rec = null, listening = false, holdAt = 0, orbHeldFire = false;
  let orbHoldTimer = null;
  let micChecking = false, recPending = false;
  let runSeq = 0, jobSeq = 0, job = null, pending = null, busy = false;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function setState(t) { stateEl.textContent = t || '在线'; }
  function setMood(cls, on) { orb.classList.toggle(cls, !!on); }
  function setLabel(t) { labelEl.textContent = t || '小语音'; }
  function reply(text, opts) {
    opts = opts || {};
    const s = String(text || '');
    replyEl.innerHTML = s ? esc(s) : '<span class="vo-muted">我在听。</span>';
    if (opts.speak !== false) speak(s);
  }
  function speak(text) {
    const s = String(text || '').trim();
    if (!s) return;
    if (window.VOICE_TTS && typeof window.VOICE_TTS.speak === 'function') {
      window.VOICE_TTS.speak(s, {
        onstart: () => { setMood('speaking', true); },
        onend: () => { setMood('speaking', false); },
      });
      return;
    }
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(s.slice(0, 300));
      u.lang = 'zh-CN'; u.rate = 1.02; u.pitch = 1; u.volume = 1;
      try {
        const vs = window.speechSynthesis.getVoices() || [];
        const zh = vs.find((v) => /^zh[-_]?CN/i.test(v.lang)) || vs.find((v) => /^zh/i.test(v.lang));
        if (zh) u.voice = zh;
      } catch (e) {}
      u.onstart = () => { setMood('speaking', true); };
      u.onend = () => { setMood('speaking', false); };
      u.onerror = () => { setMood('speaking', false); };
      window.speechSynthesis.speak(u);
    } catch (e) {}
  }
  function stopSpeak() {
    if (window.VOICE_TTS && typeof window.VOICE_TTS.stop === 'function') window.VOICE_TTS.stop();
    else { try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) {} }
    setMood('speaking', false);
  }
  function setBar(pct, on) {
    bar.classList.toggle('on', !!on);
    const i = bar.querySelector('i');
    if (i) i.style.width = Math.max(0, Math.min(100, Number(pct) || 0)) + '%';
  }
  function showPanel(on) {
    open = !!on;
    root.classList.toggle('open', open);
    orb.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      setLabel('小语音');
      setTimeout(() => { try { input.focus({ preventScroll: true }); } catch (e) {} }, 60);
    } else {
      input.blur();
    }
  }
  function clearResults() { resultsEl.innerHTML = ''; resultsEl.classList.remove('on'); }
  function clearConfirm() { pending = null; confirmEl.classList.remove('on'); }
  function showConfirm() { confirmEl.classList.add('on'); }

  async function api(method, url, body) {
    const r = await fetch(url, {
      method, credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let j = null;
    const txt = await r.text();
    try { j = JSON.parse(txt); } catch (e) { throw new Error('接口返回异常（HTTP ' + r.status + '）'); }
    if (!r.ok) throw new Error((j && j.msg) || ('HTTP ' + r.status));
    return j;
  }

  function cleanName(name) {
    let s = String(name || '');
    s = s.replace(/\.[a-z0-9]{2,5}$/i, '');
    s = s.replace(/[ ._-]*[Ss]\d{1,2}(?:[ ._-]*[Ee]\d{1,4})?(?=$|[ ._-])/g, '');
    s = s.replace(/[ ._-]*(?:4K原盘|8K原盘|4K|8K|2160P|1080P|720P|WEB[- ]?DL|BluRay|BDRip|HDR(?:10)?|HEVC|H\.?265|H\.?264|REMUX|原盘|高码版|高码)(?=$|[ ._-])/ig, '');
    s = s.replace(/\s*[（(]\d{4}[)）]\s*$/, '');
    return s.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function norm(s) {
    return String(s || '').toLowerCase().replace(/[\s《》〈〉"'“”‘’·:：\-—_.,，。!！?？()（）\[\]【】]/g, '');
  }
  function libItems() {
    try { return (window.LIB && Array.isArray(window.LIB.items)) ? window.LIB.items : []; } catch (e) { return []; }
  }
  async function ensureLib() {
    if (libItems().length) return;
    try {
      const d = await api('GET', '/api/library/live');
      if (d && Array.isArray(d.items)) window.LIB = d;
    } catch (e) { /* 拿不到就按没有处理，后面会去网上找 */ }
  }
  function findLocal(title) {
    const t = norm(title);
    if (!t) return null;
    const pool = libItems().filter((x) => x && x.name);
    const names = (x) => [norm(cleanName(x.name)), norm(x.name)];
    return pool.find((x) => names(x).includes(t))
      || pool.find((x) => names(x).some((n) => n.startsWith(t)))
      || pool.find((x) => names(x).some((n) => n.includes(t)))
      || null;
  }
  // “还珠格格”不能拿“还珠格格第三部”直接播，只有真正同名才算库里有。
  function isExactLocal(x, title) {
    const t = norm(title);
    if (!x || !x.name || !t) return false;
    return [norm(cleanName(x.name)), norm(x.name)].includes(t);
  }
  function playLocal(item) {
    if (!item || !item.id) { reply('这部片没拿到播放条目，去影视库里点一下试试。'); return false; }
    if (typeof window.playItem !== 'function') { reply('网页播放器还没准备好，刷新一下再试。'); return false; }
    try {
      const p = window.playItem(String(item.id), String(item.dir || ''), String(item.name || ''));
      if (p && p.catch) p.catch((e) => reply('播放失败：' + (e.message || '片源没打开')));
      return true;
    } catch (e) {
      reply('播放失败：' + (e.message || '片源没打开'));
      return false;
    }
  }
  function playerOn() { const p = document.querySelector('#player'); return !!(p && p.classList.contains('on')); }
  function pv() { return document.querySelector('#pv'); }

  function handlePlayback(q) {
    const v = pv();
    const on = playerOn();
    const titleCmd = /^(?:我想看|我要看|给我放|播放|放一下|打开|看)(?:一下|下)?(?:那部|这个)?[《]?(.+?)[》]?$/.test(q);
    if (titleCmd) return false;
    const isControl = /暂停|继续|播放|音量|声音|静音|大点|小点|大声|小声|下一集|上一集|下集|上集|快进|快退|进度|全屏|退出播放|关闭播放|不看了/.test(q);
    if (!isControl) return false;
    if (!on) { reply('现在没在播放，先打开一部片。'); return true; }
    if (!v) { reply('播放器还没准备好，等画面出来再试。'); return true; }
    if (/静音/.test(q)) { v.muted = true; reply('静音了。'); return true; }
    if (/取消静音|解除静音|恢复声音/.test(q)) { v.muted = false; reply('声音恢复了。'); return true; }
    if (/音量|声音|大点|小点|大声|小声/.test(q)) {
      const m = q.match(/(?:音量|声音)(?:调到|调成|到|为)?\s*(\d{1,3})/);
      let n = null;
      if (m) n = Math.max(0, Math.min(100, Number(m[1]))) / 100;
      else if (/大一点|大点|大声|声音大|听不见|响一点/.test(q)) n = Math.min(1, (Number(v.volume) || 0) + 0.15);
      else if (/小一点|小点|小声|声音小|太响|太吵|轻一点/.test(q)) n = Math.max(0, (Number(v.volume) || 0) - 0.15);
      if (n == null) { reply('现在音量 ' + Math.round((Number(v.volume) || 0) * 100) + '%。'); return true; }
      v.muted = n <= 0;
      v.volume = n;
      if (typeof window.setPlayerVolume === 'function') { try { window.setPlayerVolume(n, true); } catch (e) {} }
      reply(n <= 0 ? '静音了。' : '音量调到 ' + Math.round(n * 100) + '%。');
      return true;
    }
    if (/下一集|下集/.test(q)) {
      if (typeof window.playEp === 'function') { const ok = window.playEp(1); reply(ok ? '下一集。' : '已经是最后一集了。'); }
      else reply('现在没有分集信息。');
      return true;
    }
    if (/上一集|上集/.test(q)) {
      if (typeof window.playEp === 'function') { const ok = window.playEp(-1); reply(ok ? '上一集。' : '已经是第一集了。'); }
      else reply('现在没有分集信息。');
      return true;
    }
    if (/快进|快退|进度|跳到/.test(q)) {
      const sec = q.match(/(\d+)\s*秒/);
      const n = sec ? Number(sec[1]) : 10;
      v.currentTime = Math.max(0, Math.min(Number(v.duration) || 1e9, Number(v.currentTime) + (/快退|后退|往回/.test(q) ? -n : n)));
      reply((/快退|后退|往回/.test(q) ? '后退 ' : '快进 ') + n + ' 秒。');
      return true;
    }
    if (/全屏/.test(q)) {
      const b = document.querySelector('#pFs'); if (b) b.click();
      reply('全屏切换。');
      return true;
    }
    if (/退出播放|关闭播放|不看了/.test(q)) {
      if (typeof window.closePlayer === 'function') window.closePlayer();
      else { const b = document.querySelector('#player .pclose'); if (b) b.click(); }
      reply('退出播放。');
      return true;
    }
    if (/暂停/.test(q)) { v.pause(); reply('暂停了。'); return true; }
    if (/继续|播放/.test(q)) { v.play().catch(() => {}); reply('继续播放。'); return true; }
    return false;
  }

  function renderResults(items, note) {
    const list = (items || []).slice(0, 6);
    clearResults();
    if (!list.length) return;
    resultsEl.innerHTML = list.map((x, i) => `<button class="vo-result" type="button" data-vo-pick="${i}">${esc(cleanName(x.name) || x.name || '未命名')}</button>`).join('');
    resultsEl.classList.add('on');
    resultsEl.querySelectorAll('[data-vo-pick]').forEach((b) => {
      b.onclick = () => {
        const x = list[Number(b.dataset.voPick)];
        if (x) { clearResults(); const nm = cleanName(x.name) || x.name; reply('好，播放《' + nm + '》。'); playLocal(x); }
      };
    });
    if (note) reply(note, { speak: false });
  }

  async function probeAndMaybeDownload(title, opts) {
    opts = opts || {};
    const my = ++runSeq;
    const seq = ++jobSeq;
    job = null;
    clearConfirm();
    clearResults();
    const nearName = opts.near ? (cleanName(opts.near.name) || opts.near.name) : '';
    reply(nearName
      ? ('库里只有《' + nearName + '》，不是《' + title + '》。我去找《' + title + '》，找到就下载入库，好了自动播放。')
      : ('库里没有《' + title + '》，我先确认一下这是片名还是演员，再决定是推荐还是直接找片。'), { speak: false });
    setState('理解中');
    let d = null;
    try { d = await api('POST', '/api/v3/ai-find', { q: title }); } catch (e) { d = null; }
    if (my !== runSeq || seq !== jobSeq) return;
    if (d && d.person) {
      reply('这是' + (d.person.name || title) + '，我按演员/导演给你找片。', { speak: false });
      setState('找片中');
      renderResults(d.items || [], d.items && d.items.length ? '库里找到这些，点一个直接播。' : '库里没有这位演员的片。');
      return;
    }
    const exact = (d && d.items || []).find((x) => isExactLocal(x, title));
    if (exact) {
      const nm = cleanName(exact.name) || exact.name;
      reply('好，播放《' + nm + '》。', { speak: true });
      playLocal(exact);
      return;
    }
    await findAndDownload(title, nearName ? { note: '库里只有《' + nearName + '》，我去找《' + title + '》，找到就下载入库，好了自动播放。' } : {});
  }

  async function findAndDownload(title, opts) {
    opts = opts || {};
    const my = ++runSeq;
    const seq = ++jobSeq;
    clearResults();
    if (!opts.keepConfirm) clearConfirm();
    setBar(0, false);
    setState('找片中');
    setMood('thinking', true);
    reply(opts.note || ('库里没有《' + title + '》，我去网上找片；找到就下载入库，好了自动播放。'), { speak: true });
    const q = { q: title, allowApprox: !!opts.allowApprox, noIso: true };
    if (opts.pick) {
      const p = opts.pick;
      q.magnet = p.magnet || ''; q.siteId = p.siteId || ''; q.title = p.title || title;
      q.quality = p.quality || ''; q.size = Number(p.size) || 0; q.hash = p.hash || '';
      q.files = p.files || []; q.pText = p.pText || '';
    }
    let r = null;
    try { r = await api('POST', '/api/play-now', q); } catch (e) {
      if (my !== runSeq || seq !== jobSeq) return;
      setMood('thinking', false); setState('没找成');
      reply('网上找片失败：' + (e.message || '稍后再试'), { speak: true });
      return;
    }
    if (my !== runSeq || seq !== jobSeq) return;
    setMood('thinking', false);
    if (r && r.needConfirm && r.pick) {
      pending = { title, pick: r.pick };
      showConfirm();
      setState('等你确认');
      const nm = String(r.pick.title || '');
      reply('没有找到完全同名的资源，最接近的是《' + nm + '》。要下载这个吗？', { speak: true });
      return;
    }
    if (!r || !r.ok || !r.id) {
      setState('没找到');
      reply((r && r.msg) || '网上没找到能下载的版本。', { speak: true });
      return;
    }
    watchDownload(r.id, r.pick || title, seq, my);
  }

  function watchDownload(id, title, seq, my) {
    const started = Date.now();
    job = { id, title, seq, my, started };
    setState('下载中');
    const tick = async () => {
      if (!job || job.seq !== seq || job.my !== my) return;
      let p = null;
      try { p = await api('GET', '/api/play-now/poll?id=' + encodeURIComponent(id)); } catch (e) { p = null; }
      if (!job || job.seq !== seq || job.my !== my) return;
      if (p && p.stage === 'ready') {
        const nm = String(p.title || title);
        const x = { id: String(p.itemId || ''), dir: String(p.dir || ''), name: nm };
        job = null;
        setBar(100, true);
        setState('已就绪');
        if (!x.id) { reply('下好了，但没拿到可播放的条目，去下载列表里看一下。'); return; }
        reply('下好了，开始播放《' + nm + '》。', { speak: true });
        playLocal(x);
        if (typeof window.loadLibrary === 'function') setTimeout(() => { try { window.loadLibrary(true); } catch (e) {} }, 800);
        setTimeout(() => setBar(0, false), 2400);
        return;
      }
      if (p && (p.stage === 'unsupported' || p.stage === 'gone')) {
        job = null; setBar(0, false); setState('播不了');
        reply(p.stage === 'unsupported'
          ? ('下好了，但这个版本浏览器播不了：' + (p.msg || '原盘 / 杜比视界常见'))
          : (p.msg || '这条下载已经不在队列里了。'), { speak: true });
        return;
      }
      const pct = Math.round(Number(p && p.percent) || 0);
      const msg = p && p.stage === 'download' ? ('115 正在下载' + (pct ? ' · ' + pct + '%' : '') + '，下完自动入库')
        : p && p.stage === 'queue' ? '115 正在接单，马上开始下载'
        : '115 已经下完，正在归档进影视库';
      setState(p && p.stage === 'settling' ? '归档中' : '下载中');
      setBar(pct, pct > 0);
      reply(msg + '。好了我自动播。', { speak: false });
      const wait = Date.now() - started > 5 * 60 * 1000 ? 8000 : 2000;
      setTimeout(tick, wait);
    };
    setTimeout(tick, 500);
  }

  async function ask(q) {
    const my = ++runSeq;
    setState('查一下');
    reply('我查一下…', { speak: false });
    let d = null;
    try { d = await api('POST', '/api/v3/assistant/ask', { q, city: '南宁' }); } catch (e) {
      if (my !== runSeq) return;
      setState('没查到');
      reply(e.message || '这个我暂时没查到，换个说法再问我。', { speak: true });
      return;
    }
    if (my !== runSeq) return;
    const ans = (d && (d.answer || d.msg)) || '这个我暂时没查到，换个说法再问我。';
    setState(d && d.kind === 'weather' ? '天气' : (d && d.kind === 'web' ? '网上查的' : '在线'));
    reply(ans, { speak: true });
  }

  async function run(text) {
    let q = String(text || '').trim().replace(/[。？！?!，,]+$/g, '');
    if (!q) { reply('先说你今天想看什么，比如“我想看还珠格格”。'); return; }
    showPanel(true);
    if (/^(关闭|收起|关掉)(小语音|面板|回复)?$/.test(q)) { showPanel(false); return; }
    if (pending) {
      if (/^(要|好|可以|行|下吧|下载|确认|嗯|是|对|就这个|下这个|继续)/.test(q)) {
        const p = pending;
        clearConfirm();
        findAndDownload(p.title, { allowApprox: true, pick: p.pick, keepConfirm: true });
        return;
      }
      if (/^(不要|不用|不了|算了|取消|换一个|别下|不下)/.test(q)) {
        clearConfirm(); setState('在线'); reply('好，那就不下。换个准确片名再跟我说。', { speak: false });
        return;
      }
      clearConfirm();
    }
    if (handlePlayback(q)) return;
    await ensureLib();

    const m = q.match(/^(?:我想看|我要看|给我放|播放|放一下|打开|看)(?:一下|下)?(?:那部|这个)?[《]?(.+?)[》]?$/);
    if (m) {
      const title = m[1].replace(/^(电影|电视剧|剧集|动画片|片子)/, '').replace(/[吧呗啊呀呢嘛]+$/g, '').trim();
      if (title) {
        const local = findLocal(title);
        if (local && isExactLocal(local, title)) {
          const nm = cleanName(local.name) || local.name;
          reply('好，播放《' + nm + '》。', { speak: true });
          playLocal(local);
          return;
        }
        const discovery = /(推荐|适合|有什么|有没有|哪些|一部|几部|来点|科幻|喜剧|动作|悬疑|恐怖|爱情|动画|动漫|纪录片|综艺|电影|电视剧|剧集|演员|导演|主演|高分|经典|最新|好看|类似|那种|类型|片单)/;
        if (title.length >= 2 && !discovery.test(title)) {
          await probeAndMaybeDownload(title, local ? { near: local } : {});
          return;
        }
      }
    }
    // 类型 / 演员 / 推荐：直接在面板里给本地候选，不让它误走下载
    if (/(推荐|适合|有什么|有没有|哪些|来点|科幻|喜剧|动作|悬疑|恐怖|爱情|动画|动漫|纪录片|综艺|演员|导演|主演|高分|经典|最新|好看|类似|那种|类型)/.test(q)) {
      const my = ++runSeq;
      setState('找片中');
      try {
        const d = await api('POST', '/api/v3/ai-find', { q });
        if (my !== runSeq) return;
        if (d && (d.items || []).length) {
          setState('找到 ' + d.items.length + ' 部');
          renderResults(d.items, '按你的说法找到这些，点一个直接播。');
        } else {
          setState('没找到');
          reply((d && d.msg) || '库里没有特别贴的，换个说法试试。', { speak: true });
        }
      } catch (e) {
        if (my === runSeq) { setState('没找到'); reply(e.message || '这次没找成。', { speak: true }); }
      }
      return;
    }
    await ask(q);
  }

  function micIssueText(reason, detail) {
    const map = {
      denied: '浏览器把麦克风拦了。内置浏览器请到“豆包设置→网页浏览设置→隐私和安全→网站设置→麦克风”，把 127.0.0.1:7790 设为允许；如果已经是允许，说明内置浏览器不开放录音，改用 Edge 或 Chrome 打开同一地址。',
      notfound: '系统没找到麦克风，先确认麦克风插好或已经打开。',
      busy: '麦克风被别的软件占用了，先关掉会议或录音软件再试。',
      insecure: '当前地址不是安全来源，麦克风只能在本机 127.0.0.1 或 HTTPS 下用。',
      browser: '这个浏览器不开放网页录音，改用 Edge 或 Chrome 打开同一地址。',
      unsupported: '这个浏览器不支持语音识别，直接打字也行。',
      unknown: '麦克风没启动起来，可以直接打字。',
    };
    return (map[reason] || map.unknown) + (reason === 'unknown' && detail ? '（' + detail + '）' : '');
  }
  async function ensureMic() {
    if (!window.isSecureContext) return { ok: false, reason: 'insecure' };
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return { ok: true, reason: 'no-gum' };
    }
    let state = '';
    try {
      if (navigator.permissions && navigator.permissions.query) {
        state = (await navigator.permissions.query({ name: 'microphone' })).state;
      }
    } catch (e) { /* 权限查询不支持就继续走 getUserMedia */ }
    if (state === 'denied') return { ok: false, reason: 'denied' };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
      return { ok: true };
    } catch (e) {
      const name = String((e && e.name) || '');
      if (name === 'NotAllowedError' || name === 'SecurityError') return { ok: false, reason: 'denied' };
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return { ok: false, reason: 'notfound' };
      if (name === 'NotReadableError' || name === 'TrackStartError') return { ok: false, reason: 'busy' };
      if (name === 'NotSupportedError') return { ok: false, reason: 'browser' };
      return { ok: false, reason: 'unknown', detail: name || (e && e.message) || '' };
    }
  }
  async function startRec() {
    if (listening || micChecking || recPending) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { showPanel(true); reply(micIssueText('unsupported'), { speak: false }); setState('可打字'); return; }
    recPending = true;
    micChecking = true;
    setState('检查麦克风');
    showPanel(true);
    reply('先确认一下麦克风权限…', { speak: false });
    const mic = await ensureMic();
    micChecking = false;
    if (!mic.ok) {
      recPending = false;
      setState('麦克风没开');
      reply(micIssueText(mic.reason, mic.detail), { speak: false });
      return;
    }
    if (!recPending) {
      setState('可说话');
      reply('麦克风已开，按住再说一次。', { speak: false });
      return;
    }
    try {
      rec = new SR();
      rec.lang = 'zh-CN';
      rec.interimResults = true;
      rec.continuous = false;
      let finalText = '', done = false;
      rec.onstart = () => {
        recPending = false;
        listening = true;
        setMood('listening', true); setLabel('我在听'); setState('聆听中');
        talkBtn.classList.add('on'); talkBtn.innerHTML = '<span class="dot"></span>松开结束';
        reply('我在听，说完松开。', { speak: false });
      };
      rec.onresult = (e) => {
        let text = '';
        for (let i = e.resultIndex; i < e.results.length; i++) text += e.results[i][0].transcript;
        text = text.trim();
        input.value = text;
        const final = !!(e.results[e.results.length - 1] && e.results[e.results.length - 1].isFinal);
        if (final) {
          finalText = text;
          done = true;
          reply('听到了：' + text, { speak: false });
        } else {
          setState('聆听中');
        }
      };
      rec.onerror = (e) => {
        recPending = false;
        if (done) return;
        const error = e.error || '';
        if (error === 'not-allowed' || error === 'service-not-allowed') {
          setState('麦克风没开');
          reply(micIssueText('denied'), { speak: false });
        } else if (error === 'audio-capture') {
          setState('没找到麦克风');
          reply(micIssueText('notfound'), { speak: false });
        } else {
          setState('没听清');
          reply('语音没听清，再说一次或者直接打字。', { speak: false });
        }
      };
      rec.onend = () => {
        recPending = false;
        listening = false;
        setMood('listening', false); setLabel('小语音');
        talkBtn.classList.remove('on'); talkBtn.innerHTML = '<span class="dot"></span>按住说话';
        if (!done) setState('可打字');
        if (finalText) { done = true; setTimeout(() => run(finalText), 160); }
      };
      rec.start();
    } catch (e) {
      recPending = false;
      listening = false;
      setMood('listening', false);
      reply(micIssueText('unknown', (e && e.name) || ''), { speak: false });
    }
  }
  function stopRec() {
    recPending = false;
    if (rec && listening) { try { rec.stop(); } catch (e) {} }
    else if (rec) { try { rec.abort(); } catch (e) {} }
  }

  orb.addEventListener('pointerdown', (e) => {
    if (e.button != null && e.button !== 0) return;
    holdAt = Date.now(); orbHeldFire = false;
    clearTimeout(orbHoldTimer);
    orbHoldTimer = setTimeout(() => {
      orbHoldTimer = null;
      orbHeldFire = true;
      showPanel(true);
      startRec();
    }, 340);
  });
  const orbEnd = () => {
    if (orbHoldTimer) { clearTimeout(orbHoldTimer); orbHoldTimer = null; }
    if (listening || recPending || micChecking) stopRec();
  };
  orb.addEventListener('pointerup', orbEnd);
  orb.addEventListener('pointercancel', orbEnd);
  orb.addEventListener('pointerleave', (e) => { if (orbHoldTimer || listening || recPending || micChecking) orbEnd(e); });
  orb.addEventListener('click', (e) => {
    e.stopPropagation();
    if (orbHeldFire) { orbHeldFire = false; return; }
    showPanel(!open);
  });
  $('voClose').addEventListener('click', (e) => {
    e.stopPropagation(); showPanel(false); stopSpeak(); stopRec();
    jobSeq++; job = null; clearConfirm(); setBar(0, false);
  });
  $('voSend').addEventListener('click', () => { const v = input.value.trim(); if (v) { input.value = ''; run(v); } });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); const v = input.value.trim(); if (v) { input.value = ''; run(v); } }
    if (e.key === 'Escape') showPanel(false);
  });
  talkBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault(); holdAt = Date.now();
    try { talkBtn.setPointerCapture(e.pointerId); } catch (_) {}
    startRec();
  });
  const endTalk = (e) => { if (e) e.preventDefault(); stopRec(); };
  talkBtn.addEventListener('pointerup', endTalk);
  talkBtn.addEventListener('pointercancel', endTalk);
  talkBtn.addEventListener('pointerleave', (e) => { if (listening || recPending || micChecking) endTalk(e); });
  confirmEl.querySelector('[data-vo-yes]').onclick = () => {
    if (!pending) return;
    const p = pending;
    clearConfirm();
    findAndDownload(p.title, { allowApprox: true, pick: p.pick, keepConfirm: true });
  };
  confirmEl.querySelector('[data-vo-no]').onclick = () => {
    clearConfirm(); setState('在线'); reply('好，那就不下。换个准确片名再跟我说。', { speak: false });
  };
  document.addEventListener('click', (e) => {
    if (open && !root.contains(e.target)) showPanel(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) showPanel(false);
  });

  // 进入播放器时小玩偶让位，退出播放器再回来
  const player = document.getElementById('player');
  if (player) {
    const sync = () => {
      root.classList.toggle('player-open', player.classList.contains('on'));
      if (player.classList.contains('on') && open) showPanel(false);
    };
    sync();
    new MutationObserver(sync).observe(player, { attributes: true, attributeFilter: ['class'] });
  }

  // 测试和外部调用入口：和真实语音走同一套命令处理
  window.VoiceOrb = {
    open: () => showPanel(true),
    close: () => showPanel(false),
    run: (text) => run(text),
    state: () => ({ open, listening, busy, job: !!job, pending: !!pending, text: replyEl.textContent }),
  };
})();

