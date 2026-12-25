const $ = (s) => document.querySelector(s);
/* 样式表版本守门：手机内置浏览器有时只肯复用旧 CSS，页面结构对了、样式还是旧的。
   这里发现样式表不是本版，就换成带版本号的地址重新拉一次，不用让用户清缓存。 */
(function ensureCssVersion() {
  const V = '20261226b';
  const link = Array.from(document.querySelectorAll('link[rel="stylesheet"]')).find((l) => /\/css\/app\.\d+\.css(\?|$)/.test(l.href));
  if (!link) return;
  if (getComputedStyle(document.documentElement).getPropertyValue('--wb-css-v').trim() === V) return;
  try {
    const u = new URL(link.href, location.href);
    u.searchParams.set('v', V);
    link.href = u.href;
    link.addEventListener('load', () => setTimeout(() => { try { paintVnavPill(true); paintTabPills(true); } catch (e) {} }, 0));
  } catch (e) {}
})();
/* 首屏就用服务端注入的真实设置填好输入框。
   以前标签里写死 value="5120"/"4"/"6" 这类老默认值，要等 /api/daily、/api/settings
   回来才纠正：中间那一下显示的是「远古缓存」，看着像设置被改回去了。 */
const BOOT = (window.__BOOT__ && typeof window.__BOOT__ === 'object') ? window.__BOOT__ : {};
// 登录令牌：手机上内置浏览器经常把 cookie 清掉，登录时同一份签名令牌存到这里，
// 每个请求带在 x-hub-token 头上，服务端认它并把 cookie 续回去，就不用反复登录。
function hubToken() { try { return localStorage.getItem('hub_token') || ''; } catch (e) { return ''; } }
function hubTokenClear() { try { localStorage.removeItem('hub_token'); } catch (e) {} }
function gbTextOf(gb) {
  const g = Math.max(1, Math.round(Number(gb) || 0));
  return g >= 1024 ? (g / 1024).toFixed(g % 1024 ? 1 : 0) + ' TB' : g + ' GB';
}
// 谁是超级管理员：只在界面层做隐藏，后端还有一层硬拦
(function markOwner() {
  const set = (v) => { document.body.dataset.owner = v ? '1' : '0'; };
  try {
    fetch('/api/auth/state', { credentials: 'include', headers: hubToken() ? { 'x-hub-token': hubToken() } : {} })
      .then((r) => r.json()).then((s) => set(!!(s && s.owner))).catch(() => set(true));
  } catch (e) { set(true); }
})();
function applyBootState() {  try {
    const s = BOOT.settings || {};
    if (s.quotaTB != null) {
      const tb = Number(s.quotaTB);
      if ($('#quotaTB')) $('#quotaTB').value = tb;
      if ($('#quotaEq')) $('#quotaEq').textContent = '= ' + Math.round(tb * 1024) + ' GB';
    }
    if ($('#autoClean') && s.autoClean != null) $('#autoClean').checked = !!s.autoClean;
    if ($('#autoTrash') && s.autoTrash != null) $('#autoTrash').checked = !!s.autoTrash;
    if ($('#dupAuto') && s.autoDupClean != null) $('#dupAuto').checked = !!s.autoDupClean;
    if ($('#regOpen') && s.registrationOpen != null) $('#regOpen').checked = !!s.registrationOpen;
    if ($('#subInt') && s.subIntervalH != null) $('#subInt').value = s.subIntervalH;
    if (s.trashKeepMin != null && $('#trashKeepSel')) {
      const sel = $('#trashKeepSel');
      const opt = [...sel.options].find((o) => Number(o.value) === Number(s.trashKeepMin));
      if (opt) sel.value = opt.value;
    }
    const d = BOOT.daily || {};
    if ($('#dailyOn') && d.enabled != null) $('#dailyOn').checked = !!d.enabled;
    if ($('#dailyHour') && d.hour != null) $('#dailyHour').value = d.hour;
    if ($('#dailyQuota') && d.quotaGB != null) $('#dailyQuota').value = d.quotaGB;
    if ($('#dailyActualCap') && d.actualCapGB != null) $('#dailyActualCap').value = d.actualCapGB;
    if ($('#dailySrc') && d.recoSource) $('#dailySrc').value = d.recoSource === 'site' ? 'site' : (d.recoSource === 'douban' ? 'douban' : 'mixed');
    const cm = d.catMin || {};
    [['#dailyMinMovie', '电影', 20], ['#dailyMinSeries', '剧集', 25], ['#dailyMinAnime', '动画', 10]].forEach(([sel, key, def]) => {
      if ($(sel) && cm[key] != null) $(sel).value = cm[key];
      else if ($(sel) && !$(sel).value) $(sel).value = def;
    });
    if (d.passSet === true) {
      if ($('#passHint')) $('#passHint').innerHTML = '<span style="color:var(--ok)">✓ 回收站密钥已配置：到期会自动彻底删除并释放空间（要改去「我的 → 设置 → 安全与账号」）</span>';
    } else if (d.passSet === false) {
      if ($('#passHint')) $('#passHint').innerHTML = '<span style="color:var(--warn)">还没配回收站密钥：到期只会移进 115 回收站、不释放空间（去「我的 → 设置 → 安全与账号」配）</span>';
    }
    if (BOOT.scrape && BOOT.scrape.hour != null && $('#scrapeHour')) $('#scrapeHour').value = BOOT.scrape.hour;
  } catch (e) { /* BOOT 缺字段就别硬填，等接口回来再说 */ }
}
applyBootState();
// 统一请求：连不上服务时给出人话提示（以前直接冒 "Failed to fetch"，看不懂）
let LOGIN_GOING = false, NET_TOAST_AT = 0, OUTRO_QUIET_UNTIL = 0;
function goLogin() {
  if (LOGIN_GOING) return;
  LOGIN_GOING = true;
  try { toast('登录已过期，正在回到登录页…'); } catch (e) {}
  const next = location.pathname + location.search;
  setTimeout(() => { location.href = '/login.html?next=' + encodeURIComponent(next); }, 500);
}
// 统一请求：超时 / 断网 / 登录过期都要有可见反馈；GET 抖一下自动重试一次
// opts: { timeoutMs, noRetry, quiet } —— 搜索这类慢请求单独放宽超时、不重试、不弹全局 toast
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (m, p, b, opts) => {
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) || 15000;
  const tries = o.noRetry ? 1 : (m === 'GET' ? 2 : 1);   // POST 不重试，避免重复下单 / 重复入库
  let lastErr = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    let timer = null;
    try {
      const ctrl = new AbortController();
      timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const tk = hubToken();
      const r = await fetch(p, {
        method: m, headers: tk ? { 'Content-Type': 'application/json', 'x-hub-token': tk } : { 'Content-Type': 'application/json' },
        body: b ? JSON.stringify(b) : undefined, signal: ctrl.signal, credentials: 'include',
      });
      clearTimeout(timer); timer = null;
      if (r.status === 401) { goLogin(); return { ok: false, needLogin: true, msg: '需要重新登录' }; }
      // 502/503/524 多半是隧道临时断流，再试一次通常就通了
      if (r.status >= 502 && attempt < tries - 1) { await sleep(300); continue; }
      let out;
      try { out = await r.json(); } catch (e) { throw new Error('服务返回了异常内容（HTTP ' + r.status + '），刷新一下再试'); }
      if (out && out.needLogin) goLogin();
      return out;
    } catch (e) {
      if (timer) clearTimeout(timer);
      lastErr = e;
      if (attempt < tries - 1) { await sleep(300); continue; }
    }
  }
  const timeout = !!(lastErr && (lastErr.name === 'AbortError' || lastErr.name === 'TimeoutError'));
  // quiet 请求（搜索/翻页）自己会在结果区写提示，别再弹全局"网络抖动"误导。
  // 视频已经出画面后，后台字幕/音轨/推荐接口偶发超时也不该盖在画面上报"网络抖动"，
  // 真正卡住由播放器自己的「已等 N 秒 / 重试」提示负责。
  let playingOk = false;
  try {
    const pv = document.querySelector('#pv');
    playingOk = !!(pv && pv.readyState >= 2 && document.querySelector('#player.on'));
  } catch (e) { /* 忽略 */ }
  if (!o.quiet && !playingOk && Date.now() - NET_TOAST_AT > 15000 && Date.now() > OUTRO_QUIET_UNTIL) {
    NET_TOAST_AT = Date.now();
    try { toast(timeout ? '网络抖动，已重试一次还是没连上，再点一下' : '连不上服务，请检查网络或刷新页面'); } catch (_) {}
  }
  const err = new Error(timeout
    ? '请求超时，网络可能不稳定，再点一次试试'
    : (lastErr && lastErr.message) || '连不上本机服务，请刷新页面再试');
  err.offline = true;
  throw err;
};
// 多选一：返回 Promise<item|null>
function pickBox({ title, items }) {
  return new Promise((resolve) => {
    $('#mTitle').textContent = title || '选一个';
    $('#mBody').innerHTML = items.map((x, i) =>
      `<button class="ghost" style="display:flex;width:100%;align-items:center;gap:.6rem;margin-bottom:.45rem;text-align:left" data-pick="${i}">
         <span class="tag n" style="flex:none">${esc(x.dir)}</span>
         <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.name)}</span>
       </button>`).join('');
    const yes = $('#mYes'), no = $('#mNo');
    yes.style.display = 'none';
    no.textContent = '取消';
    const close = (v) => {
      $('#modal').classList.remove('on');
      yes.style.display = ''; no.textContent = '取消';
      yes.onclick = null; no.onclick = null;
      resolve(v);
    };
    $('#mBody').querySelectorAll('button[data-pick]').forEach((b) => {
      b.onclick = () => close(items[Number(b.dataset.pick)]);
    });
    no.onclick = () => close(null);
    $('#modal').classList.add('on');
  });
}

let toastT;
/* ---------------- 详情页 ---------------- */
let dCur = null;
let detailSeq = 0;
let dRelSig = '';              // 详情「同分类」当前列表指纹，避免海报补批时反复重建
let dCloseT = 0;
let dVTUsed = false;         // 本次详情是否真的走了 View Transition
let dMorphUsed = false;      // 本次详情是否走了轻量「原位放大」（大库/手机用，不拍整页快照）
let dMorphAnim = null;
let dPosterBurstNode = null; // 从详情去播放时，放大中的海报克隆
let dPosterBurstAnim = null;
let dFromEl = null;          // 从哪张卡点开的，用来做「一镜到底」回缩
function dVTEnabled(el) {
  if (!document.startViewTransition
    || matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
  // 手机/触屏直接关掉 View Transition：它要给整页拍快照，低端安卓 GPU 上
  // 从搜索结果进详情会明显掉帧/闪一下，改用轻量原位缩放（只动详情框的 transform）。
  if (matchMedia('(pointer:coarse)').matches || window.innerWidth <= 820) return false;
  // 资料库动辄几百张卡片，View Transition 要给整页拍快照；
  // 在 220Hz 屏幕上这一下会明显顿住，改用纯合成器的缩放/淡入。
  if (el && el.closest('#library')
    && document.querySelectorAll('#library .pcard').length > 80) return false;
  if ($('#detail') && $('#detail').classList.contains('on')) return false;
  return true;
}
function hideDetailNow(instant) {
  const d = $('#detail');
  if (!d) return;
  d.classList.remove('on');
  d.classList.remove('morphing');
  document.body.classList.remove('vt-on');
  dVTUsed = false;
  dMorphUsed = false;
  if (dMorphAnim) { try { dMorphAnim.cancel(); } catch (e) { /* 忽略 */ } dMorphAnim = null; }
  const box = d.querySelector('.dbox');
  if (box) { box.style.transform = ''; box.style.opacity = ''; box.style.willChange = ''; }
  dFromEl = null;
  dCur = null;
  detailSeq++;              // 关掉后旧详情请求回来不再画
  clearTimeout(dCloseT);
  if (instant) d.classList.remove('off');
  else { d.classList.add('off'); dCloseT = setTimeout(() => d.classList.remove('off'), 240); }
}
// 手机和大资料库不进 View Transition（避免整页快照卡顿），用纯 transform/opacity
// 把详情框从被点的卡片位置放大；关闭时反向缩回原卡，全程只合成，不重排整页。
function morphDetailOpen(from, box) {
  if (!from || !box || matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
  const s = from.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  if (!s.width || !s.height || !b.width || !b.height) return false;
  if (s.top > innerHeight || s.bottom < 0) return false;
  const dx = (s.left + s.width / 2) - (b.left + b.width / 2);
  const dy = (s.top + s.height / 2) - (b.top + b.height / 2);
  const sx = Math.max(.12, s.width / b.width);
  const sy = Math.max(.12, s.height / b.height);
  dMorphUsed = true;
  box.style.transformOrigin = 'center';
  box.style.willChange = 'transform,opacity';
  dMorphAnim = box.animate([
    { transform: `translate3d(${dx}px,${dy}px,0) scale(${sx},${sy})`, opacity: .3 },
    { transform: 'translate3d(0,0,0) scale(1,1)', opacity: 1 }
  ], { duration: 380, easing: 'cubic-bezier(.22,.9,.28,1.08)' });
  dMorphAnim.onfinish = () => {
    if (dMorphAnim === null) return;
    dMorphAnim = null;
    box.style.transform = '';
    box.style.opacity = '';
    box.style.willChange = '';
  };
  return true;
}
function morphDetailClose(from, box) {
  if (!from || !box || !from.isConnected || from.offsetParent === null) return false;
  if (dMorphAnim) { try { dMorphAnim.cancel(); } catch (e) { /* 忽略 */ } dMorphAnim = null; }
  const s = from.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  if (!s.width || !s.height || !b.width || !b.height || s.top > innerHeight || s.bottom < 0) return false;
  const dx = (s.left + s.width / 2) - (b.left + b.width / 2);
  const dy = (s.top + s.height / 2) - (b.top + b.height / 2);
  const sx = Math.max(.12, s.width / b.width);
  const sy = Math.max(.12, s.height / b.height);
  box.style.transformOrigin = 'center';
  box.style.willChange = 'transform,opacity';
  dMorphAnim = box.animate([
    { transform: 'translate3d(0,0,0) scale(1,1)', opacity: 1 },
    { transform: `translate3d(${dx}px,${dy}px,0) scale(${sx},${sy})`, opacity: .25 }
  ], { duration: 300, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'both' });
  return true;
}

// 从详情点播放时的“展开”：把海报单独克隆一层，从详情里的位置放大到全屏，
// 只动 transform/opacity，不拍整页快照，也不会出现缩回卡片的动作。
function posterExpandToPlayer() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  cancelPosterExpand();
  const img = $('#dImg');
  if (!img || img.style.display === 'none' || !img.src || !img.naturalWidth) return;
  const r = img.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const vw = window.innerWidth, vh = window.innerHeight;
  const c = document.createElement('img');
  c.src = img.currentSrc || img.src;
  c.alt = '';
  c.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;object-fit:cover;border-radius:.55rem;z-index:45;pointer-events:none;will-change:transform,opacity;backface-visibility:hidden`;
  document.body.appendChild(c);
  const scale = Math.max(vw / r.width, vh / r.height);
  const dx = (vw / 2) - (r.left + r.width / 2);
  const dy = (vh / 2) - (r.top + r.height / 2);
  const anim = c.animate([
    { transform: 'translate3d(0,0,0) scale(1)', opacity: 1 },
    { transform: `translate3d(${dx}px,${dy}px,0) scale(${scale})`, opacity: .18 }
  ], { duration: 420, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
  dPosterBurstNode = c;
  dPosterBurstAnim = anim;
  anim.onfinish = () => {
    if (dPosterBurstNode === c) { dPosterBurstNode = null; dPosterBurstAnim = null; }
    c.remove();
  };
}
function cancelPosterExpand() {
  if (dPosterBurstAnim) { try { dPosterBurstAnim.cancel(); } catch (e) { /* 忽略 */ } }
  if (dPosterBurstNode) dPosterBurstNode.remove();
  dPosterBurstNode = null;
  dPosterBurstAnim = null;
}
function closeDetailNow(instant) {
  const wasOn = !!($('#detail') && $('#detail').classList.contains('on'));
  hideDetailNow(instant);
  if (wasOn) hubPop('detail');
}
function closeDetail() {
  const d = $('#detail');
  if (!d || !d.classList.contains('on')) return;
  const box = d.querySelector('.dbox');
  const from = dFromEl;
  if (dVTUsed && from && box && from.isConnected && from.offsetParent !== null && dVTEnabled(from)) {
    // 反向一镜到底：详情整体缩回原来那张卡的位置
    document.body.classList.add('vt-on');
    box.style.viewTransitionName = 'hubZoom';
    try {
      const vt = document.startViewTransition(() => {
        box.style.viewTransitionName = '';
        from.style.viewTransitionName = 'hubZoom';
        closeDetailNow(true);
      });
      vt.finished.finally(() => {
        from.style.viewTransitionName = '';
        document.body.classList.remove('vt-on');
        dFromEl = null;
      });
      return;
    } catch (e) {
      box.style.viewTransitionName = ''; document.body.classList.remove('vt-on');
    }
  }
  if (dMorphUsed && from && box && morphDetailClose(from, box)) {
    const anim = dMorphAnim;
    const finish = () => { if (dMorphAnim === anim) closeDetailNow(true); };
    if (anim) anim.onfinish = finish;
    else finish();
    return;
  }
  dFromEl = null;
  closeDetailNow(false);
}

function openDetailFrom(el, id, dir, name) {
  const d = $('#detail');
  const box = d && d.querySelector('.dbox');
  if (dMorphAnim) { try { dMorphAnim.cancel(); } catch (e) { /* 忽略 */ } dMorphAnim = null; }
  if (box) { box.style.transform = ''; box.style.opacity = ''; box.style.willChange = ''; }
  const useVT = !!(el && box && dVTEnabled(el));
  dVTUsed = useVT;
  dMorphUsed = false;
  if (!useVT) {
    // 从上一部详情直接切到另一部时，别把上一轮的 vt-on 留在 body 上，
    // 否则新详情的入场动画会被 .vt-on 永久压掉。
    document.body.classList.remove('vt-on');
    if (box) box.style.viewTransitionName = '';
    dFromEl = el || null;
    if (d && el) d.classList.add('morphing'); else if (d) d.classList.remove('morphing');
    openDetail(id, dir, name);
    if (d && el && box) {
      requestAnimationFrame(() => {
        if (!d.classList.contains('on')) return;
        if (!morphDetailOpen(el, box)) d.classList.remove('morphing');
      });
    } else if (d) d.classList.remove('morphing');
    return;
  }
  dFromEl = el;
  if (d) d.classList.remove('morphing');
  document.body.classList.add('vt-on');
  el.style.viewTransitionName = 'hubZoom';
  try {
    const vt = document.startViewTransition(() => {
      el.style.viewTransitionName = '';
      box.style.viewTransitionName = 'hubZoom';
      openDetail(id, dir, name);
    });
    vt.finished.finally(() => {
      box.style.viewTransitionName = '';
      // 不要在这里移除 vt-on：详情还开着时若恢复 .detail.on .dbox 动画，
      // 会在放大动画结束后再补播一遍 sheetIn，看起来就是「闪一下/黑一下」。
    });
  } catch (e) {
    el.style.viewTransitionName = ''; document.body.classList.remove('vt-on');
    dVTUsed = false;
    openDetail(id, dir, name);
  }
}

// 详情弹窗一次要拿：资料、选集、同分类。以前是打开后先铺同目录、再替换成相似片，
// 选集也是后插入，所以每次点开都能看到「闪一下、重新排一次」。
// 现在把三份数据合并预取、缓存，等齐了一次性画；鼠标/手指落到卡片上就开始预取。
const DETAIL_BUNDLE = new Map();
const DETAIL_PENDING = new Map();
const DETAIL_PREFETCHED = new Set();
let DETAIL_PREF_N = 0;

function detailKey(id, dir) { return String(id) + '|' + String(dir || ''); }
function loadDetailBundle(id, dir, name) {
  const key = detailKey(id, dir);
  if (DETAIL_BUNDLE.has(key)) {
    const old = DETAIL_BUNDLE.get(key);
    if (Date.now() - (old.at || 0) < 5 * 60 * 1000) return Promise.resolve(old);
    DETAIL_BUNDLE.delete(key);                 // 选集/资料可能变了，5 分钟后重新取一次
  }
  if (DETAIL_PENDING.has(key)) return DETAIL_PENDING.get(key);
  const q = '?id=' + encodeURIComponent(id) + '&dir=' + encodeURIComponent(dir || '') + '&name=' + encodeURIComponent(name || '');
  const p = Promise.all([
    api('GET', '/api/detail' + q),
    api('GET', '/api/play/episodes?id=' + encodeURIComponent(id) + '&dir=' + encodeURIComponent(dir || ''), null, { quiet: true }).catch(() => null),
    api('GET', '/api/similar?name=' + encodeURIComponent(name || '') + '&dir=' + encodeURIComponent(dir || ''), null, { quiet: true }).catch(() => null),
  ]).then(([detail, eps, rel]) => {
    const b = { detail, eps, rel, at: Date.now() };
    if (detail && detail.ok) {
      DETAIL_BUNDLE.set(key, b);
      if (DETAIL_BUNDLE.size > 30) DETAIL_BUNDLE.delete(DETAIL_BUNDLE.keys().next().value);
    }
    return b;
  }).finally(() => DETAIL_PENDING.delete(key));
  DETAIL_PENDING.set(key, p);
  return p;
}
function prefetchDetail(id, dir, name) {
  const key = detailKey(id, dir);
  if (!id || DETAIL_BUNDLE.has(key) || DETAIL_PENDING.has(key) || DETAIL_PREFETCHED.has(key) || DETAIL_PREF_N >= 15) return;
  DETAIL_PREFETCHED.add(key);
  DETAIL_PREF_N++;
  loadDetailBundle(id, dir, name).catch(() => {
    DETAIL_PREFETCHED.delete(key);
    DETAIL_PREF_N = Math.max(0, DETAIL_PREF_N - 1);
  });
}

function openDetail(id, dir, name) {
  // 详情和设置抽屉是互斥的：开详情先把设置/通知收掉，避免两层叠在一起。
  try { dismissSetVisual(); } catch (e) { /* 忽略 */ }
  try { if ($('#notifPanel') && $('#notifPanel').classList.contains('on') && typeof notifClose === 'function') notifClose(); } catch (e) { /* 忽略 */ }
  // inLib=null 表示还没问清楚；src 是「未入库时能直接入库并播」的那条资源
  dCur = { id, dir, name, inLib: null, src: null, libHit: null };
  const seq = ++detailSeq;            // 快速连续打开两部时，旧请求回来不能盖掉新的
  const d = $('#detail');
  d.classList.remove('off', 'settled');
  d.classList.add('on');
  // 入场动画期间让按钮先停在终态，自动化/急性子点击不会因为按钮位移而点空；
  // 动画真正结束后再补一个 settled 类彻底固定。
  const dbox = d.querySelector('.dbox');
  if (dbox) {
    try { dbox.getAnimations().forEach((a) => a.finish()); } catch (e) { /* 忽略 */ }
    d.addEventListener('animationend', function once(ev) {
      if (ev.target !== dbox) return;
      d.classList.add('settled');
      d.removeEventListener('animationend', once);
    });
  }
  hubPush('detail', { id: String(id), dir: String(dir || ''), name: String(name || '') });
  // 电影只有一条正片，详情打开时就把播放信息预热掉：用户看完简介点播放，
  // 不用再等一次 115 的 /files/video；剧集仍等点击时再解析，避免一开详情就打一堆目录请求。
  if (/^(电影|4K原盘电影)$/.test(String(dir || ''))) {
    api('GET', '/api/play/info?id=' + encodeURIComponent(id) + '&dir=' + encodeURIComponent(dir || '') + '&name=' + encodeURIComponent(name || ''), null, { quiet: true, timeoutMs: 15000 }).catch(() => {});
  }
  $('#dTitle').textContent = name || '—';
  $('#dTags').innerHTML = '';
  // 等接口那一下别只留一句字：先摆三条灰条，形状跟简介一样，回来再换成真字
  $('#dSyn').classList.add('loading');
  $('#dSyn').innerHTML = '<div class="dsk" aria-hidden="true"><i></i><i></i><i></i></div>';
  $('#dSyn').setAttribute('aria-label', '正在读取资料');
  $('#dCrew').innerHTML = '';
  $('#dEpsSec').style.display = 'none';
  $('#dRelSec').style.display = 'none';
  $('#dSeasonSec').style.display = 'none';
  $('#dSeasonSel').innerHTML = '';
  dRelSig = '';
  if (dbox) dbox.style.removeProperty('--dcover');
  $('#dImg').style.display = 'none';
  $('#dNoImg').style.display = 'flex';
  $('#dNoImg').textContent = name || '';
  $('#dNoImg').style.background = `linear-gradient(150deg,hsl(${hashHue(name)} 26% 26%),hsl(${(hashHue(name) + 40) % 360} 30% 16%))`;
  $('#dPlay').textContent = '▶ 播放';
  $('#dPlay').classList.remove('qp', 'is-qp');
  $('#dPlay').removeAttribute('aria-disabled');
  $('#dPlay').title = '';
  $('#dStar').removeAttribute('aria-disabled');
  $('#dStar').title = '';

  loadDetailBundle(id, dir, name).then((b) => {
    if (seq !== detailSeq) return;
    const r = b.detail;
    if (!r || !r.ok) { $('#dSyn').classList.remove('loading'); $('#dSyn').textContent = (r && r.msg) || '资料读取失败'; return; }
    const m = r.meta || {};
    if (m.img) {
      const posterUrl = '/api/poster?u=' + encodeURIComponent(m.img);
      $('#dImg').src = posterUrl;
      $('#dImg').style.display = 'block';
      $('#dNoImg').style.display = 'none';
      const dbox = document.querySelector('#detail .dbox');
      if (dbox) dbox.style.setProperty('--dcover', `url("${posterUrl.replace(/"/g, '%22')}")`);
    }
    if (m.title) $('#dTitle').textContent = m.title;
    const tags = [];
    const tagSeen = new Set();
    const addTag = (key, html) => {
      const k = String(key || '').trim();
      if (!k || tagSeen.has(k)) return;
      tagSeen.add(k);
      tags.push(html);
    };
    if (rateOk(m.rate)) addTag('rate', `<span class="tag g">豆瓣 <b>${esc(m.rate)}</b></span>`);
    if (m.year) addTag('year:' + m.year, `<span class="tag n">${esc(m.year)}</span>`);
    if (m.region) addTag('region:' + m.region, `<span class="tag n">${esc(m.region)}</span>`);
    (m.types || []).slice(0, 4).forEach((t) => addTag('type:' + t, `<span class="tag n">${esc(t)}</span>`));
    if (m.episodes) addTag('eps:' + m.episodes, `<span class="tag n">${esc(m.episodes)} 集</span>`);
    addTag('dir:' + (r.item.dir || ''), `<span class="tag n">${esc(r.item.dir || '')}</span>`);
    if (r.item.size) addTag('size:' + r.item.size, `<span class="tag n">${fmt(r.item.size)}</span>`);
    $('#dTags').innerHTML = tags.join('');
    paintDetailSeasons(m.seasons, id);
    const syn = $('#dSyn');
    const introTxt = String(m.intro || m.comment || '').trim();
    syn.classList.remove('open', 'loading');
    syn.removeAttribute('aria-label');
    // 豆瓣有些冷门条目没有简介。以前这里直接隐藏，右侧会空掉一大块；
    // 现在给一句占位，让用户知道是资料源没给，不是页面坏了。
    syn.textContent = introTxt || '暂无简介（资料源没有提供这部片的介绍）';
    syn.style.display = '';
    if (introTxt) {
      syn.title = '点一下展开 / 收起简介';
      syn.onclick = () => syn.classList.toggle('open');
    } else {
      syn.title = '';
      syn.onclick = null;
    }
    const crew = [];
    if ((m.directors || []).length) crew.push('导演：' + personListHtml(m.directors, 8));
    if ((m.actors || []).length) crew.push('主演：' + personListHtml(m.actors, 8));
    if ((m.aka || []).length) crew.push('又名：' + esc(m.aka.join(' / ')));
    if (m.comment) crew.push('热评：' + esc(m.comment));
    $('#dCrew').innerHTML = crew.join('<br>');
    bindPersonLinks($('#dCrew'));
    $('#dStar').textContent = r.item.star ? '★ 已收藏' : '☆ 收藏';
    $('#dStar').dataset.on = r.item.star ? '1' : '0';
    if (r.item.isDir) paintDetailEps(b.eps, id, dir);
    const rel = b.rel && b.rel.ok && Array.isArray(b.rel.items) && b.rel.items.length
      ? b.rel.items
      : (LIB && LIB.items ? LIB.items.filter((x) => x.dir === r.item.dir && x.name !== name && !String(x.name).startsWith('ZZ')).slice(0, 10) : []);
    paintRelated(rel);
    // 这里开的常常只是「资源站的作品资料」，库里一份文件都没有。以前不管有没有都挂「▶ 播放」，
    // 点下去 /api/play/info 根本找不到这个 id，只能报错。现在按库里有没有来定：
    // 有 → 播放/继续观看；没有但有可入库资源 → 入库并播；都没有 → 老实说没入库。
    const inLib = r.item.inLib === true
      || !!(((LIB && LIB.items) || []).find((x) => String(x.id) === String(id)));
    dCur.inLib = inLib;
    const playBtn = $('#dPlay');
    if (!inLib) {
      const src = pickSourceFor(name || r.item.name);
      const hit = src && src.dup && src.dup.hits && src.dup.hits[0];
      if (hit && hit.id) {
        // 同名资源其实已经有一份在库里（作品 id 和文件 id 不一样），那就照播库里那份
        dCur.libHit = { id: String(hit.id), dir: String(hit.dir || ''), name: String(hit.name || (src && src.title) || name || '') };
        dCur.inLib = true;
        playBtn.textContent = '▶ 播放';
      } else if (src) {
        dCur.src = src;
        playBtn.textContent = '⚡ 入库并播';
        playBtn.classList.add('is-qp');
        playBtn.title = '库里还没有这部片，点了会先把这条资源入库，下完自动起播';
      } else {
        playBtn.textContent = '未入库';
        playBtn.setAttribute('aria-disabled', '1');
        playBtn.title = '库里没有这部片，当前搜索结果里也没有可入库的资源';
      }
      // 收藏是「别被自动清理」用的，库里没有这份文件时收藏没有意义，先挡住
      $('#dStar').setAttribute('aria-disabled', '1');
      $('#dStar').title = '这部片还没入库，入库后才能收藏';
    }
    // 只有 id 精确命中才显示继续观看：原盘镜像（同名 ISO/nfo）不能在线播，
    // 不能让它顶着同名 mkv 的进度显示「继续观看」，那是串台。
    if (dCur.inLib) {
      const rec = isDiskImage(r.item) ? null : recentList().find((x) => String(x.id) === String(id));
      if (rec && rec.pos > 30) playBtn.textContent = '▶ 继续观看（' + fmtT(rec.pos) + '）';
      if (isDiskImage(r.item)) playBtn.textContent = '↧ 原盘 · 需下载观看';
    }
  }).catch((e) => { if (seq === detailSeq) $('#dSyn').textContent = '资料读取失败：' + e.message; });
}

// 详情页开的是「作品」，库里可能一份文件都没有。这里从当前搜索结果里挑一条能入库的
// （同名前缀优先，其次名字包含），给「入库并播」用；挑不到就说明这部片暂时没资源。
function pickSourceFor(name) {
  const base = String(name || '').replace(/^\[[^\]]+\]\s*/, '').trim();
  const norm = (s) => String(s || '').replace(/[\s:：·・\-—_/\\]+/g, '').toLowerCase();
  const key = norm(base);
  if (!key) return null;
  const list = (lastResults || []).filter((x) => x && x.title && x.kind !== 'pan');
  // 已经在库里那份（dup 命中）不算「要入库的资源」，优先推没入库的那条
  const fresh = list.filter((x) => !(x.dup && x.dup.hits && x.dup.hits.length));
  const pool = fresh.length ? fresh.concat(list.filter((x) => fresh.indexOf(x) < 0)) : list;
  let hit = pool.find((x) => norm(x.title).startsWith(key));
  if (!hit) hit = pool.find((x) => norm(x.title).includes(key) || (x.q && norm(x.q).includes(key)));
  return hit || null;
}


function paintDetailEps(r, id, dir) {
  if (!r || !r.ok || !(r.episodes || []).length) { $('#dEpsSec').style.display = 'none'; return; }
  const eps = sortEps(r.episodes || []);
  if (!eps.length) { $('#dEpsSec').style.display = 'none'; return; }
  // 只有一个文件的（电影、纪录片），没有“选集”可言：播放按钮就是正片
  if (eps.length === 1) { $('#dEpsSec').style.display = 'none'; return; }
  // 单一季时统一显示「第N集」，和播放器选集面板保持同一套命名（不再出现 01 HD 4K 这种原文件名）
  const seasons = new Set();
  eps.forEach((x) => { const m = String(x.name || '').match(/S(\d{1,2})\s*E\d/i); if (m) seasons.add(m[1]); });
  const oneSeason = seasons.size === 1;
  $('#dEpsWrap').innerHTML = eps.map((x, i) => `<div class="dep" data-pc="${esc(x.pc)}" title="${esc(x.name)}">${esc(epLabel(x.name, i, oneSeason))}</div>`).join('');
  $('#dEpsSec').style.display = '';
  $('#dEpsWrap').querySelectorAll('.dep').forEach((el) => {
    el.onclick = () => {
      const pc = el.dataset.pc;
      const cur = dCur;
      if (!cur) return;
      // 从详情选集直接播：详情继续留在下面，播放器关掉后回到详情，不退回海报墙
      playItem(cur.id, cur.dir, cur.name, { fromDetail: true }).then(() => { if (pc) playPc(pc); });
    };
  });
}
async function loadDetailEps(id, dir) {
  try {
    const r = await api('GET', '/api/play/episodes?id=' + encodeURIComponent(id) + '&dir=' + encodeURIComponent(dir || ''), null, { quiet: true });
    paintDetailEps(r, id, dir);
  } catch (e) { /* 忽略 */ }
}

// 季数：详情接口已经给好豆瓣的兄弟季，点击只做「库里优先、找不到再找片」，
// 不让用户退回搜索页重新输片名。
function dSeasonNorm(s) { return String(s || '').toLowerCase().replace(/[\s·:：\-_（）()[\]]+/g, ''); }
function dSeasonNo(s) {
  const t = String(s || '');
  const cn = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const m = t.match(/第\s*([零一二三四五六七八九十\d]{1,2})\s*季/);
  if (m) {
    if (/^\d+$/.test(m[1])) return Number(m[1]);
    if (m[1] === '十') return 10;
    if (m[1].startsWith('十')) return 10 + (cn[m[1][1]] || 0);
    if (m[1].endsWith('十')) return (cn[m[1][0]] || 0) * 10;
    return cn[m[1]] || 0;
  }
  const x = t.match(/(?:season|s)\s*(\d{1,2})/i);
  return x ? Number(x[1]) : 0;
}
function dSeasonBase(s) {
  return String(s || '')
    .replace(/[（(]\s*(19|20)\d{2}\s*[）)]/g, '')
    .replace(/\s*第\s*[零一二三四五六七八九十\d]{1,2}\s*季.*$/g, '')
    .replace(/\s*(?:season|s)\s*\d{1,2}.*$/i, '')
    .replace(/\s*(?:4K|2160p|1080p|720p|HDR|REMUX|WEB-?DL|BluRay|高码|原盘|国语|粤语|中字)\b.*$/i, '')
    .split('：')[0]
    .trim();
}
function findLibSeason(season) {
  if (!LIB || !Array.isArray(LIB.items)) return null;
  const base = dSeasonNorm(dSeasonBase(season.title));
  const no = Number(season.season) || 0;
  if (!base) return null;
  const same = LIB.items.filter((x) => dSeasonNorm(dSeasonBase(x.name)) === base);
  const hit = no ? same.find((x) => dSeasonNo(x.name) === no) : same.find((x) => dSeasonNorm(x.name) === dSeasonNorm(season.title));
  return hit || null;
}
async function jumpToSeason(season) {
  if (!season || season.current) return;
  const sel = $('#dSeasonSel'), hint = $('#dSeasonHint');
  if (hint) hint.textContent = '正在找这一季…';
  const lib = findLibSeason(season);
  if (lib) { openDetail(lib.id, lib.dir, lib.name); return; }
  // 库里没有这一季就直接去「找片」自动搜，用户不用退回去重新输片名；
  // 搜到之后点入库/入库并播，和正常找片是同一条路。
  // 这里不能再走 closeDetail()：它会 history.back() 把页面退回影视库，抢在找片前面。
  const hi = hubLayers.lastIndexOf('detail');
  if (hi >= 0) hubLayers.splice(hi, 1);
  hideDetailNow(true);
  goFindOnline(season.title || '', false);
  toast('库里没有这一季，已经在找片里自动搜「' + (season.title || '') + '」');
}
function paintDetailSeasons(seasons, currentId) {
  const box = $('#dSeasonSec'), sel = $('#dSeasonSel'), hint = $('#dSeasonHint');
  if (!box || !sel) return;
  const list = (Array.isArray(seasons) ? seasons : []).filter((x) => x && x.title);
  if (list.length < 2) { box.style.display = 'none'; sel.innerHTML = ''; return; }
  const cur = list.find((x) => x.current) || list.find((x) => String(x.id) === String(currentId)) || list[0];
  sel.innerHTML = list.map((x, i) => {
    const n = Number(x.season) || 0;
    return `<option value="${esc(String(x.id || i))}">${n ? '[' + n + '] ' : ''}${esc(x.title)}${x.year ? ' (' + esc(String(x.year).match(/(19|20)\d{2}/) ? String(x.year).match(/(19|20)\d{2}/)[0] : x.year) + ')' : ''}</option>`;
  }).join('');
  const curValue = cur ? String(cur.id || 0) : '';
  window.__dSeasonCurrent = curValue;
  sel.value = curValue;
  if (hint) hint.textContent = '';
  box.style.display = 'flex';
  sel.onchange = () => {
    const pick = list.find((x) => String(x.id) === String(sel.value)) || null;
    if (pick && !pick.current) jumpToSeason(pick);
    else if (hint) hint.textContent = '';
  };
}

function patchRelatedPosters() {
  const wrap = $('#dRelWrap');
  if (!wrap) return;
  wrap.querySelectorAll('.rc').forEach((el) => {
    const p = POSTERS[el.dataset.n];
    if (!p) return;
    let img = el.querySelector('img');
    if (!img) {
      const ph = el.firstElementChild;
      if (!ph || ph.tagName === 'IMG') return;
      img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      ph.replaceWith(img);
    }
    const next = '/api/poster?u=' + encodeURIComponent(p);
    if (img.getAttribute('src') !== next) img.setAttribute('src', next);
  });
}

function paintRelated(list) {
  const same = (list || []).slice(0, 10);
  if (!same.length) { $('#dRelSec').style.display = 'none'; dRelSig = ''; return; }
  const sig = same.map((x) => String(x.id || x.name)).join('|');
  // 同一批相似片不重复 innerHTML：海报分批补上来时只换图片，避免整行闪一下
  if (sig === dRelSig && $('#dRelWrap').children.length) {
    $('#dRelSec').style.display = '';
    patchRelatedPosters();
    return;
  }
  dRelSig = sig;
  $('#dRelWrap').innerHTML = same.map((x) => {
    const p = POSTERS[x.name];
    const img = p
      ? `<img src="/api/poster?u=${encodeURIComponent(p)}" loading="lazy" alt="">`
      : `<div style="aspect-ratio:2/3;border-radius:.4rem;display:flex;align-items:center;justify-content:center;text-align:center;padding:.4rem;font-size:.72rem;color:#e6e8ee;background:linear-gradient(150deg,hsl(${hashHue(x.name)} 26% 26%),hsl(${(hashHue(x.name) + 40) % 360} 30% 16%))">${esc(String(x.name).replace(/\s*[(（].*$/, '').slice(0, 8))}</div>`;
    return `<div class="rc" data-id="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}">${img}<div class="rn">${esc(x.name)}</div></div>`;
  }).join('');
  $('#dRelSec').style.display = '';
  fillPosters(same.map((x) => x.name));
  $('#dRelWrap').querySelectorAll('.rc').forEach((el) => {
    el.onclick = () => openDetailFrom(el, el.dataset.id, el.dataset.d, el.dataset.n);
  });
}

function loadRelated(name, dir) {
  if (!LIB || !LIB.items) return;
  // 不再先铺同目录再替换：那正是打开详情时看到「闪一下重新排」的原因。
  // 只请求一次，拿到相似片后一次性画；接口失败才退回同目录。
  const fallback = (LIB.items || []).filter((x) => x.dir === dir && x.name !== name && !String(x.name).startsWith('ZZ')).slice(0, 10);
  api('GET', '/api/similar?name=' + encodeURIComponent(name) + '&dir=' + encodeURIComponent(dir || ''), null, { quiet: true })
    .then((r) => { paintRelated((r && r.ok && (r.items || []).length) ? r.items : fallback); })
    .catch(() => paintRelated(fallback));
}

/* ---------------- 继续观看 / 最近观看（按账号，服务端为准） ---------------- */
let RECENT = null;                // 当前账号的最近观看
let POS = {};                     // pickcode -> 已看到第几秒
let ME_UID = null, ME_NAME = '', ME_AVATAR = '', ME_ROLE = '', ME_PRIV = false;  // 服务端确认过的账号：没确认前绝不显示别人的记录
let progT = null;
// 真正播过 2 秒就记一条观看记录（以前要超过 20 秒才记，刚打开看几秒就退出会什么都没有）
const WATCH_RECORD_MIN = 2;

// 本地缓存的 key 带 uid：换账号登录不会把上一个人的记录露出来，也不会互相覆盖
function recentKey() { return ME_UID ? 'wb-recent-' + ME_UID : ''; }
function recentList() {
  if (Array.isArray(RECENT)) return RECENT;
  const k = recentKey();
  if (!k) return [];
  try { return JSON.parse(localStorage.getItem(k) || '[]') || []; } catch (e) { return []; }
}
function saveRecentLocal(list) {
  const k = recentKey();
  if (!k) return;
  try { localStorage.setItem(k, JSON.stringify(list.slice(0, 30))); } catch (e) { /* 忽略 */ }
}
// 老观看记录存的是磁力 hash（40 位十六进制），库里条目的 id 是 115 文件 id，
// 两者对不上时点「继续观看」必然 404。这里按片名主干在实时库里找一条，找不到就说明这条没了。
function libEntryByIdOrName(id, title) {
  if (!LIB || !Array.isArray(LIB.items)) return null;
  const byId = LIB.items.find((x) => String(x.id) === String(id));
  if (byId) return byId;
  if (!title) return null;
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s·:：\-_（）()[\]]+/g, '');
  // 先认「名字完全一样」的那条，这一条最可信
  const same = LIB.items.find((x) => norm(x.name) === norm(title));
  if (same) return same;
  const stem = String(title).replace(/[（(].*?[）)]/g, '').replace(/\s*S\d+.*$/i, '').trim();
  // 片名主干太短（比如两三个汉字的片名）时，改用完整片名匹配，避免误配到别的片
  const stemN = norm(stem);
  const nk = stemN.length >= 2 ? stemN : norm(title);
  if (!nk || nk.length < 2) return null;
  const cands = LIB.items.filter((x) => norm(x.name).startsWith(nk));
  return cands.length === 1 ? cands[0] : null;
}
function dropRecent(id) {
  try {
    RECENT = recentList().filter((x) => String(x.id) !== String(id));
    saveRecentLocal(RECENT);
    renderContinueRow();
  } catch (e) { /* 忽略 */ }
}
// 服务端按 uid 分文件存：登录了各记各的，没登录记在 local 名下
async function loadProgress() {
  try {
    const r = await api('GET', '/api/progress');
    if (!r.ok) return;
    const uid = String(r.uid || 'local');
    // 账号换了：先清空内存里的旧列表，避免上一个人的记录闪一下
    if (ME_UID && ME_UID !== uid) { RECENT = []; POS = {}; }
    ME_UID = uid; ME_NAME = r.name || ''; ME_AVATAR = r.avatar || ''; ME_ROLE = r.role || ''; ME_PRIV = !!r.priv;
    try { dlbAccountChanged(uid); } catch (e) { /* 悬浮泡泡跟着账号切位置 */ }
    RECENT = Array.isArray(r.recent) ? r.recent : [];
    POS = r.pos || {};
    saveRecentLocal(RECENT);
    renderContinueRow();
    renderRecentFull();
    renderRecent(); // 账号确认后重新画一次「最近搜索」，否则刷新时会先按 local 的空记录画成空白
    paintMeAccount();
  } catch (e) { /* 离线时宁可空着，也不猜是谁的记录 */ }
}
function paintMeAccount() {
  const roleLabel = ME_ROLE === 'owner' ? '超级管理员'
    : ME_ROLE === 'admin' ? '管理员'
    : ME_ROLE === 'member' ? '普通账号' : '';
  const nm = ME_NAME || roleLabel || '本机';
  const a = $('#meAccount'), t = $('#meTitle'), av = $('#meAvatar'), chip = $('#meRoleChip');
  if (t) t.textContent = nm;
  if (a) a.textContent = roleLabel || (nm === '本机' ? '本机（未登录，记录只存在这台设备）' : nm);
  // 角色从一大块空盒子挪成昵称后面的一枚小徽章：信息还在，但不占地方
  if (chip) {
    if (roleLabel) {
      chip.textContent = roleLabel;
      chip.className = 'rolechip ' + (ME_ROLE === 'owner' ? 'owner' : ME_ROLE === 'admin' ? 'admin' : 'member');
      chip.hidden = false;
    } else {
      chip.hidden = true;
    }
  }
  const edit = $('#meEditProfile');
  if (edit) edit.style.display = (ME_ROLE && ME_ROLE !== 'guest') ? '' : 'none';
  // 私人片库只给 owner 一个入口；admin/member 不显示，避免点了没权限。
  const ptab = $('#tabPrivate');
  if (ptab) ptab.style.display = ME_PRIV ? '' : 'none';
  // 不再单独做「切换账号」：没登录叫「登录」，登录后直接叫「退出登录」。
  // 退出后回到登录页，用户自然就能换另一个账号。
  const logged = !!ME_ROLE && ME_ROLE !== 'guest';
  const loginBtn = $('#meLogin');
  if (loginBtn) {
    const lb = loginBtn.querySelector('b');
    if (lb) lb.textContent = logged ? '退出登录' : '登录';
    const le = loginBtn.querySelector('em');
    if (le) le.textContent = logged ? '退出后可以用另一个账号登录' : '登录后观看记录跟着账号走';
    const mi = loginBtn.querySelector('.mi');
    if (mi) mi.textContent = logged ? '↩' : '👤';
    loginBtn.classList.toggle('danger', logged);
  }
  if (av) {
    if (ME_AVATAR && /^data:image\//i.test(ME_AVATAR)) {
      av.innerHTML = `<img src="${esc(ME_AVATAR)}" alt="">`;
    } else {
      av.textContent = (nm || '我').slice(0, 1);
    }
  }
}

// 头像裁成 96×96 的小图再存，避免把 users.json 撑大；只保存在自己账号名下
function avatarFromFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type)) return reject(new Error('请选择图片文件'));
    if (file.size > 8 * 1024 * 1024) return reject(new Error('图片太大了，换一张 8MB 以内的'));
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = 96; c.height = 96;
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, 96, 96);
        const s = Math.min(img.naturalWidth, img.naturalHeight);
        g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, 96, 96);
        resolve(c.toDataURL('image/jpeg', 0.82));
      } catch (e) { reject(e); }
      finally { URL.revokeObjectURL(url); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('这张图片打不开')); };
    img.src = url;
  });
}
function openProfileEditor() {
  let avatar = ME_AVATAR || '';
  let avatarChanged = false;
  const preview = (v) => {
    const box = $('#pfPreview');
    if (!box) return;
    if (v && /^data:image\//i.test(v)) box.innerHTML = `<img src="${esc(v)}" alt="">`;
    else box.textContent = (ME_NAME || '我').slice(0, 1);
  };
  $('#mTitle').textContent = '编辑资料';
  $('#mBody').innerHTML = `
    <div style="display:flex;gap:.9rem;align-items:center;margin-bottom:.9rem">
      <div class="me-avatar" id="pfPreview" role="button" tabindex="0" title="点击换头像" style="width:4rem;height:4rem;font-size:1.5rem;cursor:pointer"></div>
      <div style="flex:1;min-width:0">
        <label style="display:block;font-size:.78rem;color:var(--sub);margin-bottom:.3rem">昵称</label>
        <input id="pfName" class="num" maxlength="20" value="${esc(ME_NAME || '')}" placeholder="不填就显示账号身份" style="width:100%">
      </div>
    </div>
    <div style="display:flex;gap:.45rem;flex-wrap:wrap;align-items:center">
      <button type="button" class="sm" id="pfPick">换头像</button>
      <button type="button" class="ghost sm" id="pfClear">恢复默认头像</button>
      <input id="pfFile" type="file" accept="image/*" style="display:none">
    </div>
    <div class="hint" style="margin-top:.6rem">点头像或「换头像」选图，会裁成正方形，只保存在当前账号；昵称留空时显示「超级管理员 / 管理员 / 普通账号」。</div>`;
  preview(avatar);
  const pickFile = () => { const f = $('#pfFile'); if (f) { f.value = ''; f.click(); } };
  $('#pfPick').onclick = pickFile;
  $('#pfPreview').onclick = pickFile;
  $('#pfPreview').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickFile(); } };
  $('#pfFile').onchange = async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      avatar = await avatarFromFile(f);
      avatarChanged = true;
      preview(avatar);
      $('#pfPick').textContent = '换一张';
    } catch (err) { toast(err.message || '头像处理失败'); }
  };
  $('#pfClear').onclick = () => { avatar = ''; avatarChanged = true; preview(''); $('#pfPick').textContent = '换头像'; };
  const close = () => {
    $('#modal').classList.remove('on');
    $('#mYes').onclick = null; $('#mNo').onclick = null;
  };
  $('#mNo').onclick = close;
  $('#mYes').textContent = '保存';
  $('#mYes').onclick = async () => {
    const name = String($('#pfName').value || '').trim();
    const payload = { name };
    if (avatarChanged) payload.avatar = avatar;
    const r = await api('POST', '/api/auth/profile', payload).catch((e) => ({ ok: false, msg: e.message }));
    if (!r.ok) { toast(r.msg || '保存失败'); return; }
    ME_NAME = (r.user && r.user.name) || name || ME_NAME;
    ME_AVATAR = (r.user && r.user.avatar) || '';
    ME_ROLE = (r.user && r.user.role) || ME_ROLE;
    paintMeAccount();
    close();
    toast('资料已保存');
  };
  $('#modal').classList.add('on');
}
document.addEventListener('click', (e) => {
  if (e.target && e.target.id === 'meEditProfile') openProfileEditor();
});
// 删单条观看记录：只动当前账号这一份，服务端同步删
function delRecent(el) {
  const id = el.dataset.del;
  RECENT = recentList().filter((x) => String(x.id) !== String(id));
  saveRecentLocal(RECENT);
  renderContinueRow(); renderRecentFull(); pushProgress();
  api('POST', '/api/progress/del', { id }).catch(() => {});
}
// 「我的」页完整列表：可点开续播、可单条删，只动自己那个账号
function renderRecentFull() {
  const box = $('#meRecent');
  if (!box) return;
  const list = recentList().slice(0, 30);
  const cnt = $('#meRecentCount');
  if (cnt) cnt.textContent = list.length ? list.length + ' 部' : '';
  if (!list.length) {
    box.innerHTML = '<div class="empty">还没有观看记录，点开一部片子就会记在这里</div>';
    return;
  }
  box.innerHTML = list.map((x) => {
    const p = POSTERS[x.name];
    const showName = cleanDisplayTitle(x.name) || String(x.name || '影片');
    const img = p ? `<img src="/api/poster?u=${encodeURIComponent(p)}" loading="lazy" alt="">`
      : `<div class="rph">${esc(String(showName).trim().slice(0, 1))}</div>`;
    const when = x.at ? new Date(x.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    let ep = x.epLabel || (x.epName ? epLabel(x.epName, 0, true) : '');
    const core = String(x.name || '').replace(/\s*[(（]\d{4}[)）].*$/, '').replace(/\s+\d{3,4}p.*$/i, '').trim().slice(0, 6);
    if (ep && core && String(ep).includes(core)) ep = '';
    if (String(x.dir || '') === '电影' || String(x.dir || '') === '4K原盘电影') ep = '';
    if (ep && /\.(mkv|mp4|avi|ts|rmvb|wmv|flv|m2ts)$/i.test(String(ep).trim())) ep = '';
    const prog = (x.pos || 0) > WATCH_RECORD_MIN ? `${ep ? ep + ' · ' : ''}看到 ${fmtT(x.pos)}${x.dur ? ' / ' + fmtT(x.dur) : ''}` : '刚打开';
    const pct = x.dur > 0 && x.pos > 0 ? Math.min(100, Math.max(1, Math.round((x.pos / x.dur) * 100))) : 0;
    return `<div class="ritem" data-id="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}" data-pc="${esc(x.pc || '')}" role="button" tabindex="0">
      <div class="rth">${img}${pct ? `<i class="rbar"><b style="width:${pct}%"></b></i>` : ''}</div>
      <div class="rmain">
        <div class="rn">${esc(showName)}</div>
        <div class="rs">${esc(prog)} · ${esc(when)}</div>
      </div>
      <button class="rx" data-del="${esc(x.id)}" title="从我的记录里删掉" aria-label="从我的记录里删掉">✕</button>
    </div>`;
  }).join('');
  box.querySelectorAll('.ritem').forEach((el) => {
    const open = () => playItem(el.dataset.id, el.dataset.d, el.dataset.n, { pc: el.dataset.pc });
    el.onclick = open;
    el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
    const del = el.querySelector('.rx');
    if (del) del.onclick = (e) => { e.stopPropagation(); delRecent(del); };
  });
}
function pushProgress() {
  clearTimeout(progT);
  progT = setTimeout(() => {
    // 账号还没确认就先别写，免得把服务端那一份历史覆盖掉
    if (!ME_UID) { pushProgress(); return; }
    api('POST', '/api/progress', { recent: recentList() }).catch(() => {});
  }, 1200);
}
// 关播放器 / 刷新 / 退出页面时立刻把观看记录发出去，避免刚看几秒就刷新导致记录没落地
function flushProgress() {
  clearTimeout(progT);
  if (!ME_UID) return;
  try {
    const tk = hubToken();
    const headers = { 'Content-Type': 'application/json' };
    if (tk) headers['x-hub-token'] = tk;
    fetch('/api/progress', {
      method: 'POST', headers, body: JSON.stringify({ recent: recentList() }),
      credentials: 'include', keepalive: true,
    }).catch(() => {});
  } catch (e) { /* 忽略 */ }
}
// 单集进度的本地兜底也必须带 uid，否则同一个浏览器换账号会「接着别人看到的地方播」
function posKey(pc) { return 'wb-pos-' + (ME_UID || '_') + '-' + pc; }
function savePos(pc, sec) {
  if (!pc) return;
  const v = Math.max(0, Math.floor(Number(sec) || 0));
  POS[pc] = v;
  if (ME_UID) { try { localStorage.setItem(posKey(pc), String(v)); } catch (e) { /* 忽略 */ } }
  clearTimeout(savePos._t);
  savePos._t = setTimeout(() => { api('POST', '/api/progress/pos', { pc, sec: v }).catch(() => {}); }, 4000);
}
function readPos(pc, itemId, allowItemFallback) {
  const v = Number(POS[pc] || 0);
  if (v) return v;
  if (ME_UID) {
    try {
      const l = Number(localStorage.getItem(posKey(pc)) || 0);
      if (l) return l;
    } catch (e) { /* 忽略 */ }
  }
  // 单集进度还没同步到服务端时（刚看完就点继续观看），用「继续观看」里记的那条兜底。
  // 注意：切上一集/下一集时不能兜底 —— 那是上一集的时间点，套到新一集上就会「从上一集的位置开播」。
  if (itemId && allowItemFallback !== false) {
    // 记录里已经写了是哪一集时，只用同集的记录兜底；
    // 否则看第 3 集后直接打开这部剧，会把第 3 集的秒数套到第 1 集头上。
    const rec = recentList().find((x) => String(x.id) === String(itemId) && (!x.pc || String(x.pc) === String(pc)));
    if (rec && Number(rec.pos) > 0) return Number(rec.pos);
  }
  return 0;
}
function currentEpMeta() {
  if (!pCurPc) return {};
  const i = pEpsList.findIndex((x) => String(x.pc) === String(pCurPc));
  if (i < 0) return { pc: pCurPc };
  const ep = pEpsList[i];
  const nm = String(ep.name || ep.n || '');
  const seasons = new Set();
  pEpsList.forEach((x) => { const m = String(x.name || x.n || '').match(/S(\d{1,2})\s*E\d/i); if (m) seasons.add(m[1]); });
  return { pc: pCurPc, epName: nm, epLabel: epLabel(nm, i, seasons.size === 1) };
}
function recentTouch(entry, silent) {
  if (!entry || !entry.id) return;
  const list = recentList().filter((x) => String(x.id) !== String(entry.id));
  list.unshift(entry);
  RECENT = list.slice(0, 30);
  saveRecentLocal(RECENT);
  pushProgress();
  if (silent) return;   // 播放中每 15 秒刷新进度只写数据，不重画页面，免得边看边闪
  renderContinueRow();
  renderRecentFull();
}
let recentAnimTimer = null;
function collapseRecentRow() {
  const box = $('#recentRow');
  if (!box || box.dataset.collapsed === '1') return;
  const h = box.getBoundingClientRect().height;
  if (!h) {
    box.style.display = 'none';
    box.dataset.collapsed = '1';
    return;
  }
  if (recentAnimTimer) clearTimeout(recentAnimTimer);
  box.dataset.collapsed = '1';
  box.style.overflow = 'hidden';
  box.style.willChange = 'height, opacity';
  box.style.transition = 'none';
  box.style.height = h + 'px';
  box.style.paddingTop = '';
  box.style.paddingBottom = '';
  box.style.opacity = '1';
  void box.offsetWidth;
  box.style.transition = 'height .32s var(--ease-spring-soft), opacity .2s ease, padding-top .32s var(--ease-spring-soft), padding-bottom .32s var(--ease-spring-soft)';
  box.style.height = '0px';
  box.style.paddingTop = '0px';
  box.style.paddingBottom = '0px';
  box.style.opacity = '0';
  recentAnimTimer = setTimeout(() => {
    recentAnimTimer = null;
    if (box.dataset.collapsed !== '1') return;
    box.style.display = 'none';
    box.innerHTML = '';
    box.style.height = '';
    box.style.paddingTop = '';
    box.style.paddingBottom = '';
    box.style.opacity = '';
    box.style.overflow = '';
    box.style.willChange = '';
    box.style.transition = '';
  }, 340);
}
function expandRecentRow(box) {
  if (!box) return;
  if (recentAnimTimer) { clearTimeout(recentAnimTimer); recentAnimTimer = null; }
  box.dataset.collapsed = '0';
  box.style.transition = 'none';
  box.style.display = '';
  box.style.height = 'auto';
  box.style.paddingTop = '';
  box.style.paddingBottom = '';
  box.style.opacity = '1';
  const target = box.getBoundingClientRect().height;
  box.style.height = '0px';
  box.style.paddingTop = '0px';
  box.style.paddingBottom = '0px';
  box.style.opacity = '0';
  void box.offsetWidth;
  box.style.overflow = 'hidden';
  box.style.willChange = 'height, opacity';
  box.style.transition = 'height .32s var(--ease-spring-soft), opacity .22s ease, padding-top .32s var(--ease-spring-soft), padding-bottom .32s var(--ease-spring-soft)';
  requestAnimationFrame(() => {
    box.style.height = target + 'px';
    box.style.paddingTop = '';
    box.style.paddingBottom = '';
    box.style.opacity = '1';
  });
  recentAnimTimer = setTimeout(() => {
    recentAnimTimer = null;
    if (box.dataset.collapsed !== '0') return;
    box.style.height = '';
    box.style.paddingTop = '';
    box.style.paddingBottom = '';
    box.style.opacity = '';
    box.style.overflow = '';
    box.style.willChange = '';
    box.style.transition = '';
  }, 360);
}
function renderContinueRow() {
  const box = $('#recentRow');
  if (!box) return;
  // 回收站、搜索/筛选或切到具体分类时先收起继续观看，把空间让给当前结果
  if (document.body.classList.contains('trashing') || libQ || timeFilter !== 'all' || hasExtraFilter() || libFilter !== 'all') {
    if (document.body.classList.contains('trashing')) collapseRecentRow();
    else box.style.display = 'none';
    return;
  }
  // 已经播到结尾的不再占「继续观看」的位置：100% 的卡片点进去只能重看，
  // 不是用户想要的“接着看”。留 8 秒容差，避免片尾按钮/最后一秒误差把它又塞回来。
  const list = recentList().filter((x) => {
    const pos = Number(x.pos) || 0, dur = Number(x.dur) || 0;
    return pos > WATCH_RECORD_MIN && (!dur || pos < dur - 8);
  }).slice(0, 12);
  if (!list.length) { box.style.display = 'none'; return; }
  const wasCollapsed = box.dataset.collapsed === '1';
  if (wasCollapsed && recentAnimTimer) { clearTimeout(recentAnimTimer); recentAnimTimer = null; }
  box.style.display = '';
  box.innerHTML = '<div class="ctitle">继续观看</div><div class="cwrap">' + list.map((x) => {
    const p = POSTERS[x.name];
    const img = p ? `<img src="/api/poster?u=${encodeURIComponent(p)}" loading="lazy" alt="">` : '';
    const pct = x.dur ? Math.min(100, (x.pos / x.dur) * 100) : 0;
    // 卡片标题只给人看片名：115 文件夹名里的年份/分辨率/季号不进标题。
    const showName = cleanDisplayTitle(x.name) || String(x.name || '影片');
    let ep = x.epLabel || (x.epName ? epLabel(x.epName, 0, true) : '');
    // 单文件电影没有集号时 epLabel 会兜底返回整条文件名（含片名），
    // 上面 cname 已经显示片名了，这里再显示一遍就成了「标题上下各一次」。
    const core = String(x.name || '').replace(/\s*[(（]\d{4}[)）].*$/, '').replace(/\s+\d{3,4}p.*$/i, '').trim().slice(0, 6);
    if (ep && core && String(ep).includes(core)) ep = '';
    // 电影、动画电影是单文件，没有「第几集」；epLabel 兜底出来的英文文件名/截断名一律不显示。
    if (String(x.dir || '') === '电影' || String(x.dir || '') === '4K原盘电影') ep = '';
    if (ep && /\.(mkv|mp4|avi|ts|rmvb|wmv|flv|m2ts)$/i.test(String(ep).trim())) ep = '';
    // 豆瓣没收录的片没有海报。以前这里只留空 img，卡片就是一块纯黑；
    // 现在按片名生成同款渐变色块，至少能认出是哪一部。
    const ph = p ? `<img src="/api/poster?u=${encodeURIComponent(p)}" loading="lazy" alt="" data-name="${esc(showName)}">`
      : `<div class="cph" style="background:linear-gradient(150deg,hsl(${hashHue(x.name)} 26% 27%),hsl(${(hashHue(x.name) + 38) % 360} 30% 16%))"><span>${esc(String(showName).slice(0, 2))}</span></div>`;
    return `<div class="ccard" data-id="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}" data-pc="${esc(x.pc || '')}" title="${esc(showName)}">
      <div class="cthumb">${ph}<div class="cbar"><i style="width:${pct}%"></i></div></div>
      <div class="cname">${esc(showName)}</div>
      <div class="ctime">${ep ? esc(ep) + ' · ' : ''}看到 ${fmtT(x.pos)}${x.dur ? ' / ' + fmtT(x.dur) : ''}</div>
    </div>`;
  }).join('') + '</div>';
  if (wasCollapsed) expandRecentRow(box);
  box.querySelectorAll('.ccard').forEach((el) => {
    el.onclick = () => {
      // 观看记录可能指向一个已经改名的条目，或者干脆已经删掉了：
      // 先按片名在实时库里对一条，对不上就把这条从「继续观看」里清掉，
      // 别让用户点进去只看到「在影视库里没找到这个条目」。
      if (!LIB || !Array.isArray(LIB.items)) { playItem(el.dataset.id, el.dataset.d, el.dataset.n, { pc: el.dataset.pc }); return; }
      const hit = libEntryByIdOrName(el.dataset.id, el.dataset.n);
      if (!hit) {
        toast('这条已经不在影视库里了（改名或删掉了），已从「继续观看」里去掉');
        dropRecent(el.dataset.id);
        return;
      }
      playItem(hit.id, hit.dir, hit.name, { pc: el.dataset.pc });
    };
  });
}

/* ---------------- 画质：默认最高画质，卡顿时自动降档 ---------------- */
const Q_KEY = 'wb-quality', DQ_KEY = 'wb-direct-q';
function qualityPref() { try { return localStorage.getItem(Q_KEY) || 'max'; } catch (e) { return 'max'; } }
function setQualityPref(v) { try { localStorage.setItem(Q_KEY, String(v)); } catch (e) { /* 忽略 */ } }
function directPref() { try { return localStorage.getItem(DQ_KEY) || 'all'; } catch (e) { return 'all'; } }
function setDirectPref(v) { try { localStorage.setItem(DQ_KEY, String(v)); } catch (e) { /* 忽略 */ } }
// hls.js 的 levels 未必按码率排好序，自己找码率最高的那档（115 的 4K = 7.5Mbps）
function maxLevelIndex(h) {
  let best = 0, b = -1;
  (h.levels || []).forEach((L, i) => {
    const x = Number(L && L.bitrate) || 0;
    if (x > b) { b = x; best = i; }
  });
  return best;
}
// 当前链路的粗略带宽（Mbps）。浏览器给了就信它，没给就按「外网保守 / 本机放开」估。
function linkMbps() {
  let m = 0;
  try {
    const c = navigator.connection || navigator.mozConnection || {};
    if (c.downlink) m = Number(c.downlink) || 0;
  } catch (e) { /* 忽略 */ }
  if (!m) m = window.IS_LOCAL === false ? 5 : 50;
  return m;
}
// 首片挑一档「现在这条网能扛住」的最高码率：先出画面，再靠 ABR 往上升。
// 以前一上来就锁 4K/7.5Mbps，外网 3~5Mbps 的链路会一直缓冲转圈——这是「卡」的主因。
function smartStartIndex(h) {
  const lv = h.levels || [];
  if (lv.length < 2) return maxLevelIndex(h);
  const cap = linkMbps() * 0.75;
  let idx = 0, best = -1;
  lv.forEach((L, i) => {
    const mb = (Number(L && L.bitrate) || 0) / 1e6;
    if (mb <= cap && mb > best) { best = mb; idx = i; }
  });
  return idx;
}
// 远程（含 Tailscale 中继）首片不要相信浏览器报的带宽，也不要沿用上次手动选的 4K：
// 先挑一档不超过 2.8Mbps 的最高档（通常就是 1080P），出画面后再交给 ABR 往上爬。
function remoteStartIndex(h) {
  const lv = h.levels || [];
  if (!lv.length) return 0;
  let idx = -1, best = -1;
  lv.forEach((L, i) => {
    const mb = (Number(L && L.bitrate) || 0) / 1e6;
    if (mb > 0 && mb <= 2.8 && mb > best) { best = mb; idx = i; }
  });
  if (idx >= 0) return idx;
  let lo = 0;
  lv.forEach((L, i) => { if ((Number(L && L.bitrate) || 0) < (Number(lv[lo] && lv[lo].bitrate) || 0)) lo = i; });
  return lo;
}
function applyQualityPref(h) {
  const p = qualityPref();
  const remote = window.IS_LOCAL === false;
  try {
    if (p === 'auto') { h.currentLevel = -1; return; }
    // 远程/中继：即使用户上次选过 4K，首片也先按安全档起播。
    // 不是永久锁死 4K，用户仍可在「画质」菜单里手动切回去。
    if (remote && Array.isArray(h.levels) && h.levels.length) {
      const lo = remoteStartIndex(h);
      try { h.startLevel = lo; h.currentLevel = lo; } catch (e) { /* 忽略 */ }
      try { h.abrEwmaDefaultEstimate = 1.2e6; } catch (e) { /* 忽略 */ }
      return;
    }
    let idx = maxLevelIndex(h);
    if (p !== 'max') {
      const n = Number(p);
      if (Number.isInteger(n) && n >= 0 && n < h.levels.length) idx = n;
      try { h.startLevel = idx; } catch (e) { /* 忽略 */ }
      h.currentLevel = idx;
      return;
    }
    // 保留原策略：首片按当前网速挑一档先出画面，然后交回 ABR 自动往上爬，能爬到 4K 就爬
    try { h.startLevel = smartStartIndex(h); } catch (e) { /* 忽略 */ }
    h.currentLevel = -1;
    try { h.capLevelToPlayerSize = false; } catch (e) { /* 允许 ABR 爬到最高档 */ }
    try { h.abrEwmaDefaultEstimate = Math.max(1.5, linkMbps() * 0.8) * 1e6; } catch (e) { /* 忽略 */ }
  } catch (e) { /* 忽略 */ }
}
let pStallAt = 0, pStallN = 0, pAutoDrop = false, pReportAt = 0;
// 卡顿上报：只给管理员的统计面板计数，不记录播放内容；同一集 20 秒最多报一次
function reportStall() {
  if (!pCurPc || Date.now() - pReportAt < 20000) return;
  pReportAt = Date.now();
  const ep = (typeof pCurEp === 'function' ? pCurEp() : {}) || {};
  api('POST', '/api/stats/stall', { pc: pCurPc, name: ep.epName || ($('#pTitle') ? $('#pTitle').textContent : '') }).catch(() => {});
}
// 默认最高画质，但外网 / 多人同时看别硬转圈：连续卡顿就降一档，用户随时能改回来
function noteStall() {
  if (qualityPref() === 'auto') return;   // 自动模式交给 hls.js 的 ABR，别抢它的判断
  if (!pGotMedia || pAutoDrop || !pHls || !pHls.levels || pHls.levels.length < 2) return;
  if (pHls.currentLevel < 0) return;   // 档位交给 ABR 时不要抢它，否则会互相拉扯
  const now = Date.now();
  if (now - pStallAt > 15000) { pStallN = 0; pStallAt = now; }
  if (++pStallN < 3) return;
  const cur = pHls.currentLevel;
  const idx = cur >= 0 ? cur : maxLevelIndex(pHls);
  if (idx <= 0) return;
  pAutoDrop = true;
  try { pHls.currentLevel = idx - 1; } catch (e) { /* 忽略 */ }
  setQualityMenu();
  toast('网络跟不上最高画质，已自动降一档；可在「清晰度」里改回');
}
function qualityNote() {
  if (pMode === 'file') {
    toast('当前直接播 115 的原文件，不转码；画面颜色、帧率和音轨都按原片走，能不能硬解取决于浏览器和显卡。');
    return;
  }
  toast('清晰度里列的是网盘提供的在线转码档位，最高 4K / 7.5 Mbps，音轨为 AAC；片源规格看左下角「片源」标签。');
}
// 把 115 返回的源片规格如实标出来，别让人把「4K 档」误当成 4K 母版
let pSrcMeta = null;
let pSrcPc = '';
// 当前选的 115 转码音轨下标（multitrack_list 的 audio_track）。
// 0 是 115 默认音轨；只有用户主动切过才 >0。
let pAudioPick = 0;
// 用户自己点过音轨以后，起播就别再自动改他的选择
let pAudioUserPicked = false;
function paintSourceInfo(s) {
  pSrcMeta = s || null;
  if (!pSrcMeta || !Array.isArray(pSrcMeta.audioTracks) || pAudioPick >= pSrcMeta.audioTracks.length) pAudioPick = 0;
  // 115 的 4K 片常把默认音轨做成 7.1：Chrome/Edge 的 MSE 只认到 5.1，
  // 一 append 就 bufferAppendError，画面直接起不来。没手动选过音轨时，
  // 起播先挑一条浏览器能解的那条（5.1 / 立体声）。
  const tr = (pSrcMeta && Array.isArray(pSrcMeta.audioTracks)) ? pSrcMeta.audioTracks : [];
  if (!pAudioUserPicked && tr.length > 1) {
    const cur = tr[pAudioPick];
    if (cur && cur.webSafe === false) {
      const safe = tr.findIndex((t) => t && t.webSafe !== false);
      if (safe >= 0) pAudioPick = safe;
    }
  }
  const el = $('#pSrc'); if (!el) return;
  if (!s) { el.style.display = 'none'; el.textContent = ''; return; }
  const bits = [];
  // 顶栏只给用户看得懂的档位，不再挂 2048×1152 这种调试参数；完整参数还在画质说明里
  const h = Number(s.height) || 0;
  const w = Number(s.width) || 0;
  // 电影常带上下黑边：1920×968 仍是 1080P，不能因为高度没过 1000 就标成 720P。
  if (h >= 2000 || w >= 3800) bits.push('4K');
  else if (h >= 1000 || w >= 1900) bits.push('1080P');
  else if (h >= 700 || w >= 1200) bits.push('720P');
  else if (h) bits.push(h + 'P');
  bits.push(s.hdr && s.hdr !== 'sdr' ? String(s.hdr).toUpperCase() : 'SDR');
  if (s.dolbyVision) bits.push('杜比视界');
  const full = bits.join(' · ');
  // 窄屏放不下就只留档位和 HDR
  const mini = bits.slice(0, Math.min(2, bits.length)).join(' · ');
  el.textContent = '';
  const a = document.createElement('span'); a.className = 'psrc-full'; a.textContent = full;
  const b = document.createElement('span'); b.className = 'psrc-mini'; b.textContent = mini;
  el.appendChild(a); el.appendChild(b);
  el.title = pMode === 'file'
    ? '当前直接播 115 原文件：不转码，颜色 / 帧率 / 音轨按原片走。点这里看说明。'
    : '115 在线播放只给转码流：画面重新编码、音轨压成 AAC 立体声。点这里看完整说明。';
  el.onclick = qualityNote;
  el.style.display = '';
}

// 播放器起播时补一次源片规格/音轨清单：普通卡片起播不走 loadByPc，
// 不补的话 115 双音轨文件在音轨菜单里永远只有一条转码 AAC。
function loadSrcMeta(pc) {
  if (!pc || pSrcPc === pc) return;
  pSrcPc = pc;
  api('GET', '/api/play/info?pc=' + encodeURIComponent(pc)).then((r) => {
    if (pCurPc !== pc) return;
    if (r && r.src) {
      paintSourceInfo(r.src);
      const tracks = Array.isArray(r.src.audioTracks) ? r.src.audioTracks : [];
      const sel = tracks.findIndex((t) => t && t.selected);
      // 115 默认选中的若是 7.1（webSafe=false），别把 paintSourceInfo 刚挑好的安全音轨覆盖回去。
      if (sel > 0 && !pAudioUserPicked && tracks[sel] && tracks[sel].webSafe !== false) pAudioPick = sel;
      setAudioMenu();
    } else {
      pSrcPc = '';
    }
  }).catch(() => { if (pCurPc === pc) pSrcPc = ''; });
}

const PV = () => $('#pv');
let pHls = null, pCurM3u8 = '', pCurPc = '', pEpsList = [], pEpsOpen = false;
let pTracks = null, pTracksPc = '', pTracksLoading = false, pTrackReq = 0;

// 有些手机浏览器/套壳 WebView 的 media query 不认 pointer:coarse，宽度也可能报成 980。
// 用 JS 再兜一层：窄屏或触屏设备统一走「底部抽屉」样式。
function syncMobilePlayerUI() {
  const touch = ('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0;
  const on = window.innerWidth <= 720 || (touch && window.innerWidth <= 1024);
  document.body.classList.toggle('pm-mobile', on);
}
syncMobilePlayerUI();
window.addEventListener('resize', syncMobilePlayerUI, { passive: true });
// 手机浏览器默认禁止「带声音的自动播放」。以前直接 play() 被拦掉，视频就一直停在暂停态，
// 安卓还会顺手掐掉暂停元素的拉流，表现成「进度 0:00 一直转圈」。这里先静音起播，出画面再还原声音。
let pAutoMuted = false;
// 用户明确按过静音 / 把音量拖到 0：这是偏好，不能被「自动播放先静音」覆盖。
// 以前只记 pAutoMuted，重开一集又会被自动解静音；而自动静音后点音轨按钮又不会恢复声音。
let pMutePref = false;
try { pMutePref = localStorage.getItem('wb-play-mute') === '1'; } catch (e) { /* 忽略 */ }
/* ---------------- 起播自救：卡住的时候点一下真的能播 ----------------
   以前 play() 被拒只写一句「点一下画面开始播放」：这句提示本身点不动，
   手机上点画面又只切控制条，点中间 ▶ 的失败还被 catch 吞掉 —— 卡住就只能退出重进。
   现在：提示、画面、▶、底栏播放键都走 resumePlayback；失败按原因分流，
   媒体源已经被拆掉就按当前线路重挂，挂不起来才弹错误框。 */
let pReviveN = 0;          // 同一集最多自动重挂 2 次，防死循环
let pStartWd = null;       // 起播看门狗
let pUserPaused = false;   // 用户自己按的暂停：看门狗别抢着起播

function playerOn() { return !!($('#player') && $('#player').classList.contains('on')); }

/* ---------------- 播放时屏幕常亮 ----------------
   以前播放器完全没有申请屏幕常亮：手机浏览器里自定义全屏不是原生 <video> 全屏，
   系统照常按自动锁屏时间息屏；电脑端只是休眠时间设得长，看起来像没事。
   现在：能走标准 Screen Wake Lock API 就走原生锁（需 HTTPS/localhost）；
   没有 API（老 iOS、部分内置浏览器、HTTP 访问）或系统拒绝（低电量/省电模式）时，
   退回一段 2px 隐藏静音循环视频保持媒体播放，思路来自开源 NoSleep.js（MIT）。
   只在播放器打开且正在播放/起播时持有；暂停、结束、投屏、报错、退出、切后台立刻释放。 */
const P_WAKE_FALLBACK_MP4 = 'data:video/mp4;base64,AAAAHGZ0eXBNNFYgAAACAGlzb21pc28yYXZjMQAAAAhmcmVlAAAGF21kYXTeBAAAbGliZmFhYyAxLjI4AABCAJMgBDIARwAAArEGBf//rdxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNDIgcjIgOTU2YzhkOCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMTQgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDE6MHgxMTEgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz02IGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTI1MCBrZXlpbnRfbWluPTI1IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCB2YnZfbWF4cmF0ZT03NjggdmJ2X2J1ZnNpemU9MzAwMCBjcmZfbWF4PTAuMCBuYWxfaHJkPW5vbmUgZmlsbGVyPTAgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAFZliIQL8mKAAKvMnJycnJycnJycnXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXiEASZACGQAjgCEASZACGQAjgAAAAAdBmjgX4GSAIQBJkAIZACOAAAAAB0GaVAX4GSAhAEmQAhkAI4AhAEmQAhkAI4AAAAAGQZpgL8DJIQBJkAIZACOAIQBJkAIZACOAAAAABkGagC/AySEASZACGQAjgAAAAAZBmqAvwMkhAEmQAhkAI4AhAEmQAhkAI4AAAAAGQZrAL8DJIQBJkAIZACOAAAAABkGa4C/AySEASZACGQAjgCEASZACGQAjgAAAAAZBmwAvwMkhAEmQAhkAI4AAAAAGQZsgL8DJIQBJkAIZACOAIQBJkAIZACOAAAAABkGbQC/AySEASZACGQAjgCEASZACGQAjgAAAAAZBm2AvwMkhAEmQAhkAI4AAAAAGQZuAL8DJIQBJkAIZACOAIQBJkAIZACOAAAAABkGboC/AySEASZACGQAjgAAAAAZBm8AvwMkhAEmQAhkAI4AhAEmQAhkAI4AAAAAGQZvgL8DJIQBJkAIZACOAAAAABkGaAC/AySEASZACGQAjgCEASZACGQAjgAAAAAZBmiAvwMkhAEmQAhkAI4AhAEmQAhkAI4AAAAAGQZpAL8DJIQBJkAIZACOAAAAABkGaYC/AySEASZACGQAjgCEASZACGQAjgAAAAAZBmoAvwMkhAEmQAhkAI4AAAAAGQZqgL8DJIQBJkAIZACOAIQBJkAIZACOAAAAABkGawC/AySEASZACGQAjgAAAAAZBmuAvwMkhAEmQAhkAI4AhAEmQAhkAI4AAAAAGQZsAL8DJIQBJkAIZACOAAAAABkGbIC/AySEASZACGQAjgCEASZACGQAjgAAAAAZBm0AvwMkhAEmQAhkAI4AhAEmQAhkAI4AAAAAGQZtgL8DJIQBJkAIZACOAAAAABkGbgCvAySEASZACGQAjgCEASZACGQAjgAAAAAZBm6AnwMkhAEmQAhkAI4AhAEmQAhkAI4AhAEmQAhkAI4AhAEmQAhkAI4AAAAhubW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAABDcAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAzB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+kAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAALAAAACQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPpAAAAAAABAAAAAAKobWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAB1MAAAdU5VxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAACU21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAhNzdGJsAAAAr3N0c2QAAAAAAAAAAQAAAJ9hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAALAAkABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAALWF2Y0MBQsAN/+EAFWdCwA3ZAsTsBEAAAPpAADqYA8UKkgEABWjLg8sgAAAAHHV1aWRraEDyXyRPxbo5pRvPAyPzAAAAAAAAABhzdHRzAAAAAAAAAAEAAAAeAAAD6QAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAABAAAAAQAAAIxzdHN6AAAAAAAAAAAAAAAeAAADDwAAAAsAAAALAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAAiHN0Y28AAAAAAAAAHgAAAEYAAANnAAADewAAA5gAAAO0AAADxwAAA+MAAAP2AAAEEgAABCUAAARBAAAEXQAABHAAAASMAAAEnwAABLsAAATOAAAE6gAABQYAAAUZAAAFNQAABUgAAAVkAAAFdwAABZMAAAWmAAAFwgAABd4AAAXxAAAGDQAABGh0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAABDcAAAAAAAAAAAAAAAEBAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAQkAAADcAABAAAAAAPgbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAC7gAAAykBVxAAAAAAALWhkbHIAAAAAAAAAAHNvdW4AAAAAAAAAAAAAAABTb3VuZEhhbmRsZXIAAAADi21pbmYAAAAQc21oZAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAADT3N0YmwAAABnc3RzZAAAAAAAAAABAAAAV21wNGEAAAAAAAAAAQAAAAAAAAAAAAIAEAAAAAC7gAAAAAAAM2VzZHMAAAAAA4CAgCIAAgAEgICAFEAVBbjYAAu4AAAADcoFgICAAhGQBoCAgAECAAAAIHN0dHMAAAAAAAAAAgAAADIAAAQAAAAAAQAAAkAAAAFUc3RzYwAAAAAAAAAbAAAAAQAAAAEAAAABAAAAAgAAAAIAAAABAAAAAwAAAAEAAAABAAAABAAAAAIAAAABAAAABgAAAAEAAAABAAAABwAAAAIAAAABAAAACAAAAAEAAAABAAAACQAAAAIAAAABAAAACgAAAAEAAAABAAAACwAAAAIAAAABAAAADQAAAAEAAAABAAAADgAAAAIAAAABAAAADwAAAAEAAAABAAAAEAAAAAIAAAABAAAAEQAAAAEAAAABAAAAEgAAAAIAAAABAAAAFAAAAAEAAAABAAAAFQAAAAIAAAABAAAAFgAAAAEAAAABAAAAFwAAAAIAAAABAAAAGAAAAAEAAAABAAAAGQAAAAIAAAABAAAAGgAAAAEAAAABAAAAGwAAAAIAAAABAAAAHQAAAAEAAAABAAAAHgAAAAIAAAABAAAAHwAAAAQAAAABAAAA4HN0c3oAAAAAAAAAAAAAADMAAAAaAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAAAJAAAACQAAAAkAAACMc3RjbwAAAAAAAAAfAAAALAAAA1UAAANyAAADhgAAA6IAAAO+AAAD0QAAA+0AAAQAAAAEHAAABC8AAARLAAAEZwAABHoAAASWAAAEqQAABMUAAATYAAAE9AAABRAAAAUjAAAFPwAABVIAAAVuAAAFgQAABZ0AAAWwAAAFzAAABegAAAX7AAAGFwAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNTUuMzMuMTAw';
let pWakeWant = false;
let pWakeSentinel = null;
let pWakeRequesting = false;
let pWakeFallback = null;
let pWakeRetryT = null;

function wakeHolding() {
  if (!pWakeWant || !playerOn() || window.CAST_ON || document.visibilityState === 'hidden') return false;
  return !pUserPaused;
}
function wakeFallbackEl() {
  if (pWakeFallback) return pWakeFallback;
  const el = document.createElement('video');
  el.id = 'pWakeV';
  el.setAttribute('playsinline', '');
  el.setAttribute('webkit-playsinline', '');
  el.setAttribute('disableRemotePlayback', '');
  el.setAttribute('aria-hidden', 'true');
  el.tabIndex = -1;
  el.muted = true;
  el.defaultMuted = true;
  el.loop = true;
  el.preload = 'auto';
  el.src = P_WAKE_FALLBACK_MP4;
  el.style.cssText = 'position:fixed!important;right:1px!important;bottom:1px!important;width:2px!important;height:2px!important;opacity:0.01!important;pointer-events:none!important;z-index:0!important;';
  el.addEventListener('loadedmetadata', () => {
    if (Number(el.duration) > 1) {
      el.addEventListener('timeupdate', () => {
        if (el.currentTime > 0.5) { try { el.currentTime = 0; } catch (e) { /* 忽略 */ } }
      });
    }
  });
  document.body.appendChild(el);
  pWakeFallback = el;
  return el;
}
function wakeFallbackStop() {
  if (pWakeFallback) { try { pWakeFallback.pause(); } catch (e) { /* 忽略 */ } }
}
function wakeFallbackPlay() {
  if (!wakeHolding() || (pWakeSentinel && !pWakeSentinel.released)) return;
  const el = wakeFallbackEl();
  if (!el.paused) return;
  try {
    const pr = el.play();
    if (pr && pr.catch) pr.catch(() => { /* 没手势被拦时，等用户下一次点按再补 */ });
  } catch (e) { /* 忽略 */ }
}
function wakeReleaseNative() {
  const s = pWakeSentinel;
  pWakeSentinel = null;
  if (s) {
    try { const pr = s.release(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) { /* 忽略 */ }
  }
}
function wakeDropLock() {
  clearTimeout(pWakeRetryT); pWakeRetryT = null;
  wakeReleaseNative();
  wakeFallbackStop();
}
function wakeStop() {
  pWakeWant = false;
  wakeDropLock();
}
function wakeNativeRequest() {
  if (!wakeHolding()) return;
  if (typeof navigator === 'undefined' || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
  if (pWakeSentinel || pWakeRequesting) return;
  pWakeRequesting = true;
  let req;
  try { req = navigator.wakeLock.request('screen'); } catch (e) { pWakeRequesting = false; return; }
  Promise.resolve(req).then((s) => {
    pWakeRequesting = false;
    if (!s) return;
    if (!wakeHolding()) { try { s.release(); } catch (e) { /* 忽略 */ } return; }
    if (pWakeSentinel) { try { pWakeSentinel.release(); } catch (e) { /* 忽略 */ } }
    pWakeSentinel = s;
    // 原生锁拿到后停掉兜底视频，省一点电
    if (pWakeFallback) { try { pWakeFallback.pause(); } catch (e) { /* 忽略 */ } }
    if (s && s.addEventListener) s.addEventListener('release', () => {
      if (pWakeSentinel !== s) return;
      pWakeSentinel = null;
      // 系统切后台/省电模式可能收回锁：还在播就补一次，实在不行靠兜底视频
      if (wakeHolding()) {
        clearTimeout(pWakeRetryT);
        pWakeRetryT = setTimeout(() => {
          if (wakeHolding() && !pWakeSentinel) { wakeNativeRequest(); wakeFallbackPlay(); }
        }, 1000);
      }
    }, { once: true });
  }).catch(() => {
    pWakeRequesting = false;
    if (wakeHolding()) wakeFallbackPlay();
  });
}
function wakeEnsure() {
  if (!pWakeWant) return;
  if (!wakeHolding()) { wakeDropLock(); return; }
  wakeNativeRequest();
  wakeFallbackPlay();
}
// 在用户点播/点继续播放的手势里调用：原生锁和隐藏视频同时申请，兼容 iOS 的手势限制
function wakeStart() {
  pWakeWant = true;
  wakeEnsure();
}
// 任何一次点按都补一次：如果刚才隐藏视频被浏览器拦了，手势里还能救回来
function wakeGestureRetry() {
  if (!pWakeWant || !wakeHolding()) return;
  wakeEnsure();
}
document.addEventListener('pointerdown', wakeGestureRetry, { capture: true, passive: true });
document.addEventListener('click', wakeGestureRetry, { capture: true, passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') wakeDropLock();   // 保留播放意图，回来继续
  else if (pWakeWant && wakeHolding()) wakeEnsure();
});
window.addEventListener('pageshow', () => { if (pWakeWant && wakeHolding()) wakeEnsure(); });
window.__pWakeDebug = () => ({
  supported: !!(navigator.wakeLock && navigator.wakeLock.request),
  secure: !!window.isSecureContext,
  want: pWakeWant,
  holding: wakeHolding(),
  native: !!(pWakeSentinel && !pWakeSentinel.released),
  fallback: !!(pWakeFallback && !pWakeFallback.paused),
  fallbackReady: !!pWakeFallback,
});

function paintTapPlay(text) {
  const m = $('#pMsg');
  if (!m) return;
  m.textContent = text || '点一下画面开始播放';
  m.classList.remove('hide', 'err');
  m.onclick = () => resumePlayback();
}

// 区分「浏览器不让播」「被我们自己的 pause 打断」「媒体源已经废了」
function playFailKind(v, err) {
  const name = String((err && err.name) || '');
  const noSrc = (v.networkState === 3) || (v.readyState === 0) || !v.currentSrc;
  if (name === 'NotAllowedError') return 'blocked';
  if (name === 'AbortError' && !noSrc) return 'aborted';
  return 'dead';
}

// 按当前线路重挂一次（还停在片头就从头来，别让用户去翻选集）
// 已经出过画面的长卡顿：15 秒进度不动就按当前位置重连一次。
// 以前只有起播看门狗，播到一半 CDN 断流时页面会一直转圈，用户只能退出重进。
function armStuckWatch() {
  clearTimeout(pStuckTimer);
  if (!pGotMedia || !playerOn()) return;
  const v = PV();
  if (!v || v.paused || v.ended) return;
  const t0 = Number(v.currentTime) || 0;
  pStuckTimer = setTimeout(() => {
    if (!playerOn() || !pGotMedia) return;
    const x = PV();
    if (!x || x.paused || x.ended) return;
    if ((Number(x.currentTime) || 0) > t0 + 0.4 || x.readyState >= 3) return;
    if (revivePlayback()) toast('网络卡住了，已从当前进度自动重连', { kind: 'warn', duration: 4000 });
  }, 15000);
}
function clearStuckWatch() {
  clearTimeout(pStuckTimer);
  pStuckTimer = null;
}

function revivePlayback() {
  if (!playerOn() || !pCurPc || pReviveN >= 2) return false;
  pReviveN++;
  const v = PV();
  const pos = Number(v && v.currentTime) || 0;
  const m = $('#pMsg');
  if (m) { m.onclick = null; m.textContent = pos > 5 ? ('播放断了，正从 ' + Math.floor(pos) + ' 秒重连…') : '播放器没起来，正在自动重连…'; m.classList.remove('hide', 'err'); }
  const s = $('#pSpin'); if (s) s.classList.add('on');
  // 已经看了几分钟再断，不能把进度清零重来；解码线路就按当前位置重挂代理流。
  if (pMode === 'proxy' && pos > 5) {
    attachHls(pCurPc, { pos, audio: pAudioPick });
    return true;
  }
  // 自动重连也算接着等：秒数别倒回 1，不然还是"原地打转"那个观感
  startPlayback(pCurPc, pMode, true);
  return true;
}

// 全站统一「点一下接着播」的入口
function resumePlayback() {
  const v = PV();
  if (!v || !playerOn()) return;
  if (!v.paused) return;
  pUserPaused = false;
  wakeStart();
  // 源已经被拆掉（切线路/连点打架留下空元素）：直接重挂，
  // 不然对空元素 play() 会“成功”但永远停在 0 秒，又是一个点不动的坑
  const noSrc = !v.currentSrc || v.networkState === 0 || v.networkState === 3;
  if (noSrc && revivePlayback()) return;
  const m = $('#pMsg');
  if (m) { m.onclick = null; m.textContent = '正在起播…'; m.classList.remove('hide', 'err'); }
  const s = $('#pSpin'); if (s) s.classList.add('on');
  let pr = null;
  try { pr = v.play(); } catch (e) { pr = null; }
  if (pr && pr.catch) pr.catch((e) => {
    const kind = playFailKind(v, e);
    if (kind === 'blocked') { paintTapPlay('浏览器这次还不让播，再点一下画面'); return; }
    if (kind === 'aborted') {
      setTimeout(() => { if (v.paused && !v.ended) { try { v.play().catch(() => {}); } catch (e2) { /* 忽略 */ } } }, 260);
      return;
    }
    // 媒体源已经被拆了（切线路 / 连点打架）：重挂一次，挂不起来才报错
    if (!revivePlayback()) {
      const s2 = $('#pSpin'); if (s2) s2.classList.remove('on');
      showPlayerError('播放器没能重新连上片源，点「重试」再来一次', () => { pReviveN = 0; startPlayback(pCurPc, pMode); });
    }
  });
  armStartWatchdog();
}

// 起播看门狗：6 秒还停在 0 秒先悄悄再点一次；12 秒还是 0 秒才动手
// （已经缓冲到数据说明只是慢，别打扰；用户自己按的暂停也不碰）
function armStartWatchdog() {
  const stuckAtZero = (x) => {
    if (x.ended || pUserPaused || x.currentTime > 0.5) return false;
    // 有数据在流只是慢：放过，别把好线掐了
    const hasBuf = x.buffered && x.buffered.length && x.buffered.end(x.buffered.length - 1) > 0.2;
    return !(hasBuf || x.readyState >= 2);
  };
  clearTimeout(pStartWd);
  pStartWd = setTimeout(() => {
    if (!playerOn()) return;
    const v = PV(); if (!v) return;
    if (!stuckAtZero(v)) return;
    if (v.paused) { try { v.play().catch(() => {}); } catch (e) { /* 忽略 */ } }
    clearTimeout(pStartWd);
    pStartWd = setTimeout(() => {
      if (!playerOn()) return;
      const v2 = PV(); if (!v2) return;
      if (!stuckAtZero(v2)) return;
      // 停着没动：多半是自动播放被拦，给一个真能点的入口，别再空等
      if (v2.paused) { paintTapPlay(); return; }
      // 没暂停但一直 0 秒、又一点数据都没到 → 这条线确实死了，重挂一次
      revivePlayback();
    }, 6000);
  }, 6000);
}

// 自动静音只是过浏览器自动播放那关；用户一旦碰播放器（画面、控制栏、键盘都算），
// 就把声音还回去。以前只在 video 上挂 pointerdown，点音轨/字幕按钮不算，结果一直静音。
function hasUserGesture() {
  try {
    const ua = navigator.userActivation;
    return !ua || ua.hasBeenActive !== false;
  } catch (e) { return true; }
}
function restoreAutoSound() {
  if (!pAutoMuted || pMutePref) return false;
  const v = PV();
  if (!v) return false;
  try { v.muted = false; } catch (e) { /* 忽略 */ }
  pAutoMuted = false;
  paintPMute(false);
  const vol = $('#pVol');
  if (vol && Number(vol.value) === 0) { v.volume = 1; vol.value = '100'; }
  return true;
}

function kickPlay(v) {  // 已经在播（切音轨、换清晰度、重连后补挂）就别再把它静音：没有新的 playing 事件
  // 就没有首帧回调，muted 会一直停在 true，看起来就是“画面有、声音没了”。
  if (!v.paused) {
    if (pAutoMuted) restoreAutoSound();
    return;
  }
  if (!pMutePref && !v.muted) { try { v.muted = true; pAutoMuted = true; } catch (e) { /* 忽略 */ } }
  let abortN = 0;
  const tryPlay = () => {
    if (!v.paused) return;
    let pr = null;
    try { pr = v.play(); } catch (e) { pr = null; }
    if (pr && pr.catch) {
      pr.catch((err) => {
        const kind = playFailKind(v, err);
        // 被我们自己的 pause（切线路、换集）打断，不是浏览器禁播：
        // 补两次 play() 就好，别把用户丢在「点一下」那句提示上
        if (kind === 'aborted') {
          if (abortN++ < 2) setTimeout(() => { if (v.paused && !v.ended) tryPlay(); }, 260);
          return;
        }
        // 已经在播过了：这是切换/抖动，不打扰，交给上面的补播
        if (pGotMedia && kind === 'blocked') return;
        if (kind === 'blocked') { paintTapPlay(); return; }
        // 媒体源废了 / 元素状态不对：直接重挂，不指望用户去点
        revivePlayback();
      });
    }
  };
  tryPlay();
  // 有些浏览器在元数据就绪前会挂起 play()，等首片到了再补一次；
  // 只补一次，避免和正常播放事件打架。
  const retry = () => { if (v.paused && !v.ended) tryPlay(); };
  v.addEventListener('loadedmetadata', retry, { once: true });
  v.addEventListener('canplay', retry, { once: true });
  armStartWatchdog();
}
// 断网/抖动恢复后，浏览器有时把媒体元素留在 paused（seek 被中断、play() 被 AbortError 吃掉）。
// 只在“已经出过画面、用户没主动暂停”时补一脚，别把用户自己按的暂停又抢着播起来。
function resumeAfterRecovery() {
  if (!pGotMedia || !playerOn() || pUserPaused) return false;
  const v = PV();
  if (!v || !v.paused || v.ended) return false;
  kickPlay(v);
  return true;
}
// 秒播直连：direct = 浏览器原生 HLS 直连 115 CDN；proxy = hls.js 经本机/Worker 代理
let pMode = 'proxy', pDirectQ = directPref(), pPlayAt = 0, pGotMedia = false;
// 「已等 N 秒」的总起点：自动换线路不重置它，只有重新起播 / 换片 / 断线重连才重置
let pWaitFrom = 0, pAutoN = 0;
// 手机 / 平板（触摸优先）走另一套控制条交互：点画面呼出，不自作主张暂停
const IS_TOUCH = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || ('ontouchstart' in window);
let pWasIdle = false;
function setPlayerVolume(val, persist) {
  const x = PV();
  if (!x) return 0;
  const n = Math.min(1, Math.max(0, Number(val) || 0));
  x.volume = n;
  x.muted = n <= 0;
  pMutePref = x.muted;
  pAutoMuted = false;
  paintPMute(x.muted);
  const vb = $('#pVol'); if (vb) vb.value = String(Math.round(n * 100));
  if (persist) {
    try {
      localStorage.setItem('wb-play-vol', String(n));
      localStorage.setItem('wb-play-mute', x.muted ? '1' : '0');
    } catch (e) { /* 忽略 */ }
  }
  return n;
}
let pSwallow = false, pSwallowT = 0;   // 「叫出控制条」那一下点击要吞掉，别顺手按到按钮
let pSlowTimer = null, pWatchdog = null, pRetryDone = false;
let pStuckTimer = null;   // 已经出过画面后的长时间 0 进度看门狗
let pRecoverAt = 0, pRecoverN = 0;   // 长期播放中的断流自动重连，避免一次抖动后直接报错
let pDirectCands = [], pDirectIdx = 0, pDirectAt = 0;
function playModePref() { try { return localStorage.getItem('wb-play-mode') || ''; } catch (e) { return ''; } }
function setPlayModePref(m) {
  try { localStorage.setItem('wb-play-mode', m); localStorage.setItem('wb-play-mode-user', m); } catch (e) { /* 忽略 */ }
}
function canNativeHls() {
  // 不能只信 canPlayType：桌面 Edge/Chromium 对 m3u8 也返回 "maybe"，
  // 实测却直接 DEMUXER_ERROR_COULD_NOT_PARSE（连一个分片都不请求）。
  // 真正能原生播 HLS 的是 iOS/macOS Safari 与 Android 平台播放器。
  const ua = String(navigator.userAgent || '');
  if (/Android/i.test(ua)) {
    // 国产手机浏览器（荣耀/华为/小米）大多不支持原生 HLS，会把 m3u8 当成文件下载，
    // 表现就是播放器打开后一直 0:00 / 黑屏。只有明确报 probably 才走直连，其余交给 hls.js。
    try {
      const v = document.createElement('video');
      return v.canPlayType('application/vnd.apple.mpegurl') === 'probably';
    } catch (e) { return false; }
  }
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (/Mac OS X/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) return true;
  return false;
}
// 手机/小屏触屏：胶囊只做静态落位，不跑滑动、拉伸、模糊这些重动画。
// 电脑端不命中这个判断，原有液态玻璃效果保持不动。
function liteGlassUI() {
  try {
    return matchMedia('(max-width: 640px)').matches
      || (matchMedia('(max-width: 1024px)').matches && matchMedia('(pointer: coarse)').matches);
  } catch (e) { return false; }
}
// 浏览器能不能直接吃 115 原片。MKV 容器在 Chromium/Edge 里本身就不支持，
// 就算 HEVC 能硬解，标成 video/x-matroska 也会卡在“等第一帧”；所以 MKV 不再自动走原画。
function canPlayFile(name) {
  try {
    const v = document.createElement('video');
    if (/\.mkv$/i.test(String(name || '')) && !v.canPlayType('video/x-matroska; codecs="hvc1.2.4.L153.B0"')) return false;
    const codecs = ['hvc1.2.4.L153.B0', 'hev1.2.4.L153.B0', 'hvc1.2.4.L120.B0'];
    return codecs.some((c) => {
      const r = v.canPlayType('video/mp4; codecs="' + c + '"');
      return r === 'probably' || r === 'maybe';
    });
  } catch (e) { return false; }
}
// 这条片子是不是只有浏览器解不了的音轨（DTS / TrueHD）。
// 有画面没声音基本都出在这里：115 的 4K 原盘常带 DTS-HD，手机浏览器只认 AAC/MP3。
function onlyUnsupportedAudio() {
  const list = (((pTracks && pTracks.ok && pTracks.tracks) || [])).filter((t) => t && t.type === 'audio');
  if (!list.length) return false;
  return list.every((t) => /^A_(DTS|TRUEHD)/i.test(String(t.codec || '')));
}
function preferredMode() {
  if (window.__pForceFile) return 'file';
  const f = playModePref();
  const userPicked = (() => { try { return localStorage.getItem('wb-play-mode-user') === f; } catch (e) { return false; } })();
  if (f === 'file' && userPicked && canPlayFile()) return 'file';
  if (f === 'direct' && canNativeHls()) return 'direct';
  if (f === 'proxy') return 'proxy';
  if (window.__pAutoProxy) return 'proxy';   // 本次会话直连失败过，别每次都白等 7 秒
  // 网页播放器默认走兼容 HLS：115 的 4K 原片普遍是 MKV + HEVC + DTS-HD，
  // 浏览器不是容器不支持，就是音轨解不了，自动选“原画”只会卡在等第一帧。
  // 原画保留给用户手动点，并在失败时自动回退。
  return (window.IS_LOCAL === false && canNativeHls()) ? 'direct' : 'proxy';
}
// 老版本自动把 wb-play-mode 写成 file；这次升级清掉自动值，
// 只保留用户自己在播放器/设置里点过的选择。
try {
  if (!localStorage.getItem('wb-file-mode-v2')) {
    localStorage.setItem('wb-file-mode-v2', '1');
    if (playModePref() === 'file' && localStorage.getItem('wb-play-mode-user') !== 'file') localStorage.removeItem('wb-play-mode');
  }
} catch (e) { /* 忽略 */ }
let pTipV = null, pTipHls = null, pTipBusy = false, pTipLast = -99, pTipOk = true;
let pTipPending = null, pTipBucket = -1, pTipTimer = null, pWarmT = null;
let pTipHover = false, pTipPc = '';
const pTipCache = new Map();
const pTipBad = new Map();
// 预览面板：没抓到画面时只留时间，不要挂一块黑框
function tipFrame(has) {
  const tip = $('#pTip');
  if (tip) tip.classList.toggle('noframe', has !== true);
}
let pHideT = null, pDrag = false, pPosAt = 0, pRecAt = 0, pCurItem = null, pSwitchAt = 0;
let pPlayOrigin = null;   // 从详情进播放器时记下下面那层详情，返回/刷新恢复都用它
let pIntroData = null, pIntroKey = '', pIntroPollT = null, pOutroDonePc = '', pSkipDonePc = '', pIntroDuration = 0;
let pIntroCal = Object.create(null);
// 自动片头/片尾 v3：只在多集互相对上、置信度足够高时才自动跳；
// 证据不够就只露出「跳过片头 / 跳过片尾」按钮，绝不靠猜。
const AUTO_SKIP_FEATURE = true;
const INTRO_AUTO_CONF = 0.6;
const OUTRO_AUTO_CONF = 0.46;

const fmtT = (s) => {
  s = Math.max(0, Math.floor(Number(s) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(x).padStart(2, '0');
};

function closePlayer() {
  const v = PV();
  // 记一笔「继续观看」：只要真播过 2 秒就记，几秒也算；并立刻同步到服务端
  try {
    if (pCurItem && (Number(v.currentTime) || 0) >= WATCH_RECORD_MIN) {
      recordPlaying(true);
      flushProgress();
    }
  } catch (e) { /* 忽略 */ }
  try { v.pause(); } catch (e) { /* 忽略 */ }
  wakeStop();
  if (pHls) { try { pHls.destroy(); } catch (e) { /* 忽略 */ } pHls = null; }
  destroyTip();
  v.removeAttribute('src'); try { v.load(); } catch (e) { /* 忽略 */ }
  $('#player').classList.remove('on');
  clearTimeout(pHideT);
  $('#pWrap').classList.remove('idle');
  $('#pStage').classList.remove('idle');
  $('#pMsg').classList.add('hide');
  $('#pEps').classList.remove('on');
  if (pEpsOpen) hubPop('eps');          // 选集那层也压过历史，一起退掉
  pEpsOpen = false;
  if (typeof hideNextTip === 'function') hideNextTip();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('#pWrap').classList.remove('fsfill');
  $('#pWrap').classList.remove('fsrot-wrap');
  document.documentElement.classList.remove('fsrot');
  // 从详情进播放器时详情只是留在下面，播放器关掉后还要接着用
  const dBehind = $('#detail');
  if (dBehind) dBehind.inert = false;
  cancelPosterExpand();
  try { localStorage.setItem('wb-play-vol', String(v.volume)); } catch (e) { /* 忽略 */ }
  hubPop('player');
}
// 刷新/关闭标签页时兜底：正在播且超过 2 秒也立刻把观看记录写回服务端
window.addEventListener('pagehide', () => {
  try {
    const v = PV();
    if (pCurItem && v && (Number(v.currentTime) || 0) >= WATCH_RECORD_MIN) recordPlaying(true);
    flushProgress();
    wakeStop();
  } catch (e) { /* 忽略 */ }
});

/* ---------------- 手机「返回键」：逐层关，不再整站退出 ----------------
   以前手机按返回，浏览器直接把整个站退掉，片也停了。现在凡是盖住页面的东西
   （播放器 / 详情 / 设置抽屉 / 通知 / 选集）打开时压一层历史，返回先关最上面那层，
   全都关完了才真的离开站点。 */
let hubLayers = [], hubGuard = 0, hubBusy = false;
// 刷新前最上面那一层是什么（history.state 会跟着这条历史一起活过刷新）。
// 以前播放器开着刷新，地址栏只有 #view=lib，页面就退到影视库列表了。
let BOOT_LAYER = null;
try {
  if (history.state && history.state.hub) BOOT_LAYER = { tag: history.state.hub, data: history.state.data || null };
} catch (e) { BOOT_LAYER = null; }
let BOOT_RESTORING = false;
function hubPush(tag, data) {
  if (!tag || hubLayers.includes(tag)) return;
  hubLayers.push(tag);
  if (BOOT_RESTORING) return;            // 刷新恢复时不新增历史：原来那条还在
  // 刷新恢复选集时，顶上本来就有一条 eps 历史，别再多压一条
  if (window.__hubNoPushOnce === tag) { delete window.__hubNoPushOnce; return; }
  try { history.pushState({ hub: tag, n: hubLayers.length, data: data || null }, ''); } catch (e) { /* 忽略 */ }
}
function hubPop(tag) {
  if (hubBusy) return;                     // 是返回键在关，历史已经退过了，别再退
  const i = hubLayers.lastIndexOf(tag);
  if (i < 0) return;
  hubLayers.splice(i, 1);
  hubGuard++;
  try { history.back(); } catch (e) { hubGuard--; }
}
function hubCloseTop(tag) {
  hubBusy = true;
  try {
    if (tag === 'player') { if ($('#player') && $('#player').classList.contains('on')) closePlayer(); }
    else if (tag === 'detail') { if ($('#detail') && $('#detail').classList.contains('on')) closeDetail(); }
    else if (tag === 'set') { if (typeof closeSet === 'function') closeSet(); }
    else if (tag === 'notif') { if (typeof notifClose === 'function') notifClose(); }
    else if (tag === 'eps') { { const b = $('#pEps'); if (b) b.classList.remove('on'); } pEpsOpen = false; }
  } catch (e) { /* 忽略 */ }
  hubBusy = false;
}

// 浮层只留一层：打开详情时先把设置/通知收掉，打开设置时先把详情收掉。
// 这里只改视觉和 hubLayers，不回退 history，避免“关一个又把另一个带回来”。
function dropHubLayer(tag) {
  const i = hubLayers.lastIndexOf(tag);
  if (i >= 0) hubLayers.splice(i, 1);
}
function dismissSetVisual() {
  const d = $('#setDrawer'), m = $('#setMask');
  if (d) d.classList.remove('on');
  if (m) m.classList.remove('on');
  dropHubLayer('set');
}
function dismissDetailVisual() {
  if ($('#detail') && $('#detail').classList.contains('on')) {
    hideDetailNow(true);
    dropHubLayer('detail');
  }
}
function dismissForNavigation() {
  try {
    dismissSetVisual();
    dismissDetailVisual();
    if ($('#notifPanel') && $('#notifPanel').classList.contains('on') && typeof notifClose === 'function') notifClose();
    const qp = document.getElementById('qpStack');
    if (qp) qp.remove();
  } catch (e) { /* 忽略 */ }
}
window.addEventListener('popstate', () => {
  const syncView = () => {
    // 兜底：地址栏和当前视图如果对不上，就按地址栏纠正（防止守卫计数偏差后页面和 URL 脱节）
    try {
      const q = new URLSearchParams(location.hash.slice(1));
      const v = q.get('view');
      const ft = q.get('ft');
      const dt = q.get('dt');
      if (FIND_TABS.includes(ft)) setFindTab(ft, { noHash: true, noScroll: true });
      if (ft === 'daily' && ['list', 'rules'].includes(dt)) setDailySub(dt);
      if (['lib', 'find', 'sub', 'me'].includes(v) && v !== document.body.dataset.v) {
        switchView(v, false, { noPush: true });
      }
    } catch (e) { /* 忽略 */ }
  };
  if (hubGuard > 0) { hubGuard--; setTimeout(syncView, 0); return; }
  const top = hubLayers.pop();
  if (top) { hubCloseTop(top); setTimeout(syncView, 0); return; }
  // 没有浮层可关，说明这次返回按的是「上一页」：
  // 电脑鼠标侧键、手机返回键、浏览器左上角返回都走这里，把页面切回地址栏里那一个
  syncView();
});

// ---- 进度条悬停预览：用一路静音的第二视频抓当前帧（115 没有雪碧图接口） ----
function destroyTip() {
  pTipPending = null; pTipBusy = false; pTipLast = -99; pTipBucket = -1;
  clearTimeout(pTipTimer);
  if (pTipHls) { try { pTipHls.destroy(); } catch (e) { /* 忽略 */ } pTipHls = null; }
  if (pTipV) { try { pTipV.removeAttribute('src'); pTipV.load(); pTipV.remove(); } catch (e) { /* 忽略 */ } pTipV = null; }
}
function ensureTip() {
  if (pTipV) return pTipV;
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'metadata'; v.crossOrigin = 'anonymous';
  // 不能把它踢到视口外：离屏或 display:none 的 video 常常不解码，drawImage 出来就是黑的。
  // 留在视口左上角 2×2、几乎全透明，既看不见也不影响界面，但能正常出帧。
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:.01;pointer-events:none;z-index:0';
  document.body.appendChild(v);
  const paint = () => {
    const c = $('#pTipCv');
    if (!c) return 'fail';
    const g = c.getContext('2d');
    try { g.drawImage(v, 0, 0, c.width, c.height); } catch (e) { return 'fail'; }   // 跨域/坏帧：彻底放弃
    // 有些片子（4K HEVC / 帧还没解码完）会抓到整幅黑帧，别把黑框糊给用户
    try {
      const px = g.getImageData(0, 0, c.width, c.height).data;
      let sum = 0, peak = 0, n = 0;
      for (let i = 0; i < px.length; i += 4 * 97) {
        const l = px[i] + px[i + 1] + px[i + 2];
        sum += l; n++; if (l > peak) peak = l;
      }
      if (peak < 24 || (n && sum / n < 12)) return 'black';
    } catch (e) { /* 读不了像素就当能画 */ }
    return 'ok';
  };
  const draw = () => {
    // 按隐藏视频真正停在的秒数归档：连点几下时上一帧才回来，也不会贴错格子
    const bucket = Math.floor(v.currentTime / 10) * 10;
    let tries = 0, waits = 0, ended = false;
    const finish = (ok) => {
      if (ended) return;
      ended = true;
      if (ok) {
        try {
          const c = $('#pTipCv');
          pTipCache.set(bucket, c.toDataURL('image/jpeg', 0.7));
          if (pTipCache.size > 48) {               // 最多留 48 格（约 8 分钟足迹），别无限涨
            const k = pTipCache.keys().next().value;
            pTipCache.delete(k);
          }
        } catch (e) { /* 忽略 */ }
        pTipBad.delete(bucket);
      } else {
        pTipBad.set(bucket, Date.now());           // 记一笔，45 秒内这格不再重试，过会儿还能自己好
      }
      if (bucket === pTipBucket) tipFrame(ok);
      pTipBusy = false;
      if (pTipPending != null) { const t = pTipPending; pTipPending = null; askTipFrame(t, true); }
    };
    const attempt = () => {
      if (ended) return;
      if (v.readyState < 2) {                      // 这一帧还没解出来，等它，别急着判黑
        if (++waits > 16) return finish(false);
        return setTimeout(attempt, 220);
      }
      const r = paint();
      if (r === 'ok') return finish(true);
      if (r === 'fail') { pTipOk = false; return finish(false); }
      if (++tries >= 6) return finish(false);
      setTimeout(attempt, 200);
    };
    // 等这一帧真的解码出来再抓；后台播放时 requestVideoFrameCallback 可能一直不回调，另加时间兜底
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => setTimeout(attempt, 20));
    setTimeout(attempt, 350);
  };
  v.addEventListener('seeked', draw);
  if (window.Hls && window.Hls.isSupported()) {
    // 缓冲区压小：这条隐藏视频只抓一帧就走，远程也不该跟正片抢带宽
    const h = new window.Hls({ maxBufferLength: 6, maxMaxBufferLength: 8, maxBufferSize: 8 * 1000 * 1000 });
    h.on(window.Hls.Events.MANIFEST_PARSED, () => {
      if (pTipPending != null) { const t = pTipPending; pTipPending = null; askTipFrame(t, true); }
    });
    h.loadSource(pCurM3u8); h.attachMedia(v);
    pTipHls = h;
  } else if (v.canPlayType('application/vnd.apple.mpegurl')) {
    v.src = pCurM3u8;
    v.addEventListener('loadedmetadata', () => {
      if (pTipPending != null) { const t = pTipPending; pTipPending = null; askTipFrame(t, true); }
    });
  }
  pTipV = v;
  return v;
}
function askTipFrame(t, force) {
  if (!pTipOk) return;
  // 换集了就把上一集的预览帧全丢掉，否则同一秒数会贴出上一集画面
  if (pTipPc !== pCurPc) { pTipCache.clear(); pTipBad.clear(); pTipPc = pCurPc; }
  const bucket = Math.floor(t / 10) * 10;
  if (!force && bucket === pTipBucket) return;      // 一格 10 秒，同一格不重复抓
  pTipBucket = bucket;
  const badAt = pTipBad.get(bucket);
  if (badAt) {
    if (Date.now() - badAt < 45000) { tipFrame(false); return; }
    pTipBad.delete(bucket);                        // 过了一阵子允许再试一次
  }
  const hit = pTipCache.get(bucket);
  if (hit) {
    const im = new Image();
    im.onload = () => {
      if (pTipBucket !== bucket) return;
      const c = $('#pTipCv');
      try { c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); tipFrame(true); } catch (e) { /* 忽略 */ }
    };
    im.onerror = () => { if (pTipBucket === bucket) tipFrame(false); };
    im.src = hit;
    return;
  }
  tipFrame(false);                                  // 帧还没到：先只给时间
  if (!pTipHover) { pTipBucket = -1; return; }      // 鼠标不在进度条上就不去拉流
  if (pTipBusy) { pTipPending = t; return; }
  const v = ensureTip();
  if (!v) return;
  if (!(Number.isFinite(v.duration) && v.duration > 0)) { pTipPending = t; return; }
  pTipBusy = true; pTipLast = t;
  clearTimeout(pTipTimer);
  // 抓不到就松开，别卡死；同时把「当前格」放开，下一次悬停还能重试，
  // 不然第一下没抓到（隐藏播放器还在起播）这 10 秒就永远是空的了。
  pTipTimer = setTimeout(() => {
    pTipBusy = false;
    if (pTipBucket >= 0 && !pTipCache.has(pTipBucket) && !pTipBad.get(pTipBucket)) pTipBucket = -1;
  }, 8000);
  try {
    const target = Math.min(t, Math.max(0, v.duration - 1));
    v.currentTime = target;
  } catch (e) { pTipBusy = false; }
}

// ---- 控制条 ----
// 播放器主按钮统一用线性/实心 SVG，别再让 emoji 和文字符号在不同手机上各长各的
const P_ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
const P_ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
const P_ICON_VOL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 9v6h4l5 4V5L9 9H5Z"/><path d="M17 9.5a4 4 0 0 1 0 5M19.5 7a7.5 7.5 0 0 1 0 10"/></svg>';
const P_ICON_MUTE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 9v6h4l5 4V5L9 9H5Z"/><path d="M17 9l5 5M22 9l-5 5"/></svg>';
function paintPToggle(paused) {
  const b = $('#pToggle'); if (!b) return;
  b.innerHTML = paused ? P_ICON_PLAY : P_ICON_PAUSE;
  b.setAttribute('aria-label', paused ? '播放' : '暂停');
}
function paintPMute(muted) {
  const b = $('#pMute'); if (!b) return;
  b.innerHTML = muted ? P_ICON_MUTE : P_ICON_VOL;
  b.title = muted ? '取消静音（M）' : '静音（M）';
  b.setAttribute('aria-label', muted ? '取消静音' : '静音');
}
// 真正播过 2 秒就落一条观看记录：第一次立刻记，之后每 15 秒刷新一次进度；
// 关闭播放器时 force=true 强制写入最新秒数，哪怕只看了几秒也能在「继续观看 / 最近观看」里找到。
function recordPlaying(force) {
  const v = PV();
  if (!pCurItem || !v) return false;
  const t = Math.floor(Number(v.currentTime) || 0);
  if (t < WATCH_RECORD_MIN) return false;
  const now = Date.now();
  const first = !pRecAt;
  if (!force && pRecAt && now - pRecAt < 15000) return false;
  pRecAt = now;
  try {
    recentTouch({
      id: pCurItem.id, dir: pCurItem.dir, name: pCurItem.name, ...currentEpMeta(),
      pos: t, dur: Math.floor(Number(v.duration) || 0), at: now,
    }, !first && !force);
  } catch (e) { /* 忽略 */ }
  return true;
}
function syncSeek() {
  const v = PV();
  const d = v.duration || 0;
  const pct = d ? (v.currentTime / d) * 100 : 0;
  $('#pDone').style.width = pct + '%';
  $('#pKnob').style.left = pct + '%';
  const b = v.buffered;
  $('#pBuf').style.width = (b && b.length && d ? (b.end(b.length - 1) / d) * 100 : 0) + '%';
  // 时长还没读到的时候别显示 0:00 / 0:00，看着像片长为零
  const cur = $('#pTimeCur'), all = $('#pTimeAll');
  if (cur) cur.textContent = fmtT(v.currentTime);
  if (all) all.textContent = ' / ' + (isFinite(d) && d > 0 ? fmtT(d) : '--:--');
  paintPToggle(v.paused);
  $('#pStage').classList.toggle('paused', v.paused);
  // 只要真的播过 2 秒就先记一条观看记录，后续每 15 秒刷新进度（不再等到 20 秒）
  recordPlaying();
  // 记忆播放位置（每 5 秒存一次）
  if (pCurPc && d > 60 && v.currentTime > 10 && Date.now() - pPosAt > 5000) {
    pPosAt = Date.now();
    // 差 90 秒就到结尾，当这一集已经看完：把进度清掉。
    // 不清的话下次再点开这一集，会直接跳到片尾，用户以为「一打开就播完了」。
    savePos(pCurPc, d - v.currentTime <= 90 ? 0 : v.currentTime);
  }
}

// 把 HLS 的 level 翻译成人话：115 会给档位名（1080P / 4K），拿不到就按分辨率归到标准档。
// 之前直接拿 height 拼「808P」，因为宽银幕电影去掉上下黑边只有八百多行，看着很懵。
function qualityName(L) {
  const defs = window.P_DEFS || {};
  const keys = Object.keys(defs).map(Number).filter((x) => x > 0).sort((a, b) => a - b);
  const br = Number(L && L.bitrate) || 0;
  if (keys.length && br) {
    let best = keys[0], gap = Math.abs(keys[0] - br);
    keys.forEach((k) => { const g = Math.abs(k - br); if (g < gap) { gap = g; best = k; } });
    if (gap <= best * 0.3) return defs[best] || defs[String(best)] || '';
  }
  const h = Number(L && L.height) || 0;
  if (h >= 2000) return '4K';
  if (h >= 1400) return '2K';
  if (h >= 1000) return '1080P';
  if (h >= 700) return '720P';
  if (h >= 400) return '480P';
  return h ? h + 'P' : '原画';
}

function qualTxt(s) { return '画质·' + (String(s || '').trim() || '自动'); }

function setQualityMenu() {
  const box = $('#pQualMenu');
  const foot = '<div class="pmf" id="pmQualityNote">画质 / 杜比说明</div>';
  const bindNote = () => { const f = $('#pmQualityNote'); if (f) f.onclick = qualityNote; };
  const decorate = () => {
    box.querySelectorAll(':scope > div[data-l], :scope > div[data-low], :scope > div[data-q]').forEach((row) => {
      if (row.querySelector('.qmain')) return;
      const raw = row.textContent.trim();
      if (!raw) return;
      let title = raw, sub = '';
      const pm = raw.match(/^(.*?)（(.+)）$/);
      if (pm) { title = pm[1].trim(); sub = pm[2].trim(); }
      else { const dot = raw.indexOf(' · '); if (dot > 0) { title = raw.slice(0, dot); sub = raw.slice(dot + 3); } }
      row.textContent = '';
      row.classList.add('qrow');
      const main = document.createElement('span'); main.className = 'qmain';
      const b = document.createElement('b'); b.textContent = title; main.appendChild(b);
      if (sub) { const em = document.createElement('em'); em.textContent = sub; main.appendChild(em); }
      const side = document.createElement('span'); side.className = 'qside';
      side.textContent = row.classList.contains('on') ? '当前' : '';
      row.appendChild(main); row.appendChild(side);
    });
  };
  const finish = () => { decorate(); bindNote(); };
  // 原片直连没有「档位」可选，115 发什么就是什么
  if (pMode === 'file') {
    box.innerHTML = '<div class="pmh">清晰度</div><div class="on" data-l="-2">原画（原文件，不转码）</div>' + foot;
    $('#pQual').textContent = qualTxt('原画');
    finish();
    return;
  }
  // 秒播直连走浏览器原生 HLS，没有 hls.js 的 levels；清晰度靠服务端签不同的列表
  if (pMode === 'direct') {
    const cur = pDirectQ || 'all';
    // 手机原生 HLS 自己会按网速 ABR；这里不再砍掉 4K 档，让上限就是 115 的最高档。
    // 强制从 4K 起播会让外网首片变慢，所以交给播放器自动挑，桌面本机则由 hls.js 锁最高档。
    const items = [['all', '自动（最高 4K）'], ['max', '优先最高画质（自动升 4K）'], ['low', '1080P 省流量']];
    const label = { all: '自动', max: '4K', low: '1080P' };
    box.innerHTML = '<div class="pmh">清晰度</div>'
      + items.map(([q, n]) => `<div data-q="${q}" class="${q === cur ? 'on' : ''}">${n}</div>`).join('')
      + foot;
    $('#pQual').textContent = qualTxt(label[cur] || '自动');
    box.querySelectorAll('div[data-q]').forEach((d) => {
      d.onclick = () => {
        pDirectQ = d.dataset.q;
        setDirectPref(pDirectQ);
        box.querySelectorAll('div[data-q]').forEach((x) => x.classList.toggle('on', x === d));
        $('#pQual').textContent = qualTxt(label[pDirectQ] || '自动');
        box.classList.remove('on');
        startDirect(pCurPc);
        toast(pDirectQ === 'low' ? '已切到 1080P：省流量、起播更快'
          : pDirectQ === 'max' ? '已优先最高画质：从能扛住的档位起播，再自动升到 4K'
            : '已放开全部档位（最高 4K / 7.5Mbps），由播放器按网速自动选');
      };
    });
    finish();
    return;
  }
  if (!pHls || !pHls.levels || !pHls.levels.length) {
    box.innerHTML = '<div class="pmh">清晰度</div><div class="on" data-l="-1">自动</div>' + foot;
    $('#pQual').textContent = qualTxt('自动');
    finish();
    return;
  }
  const maxI = maxLevelIndex(pHls);
  // 高亮按「用户选的偏好」而不是瞬时 currentLevel：切档是异步的，
  // 刚解析完列表时读 currentLevel 仍可能是 -1，会把自己锁的最高档误标成「自动」。
  const pref = qualityPref();
  const cur = pref === 'auto' ? -1 : (pref === 'max' ? maxI : (Number.isInteger(Number(pref)) ? Number(pref) : maxI));
  const qLabel = (L, i) => {
    let n = qualityName(L) || (Number(L.height) ? L.height + 'P' : '档位 ' + (i + 1));
    const br = Number(L.bitrate) || 0;
    if (br) n += ' · ' + (br / 1000000).toFixed(1) + ' Mbps';
    if (i === maxI) n += ' · 最高';
    return n;
  };
  const items = [{ i: -1, n: '自动（按网速）' }].concat(pHls.levels.map((L, i) => ({ i, n: qLabel(L, i) })));
  box.innerHTML = '<div class="pmh">清晰度</div>'
    + items.map((x) => `<div data-l="${x.i}" class="${x.i === cur ? 'on' : ''}">${x.n}</div>`).join('')
    + foot;
  const c = items.find((x) => x.i === cur);
  $('#pQual').textContent = qualTxt((c && Number(c.i) >= 0) ? qualityName(pHls.levels[c.i]) : '自动');
  box.querySelectorAll('div[data-l]').forEach((d) => {
    d.onclick = () => {
      const l = Number(d.dataset.l);
      pAutoDrop = true;    // 用户接管画质，不再自动降档
      if (l === -1) { setQualityPref('auto'); try { pHls.currentLevel = -1; } catch (e) { /* 忽略 */ } }
      else if (l === maxI) { setQualityPref('max'); applyQualityPref(pHls); }
      else { setQualityPref(l); try { pHls.currentLevel = l; } catch (e) { /* 忽略 */ } }
      box.querySelectorAll('div[data-l]').forEach((x) => x.classList.toggle('on', Number(x.dataset.l) === l));
      $('#pQual').textContent = qualTxt(l === -1 ? '自动' : qualityName(pHls.levels[l]));
      box.classList.remove('on');
    };
  });
  bindNote();
}

// 选集标题短一点：只留「S01E02」或「第 2 集」，别把整串片名+.mkv 塞进列表
// 发布组命名里方括号数字常常不止一个（[2025][28]），取那个紧跟片名/季之后的集号：
// 优先取「靠近片名、不是年份、不是分辨率」的那一个
function kEpPick(nums, s) {
  if (nums.length === 1) return nums[0];
  // 片名位置：第一个 [ 之后第一个 ] 里的内容通常已经是组名，这里用「第N季」后面的位置当锚点
  const seasonAt = s.search(/第\s*\d{1,2}\s*季/);
  const bracketPosAt = (n) => {
    const re = new RegExp('\\[(0*' + n + ')(?:v\\d)?\\]');
    const m2 = re.exec(s);
    return m2 ? m2.index : -1;
  };
  if (seasonAt >= 0) {
    const after = nums.filter((n) => bracketPosAt(n) > seasonAt);
    if (after.length) return after[0];
  }
  return nums[nums.length - 1];
}

function epNum(nm) {
  const s = String(nm || '').replace(/\.(mkv|mp4|ts|m2ts|avi|mov)$/i, '');
  let m = s.match(/S(\d{1,2})\s*E(\d{1,3})/i); if (m) return Number(m[2]);
  m = s.match(/第\s*(\d{1,4})\s*[集话]/); if (m) return Number(m[1]);
  m = s.match(/E(?:P)?(\d{1,3})\b/i); if (m) return Number(m[1]);
  // 发布组常见格式：Title - 01 [WebRip 1080p …]，集号在「 - 」后面
  m = s.match(/\s[-–—]\s*(\d{1,3})(?=\s*(?:\[|\(|$|[-–—]))/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 99) return Number(m[1]);
  // 另一种：Title 01 [WebRip …] / Title.01.[1080p]，集号直接贴着方括号
  m = s.match(/(?:^|[\s._-])(\d{1,3})(?=\s*\[)/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 99) return Number(m[1]);
  const br = [...s.matchAll(/\[(\d{1,3})(?:v\d)?\]/g)].map((x) => Number(x[1])).filter((n) => n >= 1 && n <= 99);
  if (br.length) return kEpPick(br, s);
  m = s.match(/^(\d{1,4})(?=$|[\s_.\-])/);
  if (m && Number(m[1]) <= 99 && !/\d{2,}/.test(s.slice(m[0].length))) return Number(m[1]);
  // 中文剧名直接贴两位/三位集号：爱的多米诺01.mp4（中间没有空格、横杠或「第」字）
  m = s.match(/(?:^|[^\d])(\d{2,3})$/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 999) return Number(m[1]);
  return null;
}

// 剧集按集号从小到大排：115 返回的顺序经常是倒的（28、27、26…），选集面板看着别扭
function sortEps(list) {
  return list.slice().sort((a, b) => {
    const na = epNum(a.name || a.n), nb = epNum(b.name || b.n);
    if (na != null && nb != null) return na - nb;
    return 0;
  });
}

function epLabel(nm, i, oneSeason) {
  const s = String(nm || '').replace(/\.(mkv|mp4|ts|m2ts|avi|mov)$/i, '');
  let m = s.match(/S(\d{1,2})\s*E(\d{1,3})/i);
  if (m) {
    // E00 是先导/预告，不是正片第 0 集；显示成「先导」，别让用户以为集号算错了
    if (Number(m[2]) === 0) return '先导';
    // 一个文件夹里只有一季时，就按国内习惯显示「第N集」，别再写 S01Exx
    if (oneSeason) return '第' + Number(m[2]) + '集';
    return 'S' + m[1] + 'E' + Number(m[2]);
  }
  m = s.match(/第\s*(\d{1,4})\s*[集话]/);
  if (m) return Number(m[1]) === 0 ? '先导' : '第' + Number(m[1]) + '集';
  m = s.match(/E(?:P)?(\d{1,3})\b/i);
  if (m) return Number(m[1]) === 0 ? '先导' : '第' + Number(m[1]) + '集';
  // 发布组常见格式：[LoliHouse] Brush Up Life - 01 [WebRip 1080p …]，
  // 以前这里没认出来，10 集全被截成同一个「[LoliHouse] Brush」。
  m = s.match(/\s[-–—]\s*(\d{1,3})(?=\s*(?:\[|\(|$|[-–—]))/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 99) return '第' + Number(m[1]) + '集';
  // 另一种：Title 01 [WebRip …] / Title.01.[1080p]
  m = s.match(/(?:^|[\s._-])(\d{1,3})(?=\s*\[)/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 99) return '第' + Number(m[1]) + '集';
  // 发布组命名：[GM-Team][国漫][片名 第6季][2025][28][HEVC][4K] —— 集号在方括号里
  m = s.match(/\[(\d{1,3})(?:v\d)?\]/g);
  if (m) {
    const picks = m.map((x) => Number(x.replace(/[\[\]]/g, ''))).filter((n) => n >= 1 && n <= 99);
    if (picks.length) return '第' + kEpPick(picks, s) + '集';
  }
  // 形如「01 HD 4K」「01_1080p」：开头就是集号，后面是画质说明（年份 2023 不算集号）
  m = s.match(/^(\d{1,4})(?=$|[\s_.\-])/);
  if (m && Number(m[1]) <= 99 && !/\d{2,}/.test(s.slice(m[0].length))) return '第' + Number(m[1]) + '集';
  // 中文剧名直接贴两位/三位集号：爱的多米诺01 → 第1集（115 里很多老剧这么命名，不能原样把片名带出来）
  m = s.match(/(?:^|[^\d])(\d{2,3})$/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 999) return '第' + Number(m[1]) + '集';
  const tail = s.match(/(\d{1,4})\s*$/);
  if (tail) return s;   // 形如 03 这种纯集号，原样显示
  return s.length > 18 ? s.slice(0, 18) : s;
}

function epsOneSeason() {
  const seasons = new Set();
  pEpsList.forEach((x) => { const m = String(x.name || x.n || '').match(/S(\d{1,2})\s*E\d/i); if (m) seasons.add(m[1]); });
  return seasons.size === 1;
}

// 标题只从这里算：当前剧名 + 这一集的集号。
// 115 的 episodes 通常只有 name、没有 n，不能再把整段文件名直接塞进标题栏。
// 播放器标题只给人看「片名 · 第几集」，不要把 1080P/BluRay/.mkv 这类文件名塞进去。
function cleanDisplayTitle(name) {
  let s = String(name || '')
    .replace(/[ ._-]*(?:4K原盘|8K原盘|4K|8K|2160P|1080P|720P|WEB[- ]?DL|BluRay|BDRip|HDR(?:10)?|HEVC|H\.?265|H\.?264|REMUX|原盘|高码版|高码)(?=$|[ ._-])/ig, '')
    .replace(/[ ._-]+(?:mp4|mkv|iso|ts|avi|mov|rmvb|wmv|flv|m2ts)$/ig, '')
    .replace(/[ ._-]*[Ss]\d{1,2}(?:[ ._-]*[Ee]\d{1,4})?(?=$|[ ._-])/g, '')
    .replace(/\s*[（(]\d{4}[)）]\s*$/, '');
  if (/[._]/.test(s) && /\b(?:19|20)\d{2}\b/.test(s)) s = s.replace(/[._]+/g, ' ');
  return s.replace(/\s+/g, ' ').replace(/^[ ._-]+|[ ._-]+$/g, '').trim();
}

function episodeTitleAt(it, i) {
  if (!it) return '';
  const label = epLabel(it.name || it.n, i, epsOneSeason());
  const base = cleanDisplayTitle((pCurItem && pCurItem.name) || '');
  // 电影/单文件没有集号，标题就只留片名；多集才拼「片名 · 第N集」。
  if (pEpsList.length < 2) return base || cleanDisplayTitle(it.name || it.n || '');
  if (base && label && !/^(正片|全片|HD|高清)$/.test(label)) return base + ' · ' + label;
  return base || cleanDisplayTitle(it.name || it.n || '');
}

function episodeTitleForPc(pc, fallback) {
  const i = pEpsList.findIndex((x) => String(x.pc) === String(pc));
  if (i >= 0) return episodeTitleAt(pEpsList[i], i);
  return fallback || '';
}

function renderEps() {
  const box = $('#pEps');
  if (!pEpsList.length) { box.classList.remove('on'); pEpsOpen = false; return; }
  pEpsList = sortEps(pEpsList);
  const cur = pEpsList.findIndex((x) => x.pc === pCurPc);
  // 同一文件夹里是不是只有一季：只有一季就把 S01E01 显示成「第 1 集」
  const oneSeason = epsOneSeason();
  const curLabel = cur >= 0 ? epLabel(pEpsList[cur].name || pEpsList[cur].n, cur, oneSeason) : '';
  const shortEp = (x, i) => {
    const n = epNum(x.name || x.n);
    return Number.isFinite(n) && n > 0 ? String(n) : String(i + 1);
  };
  box.innerHTML = '<div class="eph"><div class="epht"><b>选集</b><span class="pcnt">共 ' + pEpsList.length + ' 集' + (curLabel ? ' · 正在看 ' + curLabel : '') + '</span></div><button class="pic" id="pEpsX" aria-label="关闭选集">✕</button></div>'
    + '<div class="epl">' + pEpsList.map((x, i) => `<div class="epi${x.pc === pCurPc ? ' on' : ''}" data-i="${i}" title="${esc(x.name || '')}"><span class="epn">${shortEp(x, i)}</span></div>`).join('') + '</div>';
  $('#pEpsX').onclick = () => { box.classList.remove('on'); pEpsOpen = false; hubPop('eps'); };
  const on = box.querySelector('.epi.on');
  if (on && box.classList.contains('on')) {
    try { on.scrollIntoView({ block: 'center' }); } catch (e) { /* 忽略 */ }
  }
  box.querySelectorAll('.epi').forEach((el) => {
    el.onclick = () => {
      const it = pEpsList[Number(el.dataset.i)];
      if (!it) return;
      box.querySelectorAll('.epi').forEach((x) => x.classList.toggle('on', x === el));
      box.classList.remove('on'); pEpsOpen = false; hubPop('eps');
      loadByPc(it.pc, null, true);
    };
  });
  paintEpBtns();
}

function prettyPlayingTitle(t) {
  const s = String(t || '');
  const parts = s.split(' - ');
  if (parts.length < 2) return s;
  const base = parts.slice(0, -1).join(' - ');
  const label = epLabel(parts[parts.length - 1], 0, true);
  // 认得出是第几集，就把「剧名 - 29 HD 4K.mkv」收成「剧名 · 第29集」
  return /^第\d+集$/.test(label) ? base + ' · ' + label : s;
}

function loadByPc(pc, title, fromSwitch) {
  if (!pc) return;
  pSwitchAt = Date.now();   // 切集防抖：6 秒内不处理「播完/片尾」事件
  pCurPc = pc;
  pRecAt = 0;               // 新一集从 0 重新计时，播 2 秒就记本集进度
  pAudioPick = 0;
  pSrcPc = '';
  pSkipDonePc = '';
  pOutroDonePc = '';
  const shownTitle = episodeTitleForPc(pc, title);
  $('#pTitle').textContent = shownTitle ? prettyPlayingTitle(shownTitle) : $('#pTitle').textContent;
  paintSourceInfo(null);
  $('#pOpen115').href = 'https://115.com/?ct=play&pickcode=' + encodeURIComponent(pc);
  $('#pOpen115').style.display = 'none';
  // 用户手动切换时把预览视频重建（码率不同）
  destroyTip();
  pReviveN = 0;   // 换片/换集：自动重连的次数重新算
  startPlayback(pc);
  if (typeof calibrateIntroEpisode === 'function') calibrateIntroEpisode();
  paintEpBtns();
  if (pEpsOpen) renderEps();
  // 正在投屏的话，切集后自动把新的一集推给电视
  if (window.CAST_ON) setTimeout(() => { if (window.recCast) window.recCast(pc); }, 300);
  const pos = readPos(pc, pCurItem && pCurItem.id, !fromSwitch);
  const v = PV();
  if (pos > 30) v.addEventListener('loadedmetadata', function once() {
    v.removeEventListener('loadedmetadata', once);
    // 只有还停在开头时才跳（用户已经自己拖过就别抢）
    if (v.currentTime < 10) {
      try { v.currentTime = pos; } catch (e) { /* 忽略 */ }
      toast('从上次看到的位置继续（' + fmtT(pos) + '）');
    }
  });
}

// ---------- 起播总入口：先试秒播直连，不行自动回退兼容代理 ----------
function startPlayback(pc, forceMode, auto) {
  if (!pc) return;
  const pcChanged = pCurPc !== pc;
  // 进来之前画面出过没有：出过再断线重连，算新的一次等待，秒数重新数
  const wasPlaying = pGotMedia;
  pCurPc = pc;
  if (pcChanged) { pSrcPc = ''; pAudioPick = 0; }
  // 换集/换片时字幕要重新匹配，不能把上一部的外挂字幕留在画面上
  // 不能只看 pCurPc 有没有变：有些入口（卡片直接起播）会先把 pCurPc 赋好再调进来，
  // 那样 pcChanged 永远是 false，字幕清单根本不会加载，用户就以为「这片没字幕」。
  if (pcChanged || pSubPc !== String(pc)) {
    // 同一部剧换集：尊重上次「关闭字幕」；换了另一部片/另一部剧：重新默认要字幕
    // 用标题去掉「· 第N集」当作用户眼里的“同一部”，不依赖别处传进来的 dir 是否可靠
    const ttl = String(($('#pTitle') ? $('#pTitle').textContent : '') || (pCurItem && pCurItem.name) || '');
    const scope = ttl.replace(/\s*[·•・]\s*第\s*\d+\s*[集话期].*$/, '').trim() || pc;
    if (pSubScope !== scope) { pSubWant = true; pSubScope = scope; }
    resetSubs(); loadSubList(pc);
  }
  loadTracks(pc);
  pMode = forceMode || preferredMode();
  // 普通卡片起播不会走 loadByPc；这里补源片规格/115 多音轨清单
  if (window.IS_LOCAL !== false || pMode === 'proxy') loadSrcMeta(pc);
  pGotMedia = false; pRetryDone = false; pPlayAt = Date.now();
  pRecoverN = 0; pRecoverAt = 0;
  // 自动换线路只是换个源再起一次，"已等 N 秒"要接着往上数。
  // 以前这里一律重置，每换一条线就从 1 重数，看着像永远在原地打转。
  if (pcChanged || wasPlaying || !auto || !pWaitFrom) {
    pWaitFrom = pPlayAt; pAutoN = 0;
    window.__pTriedDirect = false;   // 用户重新起播后，「换秒播再试一次」要重新给机会
  } else {
    pAutoN += 1;
  }
  window.__pGaveUp = false;
  window.__pTsHint = false;
  // 新一集/新一次起播：音轨自动挑选与自动兜底重新给一次机会
  window.__pAudioFallback = false;
  pAudioUserPicked = false;
  { const tip = $('#pSlowTs'); if (tip) tip.style.display = 'none'; }
  pUserPaused = false;
  wakeStart();
  $('#pOpen115').href = 'https://115.com/?ct=play&pickcode=' + encodeURIComponent(pc);
  $('#pOpen115').style.display = 'none';
  $('#pSpin').classList.add('on');
  $('#pMsg').textContent = '正在加载…';
  $('#pMsg').classList.remove('hide', 'err');
  $('#pMsg').onclick = null;
  setModeBtn();
  startSlowUI();
  clearTimeout(pWatchdog);
  if (pMode === 'direct') startDirect(pc);
  else if (pMode === 'file') startFile(pc);
  else attachHls(pc);
}

// 原片直连：浏览器直接吃 115 的原文件，服务端只做字节转发，不解码、不重封装。
// 起不来或浏览器解不了（HEVC/HDR 不支持）就自动退回兼容转码线路，别让用户卡在黑屏。
function startFile(pc) {
  const v = PV();
  if (pHls) { try { pHls.destroy(); } catch (e) { /* 忽略 */ } pHls = null; }
  try {
    v.pause();
    v.removeAttribute('crossorigin');
    v.removeAttribute('src');
    v.load();
  } catch (e) { /* 忽略 */ }
  try { destroyTip(); } catch (e) { /* 预览视频别抢带宽 */ }
  pCurM3u8 = '';
  v.preload = 'auto';
  setQualityMenu();
  // 手机/外网浏览器解不了 MKV 容器，也解不了 DTS/TrueHD 音轨：
  // 原画这条路必然是「等第一帧」或者「有画面没声音」，别让用户白等，直接走兼容。
  const ttl = ($('#pTitle') && $('#pTitle').textContent) || '';
  if (!canPlayFile(ttl) || onlyUnsupportedAudio()) {
    switchPlayMode('proxy', true);
    return;
  }
  $('#pMsg').textContent = '正在打开原画…';
  $('#pMsg').classList.remove('hide', 'err');
  const url = '/api/play/file?pc=' + encodeURIComponent(pc) + '&_=' + Date.now();
  try {
    v.src = url;
    v.load();
    kickPlay(v);
  } catch (e) { /* 忽略 */ }
  clearTimeout(pWatchdog);
  pWatchdog = setTimeout(() => {
    if (pGotMedia || pMode !== 'file' || !$('#player').classList.contains('on')) return;
    $('#pMsg').textContent = '原画加载慢，正在切回转码线路…';
    switchPlayMode('proxy', true);
  }, 3000);
}

// 原生 HLS 直连：本站只签一张列表（约 1KB），分片由手机直接向 115 CDN 拉。
// 115 的签名绑定 UA，服务端已按浏览器 UA 换列表，所以这里必须把 crossorigin 去掉，
// 否则浏览器会按 CORS 去请求 115 CDN（它只放行 https://115.com）而失败。
function startDirect(pc) {
  const v = PV();
  if (pHls) { try { pHls.destroy(); } catch (e) { /* 忽略 */ } pHls = null; }
  try {
    v.pause();
    v.removeAttribute('crossorigin');
    v.removeAttribute('src');
    v.load();
  } catch (e) { /* 忽略 */ }
  try { destroyTip(); } catch (e) { /* 预览视频别抢带宽 */ }
  const pcE = encodeURIComponent(pc);
  const q = pDirectQ ? '&q=' + encodeURIComponent(pDirectQ) : '';
  const t = Date.now();
  // 外网：先问边缘（Worker 直签，完全不经家里电脑），2~3 秒内拿不到再回家里签，
  // 最后再让家里重试一次。家里那条跨境隧道丢包时，用户才不会一上来就干等。
  const ed = String(window.EDGE_DIRECT || '');
  const remote = window.IS_LOCAL === false;
  let edgeBadAt = 0;
  try { edgeBadAt = Number(localStorage.getItem('wb-edge-bad')) || 0; } catch (e) { edgeBadAt = 0; }
  // 边缘被拉黑只压 3 分钟：以前是 10 分钟，忙时抖一下，全家一晚上都只能走慢线路
  const edgeOk = /^https:\/\//.test(ed) && (Date.now() - edgeBadAt > 3 * 60 * 1000);
  const home = '/api/play/direct?pc=' + pcE + q + '&_=' + t;
  const edge = edgeOk ? ed + q + '&_=' + t : '';
  pDirectCands = (remote && edgeOk) ? [edge, home] : [home];
  if (edgeOk && !pDirectCands.includes(edge)) pDirectCands.push(edge);
  pDirectCands.push('/api/play/direct?pc=' + pcE + q + '&r=1&_=' + t);
  pDirectIdx = 0;
  v.preload = 'auto';
  setQualityMenu();
  paintRemoteTip();
  tryDirectNext();
}

// 逐条试线路：拿到列表后，后续分片都由手机直连 115 CDN，不再经过 Cloudflare
function tryDirectNext() {
  if (pMode !== 'direct' || !$('#player').classList.contains('on')) return;
  if (pDirectIdx >= pDirectCands.length) {
    window.__pAutoProxy = true;
    toast('网络有点慢，已自动换线路');
    switchPlayMode('proxy', true);
    return;
  }
  const v = PV();
  pCurM3u8 = pDirectCands[pDirectIdx++];
  pDirectAt = Date.now();
  $('#pMsg').textContent = pDirectIdx === 1 ? '正在加载…' : '正在加速…';
  $('#pMsg').classList.remove('hide', 'err');
  try {
    v.removeAttribute('src');
    v.load();
    v.src = pCurM3u8;
    v.load();
    kickPlay(v);
  } catch (e) { /* 忽略 */ }
  clearTimeout(pWatchdog);
  // 边缘这条线是「Cloudflare 边缘再回 115 取地址」，跨境两跳，实测稳定在 5~7 秒，
  // 3.5 秒必然判超时，一判超时就退回家里代理——4K 立刻卡成幻灯片。
  // 这里给边缘 8 秒；站内那条只要 4 秒（本地直取，正常不到 1 秒）。
  // 拉黑也改成「连续两次」才记，单次抖动不算数。
  const isEdgeCand = /^https:\/\//.test(pCurM3u8);
  pWatchdog = setTimeout(() => {
    if (pGotMedia || pMode !== 'direct') return;
    if (isEdgeCand) {
      let n = 0;
      try { n = Number(localStorage.getItem('wb-edge-bad-n')) || 0; } catch (e) { n = 0; }
      n += 1;
      try {
        localStorage.setItem('wb-edge-bad-n', String(n));
        if (n >= 2) { localStorage.setItem('wb-edge-bad', String(Date.now())); localStorage.setItem('wb-edge-bad-n', '0'); }
      } catch (e) { /* 忽略 */ }
    }
    tryDirectNext();   // 这条没起来就换下一条，别干等
  }, isEdgeCand ? 8000 : 3000);
}

function switchPlayMode(m, auto) {
  if (m === 'direct' && !canNativeHls()) { toast('当前设备不支持这条线路，已保持自动模式'); return; }
  if (m === 'file' && !canPlayFile()) { toast('这个浏览器解不了 HEVC 原片，已保持兼容线路'); return; }
  if (!auto) { setPlayModePref(m); window.__pAutoProxy = false; }
  clearTimeout(pWatchdog);
  try { PV().pause(); } catch (e) { /* 忽略 */ }
  startPlayback(pCurPc, m, !!auto);
  if (!auto) toast('已切换播放线路');
}

function setModeBtn() {
  const b = $('#pModeBtn');
  if (!b) return;
  if (pMode === 'file') {
    b.textContent = '原画';
    b.title = '当前：115 原片直连（不转码，保留 HDR / 帧率 / 原音轨）；点一下切到兼容转码线路';
    b.style.color = '#7ee0a1';
    return;
  }
  b.textContent = pMode === 'direct' ? '秒播' : '兼容';
  // 秒播直连依赖浏览器原生 HLS，实际只有 iPhone/Safari 这类能稳定用；
  // 桌面 Edge/国产浏览器大多不支持，点了也只会退回兼容。写清楚条件，别让人以为点一下更快。
  b.title = pMode === 'direct'
    ? '当前：115 原片直连（iPhone/Safari 可用，点一下切到兼容线路）'
    : (canNativeHls()
      ? '当前：兼容转码线路（点一下切到 115 原片直连，iPhone/Safari 效果最好）'
      : '当前：兼容转码线路（本机浏览器不支持原片直连；该线路 iPhone/Safari 可用）');
  b.style.color = pMode === 'direct' ? '#7ee0a1' : '';
}

function stopSlowUI() {
  if (pSlowTimer) { clearInterval(pSlowTimer); pSlowTimer = null; }
  const b = $('#pSlow'); if (b) b.classList.remove('on');
  // 浮层收掉后，左右两个切集大圆钮再回来
  const w = $('#pWrap'); if (w) w.classList.remove('slow');
}
function startSlowUI() {
  const prevBox = $('#pSlow');
  const keep = !!(prevBox && prevBox.classList.contains('on'));   // 自动换线时浮层本来就在，别消失一秒再弹回来
  stopSlowUI();
  const box = $('#pSlow'); if (!box) return;
  const tick = () => {
    if (pGotMedia || !$('#player').classList.contains('on')) { stopSlowUI(); return; }
    const el = Math.max(0, Math.round((Date.now() - (pWaitFrom || pPlayAt)) / 1000));
    if (el < 4) return;
    box.classList.add('on');
    // 浮层在屏幕中间，左右切集大圆钮会露在它两边、像乱入的箭头，先藏起来
    { const w = $('#pWrap'); if (w) w.classList.add('slow'); }
    // 浮层一出来，底下的转圈和小字就收掉，只留一层提示
    $('#pSpin').classList.remove('on');
    $('#pMsg').classList.add('hide');
    const s = $('#pSlowSec'); if (s) s.textContent = String(el);
    // 没换过线就别说「自动加速」，换过才说，并把换了几条线写清楚
    const hd = $('#pSlowHead'); if (hd) hd.textContent = pAutoN > 0 ? '正在自动加速' : '正在加载';
    const alt = $('#pSlowAlt'); if (alt) alt.textContent = pAutoN > 0 ? '（已换 ' + pAutoN + ' 条线路）' : '';
    // 把底层真实进度/报错写进浮层，别让「正在自动加速」一句话盖掉真正的原因
    const sm = $('#pSlowMsg');
    if (sm) {
      const m = $('#pMsg');
      const t = m && m.textContent ? m.textContent : '';
      sm.textContent = (pMode === 'direct' ? '线路：秒播直连 · ' : pMode === 'file' ? '线路：115 原画 · ' : '线路：兼容 · ') + (t || '还没拿到数据');
      // 画面已经缓冲好、但视频还停着：多半是浏览器拦了自动播放。
      // 这时把话说清楚，并让整个浮层可点，不要只让用户瞎等。
      const v = PV();
      if (v && v.readyState >= 2 && v.paused) sm.textContent = '画面已缓冲，点一下这里开始播放';
    }
    // 兼容线路 8 秒还没出画面：多半是这条线路在手机上被拦，换秒播直连再试一次；
    // 再等不到就明确告诉用户点「重试」，别再无声地转下去。
    if (el >= 8 && pMode === 'proxy' && canNativeHls() && !window.__pTriedDirect) {
      window.__pTriedDirect = true;
      switchPlayMode('direct', true);
      return;
    }
    if (el >= 10 && !window.__pTsHint) {
      // 十秒还没画面：多半是人不在家、又在走外网这条慢路。别让人干等，直接给安装包。
      window.__pTsHint = true;
      const tip = $('#pSlowTs'), dl = $('#pSlowDl');
      if (tip && dl) {
        const android = /Android/i.test(navigator.userAgent || '');
        dl.href = android ? 'https://tailscale.com/download/android' : 'https://tailscale.com/download/windows';
        if (dl.hasAttribute('download')) dl.removeAttribute('download');
        tip.style.display = 'block';
      }
    }
    if (el >= 14 && sm && !window.__pGaveUp) {
      window.__pGaveUp = true;
      sm.textContent = '这条线路一直没数据，点「重试」或「切换线路」';
    }
  };
  pSlowTimer = setInterval(tick, 1000);
  if (keep) tick();   // 自动换线：浮层留在原处，秒数接着数，不闪
}

// ---------- 字幕 / 音轨 / 截屏 ----------
// 115 的转码流不会把字幕带过来（它的在线字幕库没有开放接口），所以这里做三条来源：
// 115 上给这部片挂的字幕、同一个文件夹里的 .srt/.ass（按片名自动匹配）、本地字幕文件。
let pSubList = [], pSubCues = [], pSubOn = false, pSubName = '', pSubOff = 0, pSubLoading = false, pSubSeq = 0;
  let pNativeFs = false, pFsBusy = false, pFsTipShown = false;
// 当前真正生效的字幕源（kind|pc|name）。同一集可能同时匹配到「本机」和「115 同目录」
// 两个同名字幕，不能只看文件名：否则两条都打勾，点第二条也像没反应。
let pSubKey = '';
function subKeyOf(s) {
  return s ? [s.kind || '', s.pc || '', s.name || ''].join('|') : '';
}
// 用户是不是还想要字幕：手动点过「关闭字幕」就变 false，之后按集自动挂也不再弹出来
// 但只管当前这部；换别的片/别的剧，重新默认「要字幕」，免得关过一次以后全站都没字幕
let pSubWant = true, pSubScope = '', pSubPc = '';
// 原片是否自带硬字幕（null=还没测过 / true=画面已有字幕，默认不叠加外挂 / false=需要外挂）
let pSubHardsub = null;
let pSubHsChecking = false;
const SUB_HS_TOASTED = new Set();
// 同目录没字幕时的兜底：在 115 里按片名搜一份现成的（不复制文件，直接挂上）
let pSubFind = { busy: false, items: [], err: '', title: '' };
// 在线找中文字幕的进度（服务端后台跑：下 zip → 改同名 → 传回 115 同目录）
let pSubAuto = { state: 'idle', msg: '', name: '' };
// AI 识别补字幕的进度（字幕站整站都没有的老片才用，一集一两分钟）
let pSubAsr = { state: 'idle', msg: '', done: 0, total: 0 };
let pSubGuard = { loading: false, mine: { queued: 0, active: false, current: '' }, queued: 0, active: null, paused: false };
let pSubLast = '\u0000';

function subPref() {
  try { return JSON.parse(localStorage.getItem('wb-sub-pref') || '{}') || {}; } catch (e) { return {}; }
}
function setSubPref(k, v) {
  const p = subPref(); p[k] = v;
  try { localStorage.setItem('wb-sub-pref', JSON.stringify(p)); } catch (e) { /* 忽略 */ }
  applySubPref();
}
function applySubPref() {
  const layer = $('#pSubLayer');
  if (!layer) return;
  const p = subPref();
  layer.classList.toggle('yellow', p.color === 'yellow');
  layer.classList.toggle('cyan', p.color === 'cyan');
  layer.classList.toggle('mid', p.pos === 'mid');
  layer.classList.toggle('top', p.pos === 'top');
  // 字号对齐腾讯视频/优酷的常见档位，并在 2026-12-12 用户反馈“仍偏小”后整体放大约 20%：
  // 1080 高约 34 / 43 / 60px；小档不再像蚂蚁，中档接近主流客户端，大档明显更大。
  layer.style.setProperty('--psz', p.size === 's' ? 'clamp(18px,3.12vh,36px)'
    : p.size === 'l' ? 'clamp(26.4px,5.52vh,64.8px)' : 'clamp(21.6px,3.96vh,45.6px)');
}

function cueTime(s) {
  const m = String(s || '').match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/);
  if (!m) return NaN;
  return (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])
    + Number(String(m[4]).padEnd(3, '0').slice(0, 3)) / 1000;
}
function parseSubCues(txt) {
  const out = [];
  const s0 = String(txt || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (const block of s0.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((x) => x.trim() !== '');
    const i = lines.findIndex((x) => x.includes('-->'));
    if (i < 0) continue;
    const parts = lines[i].split('-->');
    const s = cueTime(parts[0]);
    const e = cueTime(parts[1]);
    if (!isFinite(s) || !isFinite(e) || e <= s) continue;
    const body = lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (body) out.push({ s, e, t: body });
  }
  out.sort((a, b) => a.s - b.s);
  return out;
}
function assToVttLocal(txt) {
  let fmt = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  const out = ['WEBVTT', ''];
  const pat = (n) => String(n).padStart(3, '0').slice(0, 3);
  const at2 = (s) => {
    const m = String(s || '').trim().match(/^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/);
    return m ? m[1] + ':' + String(m[2]).padStart(2, '0') + ':' + String(m[3]).padStart(2, '0') + '.' + pat(m[4]) : '';
  };
  for (const ln of String(txt).replace(/\r\n?/g, '\n').split('\n')) {
    if (/^Format\s*:/i.test(ln) && /Start/i.test(ln)) {
      fmt = ln.replace(/^Format\s*:/i, '').split(',').map((x) => x.trim());
      continue;
    }
    if (!/^Dialogue\s*:/i.test(ln)) continue;
    const p = ln.replace(/^Dialogue\s*:/i, '').split(',');
    const get = (k) => p[fmt.indexOf(k)] || '';
    const a = at2(get('Start'));
    const b = at2(get('End'));
    if (!a || !b) continue;
    const ti = fmt.indexOf('Text');
    const body = p.slice(ti < 0 ? p.length - 1 : ti).join(',')
      .replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\n/gi, '\n').replace(/\\h/gi, ' ').trim();
    if (body) out.push(a + ' --> ' + b, body, '');
  }
  return out.join('\n');
}
function decodeSubBuf(buf) {
  const u8 = new Uint8Array(buf);
  if (u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) return new TextDecoder('utf-8').decode(buf.slice(3));
  if (u8[0] === 0xff && u8[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (u8[0] === 0xfe && u8[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  const t = new TextDecoder('utf-8').decode(buf);
  if (!t.includes('\uFFFD')) return t;
  try { return new TextDecoder('gbk').decode(buf); } catch (e) { return t; }
}

function paintSubLine() {
  const layer = $('#pSubLayer');
  if (!layer) return;
  let line = '';
  if (pSubOn && pSubCues.length) {
    const t = (PV().currentTime || 0) + pSubOff;
    let lo = 0; let hi = pSubCues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1; const c = pSubCues[mid];
      if (t < c.s) hi = mid - 1;
      else if (t > c.e) lo = mid + 1;
      else { line = c.t; break; }
    }
  }
  if (line !== pSubLast) {
    pSubLast = line;
    $('#pSubLine').textContent = line;
  }
}
function subLoop() {
  requestAnimationFrame(subLoop);
  paintSubLine();
}

function useSubCues(cues, name) {
  pSubCues = cues || [];
  pSubName = name || '';
  pSubOn = pSubCues.length > 0;
  pSubLast = '\u0000';
  $('#pSubLayer').classList.toggle('on', pSubOn);
  $('#pSub').classList.toggle('act', pSubOn);
  $('#pSub').textContent = pSubOn ? '字幕·开' : '字幕';
  paintSubLine();
  syncNativeSubs();
  buildSubMenu();
}
function resetSubs() {
  pSubSeq++;
  pSubList = []; pSubCues = []; pSubName = ''; pSubOn = false; pSubLast = '\u0000';
  pSubKey = '';
  pSubLoading = false;
  pSubHardsub = null;
  pSubHsChecking = false;
  pSubFind = { busy: false, items: [], err: '', title: '' };
  pSubAuto = { state: 'idle', msg: '', name: '' };
  pSubAsr = { state: 'idle', msg: '', done: 0, total: 0 };
  pSubGuard = { loading: false, mine: { queued: 0, active: false, current: '' }, queued: 0, active: null, paused: false };
  stopSubWatch();
  if (syncSubAsr.timer) { clearInterval(syncSubAsr.timer); syncSubAsr.timer = null; }
  const layer = $('#pSubLayer');
  if (layer) { layer.classList.remove('on'); $('#pSubLine').textContent = ''; }
  $('#pSub').classList.remove('act');
  $('#pSub').textContent = '字幕';
  syncNativeSubs();
  setAudioMenu();
}

function trackLangName(t) {
  const raw = String((t && (t.langIETF || t.lang || '')) || '').toLowerCase();
  const name = String((t && t.name) || '');
  const code = (raw.match(/\b(chi|zho|cmn|zh|yue|eng|en|jpn|ja|kor|ko|fra|fre|deu|ger|spa|rus|por|ita|tha|vie)\b/) || [])[1];
  if (code) return AUDIO_LANG[code] || code;
  if (/英|english/i.test(name)) return '英语';
  if (/粤|cantonese/i.test(name)) return '粤语';
  if (/日|japanese/i.test(name)) return '日语';
  if (/韩|korean/i.test(name)) return '韩语';
  if (/中|国|mandarin|chinese/i.test(name)) return '国语';
  return raw && raw !== 'und' ? raw : '原声';
}
function trackCodecName(codec) {
  const c = String(codec || '').toUpperCase();
  if (/PGS/.test(c)) return 'PGS 图形字幕';
  if (/S_TEXT\/ASS|S_TEXT\/SSA/.test(c)) return 'ASS 字幕';
  if (/S_TEXT\/UTF8|S_TEXT\/UTF-8/.test(c)) return 'SRT 字幕';
  if (/S_HDMV\/TEXTST/.test(c)) return '蓝光文本字幕';
  if (/A_DTS/.test(c)) return 'DTS';
  if (/A_EAC3/.test(c)) return 'E-AC3';
  if (/A_AC3/.test(c)) return 'AC3';
  if (/A_AAC/.test(c)) return 'AAC';
  if (/A_TRUEHD/.test(c)) return 'TrueHD';
  if (/A_FLAC/.test(c)) return 'FLAC';
  if (/A_OPUS/.test(c)) return 'Opus';
  return c.replace(/^[AS]_/, '').replace(/\//g, ' ') || '未知';
}
function trackLabel(t) {
  const lang = trackLangName(t);
  const codec = trackCodecName(t.codec);
  const ch = Number(t && t.channels) || 0;
  const chName = ch >= 8 ? '7.1' : ch === 6 ? '5.1' : ch === 2 ? '立体声' : ch === 1 ? '单声道' : '';
  const bits = [lang, codec];
  if (chName) bits.push(chName);
  const name = String((t && t.name) || '').trim();
  if (name && !/^(mandarin|english|chinese|cantonese|japanese|korean|audio|main|default|und)$/i.test(name)
    && !bits.some((x) => name.includes(x))) bits.push(name);
  return bits.join(' · ');
}
function origAudioLabels(orig) {
  const base = orig.map((t) => trackLabel(t));
  return base.map((x, i) => (base.indexOf(x) !== base.lastIndexOf(x) ? x + ' · 音轨' + (i + 1) : x));
}
function embeddedTracks(type) {
  return ((pTracks && pTracks.tracks) || []).filter((t) => t.type === type);
}
async function loadTracks(pc) {
  if (!pc) return;
  if (pTracksPc === pc && ((pTracks && pTracks.ok) || pTracksLoading)) return;
  const req = ++pTrackReq;
  pTracksPc = pc; pTracks = null; pTracksLoading = true;
  try {
    const r = await api('GET', '/api/play/tracks?pc=' + encodeURIComponent(pc), null, { quiet: true });
    if (req === pTrackReq && pTracksPc === pc) pTracks = r && r.ok ? r : { ok: false, tracks: [] };
  } catch (e) {
    if (req === pTrackReq && pTracksPc === pc) pTracks = { ok: false, tracks: [] };
  }
  if (req !== pTrackReq) return;
  pTracksLoading = false;
  if (pTracksPc === pc) {
    if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
    setAudioMenu();
    // 原画这条路只有 DTS/TrueHD：手机一定是「有画面没声音」，别让用户自己找原因，直接切兼容。
    if (pMode === 'file' && onlyUnsupportedAudio()) {
      toast('这条原画只有 DTS 音轨，手机解不了，已切到兼容线路（有声音）', { kind: 'warn', duration: 4500 });
      switchPlayMode('proxy', true);
    }
  }
}

async function loadSubList(pc) {  if (!pc) return;
  const reqPc = String(pc);
  pSubPc = reqPc;
  const seq = ++pSubSeq;
  pSubLoading = true;
  pSubHsChecking = false;
  pSubHardsub = null;
  pSubList = [];          // 先清旧集字幕，避免切集瞬间还能点到上一集的字幕
  buildSubMenu();
  let got = null;
  let hs = null;
  try {
    const r = await api('GET', '/api/subtitle/list?pc=' + encodeURIComponent(reqPc), null, { quiet: true });
    got = (r && r.list) || [];
    if (r && typeof r.hardsub === 'boolean') hs = r.hardsub;
  } catch (e) { got = []; }
  // 请求回来时已经切到别的集：这一批字幕作废，不能盖到新集上
  if (seq !== pSubSeq || String(pCurPc) !== reqPc) return;
  pSubList = got;
  pSubHardsub = hs;
  // 还没测过原片是否自带硬字幕：先别自动叠加外挂字幕，等判定结果再决定
  if (hs === null) {
    pSubLoading = true;
    pSubHsChecking = true;
    buildSubMenu();
    let res = null;
    try {
      res = await api('GET', '/api/subtitle/hardsub?pc=' + encodeURIComponent(reqPc), null, { timeoutMs: 15000, quiet: true });
    } catch (e) { res = null; }
    if (seq !== pSubSeq || String(pCurPc) !== reqPc) return;
    pSubHsChecking = false;
    pSubLoading = false;
    if (res && typeof res.hardsub === 'boolean') pSubHardsub = res.hardsub;
    buildSubMenu();
    autoAttachSubs(reqPc);
    return;
  }
  pSubLoading = false;
  buildSubMenu();
  autoAttachSubs(reqPc);
}

// 清单/硬字幕判定完成后：有原片字幕就不自动挂外挂；没有就按原逻辑自动挂或去在线找
function autoAttachSubs(reqPc) {
  if (String(pCurPc || '') !== String(reqPc)) return;
  if (pSubHardsub === true) {
    stopSubWatch();
    if (pSubWant !== false && !SUB_HS_TOASTED.has(reqPc)) {
      SUB_HS_TOASTED.add(reqPc);
      toast('原片自带字幕，已自动关闭外挂字幕，避免双字幕');
    }
    return;
  }
  // 按集自动挂：只要是按集匹配上的（auto），进播放器就自己挂好，不用用户去面板里挑。
  // 用户手动关过字幕（pSubWant=false）就尊重他，别下一集又自己弹出来。
  if (!pSubOn && pSubWant !== false) {
    const hit = pSubList.find((x) => x && x.auto) || null;
    if (hit) applySubEntry(hit, true, reqPc);
  }
  // 没字幕：先把这一集交给在线字幕站自动找一次；找不到再转后台识别。
  // 这样新片/漏补的集不用等用户点面板，也不会一上来就占着语音识别队列。
  if (!pSubList.some((x) => x && x.auto)) {
    if (pSubWant !== false) probeSubOnline(reqPc);
    startSubWatch(reqPc);
    // 在线查找失败会自己 askSubGuard；如果用户关过字幕，这里不主动补
    if (pSubWant === false) syncSubGuard();
  } else {
    stopSubWatch();
    syncSubGuard();
  }
}

let subWatchTimer = null;
let subWatchPc = '';
const SUB_GUARD_ASKED = new Set();
function curShowTitle() {
  return String((pCurItem && (pCurItem.name || pCurItem.title)) || ($('#pTitle') ? $('#pTitle').textContent : '') || '').trim();
}
async function syncSubGuard() {
  const pc = String(pCurPc || '');
  if (!pc) return null;
  pSubGuard.loading = true;
  try {
    const q = '/api/subtitle/guard?pc=' + encodeURIComponent(pc) + '&title=' + encodeURIComponent(curShowTitle());
    const r = await api('GET', q, null, { noRetry: true, timeoutMs: 6000, quiet: true });
    if (String(pCurPc || '') !== pc) { pSubGuard.loading = false; return null; }
    if (r && r.ok) pSubGuard = r;
  } catch (e) { /* 守护状态拿不到不影响播放 */ }
  pSubGuard.loading = false;
  if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
  return pSubGuard;
}
function askSubGuard(pc) {
  const k = String(pc || '');
  if (!k || SUB_GUARD_ASKED.has(k)) return;
  SUB_GUARD_ASKED.add(k);
  const title = curShowTitle();
  api('POST', '/api/subtitle/guard/priority', { pc: k, title }, { timeoutMs: 12000, quiet: true })
    .then(() => syncSubGuard()).catch(() => { SUB_GUARD_ASKED.delete(k); });
}
function stopSubWatch() {
  if (subWatchTimer) { clearInterval(subWatchTimer); subWatchTimer = null; }
  subWatchPc = '';
}
function startSubWatch(pc) {
  const k = String(pc || '');
  if (!k) return;
  if (subWatchTimer && subWatchPc === k) return;
  stopSubWatch();
  subWatchPc = k;
  const deadline = Date.now() + 3 * 3600 * 1000;
  subWatchTimer = setInterval(async () => {
    if (String(pCurPc || '') !== subWatchPc || Date.now() > deadline) { stopSubWatch(); return; }
    if (pSubHardsub === true) { stopSubWatch(); return; } // 原片已有字幕，不再自动挂外挂
    try {
      const r = await api('GET', '/api/subtitle/list?pc=' + encodeURIComponent(subWatchPc), null, { noRetry: true, timeoutMs: 10000, quiet: true });
      const list = (r && r.list) || [];
      if (r && typeof r.hardsub === 'boolean') pSubHardsub = r.hardsub;
      if (pSubHardsub === true) { stopSubWatch(); buildSubMenu(); return; }
      const hit = list.find((x) => x && x.auto);
      if (!hit) return;
      pSubList = list;
      if (!pSubOn && pSubWant !== false) await applySubEntry(hit, true, subWatchPc);
      buildSubMenu();
      toast('字幕已经补好，自动挂上了');
      stopSubWatch();
      syncSubGuard();
    } catch (e) { /* 下一轮再试 */ }
  }, 15000);
  syncSubGuard();
}

// 播放时本集没字幕：先让后台去字幕站找一次（不阻塞播放）。
// 找到就重拉清单自动挂；没找到再把这一部提到 AI 识别队列，面板里给出状态。
const SUB_AUTO_ASKED = new Set();
async function probeSubOnline(pc) {
  const k = String(pc || '');
  if (!k || SUB_AUTO_ASKED.has(k) || pSubWant === false || pSubHardsub === true) return;
  SUB_AUTO_ASKED.add(k);
  // 已经有在线查找在跑：同一集就等它，别的集就让识别队列先排上
  if (pSubAuto.state === 'running') {
    if (String(pSubAuto.pc || '') !== k) askSubGuard(k);
    return;
  }
  pSubAuto = { state: 'running', msg: '本集没字幕，正在字幕站自动找一次…', name: '', pc: k };
  buildSubMenu();
  try {
    const cnTitle = curShowTitle();
    const r = await api('POST', '/api/subtitle/auto', { pc: k, title: cnTitle }, { timeoutMs: 12000 });
    if (!r || r.ok === false) {
      pSubAuto = { state: 'error', msg: (r && r.msg) || '字幕站没开起来，已转后台准备字幕', name: '', pc: k };
      if (String(pCurPc || '') === k) buildSubMenu();
      askSubGuard(k);
      return;
    }
  } catch (e) {
    pSubAuto = { state: 'error', msg: '字幕站这会儿连不上，已转后台准备字幕', name: '', pc: k };
    if (String(pCurPc || '') === k) buildSubMenu();
    askSubGuard(k);
    return;
  }
  if (String(pCurPc || '') !== k) return;
  const got = await pollSubAuto(k, true);
  if (!got && String(pCurPc || '') === k) {
    const waiting = pSubAuto.state === 'queued' || pSubAuto.state === 'running';
    pSubAuto = {
      state: waiting ? 'queued' : 'error',
      msg: waiting ? (pSubAuto.msg || '字幕正在后台准备，好了会自动挂上…') : '字幕站没找到本集，已转后台准备字幕',
      name: '', pc: k,
    };
    buildSubMenu();
    askSubGuard(k);
  }
}

async function applySubEntry(entry, silent, forPc) {  if (!entry) return;
  const wantPc = String(forPc || pCurPc || '');
  const btn = $('#pSub');
  // 点下去先给反应：手机上取字幕要几秒（115 直链常常 403，得走 driver 拉一遍），
  // 以前这段时间界面一动不动，看着就像按钮坏了。自动挂也走同一行提示，慢的时候看得见在动。
  if (btn) btn.textContent = '字幕·载入中';
  try {
    let txt = '';
    if (entry.text) {
      // 清单接口已经把这一集的字幕正文带回来了：直接用，不再发请求跟视频分片抢连接
      txt = String(entry.text);
    } else {
      const u = entry.kind === 'local'
        ? entry.url
        : (entry.kind === '115file'
          ? '/api/subtitle/text?pc=' + encodeURIComponent(entry.pc) + '&n=' + encodeURIComponent(entry.name || '') + '&d=' + encodeURIComponent(entry.dir || '')
          : '/api/subtitle/text?u=' + encodeURIComponent(entry.url));
      // 25 秒兜底：115 偶尔把字幕文件挂到很慢的节点，不能一直「载入中」转着
      txt = await (await fetch(u, { credentials: 'include', signal: AbortSignal.timeout(25000) })).text();
    }
    // 取字幕期间切了集：不要把这集的字幕贴到下一集上
    if (wantPc && String(pCurPc) !== wantPc) return;
    if (/^\s*\{/.test(txt)) {
      let m = '字幕加载失败';
      try { m = JSON.parse(txt).msg || m; } catch (e) { /* 忽略 */ }
      throw new Error(m);
    }
    const cues = parseSubCues(txt);
    if (!cues.length) throw new Error('这个字幕里没有可用的对白');
    setSubPref('lastName', entry.name);
    pSubKey = subKeyOf(entry);
    useSubCues(cues, entry.name);
    pSubOff = 0;
    if (!silent) toast('字幕已开：' + entry.name);
  } catch (e) {
    if (btn) btn.textContent = pSubOn ? '字幕·开' : '字幕';
    if (!silent) toast('字幕没加载出来：' + e.message);
    else buildSubMenu();
  }
}

function loadLocalSub(file) {
  if (!file) return;
  const fr = new FileReader();
  fr.onload = () => {
    let txt = decodeSubBuf(fr.result);
    if (/\[Script Info\]|^Dialogue\s*:/im.test(txt)) txt = assToVttLocal(txt);
    const cues = parseSubCues(txt);
    if (!cues.length) return toast('没读出字幕内容，确认是 .srt / .ass / .vtt 文件');
    pSubOff = 0;
    pSubKey = 'file||' + String(file.name || '');
    useSubCues(cues, file.name);
    toast('已载入本地字幕：' + file.name);
  };
  fr.onerror = () => toast('这个文件读不出来');
  fr.readAsArrayBuffer(file);
}

function setSubOn(on) {
  pSubOn = !!on && pSubCues.length > 0;
  if (!pSubOn) pSubKey = '';
  pSubLast = '\u0000';
  $('#pSubLayer').classList.toggle('on', pSubOn);
  $('#pSub').classList.toggle('act', pSubOn);
  $('#pSub').textContent = pSubOn ? '字幕·开' : '字幕';
  paintSubLine();
  syncNativeSubs();
  buildSubMenu();
}

// 把当前自定义字幕同步成 <video> 的 TextTrack：原生全屏（iPhone / X5）里系统播放器也能显示字幕。
// 平时保持 disabled，避免和画面上的自定义字幕层叠成双份。
function syncNativeSubs(create) {
  const v = PV();
  if (!v) return;
  let tr = v.__wbNativeTrack;
  if (!tr) {
    if (!create) return;
    try {
      tr = v.addTextTrack('subtitles', '中文字幕', 'zh');
      v.__wbNativeTrack = tr;
    } catch (e) { return; }
  }
  try {
    const nativeOn = !!(pNativeFs && pSubOn && pSubCues.length);
    if (!nativeOn && !create) { tr.mode = 'disabled'; return; }
    // Chromium 里 mode=disabled 的 TextTrack 会丢掉 cues；先切 hidden 保住列表，真正原生全屏再切 showing
    if (tr.mode === 'disabled') tr.mode = 'hidden';
    while (tr.cues && tr.cues.length) tr.removeCue(tr.cues[0]);
    const Cue = window.VTTCue || window.WebKitVTTCue;
    if (Cue && pSubCues.length) {
      for (let i = 0; i < pSubCues.length; i++) {
        const c = pSubCues[i];
        const s = Math.max(0, c.s - pSubOff);
        const e = Math.max(s + 0.04, c.e - pSubOff);
        if (e <= 0) continue;
        try { tr.addCue(new Cue(s, e, c.t)); } catch (e2) {}
      }
    }
    if (nativeOn) tr.mode = 'showing';
    else tr.mode = (create && pSubOn && tr.cues && tr.cues.length) ? 'hidden' : 'disabled';
  } catch (e) {}
}

function subBadge(name) {
  const n = String(name || '');
  if (/\.ass$/i.test(n)) return 'ASS';
  if (/\.srt$/i.test(n)) return 'SRT';
  if (/\.vtt$/i.test(n)) return 'VTT';
  if (/简|中|chs|chi|zh/i.test(n)) return '中';
  if (/英|eng|en/i.test(n)) return '英';
  return '字';
}

function buildSubMenu() {
  const box = $('#pSubMenu');
  if (!box) return;
  const p = subPref();
  const size = p.size || 'm', color = p.color || 'w', pos = p.pos || 'b';
  // 内封字幕（尤其 PGS）网页端切不了，不放进菜单；只展示能真正加载的外挂/本地字幕。
  const allCount = pSubList.length;
  const gm = (pSubGuard && pSubGuard.mine) || {};
  const guardQueued = Number(gm.queued) || 0;
  const guardActive = !!gm.active;
  const guardBusy = guardActive || guardQueued > 0;
  const guardPaused = !!(pSubGuard && pSubGuard.paused);
  const pausedAt = (() => {
    const ts = Number(pSubGuard && pSubGuard.pausedUntil) || 0;
    if (!ts) return '';
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '';
    const p2 = (n) => String(n).padStart(2, '0');
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  })();
  const asrRunning = pSubAsr.state === 'running';
  let html = '<div class="pmtop"><div class="pmh">字幕' + (allCount ? `<span class="pmcount">${allCount} 条</span>` : '') + '</div>'
    + '<button class="pmx" data-s="close" aria-label="关闭">×</button></div>';
  html += `<div class="pmitem ${pSubOn ? '' : 'on'}" data-s="off"><span class="pmico">关</span><span class="pmmain"><b>关闭字幕</b><em>不显示任何字幕</em></span><i class="pmcheck">${pSubOn ? '' : '✓'}</i></div>`;
  if (pSubLoading) html += `<div class="pmnote">${pSubHsChecking ? '正在确认原片是否自带字幕，先不自动叠加外挂字幕…' : '正在找这部片的字幕…'}</div>`;
  else {
    if (pSubHardsub === true) {
      html += '<div class="pmnote">原片自带字幕，已默认不叠加外挂字幕；需要额外字幕可点下面手动打开。</div>';
    }
    // 只放能直接点、能出字的外挂字幕；内封 PGS/文本不展示。
    if (pSubList.length) {
      html += '<div class="pmgroup">外挂字幕</div>';
      html += pSubList.map((s, i) => {
        const on = pSubOn && (pSubKey ? pSubKey === subKeyOf(s) : pSubName === s.name);
        const from = s.kind === 'local'
          ? ('本机' + (s.source ? ' · ' + s.source : ''))
          : (s.kind === '115file' ? '115 同目录文件' : '115 字幕轨');
        return `<div class="pmitem ${on ? 'on' : ''}" data-s="${i}"><span class="pmico">${esc(subBadge(s.name))}</span><span class="pmmain"><b>${esc(s.name)}</b><em>${from}${s.auto ? ' · 自动匹配' : ''}</em></span><i class="pmcheck">${on ? '✓' : ''}</i></div>`;
      }).join('');
    }
    if (!pSubList.length) {
      let emptyTitle = '这一集还没有外挂字幕';
      let emptyDesc = '后台会自动整理，补好的字幕会直接挂上，不用进来点。';
      if (pSubHardsub === true) {
        emptyTitle = '原片画面已自带字幕';
        emptyDesc = '默认不叠加外挂字幕，这里不再自动找字幕；需要双语或额外字幕可以用下面的入口手动找。';
      } else if (asrRunning) {
        emptyTitle = (pSubAsr.sameEp === false) ? '这部剧正在补别的集' : '本集字幕正在生成';
        emptyDesc = (pSubAsr.msg ? ('正在做 ' + pSubAsr.msg + '；') : '')
          + (pSubAsr.total ? ('本剧已完成 ' + pSubAsr.done + '/' + pSubAsr.total + ' 集；') : '')
          + (pSubAsr.sameEp === false ? '这一集补到后会自己挂上。' : '生成好会自动挂上。');
      } else if (guardPaused) {
        // 暂停状态必须排在“已排队”前面：否则队列停着还显示“后台自动补”，等于骗人。
        emptyTitle = '后台字幕队列暂停中' + (pausedAt ? '（' + pausedAt + ' 恢复）' : '');
        emptyDesc = '连续失败 ' + (Number(pSubGuard && pSubGuard.failStreak) || 0) + ' 次，先停下让识别服务缓一缓；现在可以用下面的「在线找中文字幕」马上试。';
      } else if (guardBusy) {
        emptyTitle = guardActive ? '后台正在补这部剧的字幕' : '这部剧已经排进后台字幕队列';
        emptyDesc = (guardQueued ? ('还有 ' + guardQueued + ' 集没补；') : '')
          + (gm.current ? ('正在做 ' + gm.current + '；') : '')
          + '不用守在这里，补好会自动挂上。';
      } else if (pSubGuard && pSubGuard.scanning) {
        emptyTitle = '后台正在整理全库字幕';
        emptyDesc = '先把缺字幕的剧集排出来，再一集一集补；这一步不需要你操作。';
      }
      html += '<div class="pmgroup">字幕来源</div>'
        + `<div class="pmempty"><b>${esc(emptyTitle)}</b><span>${esc(emptyDesc)}</span></div>`;
      // 内封字幕（PGS/ASS 压在 MKV 里）浏览器切不了，但要让人知道这片子是带字幕的，不是没做。
      const emb = (typeof embeddedTracks === 'function') ? embeddedTracks('subtitle') : [];
      if (emb.length) {
        html += '<div class="pmnote">内封字幕：' + emb.map((t) => esc(trackLabel(t))).join('、') + '（压在原文件里，网页端显示不了，下载后用播放器看才有）</div>';
      }
      html += `<div class="pmitem" data-s="find115"><span class="pmico">搜</span><span class="pmmain"><b>在 115 里找同名字幕</b><em>${pSubFind.busy ? '正在搜，稍等…' : '按片名搜 .srt / .ass，选中直接挂上'}</em></span><i class="pmcheck">${pSubFind.busy ? '…' : '›'}</i></div>`;
      html += `<div class="pmitem" data-s="online"><span class="pmico">网</span><span class="pmmain"><b>${pSubAuto.state === 'running' ? '正在在线找字幕…' : (pSubAuto.state === 'done' ? '在线字幕已挂上' : (pSubAuto.state === 'queued' ? '正在准备字幕…' : '在线找中文字幕'))}</b><em>${esc(pSubAuto.msg || '从字幕站按片名匹配，下好改名传回 115 同目录')}</em></span><i class="pmcheck">${(pSubAuto.state === 'running' || pSubAuto.state === 'queued') ? '…' : '›'}</i></div>`;
      // 老番字幕站整站都没有（迪迦就是），给一条不靠外站的路：整季字幕包按集配
      html += `<div class="pmitem" data-s="batch"><span class="pmico">包</span><span class="pmmain"><b>用整季字幕包</b><em>把这一季的 .zip 放进 data\\subtitle-inbox，我按集号配到每一集</em></span><i class="pmcheck">›</i></div>`;
      // 字幕站整站都没有的老片：让本机语音识别自己出一份中文字幕（不靠外站）
      const asrEm = asrRunning
        ? ((pSubAsr.sameEp === false) ? ('后台正在补 ' + (pSubAsr.msg || '别的集') + '，这一集补到会自动挂') : ('正在识别' + (pSubAsr.total ? '（' + pSubAsr.done + '/' + pSubAsr.total + '）' : '') + (pSubAsr.msg ? ' · ' + pSubAsr.msg : '')))
        : (guardPaused
          ? ('后台队列暂停中' + (pausedAt ? ('，' + pausedAt + ' 恢复') : '') + '；先点上面「在线找中文字幕」马上试')
          : (guardBusy ? ('后台已排队' + (guardQueued ? (' ' + guardQueued + ' 集') : '') + '，不用再手动起') : '字幕站没有的片，用语音识别自己出中文，后台跑，一集几分钟'));
      html += `<div class="pmitem" data-s="asr"><span class="pmico">AI</span><span class="pmmain"><b>${asrRunning ? '正在识别生成字幕…' : ((guardBusy && !guardPaused) ? '后台自动补字幕已开启' : 'AI 识别生成字幕')}</b><em>${esc(asrEm)}</em></span><i class="pmcheck">${asrRunning ? '…' : '›'}</i></div>`;
      if (pSubFind.items.length) {
        html += '<div class="pmgroup">搜到的字幕（点一下直接用）</div>';
        html += pSubFind.items.map((s, i) => `<div class="pmitem" data-f="${i}"><span class="pmico">${esc(subBadge(s.name))}</span><span class="pmmain"><b>${esc(s.name)}</b><em>${s.size ? (s.size / 1048576).toFixed(1) + ' MB' : '115 文件'}</em></span><i class="pmcheck">›</i></div>`).join('');
      } else if (pSubFind.err && !pSubFind.busy) {
        html += `<div class="pmnote">${esc(pSubFind.err)}</div>`;
      }
    }
  }
  if (pSubOn && pSubName && !pSubList.some((s) => s.name === pSubName)) {
    html += `<div class="pmitem on"><span class="pmico">${esc(subBadge(pSubName))}</span><span class="pmmain"><b>${esc(pSubName)}</b><em>本地文件</em></span><i class="pmcheck">✓</i></div>`;
  }
  html += '<div class="pmitem" data-s="file"><span class="pmico">＋</span><span class="pmmain"><b>打开本地字幕…</b><em>.srt / .ass / .vtt</em></span><i class="pmcheck"></i></div>';
  // 只有能真正显示的文字字幕才给样式/同步，避免空面板。
  if (pSubList.length || pSubName) {
    html += '<div class="pmsep"></div><div class="pmgroup">字幕样式</div>';
    html += '<div class="pmrow"><span>字号</span><span class="pmseg">'
      + [['s', '小'], ['m', '中'], ['l', '大']].map(([v, n]) => `<button data-k="size" data-v="${v}" class="${size === v ? 'on' : ''}">${n}</button>`).join('') + '</span></div>';
    html += '<div class="pmrow"><span>颜色</span><span class="pmseg">'
      + [['w', '白'], ['yellow', '黄'], ['cyan', '青']].map(([v, n]) => `<button data-k="color" data-v="${v}" class="${color === v ? 'on' : ''}">${n}</button>`).join('') + '</span></div>';
    html += '<div class="pmrow"><span>位置</span><span class="pmseg">'
      + [['top', '上'], ['mid', '中'], ['b', '下']].map(([v, n]) => `<button data-k="pos" data-v="${v}" class="${pos === v ? 'on' : ''}">${n}</button>`).join('') + '</span></div>';
    html += '<div class="pmrow"><span>同步</span><span class="pmseg">'
      + '<button data-k="off" data-v="-0.5">-0.5s</button><button data-k="off" data-v="0">归零</button><button data-k="off" data-v="0.5">+0.5s</button>'
      + `</span><b class="pmoff">${pSubOff ? (pSubOff > 0 ? '+' : '') + pSubOff.toFixed(1) + 's' : ''}</b></div>`;
  }
  box.innerHTML = html;
  // 点击统一在菜单容器上代理（见 initPlayer 里的 #pSubMenu 监听）：
  // 面板每次重绘都会换掉里面的节点，挨个绑 onclick 一旦漏绑，就会出现「点了没反应」。
}

// 同目录没有字幕时，按片名去 115 里搜一份现成的：搜到直接挂，不复制、不改名。
async function findSubs115() {
  if (pSubFind.busy) return;
  const ttl = String((pCurItem && pCurItem.name) || ($('#pTitle') ? $('#pTitle').textContent : '') || '')
    .replace(/\s*第\s*\d+\s*[集话期]\s*$/, '').trim();
  pSubFind = { busy: true, items: [], err: '', title: ttl };
  buildSubMenu();
  try {
    const r = await api('POST', '/api/subtitle/find', { title: ttl });
    const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    pSubFind = { busy: false, items, err: items.length ? '' : ((r && r.msg) || '115 里没搜到同名字幕'), title: ttl };
  } catch (e) {
    pSubFind = { busy: false, items: [], err: (e && e.message) || '搜索失败', title: ttl };
  }
  buildSubMenu();
}
// 在线找中文字幕：服务端去字幕站找、下载、改成视频同名传回 115 同目录；前端只管点一下和等
// 整季字幕包：把一季的 .zip/.srt 丢进 data\subtitle-inbox，按集号配到 115 每一集
async function runSubBatch() {
  const cid = String((pCurItem && pCurItem.parentCid) || '');
  if (!cid && !pCurPc) return toast('先点进某一集再试');
  $('#pSubMenu').classList.remove('on');
  toast('正在按集配字幕，别关页面…');
  let r = null;
  try { r = await api('POST', '/api/subtitle/batch', { folderCid: cid, pc: pCurPc }, { timeoutMs: 30000 }); }
  catch (e) { return toast('配字幕请求失败：' + ((e && e.message) || '')); }
  if (!r || r.ok === false) return toast((r && r.msg) || '配字幕失败');
  for (let i = 0; i < 90; i++) {
    await new Promise((res) => setTimeout(res, 2000));
    let s = null;
    try { s = await api('GET', '/api/subtitle/batch', null, { noRetry: true, timeoutMs: 8000 }); } catch (e) { continue; }
    if (!s) continue;
    if (s.state === 'running') { if (i % 5 === 0 && s.msg) toast(s.msg); continue; }
    if (s.state === 'error') return toast(s.msg || '配字幕失败');
    toast(s.msg || '配好了');
    if (pCurPc) loadSubList(pCurPc);
    return;
  }
}
// AI 识别补字幕：字幕站整站都没有的老片（迪迦就是），让本机语音识别自己出中文字幕
// 打开面板时对一眼后台状态：识别是长任务，用户可能中途关页面再回来
async function syncSubAsr() {
  const g = await syncSubGuard();
  let st = null;
  try { st = await api('GET', '/api/subtitle/asr', null, { noRetry: true, timeoutMs: 6000 }); } catch (e) { return; }
  if (!st) return;
  const curFolder = String((g && g.mine && g.mine.folderCid) || '');
  const title = curShowTitle();
  const sameFolder = !!(st.running && curFolder && String(st.folderCid || '') === curFolder);
  // 老状态没写 folderCid 时，用 115 路径里的剧名兜底，绝不能再把别的剧进度贴到这一部上
  const sameTitle = !!(st.running && title && st.remoteDir && String(st.remoteDir).includes(title));
  const running = !!(st.running && (sameFolder || sameTitle));
  const done = Number(st.done) || 0;
  const epName = String((currentEpMeta() || {}).epName || '');
  const stCurrent = String(st.current || '').replace(/\.(mkv|mp4|ts)$/i, '');
  const sameEp = !!(stCurrent && epName && (stCurrent.includes(epName.replace(/\.(mkv|mp4|ts|avi|mov|wmv)$/i, '')) || epName.includes(stCurrent)))
    || (!stCurrent && sameFolder);
  if (running) {
    pSubAsr = { state: 'running', msg: stCurrent, done, total: Number(st.total) || 0, sameEp };
    if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
    if (!syncSubAsr.timer) syncSubAsr.timer = setInterval(() => {
      if (!pSubAsr || pSubAsr.state !== 'running') { clearInterval(syncSubAsr.timer); syncSubAsr.timer = null; return; }
      syncSubAsrOnce();
    }, 8000);
  } else if (pSubAsr.state === 'running') {
    // 后台跑的是别的剧：当前这部保持「未生成」，别显示 20/37 这种串台数字
    pSubAsr = { state: 'idle', msg: '', done: 0, total: 0 };
    if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
  }
}
async function syncSubAsrOnce() {
  let st = null;
  try { st = await api('GET', '/api/subtitle/asr', null, { noRetry: true, timeoutMs: 6000 }); } catch (e) { return; }
  if (!st) return;
  const curFolder = String((pSubGuard && pSubGuard.mine && pSubGuard.mine.folderCid) || '');
  const title = curShowTitle();
  const same = !!(st.running && ((curFolder && String(st.folderCid || '') === curFolder) || (title && st.remoteDir && String(st.remoteDir).includes(title))));
  if (!same) {
    pSubAsr = { state: 'idle', msg: '', done: 0, total: 0 };
    if (syncSubAsr.timer) { clearInterval(syncSubAsr.timer); syncSubAsr.timer = null; }
    if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
    return;
  }
  pSubAsr = {
    state: st.running ? 'running' : (st.state === 'error' ? 'error' : 'done'),
    msg: st.running ? (st.current || '').replace(/\.(mkv|mp4|ts)$/i, '') : '',
    done: Number(st.done) || 0,
    total: Number(st.total) || 0,
    sameEp: (() => {
      const ep = String((currentEpMeta() || {}).epName || '');
      const cur = String(st.current || '').replace(/\.(mkv|mp4|ts)$/i, '');
      return !!(cur && ep && (cur.includes(ep.replace(/\.(mkv|mp4|ts|avi|mov|wmv)$/i, '')) || ep.includes(cur))) || (!cur && !!(pSubGuard && pSubGuard.mine && pSubGuard.mine.active));
    })(),
  };
  if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
}
async function runSubAsr() {
  const cid = String((pCurItem && pCurItem.parentCid) || '');
  if (!cid && !pCurPc) return toast('先点进某一集再试');
  if (pSubGuard && pSubGuard.mine && (pSubGuard.mine.active || Number(pSubGuard.mine.queued) > 0)) {
    if (pSubGuard.paused) {
      const ts = Number(pSubGuard.pausedUntil) || 0;
      const d = ts ? new Date(ts) : null;
      if (d && Number.isFinite(d.getTime())) {
        askSubGuard(pCurPc);
        return toast('后台队列暂停到 ' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + '，先试「在线找中文字幕」');
      }
    }
    askSubGuard(pCurPc);
    return toast('后台已经在补这部剧，补好会自动挂上，不用再手动起');
  }
  if (pSubAsr.state === 'running') return toast('已经在识别了，等这一季跑完');
  pSubAsr = { state: 'running', msg: '正在起识别任务…', done: 0, total: 0 };
  buildSubMenu();
  try {
    const r = await api('POST', '/api/subtitle/asr', { folderCid: cid, pc: pCurPc }, { timeoutMs: 20000 });
    if (!r || r.ok === false) {
      pSubAsr = { state: 'error', msg: '', done: 0, total: 0 };
      buildSubMenu();
      return toast((r && r.msg) || '起不来识别任务');
    }
  } catch (e) {
    pSubAsr = { state: 'error', msg: '', done: 0, total: 0 };
    buildSubMenu();
    return toast('识别请求失败：' + ((e && e.message) || ''));
  }
  toast('开始识别，一集一两分钟，可以先看别的');
  pollSubAsr(cid);
}
async function pollSubAsr(cid) {
  const t0 = Date.now();
  while (Date.now() - t0 < 3 * 3600 * 1000) {
    await new Promise((r) => setTimeout(r, 6000));
    let st = null;
    try { st = await api('GET', '/api/subtitle/asr', null, { noRetry: true, timeoutMs: 8000 }); } catch (e) { continue; }
    if (!st) continue;
    pSubAsr = {
      state: st.running ? 'running' : (st.state === 'error' ? 'error' : (st.done ? 'done' : 'idle')),
      msg: st.running ? (st.current || '').replace(/\.(mkv|mp4|ts)$/i, '') : '',
      done: Number(st.done) || 0,
      total: Number(st.total) || 0,
    };
    if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
    if (!st.running && pSubAsr.state === 'done') {
      toast('这一季补了 ' + pSubAsr.done + ' 集字幕');
      if (pCurPc) loadSubList(pCurPc).then(() => {
        const hit = pSubList.find((x) => x.auto);
        if (hit && pSubAsr.state !== 'running') applySubEntry(hit, false, pCurPc);
      }).catch(() => {});
      return;
    }
    if (!st.running && pSubAsr.state === 'error') { toast('识别中断：' + (st.last || '')); return; }
  }
}
async function startOnlineSub() {  if (!pCurPc) return toast('先播一集，再找字幕');
  if (pSubAuto.state === 'running') return;
  pSubAuto = { state: 'running', msg: '已开始，正在字幕站按片名找…', name: '', pc: String(pCurPc || '') };
  buildSubMenu();
  try {
    const cnTitle = String((pCurItem && pCurItem.name) || ($('#pTitle') ? $('#pTitle').textContent : '') || '').trim();
    const r = await api('POST', '/api/subtitle/auto', { pc: pCurPc, title: cnTitle });
    if (r && r.ok === false) {
      pSubAuto = { state: 'error', msg: r.msg || '开不起来', name: '', pc: String(pCurPc || '') };
      buildSubMenu();
      return toast(r.msg || '开不起来');
    }
  } catch (e) {
    pSubAuto = { state: 'error', msg: (e && e.message) || '请求失败', name: '', pc: String(pCurPc || '') };
    buildSubMenu();
    return;
  }
  pollSubAuto(pCurPc, false);
}
async function pollSubAuto(pc, quiet) {
  const want = String(pc || '');
  const t0 = Date.now();
  while (Date.now() - t0 < 240000) {
    await new Promise((r) => setTimeout(r, 2500));
    if (want && String(pCurPc || '') !== want) return false;
    let st = null;
    try { st = await api('GET', '/api/subtitle/auto'); } catch (e) { st = null; }
    if (!st) continue;
    // 服务端同一时间只跑一部；不是这一集的进度不要盖到当前面板上
    if (st.pc && want && String(st.pc) !== want) continue;
    pSubAuto = { state: st.state || 'idle', msg: st.msg || '', name: st.name || '', pc: want };
    if ($('#pSubMenu') && $('#pSubMenu').classList.contains('on')) buildSubMenu();
    if (st.state === 'done') {
      if (!quiet) toast('字幕已挂上：' + (st.name || ''));
      // 传回 115 后重新拉一次列表，同名的会被自动匹配，然后直接把这条挂上
      if (want && String(pCurPc) === want) {
        await loadSubList(want);
        const hit = pSubList.find((x) => x.auto);
        if (hit && String(pCurPc) === want) {
          if (!pSubOn && pSubWant !== false) await applySubEntry(hit, !!quiet, want);
          if (quiet) toast('字幕站找到本集字幕，已自动挂上');
          return true;
        }
        return false;
      }
      return false;
    }
    if (st.state === 'error') {
      if (!quiet) toast(st.msg || '找字幕失败');
      return false;
    }
  }
  return false;
}

const AUDIO_LANG = {
  chi: '国语', zho: '国语', cmn: '国语', zh: '国语', yue: '粤语', eng: '英语', en: '英语',
  jpn: '日语', ja: '日语', kor: '韩语', ko: '韩语', fra: '法语', fre: '法语', deu: '德语', ger: '德语',
  spa: '西班牙语', rus: '俄语', por: '葡萄牙语', ita: '意大利语', tha: '泰语', vie: '越南语',
};
function audioLabel(t, i) {
  const lang = String((t && t.lang) || '').trim();
  const nm = String((t && t.name) || '').trim();
  const raw = (lang + ' ' + nm).trim();
  const weakLang = !lang || /^(und|unknown|none|n\/a)$/i.test(lang);
  const code = (raw.match(/\b(chi|zho|cmn|zh|yue|eng|en|jpn|ja|kor|ko|fra|fre|deu|ger|spa|rus|por|ita|tha|vie)\b/i) || [])[1];
  let langName = code ? (AUDIO_LANG[code.toLowerCase()] || code) : '';
  // 有些播放列表只给中文/英文名，没有 ISO 语言码；这里补一层人话映射。
  if (!langName) {
    if (/国语|中文原声|普通话|mandarin|chinese/i.test(raw)) langName = '国语';
    else if (/粤语|cantonese/i.test(raw)) langName = '粤语';
    else if (/英语|英文|english/i.test(raw)) langName = '英语';
    else if (/日语|日文|japanese/i.test(raw)) langName = '日语';
    else if (/韩语|韩文|korean/i.test(raw)) langName = '韩语';
  }
  const ch = (raw.match(/\b(5\.1|7\.1|2\.0|stereo|mono)\b/i) || [])[1];
  const chName = ch ? (/stereo/i.test(ch) ? '立体声' : /mono/i.test(ch) ? '单声道' : ch) : '';
  const clean = nm.replace(/\b(chi|zho|cmn|zh|yue|eng|en|jpn|ja|kor|ko|fra|fre|deu|ger|spa|rus|por|ita|tha|vie|und)\b/ig, '')
    .replace(/\b(5\.1|7\.1|2\.0|stereo|mono)\b/ig, '').replace(/^[\s·|/-]+|[\s·|/-]+$/g, '').trim();
  // 115 的 und 是「没标语言」，不是一种语言名；别原样把 und 摆给用户看。
  let base;
  if (langName) base = langName;
  else if (/^音轨\s*\d+$/.test(lang)) base = '音轨 ' + (Number(lang.match(/\d+/)[0]) + 1);
  else if (weakLang && /其他|other/i.test(nm) && i > 0) base = '音轨 ' + (i + 1);
  else if (weakLang) base = '默认音轨';
  else base = lang;
  const bits = [base];
  if (chName) bits.push(chName);
  if (clean && !/^(audio|main|und|default)$/i.test(clean) && !bits.some((x) => clean.includes(x))) bits.push(clean);
  return bits.join(' · ');
}
function audioBtnText(raw) {
  // 控制栏空间小：只留第一段，并把“音轨 2”收成“音轨·2”，避免出现“音轨·音轨 2”。
  let s = String(raw || '选择').split(' · ')[0].trim();
  if (!s) s = '选择';
  if (/^默认音轨$/.test(s)) return '音轨·默认';
  const m = s.match(/^音轨\s*(\d+)$/);
  if (m) return '音轨·' + m[1];
  s = s.replace(/^音轨\s*/, '');
  return s && s !== '音轨' ? '音轨·' + s : '音轨';
}
function switch115Audio(i) {
  const t = pSrcMeta && Array.isArray(pSrcMeta.audioTracks) ? pSrcMeta.audioTracks[i] : null;
  if (!t) return toast('这条音轨暂时取不到地址');
  // 7.1 的 AAC：Chrome / Edge 的 MSE 只认到 5.1，切过去必然播不了，
  // 干脆别让它假装能切，直接告诉用户选哪条。
  if (t.webSafe === false) return toast('这条 7.1 音轨网页端解不了，选 5.1 或立体声那条');
  const v = PV();
  const pos = Number(v && v.currentTime) || 0;
  pAudioPick = i;
  pAudioUserPicked = true;
  $('#pAudioMenu').classList.remove('on');
  const name = t.title || ('音轨 ' + (i + 1));
  // 115 的 master 里本来就带全部音轨，hls.js 也已经列出来了：
  // 直接改 h.audioTrack 是真正的切轨（不重新取流、不掉进度）。
  // 以前一律重取列表，115 永远按 DEFAULT=YES 回第一条，看着切了、声音没变。
  const h = pHls;
  if (h && Array.isArray(h.audioTracks) && h.audioTracks.length > 1) {
    try {
      // hls.js 的 audioTrack 是 track.id，不一定等于数组下标；乱写 i 会切到别的轨。
      const target = h.audioTracks.find((x) => Number(x.id) === i) || h.audioTracks[i];
      if (!target) throw new Error('没有这条音轨');
      h.audioTrack = target.id;
      if (pAutoMuted) restoreAutoSound();
      toast('已切到 ' + name);
      setAudioMenu();
      return;
    } catch (e) { /* 退回到重新取流 */ }
  }
  toast('正在切到 ' + name);
  attachHls(pCurPc, { pos: pos, audio: i });
}
function setAudioMenu() {
  const wrap = $('#pAudioWrap');
  if (!wrap) return;
  const h = pHls;
  const list = (h && h.audioTracks) || [];
  const fileMode = pMode === 'file';
  const srcTracks0 = pSrcMeta && Array.isArray(pSrcMeta.audioTracks) ? pSrcMeta.audioTracks : [];
  // 单音轨也露按钮：别让用户以为「播放器把音轨搞丢了」。
  // 点开能直接看到片源只有哪一条音轨、为什么没有中文配音。
  const canShow = srcTracks0.length > 0 || list.length > 0;
  const canSwitch = (pMode === 'proxy' && srcTracks0.length > 1) || list.length > 1;
  wrap.style.display = canShow ? '' : 'none';
  wrap.dataset.can = canSwitch ? '1' : '0';
  if (!canSwitch) $('#pAudioMenu').classList.remove('on');
  const closeBtn = '<button class="pmx" data-a="close" aria-label="关闭">×</button>';
  const labels = list.map((t, i) => audioLabel(t, i));
  // 转码流有时给出多条同名的 chi · 5.1，光看名字分不清；重名时补音轨序号。
  const shown = labels.map((x, i) => (labels.indexOf(x) !== labels.lastIndexOf(x) ? x + ' · 音轨' + (i + 1) : x));
  const head = '<div class="pmtop"><div class="pmh">音轨' + (list.length ? `<span class="pmcount">${list.length} 条</span>` : '') + '</div>' + closeBtn + '</div>';
  const srcTracks = pSrcMeta && Array.isArray(pSrcMeta.audioTracks) ? pSrcMeta.audioTracks : [];
  const titleOf = (t, i) => audioLabel({ name: String((t && t.title) || ('音轨 ' + (i + 1))), lang: '' }, i);

  // 115 的 multitrack_list 只有 1 条时，把那条的名字和「为什么不能切」写清楚。
  if (pMode === 'proxy' && srcTracks.length === 1 && list.length < 2) {
    const t = srcTracks[0];
    const one = titleOf(t, 0);
    $('#pAudio').textContent = audioBtnText(one);
    $('#pAudioMenu').innerHTML = head
      + '<div class="pmgroup">片源音轨（1 条）</div>'
      + `<div class="pmitem on"><span class="pmico">音</span><span class="pmmain"><b>${esc(one)}</b><em>当前只有这一条声音</em></span><i class="pmcheck">✓</i></div>`
      + `<div class="pmnote">${t && t.muxed
        ? '115 的单音轨转码把声音混在画面里，没有第二条音轨可切。'
        : '片源只有这 1 条音轨，没有中文配音或第二条音轨可切；要听中文需换带国语音轨的片源。'}</div>`;
    $('#pAudioMenu').querySelector('[data-a="close"]').onclick = (e) => { e.stopPropagation(); $('#pAudioMenu').classList.remove('on'); };
    return;
  }

  // 115 的 multitrack_list 里有多条音轨时，走 115 自己的 audio_track 切换：
  // 不是 hls.js 的 audioTracks（115 默认只暴露一条 AAC），而是重新取一张指定音轨的转码列表。
  if (pMode === 'proxy' && srcTracks.length > 1) {
    const cur = Math.max(0, Math.min(srcTracks.length - 1, pAudioPick));
    const srcHead = '<div class="pmtop"><div class="pmh">音轨<span class="pmcount">' + srcTracks.length + ' 条</span></div>' + closeBtn + '</div>';
    $('#pAudio').textContent = audioBtnText(titleOf(srcTracks[cur], cur));
    $('#pAudioMenu').innerHTML = srcHead
      + '<div class="pmgroup">115 转码音轨（可切换）</div>'
      + srcTracks.map((t, i) => {
        const bad = t && t.webSafe === false;
        return `<div class="pmitem ${i === cur ? 'on' : ''}${bad ? ' off' : ''}" data-at="${i}"${bad ? ' data-unsafe="1"' : ''}><span class="pmico">${i === cur ? '▶' : '音'}</span><span class="pmmain"><b>${esc(titleOf(t, i))}</b><em>${bad ? '网页解不了（7.1），选 5.1 或立体声' : (i === cur ? '正在播放' : '点击切换')}</em></span><i class="pmcheck">${i === cur ? '✓' : ''}</i></div>`;
      }).join('')
      + '<div class="pmnote">切换会重新取 115 的转码流，约 1~2 秒。</div>';
    $('#pAudioMenu').querySelector('[data-a="close"]').onclick = (e) => { e.stopPropagation(); $('#pAudioMenu').classList.remove('on'); };
    $('#pAudioMenu').querySelectorAll('div[data-at]').forEach((d) => {
      d.onclick = (e) => { e.stopPropagation(); switch115Audio(Number(d.dataset.at)); };
    });
    return;
  }

  if (!list.length) {
    $('#pAudio').textContent = '音轨';
    // 115 单音轨转码是把声音混在画面里的，分片里本来就没有独立音轨列表。
    // 以前这里写「没有音轨 / 网页端没有声音」，实际播放是有声音的，纯属吓人。
    $('#pAudioMenu').innerHTML = head
      + '<div class="pmitem on"><span class="pmico">音</span><span class="pmmain"><b>原声（混在画面里）</b><em>当前这条流只有这一条声音</em></span><i class="pmcheck">✓</i></div>'
      + `<div class="pmnote">${fileMode
        ? '当前播的是 115 原文件，浏览器只用它自带的那条音轨。'
        : '115 这条转码流把声音混在画面里，没有可切换的第二条音轨。'}</div>`;
    $('#pAudioMenu').querySelector('[data-a="close"]').onclick = (e) => { e.stopPropagation(); $('#pAudioMenu').classList.remove('on'); };
    return;
  }

  if (list.length < 2) {
    const only = shown[0] || '';
    $('#pAudio').textContent = only ? audioBtnText(only) : '音轨';
    const why = fileMode
      ? '当前播的是 115 原文件，浏览器只认默认音轨。'
      : '网盘在线转码只输出这一条音轨。';
    $('#pAudioMenu').innerHTML = head
      + `<div class="pmitem on"><span class="pmico">音</span><span class="pmmain"><b>${esc(only || '默认音轨')}</b><em>${fileMode ? '当前播放的原片默认音轨' : '当前播放的转码音轨'}</em></span><i class="pmcheck">✓</i></div>`
      + `<div class="pmnote">${why}</div>`;
    $('#pAudioMenu').querySelector('[data-a="close"]').onclick = (e) => { e.stopPropagation(); $('#pAudioMenu').classList.remove('on'); };
    return;
  }

  const cur = Number(h.audioTrack);
  $('#pAudio').textContent = audioBtnText(shown[cur] || shown[0] || '选择');
  $('#pAudioMenu').innerHTML = head
    + '<div class="pmgroup">转码音轨（可切换）</div>'
    + list.map((t, i) => `<div class="pmitem ${i === cur ? 'on' : ''}" data-a="${i}"><span class="pmico">${i === cur ? '▶' : '音'}</span><span class="pmmain"><b>${esc(shown[i])}</b><em>${i === cur ? '正在播放' : '点击切换'}</em></span><i class="pmcheck">${i === cur ? '✓' : ''}</i></div>`).join('');
  $('#pAudioMenu').querySelectorAll('div[data-a]').forEach((d) => {
    d.onclick = (e) => {
      e.stopPropagation();
      const i = Number(d.dataset.a);
      const target = list.find((x) => Number(x.id) === i) || list[i];
      try { if (target) h.audioTrack = target.id; } catch (er) { /* 忽略 */ }
      if (pAutoMuted) restoreAutoSound();
      try { sessionStorage.setItem('wb-audio-' + pCurPc, String(i)); } catch (er) { /* 忽略 */ }
      setAudioMenu();
      $('#pAudioMenu').classList.remove('on');
      toast('已切到 ' + shown[i]);
    };
  });
  $('#pAudioMenu').querySelector('[data-a="close"]').onclick = (e) => { e.stopPropagation(); $('#pAudioMenu').classList.remove('on'); };
  // 默认挑回上次在这部片里选的音轨
  let want = -1;
  try { want = Number(sessionStorage.getItem('wb-audio-' + pCurPc)); } catch (e) { want = -1; }
  if (Number.isInteger(want) && want >= 0 && want < list.length && cur !== want) {
    try { h.audioTrack = want; } catch (e) { /* 忽略 */ }
  }
}

function snapShot() {
  const v = PV();
  if (!v || !v.videoWidth) return toast('画面还没出来，稍等一下再截');
  try {
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    c.toBlob((b) => {
      if (!b) return toast('截图失败');
      const a = document.createElement('a');
      const nm = ((pCurItem && pCurItem.name) || '截图').replace(/[\\/:*?"<>|]/g, '_');
      a.href = URL.createObjectURL(b);
      a.download = nm + ' ' + fmtT(v.currentTime).replace(/:/g, '-') + '.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 6000);
      toast('已保存截图');
    }, 'image/png');
  } catch (e) {
    toast('这条线路的画面不允许截屏，切到「兼容」线路再试');
  }
}

function attachHls(pc, opt) {
  opt = opt || {};
  const audioPick = Number.isInteger(opt.audio) ? opt.audio : pAudioPick;
  const startPos = Number(opt.pos) || 0;
  // 组件是按需加载的：还没就绪就等它下来再执行一遍，别直接判「浏览器不支持」
  if (!window.Hls) {
    $('#pMsg').textContent = '正在准备播放器…'; $('#pMsg').classList.remove('hide', 'err');
    loadHls().then(() => attachHls(pc, opt)).catch((e) => {
      $('#pMsg').textContent = e.message || '播放器组件没加载下来，再点一次试试';
      $('#pMsg').classList.remove('hide', 'err');
      $('#pSpin').classList.remove('on');
    });
    return;
  }
  const v = PV();
  try { v.setAttribute('crossorigin', 'anonymous'); } catch (e) { /* 忽略 */ }
  // 外网一律走边缘线路：主列表、子列表、分片全由 Worker 转发，
  // 不经过家里电脑、也不占家里上行。家里那条跨境隧道丢包时，外面才不会一直转圈。
  // 本机/局域网/Tailscale 直接用本机代理（0.002s），不必绕边缘。
  const hn = location.hostname;
  const privateHost = hn === '127.0.0.1' || hn === 'localhost'
    || /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.|100\.)/.test(hn);
  const em = String(window.EDGE_M3U8 || '');
  const useEdge = !privateHost && window.IS_LOCAL === false
    && !window.__pEdgeFallback && (window.__pEdgeBad || 0) < 2
    && /^https:\/\//.test(em);
  const pcE = encodeURIComponent(pc);
  const pick = pSrcMeta && Array.isArray(pSrcMeta.audioTracks) ? pSrcMeta.audioTracks[audioPick] : null;
  const multiAudio = !!(pSrcMeta && Array.isArray(pSrcMeta.audioTracks) && pSrcMeta.audioTracks.length > 1);
  if (opt.url) pCurM3u8 = opt.url;
  else if (useEdge && !multiAudio) pCurM3u8 = em;
  else if (useEdge && multiAudio && pick && pick.url) pCurM3u8 = pick.url;
  else pCurM3u8 = '/api/play/m3u8?pc=' + pcE + (multiAudio ? '&audio=' + encodeURIComponent(audioPick) : '') + '&_=' + Date.now();
  if (pHls) { try { pHls.destroy(); } catch (e) { /* 忽略 */ } pHls = null; }
  $('#pSpin').classList.add('on');
  // 起播期间把「现在在干嘛」写出来，别只给一个转圈让人猜
  $('#pMsg').textContent = '正在取播放列表…';
  $('#pMsg').classList.remove('hide', 'err');
  if (window.Hls && window.Hls.isSupported()) {
    const h = new window.Hls({
      // 起播优先：别把带宽花在预拉一大堆后续分片上，先出画面再慢慢补缓冲
      maxBufferLength: window.IS_LOCAL === false ? 12 : 18,
      maxMaxBufferLength: 45,
      enableWorker: true,
      // 关键：capLevelToPlayerSize 会按播放器窗口尺寸把 4K 档直接砍掉，必须关掉。
      capLevelToPlayerSize: false,
      // 默认最高画质。以前一律 startLevel:0（3Mbps 的 1080P 转码）+ 2.2Mbps 的 ABR 初值，
      // 结果本机看片也长期锁在低码率档，用户手动选 4K 还会被 ABR 拉回去。
      startLevel: -1,
      abrEwmaDefaultEstimate: 8000000,
      // 列表解析完就提前抓第一片，省掉一个串行往返
      startFragPrefetch: true,
      // 外网链路抖动时别干等：取列表超时就快速失败，交给上面的自动换线路
      manifestLoadingTimeOut: 6000,
      manifestLoadingMaxRetry: 1,
      manifestLoadingRetryDelay: 300,
      levelLoadingTimeOut: 8000,
      levelLoadingMaxRetry: 1,
      fragLoadingTimeOut: window.IS_LOCAL === false ? 30000 : 15000,
      fragLoadingMaxRetry: window.IS_LOCAL === false ? 3 : 2,
    });
    h.on(window.Hls.Events.MANIFEST_PARSED, () => {
      // 按用户偏好（默认最高档）锁定档位；网络跟不上时 noteStall() 会自动降一档
      applyQualityPref(h);
      pAutoDrop = false; pStallN = 0;
      setQualityMenu();
      setAudioMenu();
      // 切音轨会重建 Hls，进度要接回原处，不能从 0 开始
      if (startPos > 1) {
        const seek = () => { try { v.currentTime = startPos; } catch (e) { /* 忽略 */ } };
        if (v.readyState >= 1) seek();
        else v.addEventListener('loadedmetadata', seek, { once: true });
      }
      if (!pGotMedia) $('#pMsg').textContent = '正在缓冲首片…';
    });
    h.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, () => setAudioMenu());
    h.on(window.Hls.Events.FRAG_LOADED, () => {
      if (!pGotMedia) $('#pMsg').textContent = '正在解码画面…';
      // 重新拉到一个分片说明链路恢复了：下一次网络抖动还允许再自救，
      // 否则第一次 startLoad 后 pRetryDone 永远为 true，后面再抖就直接报错。
      pRetryDone = false;
      if (Date.now() - pRecoverAt > 30000) pRecoverN = 0;
      if (pGotMedia) pReviveN = 0;   // 链路已经恢复，下一次再断还允许自救
      // 断流时 play() 可能被 AbortError 吃掉；分片重新到了就补一脚继续播。
      if (v.paused && pGotMedia) resumeAfterRecovery();
    });
    h.on(window.Hls.Events.ERROR, (e, d) => {
      if (!d) return;
      // 边缘线路取列表失败（含 hls.js 还没判 fatal 的第一次失败）就立刻退回站内代理，
      // 不让访客干等一整轮重试，也不用他自己去点什么「换地址」。
      if (/^https:\/\//.test(pCurM3u8) && !window.__pEdgeFallback && !pGotMedia
          && (d.fatal || d.details === 'manifestLoadError' || d.details === 'levelLoadError')) {
        window.__pEdgeFallback = true;
        window.__pEdgeBad = (window.__pEdgeBad || 0) + 1;
        pRetryDone = false;
        $('#pMsg').textContent = '正在换线路…';
        $('#pMsg').classList.remove('hide', 'err');
        try { h.destroy(); } catch (e2) { /* 忽略 */ }
        pHls = null;
        setTimeout(() => { if (!pGotMedia) attachHls(pc); }, 150);
        return;
      }
      if (!d.fatal) return;
      // 7.1 声道 AAC：115 常把它当默认音轨，浏览器 MSE 只认到 5.1，
      // append 就报 bufferAppendError，画面停在 0 秒。自动换一条能播的音轨，别让用户对着报错发呆。
      const codecFail = /bufferAppendError|bufferAddCodecError|bufferIncompatibleTrackChange/i.test(String(d.details || ''));
      if (codecFail && pMode === 'proxy' && !window.__pAudioFallback) {
        const tr = (pSrcMeta && Array.isArray(pSrcMeta.audioTracks)) ? pSrcMeta.audioTracks : [];
        const alt = tr.findIndex((t, i) => i !== pAudioPick && t && t.webSafe !== false);
        if (alt >= 0) {
          window.__pAudioFallback = true;
          pAudioPick = alt;
          pAudioUserPicked = true;
          const pos = Number(v.currentTime) || 0;
          toast('这条音轨浏览器解不了，已自动换成「' + (tr[alt].title || ('音轨 ' + (alt + 1))) + '」');
          $('#pMsg').textContent = '正在换一条浏览器能解的音轨…';
          $('#pMsg').classList.remove('hide', 'err');
          try { h.destroy(); } catch (e2) { /* 忽略 */ }
          pHls = null;
          setTimeout(() => attachHls(pc, { pos, audio: alt }), 120);
          return;
        }
        // 一条能解的音轨都没有：别重试到死，直接说清楚怎么办
        $('#pMsg').textContent = '这部片的音轨都是 7.1，网页端解不了；切「原画」线路，或用网易爆米花看';
        $('#pMsg').classList.remove('hide');
        $('#pSpin').classList.remove('on');
        return;
      }
      const netErr = d.type === window.Hls.ErrorTypes.NETWORK_ERROR;
      // 媒体解码器偶发崩掉（不是 7.1 音轨那种 codec 失败）：先让 hls.js 自己恢复一次，
      // 不要直接把错误糊到用户脸上。
      if (d.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
        try {
          h.recoverMediaError();
          $('#pMsg').textContent = '解码器抖了一下，正在恢复…';
          $('#pMsg').classList.remove('hide', 'err');
          return;
        } catch (e2) { /* 恢复不了就走下面重连 */ }
      }
      // manifestLoadError / 分片断流：自动重试一次，别让用户对着错误文字发呆
      if (netErr && !pRetryDone) {
        pRetryDone = true;
        $('#pMsg').textContent = '网络抖了一下，正在自动重连…';
        $('#pMsg').classList.remove('hide', 'err');
        try { h.startLoad(); } catch (e2) { /* 忽略 */ }
        return;
      }
      // 已经播了很久再断：startLoad 救不回来时按当前进度重挂一次，别让用户手动点重试。
      if (netErr && pGotMedia && pRecoverN < 2 && Date.now() - pRecoverAt > 8000) {
        pRecoverN++;
        pRecoverAt = Date.now();
        const pos = Number(v.currentTime) || 0;
        $('#pMsg').textContent = '线路断了，正在从 ' + Math.floor(pos) + ' 秒接着连…';
        $('#pMsg').classList.remove('hide', 'err');
        try { h.destroy(); } catch (e2) { /* 忽略 */ }
        pHls = null;
        setTimeout(() => { if (playerOn() && pCurPc === pc) attachHls(pc, { pos, audio: pAudioPick }); }, 700);
        return;
      }
      $('#pMsg').textContent = '播放出错：' + (d.details || '网络异常') + '，点「重试」再来一次';
      $('#pMsg').classList.remove('hide', 'err');
      $('#pSpin').classList.remove('on');
      // 报了错就别再用「正在自动加速」把错误文字盖住，不然用户只看到一直转圈
      stopSlowUI();
      // 兼容线路彻底起不来时，如果浏览器支持原生 HLS，再给秒播直连一次机会
      if (canNativeHls() && pMode === 'proxy' && !pGotMedia && !window.__pTriedDirect) {
        window.__pTriedDirect = true;
        setTimeout(() => { if (!pGotMedia) switchPlayMode('direct', true); }, 800);
      }
    });
    h.loadSource(pCurM3u8);
    h.attachMedia(v);
    pHls = h;
    // 预览帧用的第二路视频不在起播阶段预热：它会和正片抢同一条带宽，
    // 实测能把首片拖慢好几秒。改成用户真的把鼠标移到进度条上时再懒创建（askTipFrame 内已实现）。
    clearTimeout(pWarmT);
  } else if (v.canPlayType('application/vnd.apple.mpegurl')) {
    v.src = pCurM3u8;
  } else {
    $('#pMsg').textContent = '播放器没准备好，点「重试」再试一次';
    $('#pSpin').classList.remove('on');
    return;
  }
  paintRemoteTip();
  kickPlay(v);
}

// 不再给访客看「换个地址 / 换个 App 会更快」这类提示。
// 速度问题由播放链路自己解决：外网自动走边缘线路，起播慢就自动换线路重试。
function paintRemoteTip() {
  const box = $('#pRemoteTip');
  if (box) box.style.display = 'none';
}
$('#pRemoteTipX').onclick = () => {
  try { localStorage.setItem('wb-rtip-off', '1'); } catch (e) { /* 忽略 */ }
  $('#pRemoteTip').style.display = 'none';
};

/* ---------------- 播放预取：鼠标停在海报上就悄悄把片源备好 ----------------
   以前点播放才开始「定位文件 → 问 115 拿地址 → 取 master → 取子列表 → 拉首片」，
   5 跳全是串行。现在手指/鼠标一落到卡片上就后台跑前 4 跳，真正点击只剩拉首片。 */
const PLAY_PREFETCHED = new Set();
let prefetchT = null, prefetchN = 0;
function prefetchPlay(id, dir) {
  id = String(id || '');
  if (!id || PLAY_PREFETCHED.has(id) || prefetchN >= 20) return;
  PLAY_PREFETCHED.add(id);
  prefetchN++;
  // 只要服务端把 pickcode / 播放列表预热进缓存即可，响应内容直接丢掉
  fetch('/api/play/info?id=' + encodeURIComponent(id) + '&dir=' + encodeURIComponent(dir || ''), { credentials: 'include' })
    .then((r) => r.json()).catch(() => {});
}
function prefetchCard(el) {
  if (!el) return;
  const id = el.dataset.play || el.dataset.detail || el.dataset.id;
  if (id) prefetchPlay(id, el.dataset.d);
  // 详情也一起预热：选集、同分类不会再等点开后才请求
  if (el.dataset.detail && el.dataset.n) prefetchDetail(el.dataset.detail, el.dataset.d, el.dataset.n);
}
const CARD_SEL = '.pcard,.ccard,.rc,.rmain,.pplay';
document.addEventListener('pointerover', (e) => {
  const el = e.target.closest(CARD_SEL);
  if (!el) return;
  // 详情数据先立即预热：点开时选集和同分类已经有缓存，不再等接口回来重排
  if (el.dataset.detail && el.dataset.n) prefetchDetail(el.dataset.detail, el.dataset.d, el.dataset.n);
  clearTimeout(prefetchT);
  prefetchT = setTimeout(() => prefetchCard(el), 180);   // 快速划过不触发
});
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest(CARD_SEL);
  if (el && el.dataset.detail && el.dataset.n) prefetchDetail(el.dataset.detail, el.dataset.d, el.dataset.n);
}, { passive: true });
document.addEventListener('touchstart', (e) => {
  prefetchCard(e.target.closest(CARD_SEL));
}, { passive: true });

// 手机没有 hover：滚动停下来后，把当前可视区前 3 张的片源也备好
let prefetchScrollT = null;
function prefetchVisible() {
  if (!LIB_SYNCED) return;
  if (document.hidden || $('#player').classList.contains('on')) return;
  const cards = document.querySelectorAll('#library .pcard, #library .ccard');
  let n = 0;
  for (const c of cards) {
    const r = c.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) continue;
    prefetchCard(c);
    if (++n >= 3) break;
  }
}
window.addEventListener('scroll', () => {
  clearTimeout(prefetchScrollT);
  prefetchScrollT = setTimeout(prefetchVisible, 500);
}, { passive: true });

function playPc(pc, title) {
  if (!pc) return;
  $('#player').classList.add('on');
  try {
    const fv = localStorage.getItem('p_fit');
    const cover = fv ? fv === 'cover' : Math.min(window.innerWidth || 0, window.innerHeight || 0) < 900;
    $('#pWrap').classList.toggle('fitcover', cover);
  } catch (e) {}
  // 从选集面板直接起播时也先给个加载反馈，别让用户看着纯黑画面等
  $('#pMsg').textContent = '正在连接 115…'; $('#pMsg').classList.remove('hide', 'err');
  $('#pSpin').classList.add('on');
  $('#pErrBack')?.remove(); $('#pErrRetry')?.remove();
  hubPush('player', { kind: 'pc', pc: String(pc), title: String(title || '') });
  if (window.pWake) window.pWake();
  if (title) $('#pTitle').textContent = cleanDisplayTitle(title) || title;
  $('#pEps').classList.remove('on'); pEpsOpen = false;
  pCurPc = pc;
  $('#pOpen115').href = 'https://115.com/?ct=play&pickcode=' + encodeURIComponent(pc);
  $('#pOpen115').style.display = 'none';
  startPlayback(pc);
}

// 当前正在播的是哪一部：刷新恢复播放器、以及「选集」压历史时都要用
function curPlayData() {
  try {
    let out = null;
    if (pCurItem && pCurItem.id) out = { kind: 'item', id: String(pCurItem.id), dir: String(pCurItem.dir || ''), title: String(pCurItem.name || ($('#pTitle') ? $('#pTitle').textContent : '') || '') };
    else if (pCurPc) out = { kind: 'pc', pc: String(pCurPc), title: String(($('#pTitle') ? $('#pTitle').textContent : '') || '') };
    if (out && pPlayOrigin) { out.fromDetail = true; out.detail = pPlayOrigin; }
    return out;
  } catch (e) { /* 忽略 */ }
  return null;
}

function showPlayerError(msg, retry) {
  const box = $('#pMsg');
  if (!box) return;
  box.classList.remove('hide');
  box.classList.add('err');
  box.onclick = null;   // 报错框里的按钮各管各的，别让「点一下接着播」抢走点击
  // 报错框是最终态：「正在自动加速」浮层必须停掉，否则每秒都会重新盖到报错上面
  stopSlowUI();
  wakeStop();
  clearTimeout(pWatchdog);
  box.innerHTML = `<div>${esc(String(msg || '打不开这个文件'))}</div>`
    + '<div class="pmsgact"><button class="ghost sm" id="pErrBack">返回</button>'
    + '<button class="sm" id="pErrRetry">重试</button></div>';
  $('#pSpin').classList.remove('on');
  $('#pPrevBig').classList.add('off');
  $('#pNextBig').classList.add('off');
  const back = $('#pErrBack'), again = $('#pErrRetry');
  if (back) back.onclick = () => closePlayer();
  if (again) again.onclick = () => { if (typeof retry === 'function') retry(); };
}

async function playItem(id, dir, title, opt) {
  if (!id) return;
  // 原盘镜像（ISO/BDMV/m2ts）浏览器根本放不了：入口直接拦下并说清楚，
  // 别让用户点开播放器盯着「正在缓冲」再等报错。
  if (isDiskImage({ name: title, dir })) {
    toast('这是原盘镜像，浏览器不能直接播。请把文件下载到本地，或用「网易爆米花」打开');
    return;
  }
  // 用户点卡片/播放键的这一次手势，先把播放器解锁：下面还要 await /api/play/info，
  // 等接口回来再 play() 时，有些浏览器已经不认这次点击，会一直停在「正在缓冲首片」。
  // 这里同步 play 一下（静音），拿到片源后再正常挂流；之后的声音在用户交互后恢复。
  try {
    const v0 = PV();
    if (v0) {
      // 用户明确静音偏好在先；只有“为了过自动播放”才临时静音。
      if (!pMutePref && !v0.muted) { v0.muted = true; pAutoMuted = true; }
      const pr0 = v0.play();
      if (pr0 && pr0.catch) pr0.catch(() => {});
    }
  } catch (e) { /* 忽略 */ }
  window.__pEdgeFallback = false;   // 每点一部新片，重新给边缘线路一次机会
  // 从详情点播放/选集时，详情继续留在播放器下面，返回才能回到原来那层；
  // 直接点卡片播放则没有详情层，返回直接回列表页。
  const detailEl = $('#detail');
  const fromDetail = !!((opt && opt.fromDetail) || (detailEl && detailEl.classList.contains('on') && dCur));
  if (fromDetail && dCur) {
    pPlayOrigin = { id: String(dCur.id), dir: String(dCur.dir || ''), name: String(dCur.name || '') };
    if (detailEl) detailEl.inert = true;
  } else {
    pPlayOrigin = null;
  }
  pCurItem = { id, dir, name: title || '' };
  pRecAt = 0;               // 换片/重新打开：播满 2 秒先记一条，不被上一部片的 15 秒节流压掉
  $('#pTitle').textContent = cleanDisplayTitle(title) || '播放';
  $('#pMsg').textContent = '正在连接 115…'; $('#pMsg').classList.remove('hide', 'err');
  $('#pSpin').classList.add('on');
  // 上一集的「上一集/下一集」大按钮先收掉，等这一部自己的选集信息回来再按实际集数打开
  const pb0 = $('#pPrevBig'), nb0 = $('#pNextBig');
  if (pb0) pb0.classList.add('off');
  if (nb0) nb0.classList.add('off');
  $('#pOpen115').style.display = 'none';
  $('#pEps').classList.remove('on'); pEpsOpen = false;
  $('#player').classList.add('on');
  pUserPaused = false;
  wakeStart();   // 仍在这次点击手势里：原生常亮锁与兜底视频一起申请
  // 3.0 播放器细节：记住上次倍速，下一集/下次打开继续用，不用每次重新点。
  try {
    const savedRate = Number(localStorage.getItem('wb-play-rate'));
    if ([1, 1.25, 1.5, 2, 0.75].includes(savedRate)) {
      const v0 = PV();
      if (v0) v0.playbackRate = savedRate;
      const rb = $('#pRate');
      if (rb) rb.textContent = savedRate.toFixed(2).replace(/0$/, '') + '×';
    }
  } catch (e) { /* 隐私模式读不到就按 1× */ }
  const playHub = { kind: 'item', id: String(id), dir: String(dir || ''), title: String(title || '') };
  if (pPlayOrigin) { playHub.fromDetail = true; playHub.detail = pPlayOrigin; }
  hubPush('player', playHub);
  if (window.pWake) window.pWake();
  // 国产手机浏览器（荣耀/华为/小米自带）常把 <video> 抢过去用系统播放器，选集/字幕/跳片头都会失效。
  // 这里给一次提示，教用户在浏览器设置里关掉「视频播放助手」，或换 Chrome。
  try {
    if (/Android/i.test(navigator.userAgent) && !localStorage.getItem('wb-video-tip')) {
      localStorage.setItem('wb-video-tip', '1');
      setTimeout(() => toast('如果播放被手机自带播放器接管，请在浏览器设置里关掉「视频播放助手／视频悬浮」，或用 Chrome 打开'), 1200);
    }
  } catch (e) { /* 忽略 */ }
  try {
    const fast = preferredMode() === 'direct' ? '&fast=1' : '';
    const r = await api('GET', '/api/play/info?id=' + encodeURIComponent(id) + '&dir=' + encodeURIComponent(dir || '') + '&name=' + encodeURIComponent(title || '') + fast);
    // 选集先落地：即使这一集转不了码，也要能点别的集，不能连选集都是空的
    pEpsList = sortEps(r.episodes || []);
    pIntroDuration = Number(r.duration) || 0;
    $('#pEpsBtn').style.display = pEpsList.length > 1 ? '' : 'none';
    if (!r.ok) {
      let msg = String(r.msg || '打不开这个文件');
      if (/ISO|原盘|BDMV|不支持在线播放|可在线转码|杜比视界/.test(msg)) {
        msg = '这个版本浏览器播不了。\nISO 原盘 / 杜比视界这类文件，浏览器没有对应的解码能力。\n这类片请到「网易爆米花」里看。';
      }
      showPlayerError(msg, () => playItem(id, dir, title, opt));
      return;
    }
    const shownName = cleanDisplayTitle((pCurItem && pCurItem.name) || title || r.title || '');
    if (shownName) $('#pTitle').textContent = shownName;
    window.EDGE_ON = !!r.edge;
    if (r.edgeBase) window.EDGE_BASE = String(r.edgeBase).replace(/\/+$/, '');
    window.EDGE_DIRECT = r.edgeDirect ? String(r.edgeDirect) : '';
    window.EDGE_M3U8 = r.m3u8 && /^https:\/\//.test(String(r.m3u8)) ? String(r.m3u8) : '';
    window.P_DEFS = r.defs || window.P_DEFS || {};
    pCurPc = r.pc || '';
    window.P_DEFS = r.defs || {};
    resetSubs();
    if (pCurPc) loadSubList(pCurPc);
    paintSourceInfo(r.src);
    $('#pOpen115').href = 'https://115.com/?ct=play&pickcode=' + encodeURIComponent(pCurPc);
    $('#pOpen115').style.display = 'none';
    // 观看记录里除了剧集条目 id，还存了「这一集」的 pickcode。
    // 点历史不能永远回到第 1 集：能对上就直接从那集起播，对不上才回默认首集。
    const defaultPc = pCurPc;
    const wantPc = String((opt && (opt.pc || opt.epPc)) || '');
    let beginPc = defaultPc;
    let beginTitle = cleanDisplayTitle((pCurItem && pCurItem.name) || title || r.title || '');
    if (wantPc && pEpsList.length) {
      const idx = pEpsList.findIndex((x) => String(x.pc) === wantPc);
      if (idx >= 0) {
        const ep = pEpsList[idx];
        beginPc = wantPc;
        beginTitle = cleanDisplayTitle((pCurItem && pCurItem.name) || title || '') + ' · ' + epLabel(ep.name || ep.n, idx, true);
      }
    }
    if (r.fileOnly) {
      beginPc = defaultPc;
      beginTitle = cleanDisplayTitle((pCurItem && pCurItem.name) || title || r.title || '');
    }
    pCurPc = beginPc || pCurPc;
    if (r.fileOnly) window.__pForceFile = true;
    if (pCurPc) loadByPc(pCurPc, beginTitle, false);
    if (r.fileOnly) setTimeout(() => { window.__pForceFile = false; }, 1500);
    renderEps();
    ensureIntroAuto();
  } catch (e) {
    showPlayerError('取流失败：' + (e && e.message ? e.message : e), () => playItem(id, dir, title, opt));
  }
}

// ---- 事件绑定 ----
(() => {
  const v = $('#pv');
  // 细条靠提示文字的实际底边定位：文字换行、字号变大、手机窄屏都不会被压住。
  // 以前写死 translate(-50%,3.95rem)，大屏上文字起始位置是 2.55rem、两行就顶到 4.8rem，
  // 细条正好横穿字面，看着像把提示划掉了。
  const placeLoadBar = () => {
    const bar = $('#pLoadBar'), msg = $('#pMsg');
    if (!bar || !msg) return;
    if (!bar.offsetParent || !msg.offsetHeight) return;
    // 不能用 getBoundingClientRect：播放器进场有 scale 动画，量到的是缩放后的坐标，
    // 换算回布局坐标会差十几像素，头一秒正好压在字上。offsetTop/offsetHeight 不受缩放影响。
    let ty = 0;
    try { ty = new DOMMatrixReadOnly(getComputedStyle(msg).transform).m42 || 0; } catch (e) { ty = 0; }
    bar.style.top = Math.round(msg.offsetTop + msg.offsetHeight + ty + 10) + 'px';
  };
  // 显示期间每帧重新算：提示文字刚出现时会有入场动画、字体也在加载，
  // 只靠一次测量 + ResizeObserver，头一秒会停在旧位置，正好压在字上。
  let barRaf = 0;
  const trackLoadBar = () => {
    cancelAnimationFrame(barRaf);
    const tick = () => {
      const bar = $('#pLoadBar');
      if (!bar || !bar.classList.contains('on')) { barRaf = 0; return; }
      placeLoadBar();
      barRaf = requestAnimationFrame(tick);
    };
    barRaf = requestAnimationFrame(tick);
  };
  const pLoading = (on, text) => {
    const spin = $('#pSpin'), msg = $('#pMsg');
    if (!spin || !msg) return;
    // 等首帧那几秒别只给一个转圈：下面挂一条一直在走的细条，看得出「还在动」而不是卡死
    let bar = $('#pLoadBar');
    if (!bar && msg.parentNode) {
      bar = document.createElement('i');
      bar.id = 'pLoadBar';
      bar.className = 'ploadbar';
      bar.innerHTML = '<b></b>';
      msg.parentNode.insertBefore(bar, msg.nextSibling);
      try { new ResizeObserver(placeLoadBar).observe(msg); } catch (e) { /* 老浏览器退化成只在显示时算一次 */ }
      window.addEventListener('resize', placeLoadBar, { passive: true });
    }
    if (on) {
      if (text) msg.textContent = text;
      // 4 秒后的「正在自动加速」浮层已经把同一句话显示出来了，转圈和小字不要再叠在它上面
      const slow = $('#pSlow');
      if (slow && slow.classList.contains('on')) { if (bar) bar.classList.remove('on'); return; }
      spin.classList.add('on');
      msg.classList.remove('hide', 'err');
      if (bar) { bar.classList.add('on'); requestAnimationFrame(placeLoadBar); trackLoadBar(); }
    } else {
      spin.classList.remove('on');
      msg.classList.add('hide');
      if (bar) { bar.classList.remove('on'); cancelAnimationFrame(barRaf); barRaf = 0; }
    }
  };
  let pFrameNeed = false;
  let pFrameToken = 0;
  // 真正「出画面」才收加载态。playing 只代表播放时钟开始走，
  // 不代表浏览器已经把第一帧解码到屏幕上；手机上经常 playing 之后
  // 还要黑屏等一两秒，所以不能拿 playing 当结束信号。
  const onFirstFrame = () => {
    if (!pFrameNeed) return;
    pFrameNeed = false;
    pFrameToken++;
    onMediaReady();
  };
  const armFirstFrame = () => {
    pFrameNeed = true;
    const token = ++pFrameToken;
    if (typeof v.requestVideoFrameCallback === 'function') {
      try {
        v.requestVideoFrameCallback(() => {
          if (token === pFrameToken) onFirstFrame();
        });
      } catch (e) { /* 忽略 */ }
    }
  };
  v.addEventListener('timeupdate', () => {
    syncSeek();
    // 没有 requestVideoFrameCallback 的浏览器用时间推进兜底
    if (pFrameNeed && v.currentTime > 0) onFirstFrame();
  });
  v.addEventListener('durationchange', syncSeek);
  v.addEventListener('progress', syncSeek);
  v.addEventListener('loadstart', () => {
    if ($('#player').classList.contains('on') && !pGotMedia) pLoading(true, '正在连接片源…');
  });
  v.addEventListener('play', () => {
    if (!pGotMedia) pLoading(true, v.readyState >= 3 ? '已连上片源，正在等第一帧画面…' : '正在加载首帧…');
    else if (pFrameNeed) pLoading(true, '正在恢复画面…');
    armFirstFrame();
    armStuckWatch();
  });
  v.addEventListener('waiting', () => {
    pLoading(true, pGotMedia ? '正在缓冲…' : '正在等待首帧…');
    armFirstFrame();
    noteStall();
    reportStall();
    armStuckWatch();
  });
  v.addEventListener('stalled', () => {
    if (!v.paused) pLoading(true, pGotMedia ? '网络有点慢，正在等数据…' : '网络有点慢，正在等首帧…');
    armFirstFrame();
    armStuckWatch();
  });
  v.addEventListener('loadeddata', () => {
    if (!pGotMedia) {
      const m = $('#pMsg');
      if (m && !m.classList.contains('hide')) m.textContent = '视频数据已到，正在等第一帧画面…';
    }
    armFirstFrame();
  });
  v.addEventListener('canplay', () => {
    if (!pGotMedia) {
      const m = $('#pMsg');
      if (m && !m.classList.contains('hide')) m.textContent = '缓冲够了，正在起播…';
    }
    armFirstFrame();
    if (v.paused && pGotMedia) resumeAfterRecovery();
  });
  // 拖进度条不是瞬间完成：跳转、重新取分片、解码目标帧，整个过程都要有提示。
  v.addEventListener('seeking', () => {
    pFrameNeed = true;
    if (!v.paused) pLoading(true, '正在跳转并缓冲…');
    armFirstFrame();
  });
  v.addEventListener('seeked', () => {
    if (v.paused && v.readyState >= 2) {
      pFrameNeed = false;
      pLoading(false);
    } else if (!v.paused) {
      pLoading(true, '正在缓冲目标位置…');
      armFirstFrame();
    }
    if (v.paused && pGotMedia) resumeAfterRecovery();
  });
  const onMediaReady = () => {
    const first = !pGotMedia;
    pGotMedia = true;
    // 静音只是为了过自动播放这一关，画面一到就把声音还回去；
    // 但如果这次没有用户手势，浏览器可能把「先静音播、再取消静音」判成违规并暂停，
    // 所以没有交互时保持静音先出画面，等用户下一次点画面再开声音。
    if (pAutoMuted) {
      const ua = navigator.userActivation;
      const hasGesture = !ua || ua.hasBeenActive !== false;
      if (hasGesture) {
        try { v.muted = false; } catch (e) { /* 忽略 */ }
        pAutoMuted = false;
        paintPMute(false);
      } else {
        // 没有用户手势就先保持静音，但不要清掉 pAutoMuted：用户点画面/控制栏/音轨时
        // 统一由 restoreAutoSound() 恢复，不能再只监听 video 的 pointerdown。
        paintPMute(true);
        const vol = $('#pVol'); if (vol && Number(vol.value) === 0) vol.value = '0';
        if (typeof toast === 'function') toast('浏览器拦了带声音的自动播放，已静音起播；点一下画面或控制栏就有声音', { kind: 'warn', duration: 4200 });
      }
    }
    if (first && /^https:\/\//.test(pCurM3u8)) {
      window.__pEdgeBad = 0;   // 边缘线路这次是通的
      // 通了就把坏账清掉：别让上一次的抖动一直压着这条快线路
      try { localStorage.removeItem('wb-edge-bad'); localStorage.removeItem('wb-edge-bad-n'); } catch (e) { /* 忽略 */ }
    }
    clearTimeout(pWatchdog);
    armStuckWatch();
    stopSlowUI();
    $('#pSpin').classList.remove('on');
    $('#pMsg').classList.add('hide');
    // 光收转圈不够：细条是另一个元素，漏收就会一直挂在画面上
    { const lb = $('#pLoadBar'); if (lb) lb.classList.remove('on'); }
    // 只在第一次出画面时启动空闲计时：缓冲恢复会再触发 playing，
    // 每次都重置会让控制条一直赖着不藏。
    if (first && typeof scheduleHide === 'function') scheduleHide();
    // 首帧出来 2 秒后把预览用的第二路视频悄悄建起来：
    // 不预热的话，第一次悬停正好赶上它还在起播，那 10 秒就只能显示时间、出不来画面。
    if (first) {
      setTimeout(() => {
        if (!pTipV && pCurM3u8) { try { ensureTip(); } catch (e) { /* 忽略 */ } }
      }, 2000);
    }
  };
  v.addEventListener('play', () => { if (!pUserPaused && playerOn() && !window.CAST_ON) wakeStart(); });
  v.addEventListener('playing', () => {
    if (!pUserPaused && playerOn() && !window.CAST_ON) wakeStart();
    if (!pGotMedia) {
      pLoading(true, '已连上片源，正在等第一帧画面…');
    } else if (pFrameNeed) {
      pLoading(true, '正在恢复画面…');
    }
    armFirstFrame();
  });
  v.addEventListener('pause', () => {
    clearStuckWatch(); syncSeek();
    // 用户暂停/播完/投屏/关闭时释放；内部换线路的 pause 不动，避免 iOS 兜底视频手势丢失
    if (v.ended || pUserPaused || window.CAST_ON || !playerOn()) wakeStop();
  });
  v.addEventListener('error', () => {
    $('#pSpin').classList.remove('on');
    // 换 src 会顺带触发一次 error，等 400ms 再判断，避免误连跳
    if (pMode === 'file' && !pGotMedia && Date.now() - pPlayAt > 400 && $('#player').classList.contains('on')) {
      clearTimeout(pWatchdog);
      $('#pMsg').textContent = '这个浏览器解不了原片，正在切回转码线路…';
      setTimeout(() => { if (!pGotMedia && pMode === 'file') switchPlayMode('proxy', true); }, 250);
      return;
    }
    if (pMode === 'direct' && !pGotMedia && Date.now() - pDirectAt > 400 && $('#player').classList.contains('on')) {
      clearTimeout(pWatchdog);
      setTimeout(() => { if (!pGotMedia && pMode === 'direct') tryDirectNext(); }, 250);
    }
  });

  // 线路切换 / 慢加载兜底按钮
  const togglePlayMode = () => {
    if (pMode === 'file' || pMode === 'direct') return switchPlayMode('proxy');
    if (canNativeHls()) return switchPlayMode('direct');
    if (canPlayFile()) return switchPlayMode('file');
    return switchPlayMode('proxy');
  };
  $('#pModeBtn').onclick = togglePlayMode;
  $('#pSlow115').onclick = (e) => { e.stopPropagation(); togglePlayMode(); };
  $('#pSlowMode').onclick = (e) => { e.stopPropagation(); togglePlayMode(); };
  $('#pSlowTest').onclick = async (e) => {
    e.stopPropagation();
    const b = $('#pSlowTest');
    const old = b.textContent;
    b.disabled = true; b.textContent = '测速中…';
    const r = await api('GET', '/api/play/test?pc=' + encodeURIComponent(pCurPc)).catch((x) => ({ ok: false, msg: x.message }));
    b.disabled = false; b.textContent = old;
    if (!r || !r.ok) { toast((r && r.msg) || '测速失败'); return; }
    const txt = (r.lines || []).map((x) => x.label + ' ' + (x.ok ? x.ms + 'ms' : '失败')).join(' · ');
    $('#pSlowMsg').textContent = txt + ' · ' + (r.advice || '');
    if (r.best === 'edge' && pMode === 'direct' && Array.isArray(pDirectCands)) {
      pDirectCands.sort((a, b2) => (a.includes('/d.m3u8') ? -1 : 0) - (b2.includes('/d.m3u8') ? -1 : 0));
    }
  };
  $('#pSlowRetry').onclick = (e) => { e.stopPropagation(); pReviveN = 0; startPlayback(pCurPc); };
  // 浮层本身也可点：浏览器拦了自动播放时，用户点一下就接着播，不用再找按钮。
  $('#pSlow').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    resumePlayback();
  });

  $('#pToggle').onclick = () => {
    const x = PV();
    if (x.paused) { resumePlayback(); return; }
    // 用户自己按的暂停：看门狗别过 6 秒又给抢着播
    pUserPaused = true;
    wakeStop();
    clearTimeout(pStartWd);
    x.pause();
  };
  $('#pMute').onclick = () => {
    const x = PV();
    x.muted = !x.muted;
    pMutePref = x.muted;
    pAutoMuted = false;
    if (!x.muted && x.volume === 0) x.volume = 1;
    paintPMute(x.muted);
    $('#pVol').value = x.muted ? 0 : Math.round(x.volume * 100);
    try { localStorage.setItem('wb-play-mute', x.muted ? '1' : '0'); } catch (e) { /* 忽略 */ }
  };
  $('#pVol').oninput = (e) => {
    const val = Number(e.target.value) / 100;
    setPlayerVolume(val, true);
  };
  // 大播放键 / 底栏播放键都走同一个入口：失败会自己重挂，不再静默吞掉
  $('#pBig').onclick = () => resumePlayback();
  // 手机 / 平板：点画面 = 呼出或收起控制条（和腾讯视频、爱奇艺、B 站一致），
  // 播放暂停由底部按钮或中间大按钮负责。电脑端保持「点画面 = 播放/暂停」。
  // 触屏手势刚结束时浏览器还会补一个 click，别让它顺手把控制条收掉/暂停。
  let pGestureNoClickUntil = 0;
  $('#pStage').onclick = (e) => {
    if (Date.now() < pGestureNoClickUntil) return;
    if (e.target.closest('#pEps') || e.target.closest('#pBig') || e.target.closest('.pside') || e.target.closest('#pCastPanel') || e.target.closest('#pSlow') || e.target.closest('#pAutoSkip') || e.target.closest('.pctl') || e.target.closest('.phead')) return;
    if (IS_TOUCH) {
      if (pWasIdle) { pWasIdle = false; return; }   // 这一下只是把控制条叫出来
      const x = PV();
      // 暂停（含卡在「点一下画面开始播放」）时，点画面就该接着播，不能只把控制条收掉
      if (x && x.paused && !x.ended) { resumePlayback(); return; }
      hideNow();
      return;
    }
    const x = PV();
    if (x.paused) resumePlayback();
    else { pUserPaused = true; wakeStop(); x.pause(); }
  };

  // 空闲自动隐藏：顶部栏 / 底部条 / 切集按钮 / 鼠标指针一起淡出，全屏同样生效。
  // 以前只给 pstage 加 idle，CSS 是「.pstage.idle + .pctl」，顶部栏永远藏不掉。
  const wrap = $('#pWrap');
  const stage = $('#pStage');

  // ---- 手机触屏手势（只动播放器自己的状态） ----
  // 1. 长按画面 → 临时 2×，松手恢复原倍速
  // 2. 左右横滑 → 快进/快退，松手落点
  // 3. 双击左侧/右侧 → 快退/快进 10 秒
  // 不包含系统亮度/音量：网页没有那个权限，不在这里做假控制。
  const GEST_SPAN_SEC = 90;
  const gestEl = $('#pGest');
  let gestMode = '';
  let gestTimer = null;
  let gestHudTimer = null;
  let gestStartX = 0, gestStartY = 0, gestDx = 0, gestDy = 0, gestStartAt = 0;
  let gestStartTime = 0, gestTargetTime = 0, gestDuration = 0;
  let gestRate0 = 1;
  let gestLastTapAt = 0, gestLastTapX = 0, gestLastTapSide = '';

  const rateText = (r) => String(Math.round((Number(r) || 1) * 100) / 100).replace(/\.0$/, '') + '×';
  function showGest(main, sub) {
    if (!gestEl) return;
    gestEl.innerHTML = '<b>' + main + '</b>' + (sub ? '<span>' + sub + '</span>' : '');
    gestEl.classList.add('on');
    clearTimeout(gestHudTimer);
  }
  function hideGest(delay) {
    clearTimeout(gestHudTimer);
    gestHudTimer = setTimeout(() => { if (gestEl) gestEl.classList.remove('on'); }, Math.max(0, Number(delay) || 0));
  }
  function resetGest() {
    if (gestTimer) { clearTimeout(gestTimer); gestTimer = null; }
    gestMode = '';
    gestDx = 0; gestDy = 0;
  }
  function restorePlaybackRate() {
    const x = PV();
    if (x) x.playbackRate = gestRate0;
  }
  function seekAbsolute(target) {
    const x = PV();
    if (!x || !Number.isFinite(x.duration) || x.duration <= 0) return false;
    x.currentTime = Math.min(Math.max(0, x.duration - 0.15), Math.max(0, Number(target) || 0));
    return true;
  }
  function showSeekHud(delta, target) {
    const d = Math.round(Number(delta) || 0);
    const main = !d ? '进度未变' : (d > 0 ? '快进 ' : '快退 ') + Math.abs(d) + ' 秒';
    showGest(main, fmtT(target));
  }

  if (IS_TOUCH && gestEl) {
    stage.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) {
        if (gestMode === 'speed') restorePlaybackRate();
        resetGest(); hideGest(0); return;
      }
      // 选集、切集、慢加载浮层、投屏面板、底栏/顶栏都有自己的点击行为，不抢。
      if (e.target.closest && e.target.closest('button,input,select,.peps,.pnext,.pautoskip,.pslow,.pcastpanel,.pcastbar,.pctl,.phead')) return;
      const x = PV();
      if (!x || !$('#player').classList.contains('on')) return;
      if (gestMode === 'speed') restorePlaybackRate();
      resetGest();
      const t = e.touches[0];
      gestStartX = t.clientX;
      gestStartY = t.clientY;
      gestDx = 0;
      gestDy = 0;
      gestStartAt = Date.now();
      gestMode = 'pending';
      gestTimer = setTimeout(() => {
        gestTimer = null;
        if (gestMode !== 'pending') return;
        if (Math.abs(gestDx) > 10 || Math.abs(gestDy) > 10) { gestMode = 'cancel'; return; }
        const v2 = PV();
        // 暂停时没有“倍速播放”可看，别让用户长按后一脸问号。
        if (!v2 || v2.paused) { gestMode = 'cancel'; return; }
        gestMode = 'speed';
        gestRate0 = v2.playbackRate || 1;
        v2.playbackRate = 2;
        pGestureNoClickUntil = Date.now() + 900;
        showGest('2× 倍速', '松手恢复 ' + rateText(gestRate0));
      }, 420);
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
      if (!gestMode || e.touches.length !== 1) return;
      const t = e.touches[0];
      gestDx = t.clientX - gestStartX;
      gestDy = t.clientY - gestStartY;
      if (gestMode === 'pending') {
        if (Math.abs(gestDx) < 10 && Math.abs(gestDy) < 10) return;
        if (gestTimer) { clearTimeout(gestTimer); gestTimer = null; }
        if (Math.abs(gestDx) <= Math.abs(gestDy) * 1.2) { gestMode = 'cancel'; return; }
        const v2 = PV();
        if (!v2 || !Number.isFinite(v2.duration) || v2.duration <= 0) {
          gestMode = 'cancel';
          showGest('还在加载', '稍等一下再横滑');
          hideGest(900);
          return;
        }
        gestMode = 'seek';
        gestStartTime = v2.currentTime;
        gestTargetTime = gestStartTime;
        gestDuration = v2.duration;
        pGestureNoClickUntil = Date.now() + 900;
      }
      if (gestMode === 'seek') {
        e.preventDefault();
        const w = Math.max(1, stage.clientWidth);
        const rawDelta = (gestDx / w) * GEST_SPAN_SEC;
        const target = Math.min(Math.max(0, gestStartTime + rawDelta), Math.max(0, gestDuration - 0.15));
        gestTargetTime = target;
        showSeekHud(target - gestStartTime, target);
      }
    }, { passive: false });

    stage.addEventListener('touchend', (e) => {
      const mode = gestMode;
      if (!mode) return;
      if (gestTimer) { clearTimeout(gestTimer); gestTimer = null; }
      const t = e.changedTouches && e.changedTouches[0];
      if (mode === 'speed') {
        restorePlaybackRate();
        gestMode = '';
        pGestureNoClickUntil = Date.now() + 900;
        showGest('已恢复 ' + rateText(gestRate0));
        hideGest(800);
        return;
      }
      if (mode === 'cancel') { gestMode = ''; hideGest(0); return; }
      if (mode === 'seek') {
        gestMode = '';
        pGestureNoClickUntil = Date.now() + 900;
        if (seekAbsolute(gestTargetTime)) {
          showGest('已到 ' + fmtT(PV().currentTime));
          hideGest(1000);
        }
        return;
      }
      if (mode === 'pending') {
        gestMode = '';
        if (!t) return;
        if (Date.now() - gestStartAt > 320 || Math.abs(gestDx) > 10 || Math.abs(gestDy) > 10) return;
        const r = stage.getBoundingClientRect();
        const rel = (t.clientX - r.left) / Math.max(1, r.width);
        const side = rel < 0.35 ? 'left' : rel > 0.65 ? 'right' : '';
        if (!side) { gestLastTapAt = 0; gestLastTapSide = ''; return; }
        const now = Date.now();
        if (now - gestLastTapAt <= 320 && gestLastTapSide === side && Math.abs(t.clientX - gestLastTapX) < 90) {
          gestLastTapAt = 0; gestLastTapSide = '';
          const v2 = PV();
          if (!v2 || !Number.isFinite(v2.duration) || v2.duration <= 0) {
            showGest('还在加载', '稍等一下再跳');
            hideGest(900);
            return;
          }
          const before = v2.currentTime;
          const target = Math.min(Math.max(0, before + (side === 'left' ? -10 : 10)), Math.max(0, v2.duration - 0.15));
          v2.currentTime = target;
          pGestureNoClickUntil = Date.now() + 900;
          showSeekHud(target - before, target);
          hideGest(1000);
        } else {
          gestLastTapAt = now;
          gestLastTapX = t.clientX;
          gestLastTapSide = side;
        }
      }
    }, { passive: true });

    stage.addEventListener('touchcancel', () => {
      if (gestMode === 'speed') restorePlaybackRate();
      resetGest();
      hideGest(0);
    }, { passive: true });

    // 切后台/失焦时别让临时 2× 挂在那儿。
    window.addEventListener('blur', () => {
      if (gestMode === 'speed') restorePlaybackRate();
      resetGest();
      hideGest(0);
    });
  }

  function showCtl() { wrap.classList.remove('idle'); stage.classList.remove('idle'); }
  // 有没有浮层开着（字幕/音轨/清晰度/选集）：开着的时候控制条不能淡出，
  // 否则浮层会跟着继承 pointer-events:none，看着在、点不动。
  function menuOpen() {
    return ['#pSubMenu', '#pAudioMenu', '#pQualMenu', '#pEps'].some((s) => {
      const el = $(s);
      return !!(el && el.classList.contains('on'));
    });
  }
  function pokeCtl() { showCtl(); scheduleHide(); }
  function hideNow() {
    if (!pGotMedia || pDrag || pEpsOpen) { showCtl(); return; }
    wrap.classList.add('idle'); stage.classList.add('idle');
    const tip = $('#pTip'); if (tip) tip.classList.remove('on');
  }
  function scheduleHide(ms) {
    clearTimeout(pHideT);
    const delay = Number(ms) > 0 ? Number(ms) : (IS_TOUCH ? 4200 : 3200);
    pHideT = setTimeout(() => {
      const x = PV();
      if (!x || !$('#player').classList.contains('on')) return;
      // 字幕/音轨/清晰度/选集面板开着：一律保持可见
      // 以前只判了 pEpsOpen，字幕面板开着照样淡出，面板跟着 inherits pointer-events:none，
      // 表现就是「面板明明还在，点它一点反应都没有」。
      if (x.paused || pDrag || pEpsOpen || menuOpen()) return;
      // 还在起播（没拿到媒体 / 时长 0）：隔 1.5 秒再看一眼。
      // 以前这里直接 return，计时器就断了，等流起来控制条再也不会自己藏。
      if (!pGotMedia) { scheduleHide(1500); return; }
      // 严格按「多久没操作」隐藏：不判断鼠标停在哪儿。
      // 以前判断 :hover / 预览气泡，结果点完「全屏」或拖完进度条把鼠标停在进度条上，
      // 计时器每次到点都被气泡挡住，控制条永远不消失。现在照样隐藏，气泡跟着一起收；
      // 鼠标一动，控制条和气泡一起回来。
      wrap.classList.add('idle');
      stage.classList.add('idle');
      const tip = $('#pTip'); if (tip) tip.classList.remove('on');
    }, delay);
  }
  let lastWakeAt = 0;
  function wake() {
    // 手机点画面：先记下「这一下之前是不是隐藏态」，再显示。
    // 以前是 window 捕获监听先 wake()、wrap 的 noteIdle() 后跑，读到的永远是「已显示」，
    // 同一次点击紧跟着的 hideNow() 又把控制条收回去 —— 表现就是「点屏幕中间没反应，
    // 只有点下面那条才唤得醒」。这两件事必须按「先记状态、再显示」的顺序做。
    if (wrap.classList.contains('idle')) { pWasIdle = true; pTapAt = Date.now(); }
    showCtl();
    const now = Date.now();
    if (now - lastWakeAt < 80) return;   // mousemove 很密，节流，别反复重建定时器
    lastWakeAt = now;
    scheduleHide();
  }
  // 触摸时先把「此刻是否是隐藏态」记下来：touchstart 会先把控制条叫出来，
  // 紧接着的 click 如果不看这个标记，就会立刻又把它收回去——手机上就成了「点一下什么都没发生」。
  // 同一次触摸会连发 pointerdown + touchstart，350ms 内只记第一次，否则第二次会记成「已显示」。
  let pTapAt = 0;
  function noteIdle() {
    const now = Date.now();
    if (now - pTapAt > 350) pWasIdle = wrap.classList.contains('idle');
    pTapAt = now;
  }
  window.pWake = wake;   // 全屏 / 键盘 / 选集等交互也能唤醒
  wrap.addEventListener('pointermove', wake);
  wrap.addEventListener('pointerdown', () => { noteIdle(); wake(); });
  wrap.addEventListener('wheel', wake, { passive: true });
  wrap.addEventListener('touchstart', () => { noteIdle(); wake(); }, { passive: true });
  wrap.addEventListener('focusin', wake);
  // 隐藏后鼠标进入顶部/底部控制区：立刻显示，不用先满屏晃一下。
  // 这一条只给电脑用：手机上手指一按，pointerenter 会在 pointerdown 之前先把控制条叫醒，
  // 于是「这一下之前是不是隐藏态」永远读成「已显示」，点按就被判成「收起」——手机端必须关掉。
  if (!IS_TOUCH) ['.phead', '.pctl'].forEach((sel) => {
    wrap.querySelector(sel).addEventListener('pointerenter', wake);
  });
  // 关键：唤醒范围是整个播放器蒙层（含四周黑边），不是只有视频画面那一块。
  // 以前只监听 #pWrap，鼠标移到边缘黑边、或从页面别处移进来时怎么晃都不出现控制条，
  // 只有挪到下方进度条那一带才「碰巧」触发 —— 这正是主流播放器不会有的毛病。
  // 播放器本身是 position:fixed;inset:0 的全屏遮罩，所以整个视口都算「在播放器里」。
  // 这里改用「捕获阶段」监听 window：视频、覆盖层、全屏宿主谁 stopPropagation 都拦不住，
  // 鼠标只要动一下，控制条和鼠标指针一定回来（电脑端不再出现「不知道鼠标在哪」）。
  const wakeIfPlayer = (e) => {
    if (!$('#player').classList.contains('on')) return;
    // 手指点一下、且控制条当时是隐藏的：这一下只负责「叫出来」，
    // 顺手吞掉同一次点击，别让它再触发播放/暂停、画质菜单之类的按钮。
    const tapy = e && (e.type === 'touchstart' || (e.type === 'pointerdown' && e.pointerType !== 'mouse'));
    if (tapy && wrap.classList.contains('idle')) {
      pSwallow = true;
      clearTimeout(pSwallowT);
      pSwallowT = setTimeout(() => { pSwallow = false; }, 800);
    }
    wake();
  };
  ['pointermove', 'mousemove', 'pointerdown', 'wheel', 'touchstart'].forEach((ev) => {
    window.addEventListener(ev, wakeIfPlayer, { capture: true, passive: true });
  });
  window.addEventListener('click', (e) => {
    if (!pSwallow) return;
    pSwallow = false;
    pWasIdle = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);
  document.addEventListener('mouseleave', () => {
    // 鼠标移出页面：立刻收起（腾讯视频/爱奇艺在鼠标离开播放器时也是这个行为）
    if (!$('#player').classList.contains('on')) return;
    const x = PV();
    if (!x.paused && pGotMedia && !pDrag && !pEpsOpen) {
      wrap.classList.add('idle'); stage.classList.add('idle');
    }
  });
  v.addEventListener('pause', showCtl);
  v.addEventListener('play', () => scheduleHide());
  v.addEventListener('error', showCtl);
  wake();

  // 进度条：点击/拖动 + 悬停预览
  const seek = $('#pSeek');
  let seekWarnAt = 0;
  const seekTo = (clientX) => {
    const r = seek.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    const d = PV().duration || 0;
    if (!d || !isFinite(d)) return false;
    PV().currentTime = p * d;
    return true;
  };
  const beginSeek = (clientX) => {
    pDrag = true; seek.classList.add('drag'); showCtl();
    if (!seekTo(clientX) && Date.now() - seekWarnAt > 1500) {
      seekWarnAt = Date.now();
      toast('视频还在取流，稍等一下再拖');
    }
  };
  const moveSeek = (clientX) => { if (pDrag) seekTo(clientX); };
  const endSeek = () => {
    if (!pDrag) return;
    pDrag = false; seek.classList.remove('drag'); wake();
  };
  seek.addEventListener('mousedown', (e) => { e.preventDefault(); beginSeek(e.clientX); });
  window.addEventListener('mousemove', (e) => { if (pDrag) moveSeek(e.clientX); });
  window.addEventListener('mouseup', endSeek);
  // 手机：手指拖进度条。以前只绑了 mousedown，而 .pseek 上是 touch-action:none，
  // 触摸期间浏览器不会合成 mousedown，手机上就成了「进度条拉不起来、只能点不能拖」。
  // 触摸路径单独走一遍，和鼠标路径共用 beginSeek/moveSeek/endSeek，两边互不影响。
  // 只在一处绑定（下面 seek 上的那一组）：早先窗口和组织元素各绑一遍，一次拖动会
  // 触发两次 beginSeek，拖动中每帧也多跑一次，白费力气。
  const touchX = (e) => {
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]);
    return t ? t.clientX : null;
  };
  // 鼠标在窗口外松开、或切走窗口时收不到 mouseup，pDrag 会一直挂着，
  // 之后控制条就再也不自动隐藏了。窗口失焦当作拖拽结束。
  window.addEventListener('blur', endSeek);
  seek.addEventListener('mousemove', (e) => {
    const r = seek.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const d = PV().duration || 0;
    const t = (isFinite(d) ? d : 0) * p;
    const tip = $('#pTip');
    const left = Math.min(Math.max(88, e.clientX - r.left), r.width - 88);
    tip.style.left = left + 'px';
    $('#pTipT').textContent = fmtT(t);
    pTipHover = true;
    askTipFrame(t);                       // 先把「有没有帧」定下来，再显示，避免闪一块黑框
    tip.classList.add('on');
  });
  seek.addEventListener('mouseleave', () => { pTipHover = false; $('#pTip').classList.remove('on'); });
  // 手机端必须同时接管 touchstart / touchmove / touchend：
  // 只监听 touchstart 时，手指按住后左右移动不会再触发 seek，表现就是「进度条拉不动」。
  seek.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    e.preventDefault();
    beginSeek(e.touches[0].clientX);
  }, { passive: false });
  seek.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1) return;
    e.preventDefault();
    moveSeek(e.touches[0].clientX);
  }, { passive: false });
  seek.addEventListener('touchend', endSeek, { passive: true });
  seek.addEventListener('touchcancel', endSeek, { passive: true });
  // 松手这件事在窗口上再兜一层：手指滑出进度条再抬起、或事件被别的元素接走时，
  // 也能保证退出拖动态。endSeek 自己会先判 pDrag，重复调用没有副作用。
  window.addEventListener('touchend', endSeek, { passive: true });
  window.addEventListener('touchcancel', endSeek, { passive: true });

  // 倍速
  const RATES = [1, 1.25, 1.5, 2, 0.75];
  $('#pRate').onclick = () => {
    const i = RATES.indexOf(PV().playbackRate);
    const n = RATES[(i + 1) % RATES.length];
    PV().playbackRate = n;
    $('#pRate').textContent = n.toFixed(2).replace(/0$/, '') + '×';
    try { localStorage.setItem('wb-play-rate', String(n)); } catch (e) { /* 忽略 */ }
    toast('倍速 ' + n + '×');
  };

  // 清晰度菜单
  $('#pQual').onclick = () => {
    $('#pSubMenu').classList.remove('on');
    $('#pAudioMenu').classList.remove('on');
    // 档位列表是转码流加载完才填的；这里现填一次，避免点开是个空框
    try { setQualityMenu(); } catch (e) { /* 忽略 */ }
    $('#pQualMenu').classList.toggle('on');
    pokeCtl();
  };

  // 字幕 / 音轨 / 截屏
  applySubPref();
  $('#pSub').onclick = (e) => {
    e.stopPropagation();
    $('#pAudioMenu').classList.remove('on');
    $('#pQualMenu').classList.remove('on');
    const on = $('#pSubMenu').classList.toggle('on');
    if (on) { buildSubMenu(); syncSubAsr(); }
    pokeCtl();
  };
  // 字幕面板只挂这一个监听：面板内容随列表/搜索/样式反复重绘，节点换了监听还在
  const subMenuEl = $('#pSubMenu');
  if (subMenuEl) subMenuEl.addEventListener('click', (e) => {
    e.stopPropagation();
    const el = e.target && e.target.closest ? e.target.closest('[data-s],[data-f],[data-k]') : null;
    if (!el || !subMenuEl.contains(el)) return;
    const close = () => subMenuEl.classList.remove('on');
    if (el.dataset.k) {
      const k = el.dataset.k, v = el.dataset.v;
      if (k === 'off') { pSubOff = Number(v); pSubLast = '\u0000'; paintSubLine(); syncNativeSubs(); buildSubMenu(); return; }
      setSubPref(k, v);
      buildSubMenu();
      return;
    }
    if (el.dataset.f !== undefined) {
      const s = pSubFind.items[Number(el.dataset.f)];
      if (!s) return;
      close();
      applySubEntry({ kind: '115file', pc: s.pc, name: s.name });
      return;
    }
    const v = el.dataset.s;
    if (v === 'off') { pSubWant = false; setSubOn(false); close(); return; }
    if (v === 'close') { close(); return; }
    if (v === 'file') { $('#pSubFile').click(); return; }
    if (v === 'find115') { findSubs115(); return; }
    if (v === 'online') { startOnlineSub(); return; }
    if (v === 'batch') { runSubBatch(); return; }
    if (v === 'asr') { runSubAsr(); return; }
    const s = pSubList[Number(v)];
    if (!s) { toast('这条字幕失效了，关掉面板重开一次'); return; }
    // 点已匹配的字幕只负责“打开/确认”，绝不再点一下关掉。
    // 用户看到“已匹配”再点它，本来就是要看字；以前这里直接 setSubOn(false)，
    // 表现就是“点了字幕反而没字”。要关闭请走上面的「关闭字幕」。
    if (pSubOn && (pSubKey ? pSubKey === subKeyOf(s) : pSubName === s.name)) {
      close();
      toast('字幕已经开着；如果这一句没字，是当前时间点没有对白');
      return;
    }
    // 先收面板再去取字幕：取一份要几秒，面板杵在画面中间会让人以为没反应
    close();
    pSubWant = true;
    applySubEntry(s);
  });
  $('#pAudio').onclick = (e) => {
    e.stopPropagation();
    // 只有一条音轨时入口是藏起来的；万一被别的路径点到，也不弹空菜单
    const w = $('#pAudioWrap');
    if (!w || w.style.display === 'none') return;
    $('#pSubMenu').classList.remove('on');
    $('#pQualMenu').classList.remove('on');
    $('#pAudioMenu').classList.toggle('on');
    pokeCtl();
  };

  // 手机端「更多」：只复用上面这些按钮，不另起一套播放逻辑
  const moreBtn = $('#pMore'), moreSheet = $('#pMoreSheet');
  if (moreBtn && moreSheet) {
    const moreClose = () => moreSheet.classList.remove('on');
    const moreFill = () => {
      const put = (id, txt) => { const el = $(id); if (el) el.textContent = txt; };
      // 用不上的行不出现在面板里（单集没有选集、只有一条音轨没有音轨），别让用户点了个没反应的键
      const row = (k) => moreSheet.querySelector('[data-more="' + k + '"]');
      const showRow = (k, on) => { const r = row(k); if (r) r.style.display = on ? '' : 'none'; };
      showRow('eps', pEpsList.length > 1);
      showRow('audio', ($('#pAudioWrap') && $('#pAudioWrap').dataset.can === '1'));
      put('#pmsEps', '共 ' + pEpsList.length + ' 集');
      put('#pmsRate', ($('#pRate') && $('#pRate').textContent.trim()) || '1.0×');
      const q = ($('#pQual') && $('#pQual').textContent.trim()) || '自动';
      put('#pmsQual', q.replace(/^画质[·\s]*/, '') || '自动');
      const sub = ($('#pSub') && $('#pSub').textContent.trim()) || '';
      put('#pmsSub', sub && sub !== '字幕' ? sub : '选择字幕');
      const aud = ($('#pAudio') && $('#pAudio').textContent.trim()) || '';
      put('#pmsAudio', aud && aud !== '音轨' ? aud : '选择音轨');
      put('#pmsAutoSkipV', autoSkipSettingOn() ? '开' : '关');
      const autoRow = $('#pmsAutoSkip');
      if (autoRow) autoRow.setAttribute('aria-pressed', autoSkipSettingOn() ? 'true' : 'false');
    };
    moreBtn.onclick = (e) => { e.stopPropagation(); moreFill(); moreSheet.classList.add('on'); };
    const autoSkipRow = $('#pmsAutoSkip');
    if (autoSkipRow) {
      autoSkipRow.onclick = (e) => {
        e.stopPropagation();
        const next = !autoSkipSettingOn();
        try { localStorage.setItem('wb-autoskip', next ? '1' : '0'); } catch (err) { /* 忽略 */ }
        autoSkipRow.setAttribute('aria-pressed', next ? 'true' : 'false');
        const v = $('#pmsAutoSkipV');
        if (v) v.textContent = next ? '开' : '关';
        toast(next ? '已开启自动跳过片头片尾' : '已关闭自动跳过片头片尾，仍可手动点按钮跳过');
      };
    }
    const moreX = $('#pMoreX'); if (moreX) moreX.onclick = moreClose;
    moreSheet.addEventListener('click', (e) => { if (e.target === moreSheet) moreClose(); });
    moreSheet.querySelectorAll('[data-more]').forEach((row) => {
      row.onclick = (e) => {
        // 别让这一下继续冒泡到播放器，否则刚点开的设置菜单会被当成「点了外面」立刻关掉
        e.stopPropagation();
        moreClose();
        const map = { eps: '#pEpsBtn', rate: '#pRate', qual: '#pQual', sub: '#pSub', audio: '#pAudio' };
        const target = $(map[row.dataset.more]);
        if (target) target.click();
      };
    });
  }
  // 拍照键已从两端去掉（2026-11-16）：不再给 #pShot 绑事件，元素不存在时也不报错
  $('#pSubFile').onchange = (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    $('#pSubMenu').classList.remove('on');
    if (f) loadLocalSub(f);
  };
  if (!window.__pSubLoop) { window.__pSubLoop = 1; requestAnimationFrame(subLoop); }
  document.addEventListener('click', (e) => {
    // 从「更多」面板点进来的这一下不算点外面，否则面板刚弹出的设置菜单会被立刻关掉
    if (!e.target.closest('.pmenu-wrap') && !e.target.closest('#pMoreSheet')) {
      $('#pQualMenu').classList.remove('on');
      $('#pSubMenu').classList.remove('on');
      $('#pAudioMenu').classList.remove('on');
    }
  });

  // 画中画 / 投屏 / 全屏
  if (document.pictureInPictureEnabled) {
    $('#pPiP').style.display = '';
    $('#pPiP').onclick = () => {
      const x = PV();
      if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
      else x.requestPictureInPicture().catch(() => toast('这个视频不支持画中画'));
    };
  }
  // ---- 投屏（DLNA）：国内电视/盒子基本都支持，比 Chromecast 靠谱 ----
  let CAST_DEV = null;
  $('#pCast').onclick = () => openCast();
  $('#pCastClose').onclick = () => { $('#pCastPanel').style.display = 'none'; };
  $('#pCastRescan').onclick = () => scanCast();

  function openCast() {
    if (!pCurPc) { toast('先播一集，再点投屏'); return; }
    $('#pCastPanel').style.display = '';
    $('#pCastHint').textContent = '正在找同一 Wi-Fi 下的电视…';
    $('#pCastList').innerHTML = '';
    scanCast();
  }
  async function scanCast() {
    try {
      const r = await api('GET', '/api/cast/devices');
      const list = (r && r.devices) || [];
      if (!list.length) {
        $('#pCastHint').textContent = '没找到电视。确认：电视开着、手机和电视连的是同一个 Wi-Fi。还不行就让电视装个「投屏」App 再重试。';
        return;
      }
      $('#pCastHint').textContent = '点一个设备开始投屏（画面由电视自己拉，不经过手机）';
      $('#pCastList').innerHTML = list.map((d) => `<div class="cpitem" data-id="${esc(d.id)}"><span class="cpn">${esc(d.name)}</span><span class="cpm">${esc(d.model || d.ip || '')}</span></div>`).join('');
      $('#pCastList').querySelectorAll('.cpitem').forEach((el) => {
        el.onclick = () => castTo(el.dataset.id, el.querySelector('.cpn').textContent);
      });
    } catch (e) {
      $('#pCastHint').textContent = '搜索失败：' + e.message;
    }
  }
  async function castTo(id, name) {
    $('#pCastHint').textContent = '正在投到「' + name + '」…';
    const r = await api('POST', '/api/cast/play', { pc: pCurPc, deviceId: id, name: $('#pTitle').textContent });
    if (!r.ok) { const m = r.msg || '投屏失败'; toast(m); $('#pCastHint').textContent = m; return; }
    $('#pCastPanel').style.display = 'none';
    CAST_DEV = id;
    window.CAST_ON = id;
    window.recCast = async (newPc) => {
      await api('POST', '/api/cast/play', { pc: newPc, deviceId: id, name: $('#pTitle').textContent }).catch(() => {});
    };
    $('#pCastTxt').textContent = '正在「' + (r.device || name) + '」上播放';
    $('#pCastBar').style.display = '';
    wakeStop();
    try { PV().pause(); } catch (e) { /* 忽略 */ }
    toast('已投到电视，手机可以锁屏了');
  }
  $('#pCastStop').onclick = async () => {
    if (CAST_DEV) await api('POST', '/api/cast/control', { deviceId: CAST_DEV, action: 'stop' }).catch(() => {});
    $('#pCastBar').style.display = 'none';
    CAST_DEV = null;
    window.CAST_ON = null;
    window.recCast = null;
    toast('已停止投屏');
  };

  // ---- 横屏 / 全屏 ----
  // 关键事实（2026-12-26 重新核对）：
  // 1) iPhone Safari / iOS WKWebView 没有 Element.requestFullscreen()，任意 div 都进不了系统全屏，
  //    只能对 <video> 调 webkitEnterFullscreen()，否则 Safari 地址栏/状态栏/灵动岛那一列永远让不开；
  // 2) 安卓 Chrome/Edge 的 requestFullscreen() 能真正铺到挖孔和状态栏，继续用自定义控制条；
  // 3) 部分国产/内置浏览器虽然 requestFullscreen() 不报错，但全屏窗口仍缩在状态栏/挖孔下面，
  //    这时用 innerWidth/innerHeight 对比 screen.width/screen.height 能识别出来，改用原生 <video> 全屏。
  function lockLandscape() {
    try {
      if (screen.orientation && typeof screen.orientation.lock === 'function') {
        return screen.orientation.lock('landscape').then(() => true).catch(() => false);
      }
    } catch (e) {}
    return Promise.resolve(false);
  }

  function rotOn() {
    const w = $('#pWrap');
    if (!w) return;
    w.classList.remove('fsfill');   // 旋转兜底自己会算尺寸，别再叠一层 fixed 全屏
    w.classList.add('fsrot-wrap');
    document.documentElement.classList.add('fsrot');
  }

  function rotOff() {
    const w = $('#pWrap');
    if (w) w.classList.remove('fsrot-wrap');
    document.documentElement.classList.remove('fsrot');
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
  }

  function fsElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function isFsNow() {
    const w = $('#pWrap');
    return !!(pNativeFs || fsElement() || (w && (w.classList.contains('fsrot-wrap') || w.classList.contains('fsfill'))));
  }

  function isHandheldScreen() {
    try {
      if (!(navigator.maxTouchPoints > 0)) return false;
      const coarse = window.matchMedia && window.matchMedia('(pointer:coarse)').matches;
      const sw = (screen && screen.width) || 0;
      const sh = (screen && screen.height) || 0;
      return !!(coarse && sw && sh && Math.min(sw, sh) < 1100);
    } catch (e) { return false; }
  }

  function hasElementFs() {
    const h = $('#player');
    if (!h) return false;
    if (document.fullscreenEnabled === false) return false;
    return typeof h.requestFullscreen === 'function' || typeof h.webkitRequestFullscreen === 'function';
  }

  function hasWebkitVideoFs(v) {
    return !!(v && typeof v.webkitEnterFullscreen === 'function');
  }

  function webkitVideoFsReady() {
    const v = PV();
    return hasWebkitVideoFs(v) && !!v && v.readyState >= 1;
  }

  // 全屏视口是不是真的等于整块屏幕（含挖孔/状态栏）。只差几像素的取整/手势条不算没铺满。
  function fsCoversScreen() {
    if (!fsElement()) return false;
    try {
      const vw = Math.round(window.innerWidth || 0), vh = Math.round(window.innerHeight || 0);
      const sw = Math.round((screen && screen.width) || 0), sh = Math.round((screen && screen.height) || 0);
      if (!vw || !vh || !sw || !sh) return true;
      return Math.max(vw, vh) >= Math.max(sw, sh) - 12
        && Math.min(vw, vh) >= Math.min(sw, sh) - 12;
    } catch (e) { return true; }
  }

  async function tryElementFs() {
    const host = $('#player');
    const w = $('#pWrap');
    try {
      if (host && typeof host.requestFullscreen === 'function') {
        await host.requestFullscreen({ navigationUI: 'hide' });
        return true;
      }
      if (host && typeof host.webkitRequestFullscreen === 'function') {
        host.webkitRequestFullscreen();
        await new Promise(r => setTimeout(r, 80));
        return !!fsElement();
      }
      if (w && typeof w.requestFullscreen === 'function') {
        await w.requestFullscreen();
        return true;
      }
    } catch (e) { /* 浏览器不给全屏就走兜底 */ }
    return false;
  }

  async function leaveWebFs() {
    rotOff();
    const w = $('#pWrap');
    if (w) w.classList.remove('fsfill');
    try {
      if (fsElement()) {
        const ex = document.exitFullscreen || document.webkitExitFullscreen;
        if (ex) {
          const p = ex.call(document);
          if (p && typeof p.then === 'function') await p.catch(() => {});
        }
      }
    } catch (e) {}
  }

  function enterNativeVideoFs() {
    const v = PV();
    if (!hasWebkitVideoFs(v)) return false;
    try {
      syncNativeSubs(true);
      v.webkitEnterFullscreen();
      return true;
    } catch (e) { return false; }
  }

  // iPhone/安卓原生全屏开始/结束时，把网页全屏和旋转兜底状态清干净，退出后回到原来的页面播放器
  function bindNativeVideoFs() {
    const v = PV();
    if (!v || v.__wbNativeFsBound) return;
    v.__wbNativeFsBound = true;
    v.addEventListener('webkitbeginfullscreen', () => {
      pNativeFs = true;
      document.body.classList.add('native-video-fs');
      const w = $('#pWrap');
      if (w) w.classList.remove('fsfill', 'fsrot-wrap');
      document.documentElement.classList.remove('fsrot');
      try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
      syncNativeSubs(true);
      applyFit();
    });
    v.addEventListener('webkitendfullscreen', () => {
      pNativeFs = false;
      document.body.classList.remove('native-video-fs');
      const w = $('#pWrap');
      if (w) w.classList.remove('fsfill', 'fsrot-wrap');
      document.documentElement.classList.remove('fsrot');
      try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
      syncNativeSubs();
      applyFit();
    });
  }
  bindNativeVideoFs();

  async function cssPseudoFs() {
    const w = $('#pWrap');
    if (w) w.classList.add('fsfill');
    applyFit();
    if (!isHandheldScreen()) return;
    const locked = await lockLandscape();
    // 有些浏览器 lock() 会「成功」但屏幕根本不动（荣耀/华为内置浏览器就这样），
    // 所以必须等一会儿看视口到底横没横，没横就自己把画面转过去。
    if (locked) {
      await new Promise(r => setTimeout(r, 420));
      if (isLandscapeNow()) { toast('已横屏，把手机横过来就是满屏'); return; }
    }
    await new Promise(r => setTimeout(r, 120));
    if (isLandscapeNow()) return;
    rotOn();
    toast('把手机横过来就是满屏；系统的自动旋转关了也能看');
  }

  async function enterFs() {
    if (pFsBusy) return;
    const w = $('#pWrap');
    const v = PV();
    const handheld = isHandheldScreen();

    // 电脑端：保持原来的标准全屏，不锁方向、不做安全区判断
    if (!handheld) {
      if (hasElementFs()) {
        const ok = await tryElementFs();
        if (ok) { if (w) w.classList.add('fsfill'); applyFit(); return; }
      }
      if (w) w.classList.add('fsfill');
      applyFit();
      return;
    }

    pFsBusy = true;
    try {
      // 1) 安卓 Chrome/Edge 等：先走元素级 Fullscreen API，自定义控制条完整保留
      if (hasElementFs()) {
        const ok = await tryElementFs();
        if (ok) {
          if (w) w.classList.add('fsfill');
          applyFit();
          const locked = await lockLandscape();
          if (locked) await new Promise(r => setTimeout(r, 420));
          else await new Promise(r => setTimeout(r, 120));
          if (!isLandscapeNow()) rotOn();
          await new Promise(r => setTimeout(r, 100));
          if (fsCoversScreen()) {
            if (w && w.classList.contains('fsrot-wrap')) toast('把手机横过来就是满屏；系统的自动旋转关了也能看');
            return;
          }
          // 浏览器全屏了但视口仍缩在状态栏/挖孔下面：有原生 <video> 全屏就换过去
          if (webkitVideoFsReady()) {
            await leaveWebFs();
            if (enterNativeVideoFs()) return;
            if (hasElementFs()) {
              const again = await tryElementFs();
              if (again) { if (w) w.classList.add('fsfill'); applyFit(); return; }
            }
          } else {
            // 没有别的真全屏能力，保留当前网页全屏，至少比退回小窗强
            if (w && !w.classList.contains('fsrot-wrap')) w.classList.add('fsfill');
            applyFit();
            return;
          }
        }
      }

      // 2) iPhone Safari / WKWebView / 微信 X5 等没有元素级全屏：走 <video> 原生全屏
      if (hasWebkitVideoFs(v)) {
        if (!webkitVideoFsReady()) { toast('视频还在加载，稍等一秒再点全屏'); return; }
        if (enterNativeVideoFs()) return;
      }

      // 3) 什么真全屏都不支持：网页全屏兜底，并明确提示当前浏览器做不到铺满
      await cssPseudoFs();
      if (!pFsTipShown) {
        pFsTipShown = true;
        toast('当前浏览器不支持真全屏，建议换 Chrome 或系统浏览器打开');
      }
    } finally {
      pFsBusy = false;
    }
  }

  function isLandscapeNow() {
    // 以真实视口为准：orientation.type 有时会「报横但屏幕没转」
    if (window.innerWidth && window.innerHeight) return window.innerWidth > window.innerHeight;
    try {
      if (screen.orientation && typeof screen.orientation.type === 'string') {
        return screen.orientation.type.indexOf('landscape') === 0;
      }
    } catch (e) {}
    return false;
  }

  function exitFs() {
    const v = PV();
    if (pNativeFs) {
      // iOS 的原生视频全屏没有公开的退出 API，只能点系统播放器左上角“完成/返回”；
      // 个别安卓浏览器提供 webkitExitFullscreen，就顺手退掉。
      try {
        if (v && typeof v.webkitExitFullscreen === 'function') { v.webkitExitFullscreen(); return; }
      } catch (e) {}
      return;
    }
    leaveWebFs();
  }

  // ---- 画面比例：适应（留黑边，不裁画面）/ 铺满（裁两边，不留边） ----
  function fitIsCover() {
    try {
      const v = localStorage.getItem('p_fit');
      if (v) return v === 'cover';
    } catch (e) {}
    // 没选过：手机默认铺满（不留黑边），电脑默认适应（不裁画面）
    return Math.min(window.innerWidth || 0, window.innerHeight || 0) < 900;
  }
  function applyFit() {
    const w = $('#pWrap');
    if (w) w.classList.toggle('fitcover', fitIsCover());
    const t = $('#pmsFitV');
    if (t) t.textContent = fitIsCover() ? '铺满' : '适应';
  }
  function toggleFit() {
    try { localStorage.setItem('p_fit', fitIsCover() ? 'contain' : 'cover'); } catch (e) {}
    applyFit();
    toast(fitIsCover() ? '画面：铺满（裁掉左右两边）' : '画面：适应（保留完整画面）');
  }
  const fitRow = $('#pmsFit');
  if (fitRow) fitRow.onclick = (e) => { e.stopPropagation(); toggleFit(); };
  const rotRow = $('#pmsRot');
  if (rotRow) rotRow.onclick = (e) => {
    e.stopPropagation();
    const w = $('#pWrap');
    const on = w && w.classList.contains('fsrot-wrap');
    if (on) {
      rotOff();
      if (w) { w.classList.add('fsfill'); }
    } else {
      rotOn();
    }
    const t = $('#pmsRotV');
    if (t) t.textContent = on ? '正常' : '已转 90°';
    $('#pMoreSheet').classList.remove('on');
  };

  // 横屏键和全屏键功能重叠，已删除横屏按钮；全屏统一走右下角这个。
  $('#pFs').onclick = () => {
    if (isFsNow()) exitFs(); else enterFs();
  };

  // 用户用系统返回/手势退出全屏时，把网页全屏和旋转状态一起收掉
  ['fullscreenchange', 'webkitfullscreenchange'].forEach((evt) => {
    document.addEventListener(evt, () => {
      if (!fsElement()) {
        const w = $('#pWrap');
        if (w) w.classList.remove('fsfill');
        if (!pNativeFs) rotOff();
      }
    });
  });

  // 手机自己转成横屏了（系统自动旋转开着）就把手动旋转撤掉，改成铺满，别退回小窗
  window.addEventListener('resize', () => {
    const w = $('#pWrap');
    if (!w || !w.classList.contains('fsrot-wrap')) return;
    if (isLandscapeNow()) { rotOff(); w.classList.add('fsfill'); applyFit(); }
  });

  // ---- 手机端左右大按钮切集 ----
  $('#pPrevBig').onclick = (e) => { e.stopPropagation(); if (!playEp(-1)) toast('已经是第一集了'); };
  $('#pNextBig').onclick = (e) => { e.stopPropagation(); if (!playEp(1)) toast('已经是最后一集了'); };
  $('#pClose').onclick = closePlayer;
  $('#player').addEventListener('click', (e) => { if (e.target.id === 'player') closePlayer(); });
  // 自动播放被浏览器要求先静音时，用户碰播放器任意位置（画面、字幕、音轨、音量）= 真实手势，
  // 立刻把声音还回去；不能只等用户点到 video 本身。
  $('#player').addEventListener('pointerdown', () => { if (pAutoMuted) restoreAutoSound(); }, true);
  $('#player').addEventListener('click', () => { if (pAutoMuted) restoreAutoSound(); }, true);
  // 网络恢复事件：断网期间 play() 可能被中断，恢复后媒体元素不会自己再 play。
  window.addEventListener('online', () => {
    setTimeout(() => {
      if (!pGotMedia || !playerOn() || pUserPaused) return;
      const v = PV();
      if (!v || !v.paused || v.ended) return;
      // 网络刚回来：把重连计数放行，并让 hls.js 立刻重新拉分片。
      pRetryDone = false; pRecoverAt = 0; pRecoverN = 0; pReviveN = 0;
      if (pHls && pMode === 'proxy') { try { pHls.startLoad(); } catch (e) { /* 忽略 */ } }
      if (!resumeAfterRecovery()) revivePlayback();
      setTimeout(() => { if (v.paused && !pUserPaused) revivePlayback(); }, 1600);
    }, 1200);
  });

  document.addEventListener('keydown', (e) => {
    if (!$('#player').classList.contains('on')) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    if (typeof wake === 'function') wake();   // 键盘操作也算「人在操作」，把控制条叫回来
    if (pAutoMuted) restoreAutoSound();      // 任意播放器快捷键都算用户手势，先把声音还回去
    const x = PV();
    if (e.code === 'Space' || e.key === 'k') { e.preventDefault(); if (x.paused) { pUserPaused = false; wakeStart(); x.play().catch(() => {}); } else { pUserPaused = true; wakeStop(); x.pause(); } }
    else if (e.key === 'ArrowRight') { e.preventDefault(); x.currentTime = Math.min((x.duration || 0), x.currentTime + 5); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); x.currentTime = Math.max(0, x.currentTime - 5); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); x.volume = Math.min(1, x.volume + 0.1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); x.volume = Math.max(0, x.volume - 0.1); }
    else if (e.key === 'm' || e.key === 'M') { $('#pMute').click(); }
    else if (e.key === 'f' || e.key === 'F') { $('#pFs').click(); }
    else if (e.key === 'c' || e.key === 'C') { setSubOn(!pSubOn); toast(pSubOn ? '字幕已开' : '字幕已关'); }
    else if (e.key === 'Escape') closePlayer();
    syncSeek();
  });

  // 音量记忆：手机端现在也能用右侧上下滑调音量，别再每次强制回 100%；
  // 桌面和手机都沿用上次的值，静音状态也一起记住。
  try {
    const raw = localStorage.getItem('wb-play-vol');
    if (raw !== null && raw !== '') {
      const sv = Number(raw);
      if (Number.isFinite(sv) && sv > 0 && sv <= 1) v.volume = sv;
    } else {
      v.volume = 1;
    }
    if (pMutePref) v.muted = true;
  } catch (e) { /* 忽略 */ }
  paintPMute(v.muted);
  $('#pVol').value = v.muted ? 0 : Math.round(v.volume * 100);

  $('#pEpsBtn').onclick = () => {
    if (!pEpsList.length) { toast('这部只有一个视频文件'); return; }
    pEpsOpen = !pEpsOpen;
    $('#pEps').classList.toggle('on', pEpsOpen);
    if (pEpsOpen) {
      // 切集后选集面板的 HTML 还是起播时那份，不重画就会一直显示「正在看第 3 集」
      // 并把旧的那一集标成选中；每次打开按当前 pCurPc 重画一次。
      renderEps();
      hubPush('eps', Object.assign({ eps: true }, curPlayData() || {}));
      const on = $('#pEps').querySelector('.epi.on');
      if (on) on.scrollIntoView({ block: 'nearest' });
    } else {
      hubPop('eps');
    }
    unlock();
  };

  // 点画面别处就把选集收起来，不用专门去找那个 ✕
  document.addEventListener('click', (e) => {
    if (!pEpsOpen) return;
    if (e.target.closest('#pEps') || e.target.closest('#pEpsBtn')) return;
    $('#pEps').classList.remove('on');
    pEpsOpen = false;
    hubPop('eps');
  }, true);

  // ---- 上一集 / 下一集 / 自动连播 ----
  $('#pPrev').onclick = () => { if (!playEp(-1)) toast('已经是第一集了'); };
  $('#pNext').onclick = () => { if (!playEp(1)) toast('已经是最后一集了'); };
  $('#pNextGo').onclick = () => { hideNextTip(); if (playEp(1)) toast('播放下一集'); };
  $('#pNextX').onclick = () => { hideNextTip(); };

  // ---- 片头 / 片尾：全自动，不再让用户手动标记 ----
  // 学会：前 3 分钟里只要往前拖过一次，就把落点记成「这部剧的片头长度」，只学一次、按剧名记。
  // 应用：同一部剧之后每一集开播自动跳到片头结束，右上角给 6 秒「撤销」。
  let pLearnT = 0, pAutoFrom = -1, pAutoSkipT = null, pSeekFrom = -1;
  v.addEventListener('timeupdate', () => {
    if (!pDrag) pLearnT = PV().currentTime;
  });
  v.addEventListener('seeking', () => {
    if (pSeekFrom < 0) pSeekFrom = pLearnT;   // 记下这一次拖动是从哪里开始的
  });
  // 以前靠「用户拖一次就记住片头」——那是手动标记，而且拖进度条也会被误学。
  // 现在片头/片尾由后台音频对比自动识别，这里不再学习任何拖动落点。
  function introTrusted(h, top) {
    if (!h) return null;
    const isTail = h.outLen !== undefined;
    const conf = Number(h.conf || 0);
    const minConf = isTail ? OUTRO_AUTO_CONF : INTRO_AUTO_CONF;
    let auto = h.auto === true && conf >= minConf;
    // 旧缓存里单集可能被标成 auto:false，但整剧投票已经通过、位置就是同一段：
    // 这种可以直接继承整剧结论，别让旧标记把自动跳过锁死。
    if (!auto && top && top.auto === true && conf >= minConf) {
      if (isTail) {
        auto = Math.abs(Number(h.outLen) - Number(top.outLen)) <= Math.max(10, Number(top.outLen) * 0.2);
      } else if (h.from !== undefined && top.from !== undefined) {
        auto = Math.abs(Number(h.from) - Number(top.from)) <= 8 && Math.abs(Number(h.to) - Number(top.to)) <= 8;
      }
    }
    return Object.assign({}, h, { auto: !!auto });
  }
  function introHeadForPc() {
    if (!pIntroData) return null;
    const b = pIntroData.byPc && pIntroData.byPc[pCurPc];
    // 这一集自己有对比结果就只认自己的，低置信度也不拿整剧结论去猜；
    // 只有这一集完全没有结果时，才用整部剧的投票结论兜底。
    if (b && b.head) return introTrusted(b.head, pIntroData.head);
    return introTrusted(pIntroData.head || null, pIntroData.head);
  }
  function introTailForPc() {
    if (!pIntroData) return null;
    const b = pIntroData.byPc && pIntroData.byPc[pCurPc];
    if (b && b.tail) return introTrusted(b.tail, pIntroData.tail);
    return introTrusted(pIntroData.tail || null, pIntroData.tail);
  }
  // 播放器外面的「跳过片头」按钮要用到这两个只读入口
  window.__introHeadForPc = introHeadForPc;
  window.__introTailForPc = introTailForPc;
  window.__introSkipDonePc = () => pSkipDonePc;
  window.__markIntroSkipped = () => { pSkipDonePc = pCurPc; };
  function autoSkipHead() {
    if (!AUTO_SKIP_FEATURE) return;
    if (localStorage.getItem('wb-autoskip') === '0') return;
    const x = PV();
    if (!(x.duration > 300)) return;
    const auto = introHeadForPc();
    if (!auto) return;                                   // 没识别出来就不跳，绝不靠猜
    const from = Math.max(0, Number(auto.from) || 0);
    const to = Number(auto.to) || 0;
    if (!(to > 5)) return;
    // 证据不够的只给按钮，不自动跳
    if (auto.auto !== true || Number(auto.conf || 0) < INTRO_AUTO_CONF) {
      paintSkipBtn();
      return;
    }
    if (x.currentTime >= to - 1) return;                 // 已经过了片头，不往回跳
    if (x.currentTime < from - 1.5) return;              // 有冷开场时，先让人看完冷开场
    if (pSkipDonePc === pCurPc) return;
    pSkipDonePc = pCurPc;
    pAutoFrom = x.currentTime;
    try { x.currentTime = to; } catch (e) { return; }
    const box = $('#pAutoSkip');
    if (!box) return;
    $('#pAutoSkipTxt').textContent = '已自动跳过片头 ' + fmtT(to);
    box.classList.add('on');
    // 第一次自动跳时给一句解释，不然新用户会以为播放器自己乱跳；
    // 之后只留「撤销」，不再每次弹。
    try {
      if (!localStorage.getItem('wb-intro-tip')) {
        localStorage.setItem('wb-intro-tip', '1');
        toast('识别到片头，已自动跳过；点顶部的「撤销」可以回到片头', { duration: 4500 });
      }
    } catch (e) { /* 忽略 */ }
    clearTimeout(pAutoSkipT);
    pAutoSkipT = setTimeout(() => box.classList.remove('on'), 6000);
  }
  v.addEventListener('playing', () => { autoSkipHead(); });
  if ($('#pAutoSkipUndo')) {
    $('#pAutoSkipUndo').onclick = () => {
      clearTimeout(pAutoSkipT);
      $('#pAutoSkip').classList.remove('on');
      if (pAutoFrom >= 0) { try { PV().currentTime = pAutoFrom; } catch (e) { /* 忽略 */ } }
    };
  }

  // 播完 → 自动下一集（5 秒倒计时，可取消）
  v.addEventListener('ended', () => {
    // 刚切过集子的时候，旧的那一路流被销毁也会冒一个 ended 出来，别上当
    if (Date.now() - pSwitchAt < 6000) return;
    wakeStop();
    if ((v.duration || 0) < 60) return;
    if (localStorage.getItem('wb-autonext') === '0') return;
    if (epIndex() < 0 || epIndex() >= pEpsList.length - 1) return;
    const next = pEpsList[epIndex() + 1];
    showNextTip(next && (next.n || next.name));
  });

  // 片尾自动提示（提前 60 秒就露出「下一集」，不用等黑屏）
  v.addEventListener('timeupdate', () => {
    if (!pDrag) autoSkipHead();
    paintSkipBtn();
    paintSkipOutBtn();
    const d = PV().duration || 0;
    if (!d || d < 60) return;
    if (Date.now() - pSwitchAt < 6000) return;
    // 识别出了片尾才自动进下一集；证据不够只提示，不替用户做决定
    const tailAuto = AUTO_SKIP_FEATURE ? introTailForPc() : null;
    const outLen = tailAuto ? Number(tailAuto.outLen || 0) : 0;
    if (outLen > 10 && autoSkipSettingOn() && epIndex() >= 0 && epIndex() < pEpsList.length - 1
        && pOutroDonePc !== pCurPc && d - PV().currentTime <= outLen
        && localStorage.getItem('wb-autonext') !== '0') {
      pOutroDonePc = pCurPc;
      const trust = tailAuto.auto === true && Number(tailAuto.conf || 0) >= OUTRO_AUTO_CONF;
      showNextTip(pEpsList[epIndex() + 1].n || '', { auto: trust });
      return;
    }
    if (tailAuto) return;   // 已有片尾标记，别再弹 45 秒提示
    if (pNextShown) return;
    if (epIndex() >= 0 && epIndex() < pEpsList.length - 1 && d - PV().currentTime < 45) {
      showNextTip(pEpsList[epIndex() + 1].n || '', { auto: false });
    }
  });

  function unlock() { showCtl(); scheduleHide(); }
})();

// ---- 选集 / 连播 / 片头片尾的工具函数 ----
const SKIP_KEY = 'wb-skip';
let SKIPS = {};
try { SKIPS = JSON.parse(localStorage.getItem(SKIP_KEY) || '{}') || {}; } catch (e) { SKIPS = {}; }
function saveSkips() { try { localStorage.setItem(SKIP_KEY, JSON.stringify(SKIPS)); } catch (e) { /* 忽略 */ } }
function skipKey() {
  const n = pCurItem && pCurItem.name ? String(pCurItem.name) : '';
  if (!n) return '';
  // 按「剧名」记，别按集数记
  return n.replace(/\s*[(（\[【].*$/, '').replace(/\s*(S\d{1,2}E\d{1,3}|第\s*\d+\s*[集话]).*$/i, '').trim();
}

// ---- 自动片头/片尾：后台抽前/中/后几集的音频做对比，不靠用户手动标记 ----
function introKeyOf() {
  if (!pCurItem) return '';
  return String(pCurItem.id || '') + '|' + String(pCurItem.dir || '');
}
function autoSkipSettingOn() {
  try { return localStorage.getItem('wb-autoskip') !== '0'; } catch (e) { return true; }
}
function autoIntroEnabled() {
  return AUTO_SKIP_FEATURE;
}
function pollIntroAuto(key) {
  clearTimeout(pIntroPollT);
  pIntroPollT = setTimeout(async () => {
    try {
      if (pIntroKey !== key) return;
      const r = await api('GET', '/api/intro?key=' + encodeURIComponent(key), null, { quiet: true });
      if (r && r.status === 'ready') { applyIntroData(r.data); return; }
      if (r && r.status === 'running') { pollIntroAuto(key); return; }
    } catch (e) { /* 忽略 */ }
  }, 5000);
}
function applyIntroData(d) {
  if (!d) return;
  pIntroData = d;
  paintSkipBtn();
  paintSkipOutBtn();
  calibrateIntroEpisode();
}
async function ensureIntroAuto() {
  if (!autoIntroEnabled()) return;
  const key = introKeyOf();
  if (!key || key === pIntroKey) return;
  pIntroKey = key;
  pIntroCal = Object.create(null);
  pIntroData = null;
  pOutroDonePc = '';
  pSkipDonePc = '';
  try {
    const r = await api('GET', '/api/intro?key=' + encodeURIComponent(key), null, { quiet: true });
    if (r && r.status === 'ready' && r.data) { applyIntroData(r.data); return; }
    if (r && r.status === 'running') { pollIntroAuto(key); return; }
  } catch (e) { /* 继续走扫描 */ }
  // 电影只有一个文件，没有「集与集」可比；只找最后 10 分钟的长黑场当片尾，
  // 不猜片头。找到标记后仍然先给「跳过片尾」按钮，不自动切走正片。
  if (!pEpsList.length) return;
  if (pEpsList.length === 1) {
    const pc = pEpsList[0] && pEpsList[0].pc;
    const duration = Number(pIntroDuration) || Number(PV().duration) || 0;
    if (!pc || duration < 60) return;
    try {
      const s = await api('POST', '/api/intro/movie', { key, pc, duration });
      if (s && s.status === 'ready' && s.data) { applyIntroData(s.data); }
      else if (s && s.status === 'running') pollIntroAuto(key);
    } catch (e) { /* 识别失败只保留手动按钮，不挡播放 */ }
    return;
  }
  try {
    // 取前 / 中 / 后三集，覆盖一季里片头可能换过的情况
    const picks = [...new Set([pEpsList[0], pEpsList[Math.floor(pEpsList.length / 2)], pEpsList[pEpsList.length - 1]])]
      .map((x) => x && x.pc).filter(Boolean);
    if (picks.length < 2) return;
    const s = await api('POST', '/api/intro/scan', { key, pcs: picks });
    if (s && s.status === 'ready' && s.data) applyIntroData(s.data);
    else if (s && s.status === 'running') {
      toast('正在自动识别片头/片尾，本剧第一次播放需要一会儿');
      pollIntroAuto(key);
    }
  } catch (e) { /* 分析失败就回退到手动按钮，不挡播放 */ }
}
// 整部剧的投票结果只能代表“大多数集”。某一集片头突然变长/变短时，
// 用这一集和已识别集再做一次单集校准；成功了就只覆盖这一集，不动全剧。
function calibrateIntroEpisode() {
  if (!AUTO_SKIP_FEATURE || !autoSkipSettingOn() || !pIntroData || pEpsList.length < 2 || !pCurPc) return;
  const key = introKeyOf();
  if (!key) return;
  const by = pIntroData.byPc || {};
  const cur = by[pCurPc];
  const trustHead = !!(cur && cur.head && introTrusted(cur.head, pIntroData.head).auto && Number(cur.head.conf || 0) >= INTRO_AUTO_CONF);
  const trustTail = !!(cur && cur.tail && introTrusted(cur.tail, pIntroData.tail).auto && Number(cur.tail.conf || 0) >= OUTRO_AUTO_CONF);
  const needHead = !trustHead;
  const needTail = !trustTail;
  if (!needHead && !needTail) return;
  if (!pIntroData.head && !pIntroData.tail && !Object.keys(by).length) return;
  const calKey = key + '|' + pCurPc;
  if (pIntroCal[calKey]) return;
  const refPc = Object.keys(by).find((pc) => pc !== pCurPc && by[pc] && (by[pc].head || by[pc].tail))
    || ((pEpsList.find((e) => e && e.pc && e.pc !== pCurPc) || {}).pc);
  if (!refPc) return;
  pIntroCal[calKey] = 1;
  api('POST', '/api/intro/episode', { key, pc: pCurPc, refPc }).then((r) => {
    if (!r || !r.ok || !r.data) return;
    pIntroData.byPc = pIntroData.byPc || {};
    pIntroData.byPc[pCurPc] = Object.assign({}, pIntroData.byPc[pCurPc], r.data);
    paintSkipBtn();
    paintSkipOutBtn();
    const h = r.data.head;
    const x = PV();
    if (!h || h.auto !== true || Number(h.conf || 0) < INTRO_AUTO_CONF) return;
    const from = Number(h.from) || 0, to = Number(h.to) || 0;
    if (!(to > from + 5) || pSkipDonePc === pCurPc) return;
    if (x.currentTime < from - 1.5 || x.currentTime >= to - 1) return;
    pSkipDonePc = pCurPc;
    try { x.currentTime = to; } catch (e) { return; }
    toast('已按本集校准，跳过片头');
  }).catch(() => {}).finally(() => { delete pIntroCal[calKey]; });
}
let pNextShown = false, pNextTimer = null;
function epIndex() {
  if (!pEpsList.length) return -1;
  return pEpsList.findIndex((x) => String(x.pc) === String(pCurPc));
}
function playEp(delta) {
  const i = epIndex();
  if (i < 0) return false;
  const next = pEpsList[i + delta];
  if (!next) return false;
  hideNextTip();
  loadByPc(next.pc, null, true);
  return true;
}
function paintEpBtns() {
  const has = pEpsList.length > 1;
  const i = epIndex();
  const canPrev = has && i > 0;
  const canNext = has && i >= 0 && i < pEpsList.length - 1;
  $('#pPrev').style.display = canPrev ? '' : 'none';
  $('#pNext').style.display = canNext ? '' : 'none';
  // 手机上的左右大按钮
  const pb = $('#pPrevBig'), nb = $('#pNextBig');
  if (pb) pb.classList.toggle('off', !canPrev);
  if (nb) nb.classList.toggle('off', !canNext);
  paintSkipBtn();
}
function paintSkipBtn() {
  const b = $('#pSkipBtn');
  if (!b) return;
  const x = PV();
  const h = (typeof window.__introHeadForPc === 'function') ? window.__introHeadForPc() : null;
  const from = h ? Math.max(0, Number(h.from) || 0) : 0;
  const to = h ? Number(h.to) || 0 : 0;
  const done = (typeof window.__introSkipDonePc === 'function') ? window.__introSkipDonePc() : '';
  // pCurPc 还没初始化时 done 也是空，不能把「两个空值相等」当成已跳过；否则手动的「跳过片头」永远不出现。
  const skippedThis = !!(done && pCurPc && done === pCurPc);
  const show = !!(h && to > from + 5 && x.currentTime >= from - 1 && x.currentTime < to - 1 && !skippedThis);
  b.style.display = show ? '' : 'none';
  if (!b.dataset.skipBound) {
    b.dataset.skipBound = '1';
    b.onclick = () => {
      const cur = (typeof window.__introHeadForPc === 'function') ? window.__introHeadForPc() : null;
      if (!cur) return;
      const end = Number(cur.to) || 0;
      if (end > 0) {
        if (typeof window.__markIntroSkipped === 'function') window.__markIntroSkipped();
        try { PV().currentTime = end; } catch (e) { return; }
        b.style.display = 'none';
        toast('已跳过片头');
      }
    };
  }
}
function paintSkipOutBtn() {
  const b = $('#pSkipOutBtn');
  if (!b) return;
  const x = PV();
  const d = Number(x.duration) || 0;
  const t = (typeof window.__introTailForPc === 'function') ? window.__introTailForPc() : null;
  const outLen = t ? Number(t.outLen || 0) : 0;
  const remain = d - Number(x.currentTime || 0);
  // 剧集片尾走「下一集」倒计时；电影没有下一集，给一个明确的「跳过片尾」
  const isMovie = pEpsList.length < 2;
  const show = !!(isMovie && t && outLen > 8 && remain <= outLen + 3 && remain > 1 && pOutroDonePc !== pCurPc);
  b.style.display = show ? '' : 'none';
  if (!b.dataset.skipBound) {
    b.dataset.skipBound = '1';
    b.onclick = () => {
      const cur = (typeof window.__introTailForPc === 'function') ? window.__introTailForPc() : null;
      if (!cur) return;
      const dur = Number(PV().duration) || 0;
      const gap = Math.max(0, Number(cur.endGap) || 0);
      pOutroDonePc = pCurPc;
      // 跳到片尾会触发 115 的最后一小段请求，短时间内的网络重试提示不要盖掉“已跳过片尾”。
      OUTRO_QUIET_UNTIL = Date.now() + 8000;
      try { PV().currentTime = Math.max(0, dur - gap); } catch (e) { return; }
      b.style.display = 'none';
      toast('已跳过片尾');
    };
  }
}
function showNextTip(name, opts = {}) {
  const auto = opts.auto !== false;
  pNextShown = true;
  const box = $('#pNextTip');
  let left = 6;
  const paint = () => {
    const who = name ? '《' + String(name).slice(0, 18) + '》' : '下一集';
    $('#pNextTxt').textContent = auto ? (who + ' · ' + left + ' 秒后播放') : (who + ' · 已到片尾');
  };
  paint();
  box.classList.add('on');
  clearInterval(pNextTimer);
  if (!auto) return;
  pNextTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) { clearInterval(pNextTimer); hideNextTip(); if (playEp(1)) toast('已自动播放下一集'); return; }
    paint();
  }, 1000);
}
function hideNextTip() {
  pNextShown = false;
  clearInterval(pNextTimer);
  const box = $('#pNextTip');
  if (box) box.classList.remove('on');
}


// 从片名里猜「片名 + 年份」，用于查豆瓣海报
function hashHue(s) {
  let h = 0;
  for (let i = 0; i < String(s).length; i++) h = (h * 31 + String(s).charCodeAt(i)) % 360;
  return h;
}

/* 海报图拉不下来（豆瓣图过期/被墙、115 PIL 超时）时，不要留一块黑的 img：
   换成和「没海报」同款的渐变色块 + 片名前两个字，至少知道是哪一部。 */
(function posterFallbackGuard() {
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    const host = img.parentElement;
    if (!host || !host.classList) return;
    if (!host.classList.contains('cthumb') && !host.classList.contains('pthumb')) return;
    const name = String(img.getAttribute('data-name') || '').trim() || '影片';
    const hue = hashHue(name);
    const ph = document.createElement('div');
    ph.className = host.classList.contains('pthumb') ? 'pph' : 'cph';
    ph.style.background = `linear-gradient(150deg,hsl(${hue} 26% 27%),hsl(${(hue + 38) % 360} 30% 16%))`;
    // 光说「没图」没用：告诉是哪一部，再给一个能点的地方重拉一次
    ph.innerHTML = `<span>${esc(name.slice(0, 2))}</span><i class="phsub">图没拉到</i>`
      + `<button class="phretry" type="button">重试</button>`;
    const src0 = img.getAttribute('src') || '';
    const retry = ph.querySelector('.phretry');
    if (retry && src0) {
      retry.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const again = img.cloneNode(false);
        again.removeAttribute('style');
        again.setAttribute('src', src0 + (src0.indexOf('?') >= 0 ? '&' : '?') + '_r=' + Date.now());
        again.addEventListener('load', () => { if (again.parentNode) again.classList.remove('lazy-wait'); });
        if (ph.parentNode) ph.parentNode.replaceChild(again, ph);
      };
    } else if (retry) retry.remove();
    host.replaceChild(ph, img);
  }, true);
})();

// 原盘/镜像这类浏览器放不了的文件：卡片上要标出来，别和能在线播的卡长得一样。
// 服务端 /api/play/info 也用同一套判断（iso/m2ts/bdmv），这里保持一致。
function isDiskImage(x) {
  const n = String((x && (x.name || x.title)) || '');
  const d = String((x && x.dir) || '');
  return /\.(iso|m2ts|nfo|bdmv|img|cue|bin)$/i.test(n)
    || /BDMV|CERTAINLY/i.test(n)
    || d === '4K原盘电影';
}
function diskBadgeHtml() {
  return '<span class="pdisk" title="原盘镜像：浏览器播不了，需下载或用网易爆米花看">需下载 · 爆米花</span>';
}
// 评分为 0 或异常值视为「未评分」，别在卡片上写「豆瓣 0」。
function rateOk(v) {
  const n = Number(v);
  return v !== '' && v != null && Number.isFinite(n) && n > 0 && n <= 10;
}
function splitNameYear(name) {
  const s = String(name || '');
  const m = s.match(/(19|20)\d{2}/);
  const year = m ? m[0] : '';
  let t = s.split(/[(（\[【]/)[0].trim();
  t = t.replace(/\b(4K|2160p|1080p|720p|HDR|REMUX|WEB-?DL|BluRay|S\d{1,2})\b.*$/i, '').trim();
  return { title: t || s, year };
}
// 海报缓存：豆瓣查过就存本地，别每次都问
let POSTERS = {};
try { POSTERS = JSON.parse(localStorage.getItem('wb-posters') || '{}') || {}; } catch (e) { POSTERS = {}; }
function savePosters() {
  try {
    const ks = Object.keys(POSTERS);
    if (ks.length > 1200) ks.slice(0, ks.length - 1200).forEach((k) => delete POSTERS[k]);
    localStorage.setItem('wb-posters', JSON.stringify(POSTERS));
  } catch (e) { /* 忽略 */ }
}
let posterBusy = false;
const posterQueue = [];
let posterIO = null;
// 滚到哪儿补到哪儿：只给进入视野（提前 400px）的卡片查海报
function observePosters() {
  const els = document.querySelectorAll('#library .pcard');
  if (!('IntersectionObserver' in window)) {
    fillPosters([...els].slice(0, 18).map((el) => el.dataset.n));
    return;
  }
  if (posterIO) posterIO.disconnect();
  posterIO = new IntersectionObserver((ents) => {
    const names = ents.filter((e) => e.isIntersecting).map((e) => e.target.dataset.n);
    if (names.length) fillPosters(names);
  }, { rootMargin: '400px 0px' });
  els.forEach((el) => posterIO.observe(el));
}
// 查不到的记个时间戳，1 小时后允许重试（豆瓣有时会临时限流，别把「没查到」永久钉死）
function posterKnown(n) {
  if (POSTERS[n] === undefined) return false;
  if (POSTERS[n]) return true;
  return Date.now() - (POSTERS['ts:' + n] || 0) < 3600 * 1000;
}
// 只更新某几张卡片的封面，不重建整个资料库（详情弹窗开着时用）
function patchPosterCards(names) {
  if (!names || !names.length) return;
  const need = new Set(names);
  document.querySelectorAll('#library .pcard').forEach((card) => {
    const name = card.dataset.n;
    if (!need.has(name)) return;
    const post = POSTERS[name];
    if (!post) return;
    const thumb = card.querySelector('.pthumb');
    if (!thumb) return;
    let img = thumb.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      thumb.insertBefore(img, thumb.firstChild);
      const no = thumb.querySelector('.pnoimg');
      if (no) no.remove();
    }
    const src = '/api/poster?u=' + encodeURIComponent(post);
    if (img.getAttribute('src') !== src) img.src = src;
    const rate = POSTERS['rate:' + name];
    if (rateOk(rate)) {
      let badge = thumb.querySelector('.prate');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'prate';
        const before = thumb.querySelector('.pcheck');
        thumb.insertBefore(badge, before || null);
      }
      badge.innerHTML = `<span class="pch">豆瓣</span><b>${esc(rate)}</b>`;
    }
  });
}
async function fillPosters(names) {
  const todo = [];
  (names || []).forEach((n) => {
    if (!n || posterKnown(n)) return;
    if (!todo.includes(n)) todo.push(n);
  });
  if (!todo.length) return;
  if (posterBusy) { posterQueue.push(...todo); return; }
  posterBusy = true;
  try {
    let pending = todo;
    // 分批查（每批 12 部），查完一批就重画一次，海报会「一行一行」补上来
    while (pending.length) {
      const chunk = pending.slice(0, 12).map((n) => {
        const { title, year } = splitNameYear(n);
        return { name: n, title, year };
      }).filter((w) => w.title.length >= 2);
      const skip = pending.filter((n) => splitNameYear(n).title.length < 2);
      skip.forEach((n) => { POSTERS[n] = null; POSTERS['ts:' + n] = Date.now(); });
      if (!chunk.length) break;
      try {
        const r = await api('POST', '/api/meta', { items: chunk.map((w) => ({ title: w.title, year: w.year })) });
        chunk.forEach((w) => {
          const m = r && r.ok && r.map ? r.map[metaNorm(w.title) + '|' + (w.year || '')] : null;
          POSTERS[w.name] = m && m.img ? m.img : null;
          if (m && rateOk(m.rate)) POSTERS['rate:' + w.name] = m.rate;
          if (!POSTERS[w.name]) POSTERS['ts:' + w.name] = Date.now();
        });
      } catch (e) {
        chunk.forEach((w) => { POSTERS[w.name] = null; POSTERS['ts:' + w.name] = Date.now(); });
      }
      savePosters();
      // 海报只是一批一批补上来，不需要重建整个资料库。
      // 手机上一重建就是 367 张卡片同时播 cardFade，看起来整面墙一闪一闪。
      if (window.libView === 'grid') patchPosterCards(chunk.map((w) => w.name));
      // 详情页开着的话，只把补到的海报换进已有「同分类」卡片，不重建整行
      if ($('#detail').classList.contains('on') && dCur) patchRelatedPosters();
      pending = pending.filter((n) => !posterKnown(n));
      if (pending.length) {
        const more = posterQueue.splice(0, 20);
        more.forEach((n) => { if (!pending.includes(n)) pending.push(n); });
      }
    }
  } finally {
    posterBusy = false;
  }
}

let appToastT;
/* 状态条图标统一走内联 SVG，避免不同系统字体把 ✓ / ⚠ / i 渲染得忽大忽小；busy 用转圈 */
const TOAST_ICON = {
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.26 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.74 3.86a2 2 0 0 0-3.48 0Z"/></svg>',
  bad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><circle cx="12" cy="12" r="9.2"/><path d="m14.8 9.2-5.6 5.6M9.2 9.2l5.6 5.6"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><circle cx="12" cy="12" r="9.2"/><path d="M12 11v5"/><path d="M12 7.6h.01"/></svg>',
  busy: '<span class="aspin"></span>',
};
/* 把长提示拆成「一句结论 + 一行说明」，避免一整段话糊成一坨、占掉半屏 */
function splitToastCopy(text, opts = {}) {
  if (opts.title || opts.detail) return { title: String(opts.title || ''), detail: String(opts.detail || '') };
  const raw = String(text || '').trim();
  // 115 重复提交拦截：本来就不是失败，是一句提醒，拆短、别用红色吓人
  const dup = /^(?:提交失败[：:]\s*)?(?:这条链接)?(上次提交结果未知|刚刚提交成功)[，,]\s*(\d+)\s*秒内不重复提交[；;，,]?(.*)$/.exec(raw);
  if (dup) {
    const tail = dup[3].trim().replace(/^先到\s*/, '').replace(/[，,]\s*别急着重发.*$/, '');
    return {
      title: dup[1] === '刚刚提交成功' ? '刚刚已提交过这条链接' : '上次提交结果还在确认',
      detail: `${dup[2]} 秒内不重复提交${tail ? '，可到 ' + tail : ''}`,
    };
  }
  if (raw.length > 24) {
    const head = /^(.{2,14}?)[：:；;]\s*(.+)$/.exec(raw);
    if (head) return { title: head[1], detail: head[2] };
  }
  return { title: '', detail: raw };
}
function toast(msg, opts = {}) {
  const text = String(msg == null ? '' : msg);
  const playerOn = $('#player') && $('#player').classList.contains('on');
  // 播放器里继续用原来的底部提示，避免状态条被全屏画面挡住
  if (playerOn || !$('#appToast')) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('on');
    void el.offsetWidth;
    el.classList.add('on');
    clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), 3000);
    return;
  }

  const el = $('#appToast');
  const copy = splitToastCopy(text, opts);
  const duplicateNotice = /不重复提交/.test(text) && /刚刚提交成功|上次提交结果未知/.test(text);
  const kind = opts.kind || (duplicateNotice ? 'warn'
    : /失败|错误|连不上|登录已过期|不支持|无法|不在|请先|没找到/.test(text) ? 'bad'
    : /已|成功|完成|保存|设置/.test(text) ? 'ok' : 'info');
  // 保存按钮跟着这条提示一起收尾：成功 ✓、失败复原，不让它一直转圈
  if (uiActBtn) { ((kind === 'bad' || kind === 'warn') ? btnDrop : btnOk)(uiActBtn); uiActBtn = null; }
  const sticky = !!opts.sticky;
  let title = copy.title;
  let detail = copy.detail;
  // 常驻加载提示（移入回收站、同步网盘等）补一句副标题，和普通一闪而过的提示区分开
  if (sticky && !title) {
    title = detail.replace(/[…\.]{1,3}$/, '').trim() || '正在处理';
    detail = '处理完成后会自动提示';
  }
  const baseDur = kind === 'bad' || kind === 'warn' ? 5000 : 3000;
  const charCount = title.length + detail.length;
  const duration = sticky ? 0 : (Number(opts.duration) || Math.min(7000, Math.max(baseDur, 1800 + charCount * 70)));
  el.classList.remove('on', 'ok', 'warn', 'bad', 'info', 'no-bar', 'single', 'busy');
  el.classList.add(kind);
  el.classList.toggle('single', !title);
  if (sticky) el.classList.add('busy');
  el.style.setProperty('--apptoast-dur', duration + 'ms');
  el.querySelector('.ai').innerHTML = sticky ? TOAST_ICON.busy : (TOAST_ICON[kind] || TOAST_ICON.info);
  el.querySelector('.att').textContent = title;
  el.querySelector('.at').textContent = detail;
  if (sticky) el.setAttribute('aria-busy', 'true'); else el.removeAttribute('aria-busy');
  el.querySelector('.ax').onclick = () => { clearTimeout(appToastT); el.classList.remove('on'); el.removeAttribute('aria-busy'); };
  void el.offsetWidth;
  el.classList.add('on');
  clearTimeout(appToastT);
  if (duration > 0) appToastT = setTimeout(() => { el.classList.remove('on'); el.removeAttribute('aria-busy'); }, duration);
}

/* —— 按钮自己报状态：点下去先转圈，成功变 ✓，失败复原。
   只认保存类按钮（id 以 Save 结尾），其他按钮的行为一点不动。 —— */
let uiActBtn = null;
let uiLastBtn = null;
document.addEventListener('click', (e) => {
  const b = e.target && e.target.closest ? e.target.closest('button') : null;
  uiLastBtn = b || null;
  if (!b || b.disabled || b.classList.contains('btn-load')) return;
  if (/Save$/.test(b.id || '')) {
    uiActBtn = b;
    b.classList.add('btn-load');
    setTimeout(() => { if (uiActBtn === b) { b.classList.remove('btn-load'); uiActBtn = null; } }, 8000);
  }
}, true);
function btnOk(btn) {
  if (!btn) return;
  btn.classList.remove('btn-load');
  btn.classList.add('btn-ok');
  clearTimeout(btn._okT);
  btn._okT = setTimeout(() => btn.classList.remove('btn-ok'), 900);
}
function btnDrop(btn) { if (btn) btn.classList.remove('btn-load'); }
/* 复制这类「说到做到」的按钮：原位变「✓ 已复制」，不用再跑去看提示条 */
function btnSay(btn, text) {
  if (!btn || btn.dataset.say || btn.classList.contains('btn-load')) return;
  btn.dataset.say = '1';
  const old = btn.innerHTML;
  btn.classList.add('btn-ok');
  btn.textContent = text;
  clearTimeout(btn._sayT);
  btn._sayT = setTimeout(() => { btn.innerHTML = old; btn.classList.remove('btn-ok'); delete btn.dataset.say; }, 1400);
}
/* 表单：错就写在那一格下面，别只在顶上弹一条。
   报错塞进这一格自己的容器（.fl）里，它跟着框一起变高，不会挤到隔壁输入框右边去。 */
function fieldErr(input, msg) {
  if (!input) return;
  const holder = input.closest('.fl') || input.parentElement;
  if (!holder) return;
  const key = input.id || '';
  let box = holder.querySelector('.fld-err[data-for="' + key + '"]');
  if (!msg) {
    if (box) box.remove();
    holder.classList.remove('bad');
    return;
  }
  if (!box) {
    box = document.createElement('i');
    box.className = 'fld-err';
    box.dataset.for = key;
    holder.appendChild(box);
  }
  box.textContent = msg;
  holder.classList.add('bad');
}
function clearFieldErrs(root) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll('.fld-err').forEach((n) => n.remove());
  root.querySelectorAll('.bad').forEach((n) => n.classList.remove('bad'));
}
// 用户一动手改，就把那一格的报错收掉
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el && el.classList && el.classList.contains('bad')) fieldErr(el, '');
}, true);


// 通用确认框：返回 Promise<boolean>
function confirmBox({ title, rows = [], samples = [], note = '', okText = '确认' }) {
  return new Promise((resolve) => {
    $('#mTitle').textContent = title || '确认';
    $('#mBody').innerHTML =
      rows.map(([k, v]) => `<div class="mrow"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('')
      + (samples.length ? `<div class="note" style="margin-bottom:.2rem">文件会这样命名：</div><div class="samp">${samples.map(esc).join('<br>')}</div>` : '')
      + (note ? `<div class="note">${esc(note)}</div>` : '');
    const close = (v) => {
      $('#modal').classList.remove('on');
      $('#mYes').onclick = null; $('#mNo').onclick = null;
      resolve(v);
    };
    $('#mYes').textContent = okText;
    $('#mYes').onclick = () => close(true);
    $('#mNo').onclick = () => close(false);
    $('#modal').classList.add('on');
  });
}
const fmt = (b) => { if (!b) return '—'; const u = ['B','KB','MB','GB','TB']; let n = b, i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(1) + ' ' + u[i]; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
const personLinkHtml = (name) => {
  const n = String(name == null ? '' : name).trim();
  return n ? `<button type="button" class="plink" data-person="${esc(n)}">${esc(n)}</button>` : '';
};
const personListHtml = (names, limit) => (Array.isArray(names) ? names.slice(0, limit || 99) : [])
  .map(personLinkHtml).filter(Boolean).join('<span class="psep"> / </span>');
function bindPersonLinks(root) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll('button.plink').forEach((b) => {
    b.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      searchByPerson(b.dataset.person || '');
    };
  });
}
function searchByPerson(name) {
  const n = String(name || '').trim();
  if (!n) return;
  // 从详情页点人名：先把详情层顺手关掉，别再 history.back 把页面退回影视库。
  if ($('#detail') && $('#detail').classList.contains('on')) {
    const hi = hubLayers.lastIndexOf('detail');
    if (hi >= 0) hubLayers.splice(hi, 1);
    hideDetailNow(true);
  }
  goFindOnline(n, false);
}
const dstr = (t) => t ? new Date(t * 1000).toLocaleDateString('zh-CN', { month:'2-digit', day:'2-digit', year:'numeric' }) : '';

/* ---------------- 设置：主题 / 字号 / 刷新 ---------------- */
const FS = [15, 16, 17.5, 19.5];
let fsIdx = Number(localStorage.getItem('wb-fs-idx') || 1);
if (!(fsIdx >= 0 && fsIdx < FS.length)) fsIdx = 1;

const mqLight = window.matchMedia('(prefers-color-scheme: light)');
// 主题存在这台设备的浏览器里（localStorage），跟账号无关；没设过就跟随系统，
// 不要硬默认深色——换个地址（比如 100.x 和 hub 域名）打开时也不会突然变黑。
const themePref = () => localStorage.getItem('wb-theme') || 'auto';
// 主题/字号一变，按钮宽度和字重会跟着变；玻璃胶囊按旧尺寸留着就会偏。
// 等下一帧浏览器算完新尺寸再落位，只重画一次，不跑滑动动画。
function repaintGlassPills() {
  // 只在手机/小屏触屏兜底；电脑端现有动效和主题切换都不碰。
  if (!liteGlassUI()) return;
  requestAnimationFrame(() => {
    try { paintVnavPill(true); paintTabPills(true); } catch (e) { /* 初始化早期还没建好胶囊，忽略 */ }
  });
}
function applyTheme() {
  const t = themePref();
  const real = t === 'auto' ? (mqLight.matches ? 'light' : 'dark') : t;
  document.documentElement.dataset.theme = real;
  document.querySelectorAll('#segTheme button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
  repaintGlassPills();
}
if (mqLight.addEventListener) mqLight.addEventListener('change', () => { if (themePref() === 'auto') applyTheme(); });

function applyFs() {
  if (!(fsIdx >= 0 && fsIdx < FS.length)) fsIdx = 1;
  document.documentElement.style.fontSize = FS[fsIdx] + 'px';
  localStorage.setItem('wb-fs-idx', String(fsIdx));
  document.querySelectorAll('#segFs button').forEach((b) => b.classList.toggle('on', Number(b.dataset.i) === fsIdx));
  repaintGlassPills();
}

/* 静默同步间隔（0 = 关） */
const syncMs = () => {
  const v = Number(localStorage.getItem('wb-sync-ms'));
  return Number.isFinite(v) && localStorage.getItem('wb-sync-ms') !== null ? v : 60000;
};
let syncTimer = null;
function applySync() {
  const ms = syncMs();
  document.querySelectorAll('#segSync button').forEach((b) => b.classList.toggle('on', Number(b.dataset.ms) === ms));
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
  if (ms > 0) syncTimer = setInterval(() => { if (!document.hidden) loadLibrary(false); }, ms);
}

/* 抽屉开合 */
const drawerEl = $('#setDrawer'), maskEl = $('#setMask');
function drawSetInfo() {
  $('#setSyncAt').textContent = (typeof LIB !== 'undefined' && LIB && LIB.at) ? new Date(LIB.at).toLocaleTimeString('zh-CN') : '—';
}
function openSet() {
  // 设置抽屉和详情互斥：详情还开着就先收掉，避免两层叠着、背景还能点。
  try { dismissDetailVisual(); } catch (e) { /* 忽略 */ }
  try { if ($('#notifPanel') && $('#notifPanel').classList.contains('on') && typeof notifClose === 'function') notifClose(); } catch (e) { /* 忽略 */ }
  // 设置里那些「安全日志 / 重复检测」改成打开抽屉时才拉，首屏不再为它们发请求
  // 每一项单独兜住：某一块没权限或接口挂了，不该把整个设置抽屉带崩（尤其每日热门的时间）
  drawSetInfo();
  if (CUR_SEC === 'ovw') { paintOverview(); setTimeout(paintOverview, 800); }
  const usersP = loadUsers();
  if (window.IS_OWNER) {
    loadDaily();
    loadDailyStatus();
    [loadNet, loadAccess, loadSources, loadEdge, loadSecurity, loadDup, loadStorage, loadPaths, loadDavConfig]
      .forEach((fn) => { try { fn(); } catch (e) { /* 忽略 */ } });
    // /api/ops 要盘点日志和磁盘、/api/storage 要扫缓存和 60 份备份，都是同步重活；
    // 以前一开设置就一起发，把并发的 /api/status 全堵在后面，概览一直停在「115 检测中… / 读取中…」。
    // 现在只在真的切到对应分区时才拉。
    if (CUR_SEC === 'acct') ensureOps();
    if (CUR_SEC === 'lib') ensureStorage();
  }
  if (CUR_SEC === 'logs') Promise.resolve(usersP).then(() => loadLogs()).catch(() => {});
  // 版本号是异步拿的：打开设置时如果还是占位符，补拉一次状态，别让用户看到「—」。
  if (window.IS_OWNER && $('#updCur') && /^[—\s]*$/.test($('#updCur').textContent || '')) {
    updPoll().catch(() => {});
  }
  // 抽屉一开就把 115 登录状态刷一次（这个请求走本地缓存，几毫秒），右上角那颗状态才不会是「检测中」
  try { loadStatus(); } catch (e) { /* 忽略 */ }
  drawerEl.classList.add('on'); maskEl.classList.add('on');
  hubPush('set');
}
function closeSet() { drawerEl.classList.remove('on'); maskEl.classList.remove('on'); hubPop('set'); }
// 关设置但要把当前这条历史换成目标页时用：不 back，直接摘掉 set 标记，
// 由随后的 switchView(..., {noPush:true}) 复用这一条，避免 history.back 和 push 抢跑。
function closeSetSilent() {
  drawerEl.classList.remove('on'); maskEl.classList.remove('on');
  const i = hubLayers.lastIndexOf('set');
  if (i >= 0) hubLayers.splice(i, 1);
  try { if (history.state && history.state.hub === 'set') history.replaceState(null, '', location.href); } catch (e) { /* 忽略 */ }
}
$('#setBtn').onclick = openSet;
$('#setClose').onclick = closeSet;
maskEl.onclick = closeSet;
$('#segTheme').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const go = () => { localStorage.setItem('wb-theme', b.dataset.t); applyTheme(); };
  // 换主题整屏交叉淡化（跟详情层那套 View Transition 同一个 API），不支持就照旧硬切
  const reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (document.startViewTransition && !reduce) document.startViewTransition(go); else go();
};
$('#segFs').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  fsIdx = Number(b.dataset.i); applyFs();
};
$('#segSync').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  localStorage.setItem('wb-sync-ms', b.dataset.ms); applySync();
  toast(Number(b.dataset.ms) ? `已设为每 ${Number(b.dataset.ms) / 1000} 秒静默对齐` : '已关闭静默同步');
};
function paintAutoSkipSetting() {
  const on = autoSkipSettingOn();
  document.querySelectorAll('#segAutoSkip button').forEach((b) => {
    const hit = (b.dataset.v === '1') === on;
    b.classList.toggle('on', hit);
    b.setAttribute('aria-pressed', hit ? 'true' : 'false');
  });
  const row = $('#pmsAutoSkip');
  if (row) row.setAttribute('aria-pressed', on ? 'true' : 'false');
  const v = $('#pmsAutoSkipV');
  if (v) v.textContent = on ? '开' : '关';
}
const segAutoSkip = $('#segAutoSkip');
if (segAutoSkip) {
  segAutoSkip.onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const on = b.dataset.v === '1';
    try { localStorage.setItem('wb-autoskip', on ? '1' : '0'); } catch (err) { /* 忽略 */ }
    paintAutoSkipSetting();
    toast(on ? '已开启自动跳过片头片尾' : '已关闭自动跳过片头片尾，仍可手动点按钮跳过');
  };
}
paintAutoSkipSetting();
$('#setSyncNow').onclick = () => { loadLibrary(true); };

/* 存储与缓存：只展示/清理 data/cache 与 data/logs，台账和 115 文件不在这里 */
let storageInfo = null;
function cacheFmt(b) {
  b = Number(b) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
  return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}
function backupTime(s) {
  if (!s || !/^\d{8}-\d{6}(-\d+)?$/.test(s)) return '';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 11)}:${s.slice(11, 13)}`;
}
function drawOffsite(o) {
  o = o || {};
  const st = $('#offsiteState');
  if (st) {
    if (!o.cliReady) st.textContent = '上传组件缺失（tools/115driver），暂不能开启';
    else if (o.busy) st.textContent = '正在上传…';
    else if (o.lastOk) {
      const d = new Date(Number(o.lastAt) || 0);
      const when = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      st.textContent = '上次成功 · ' + (o.lastFile || '') + (o.lastAt ? ' · ' + when : '');
    }
    else if (o.lastMsg) st.textContent = '上次失败：' + o.lastMsg;
    else st.textContent = o.enabled ? '已开启，等第一次上传' : '未开启';
  }
  if ($('#offsiteDir')) $('#offsiteDir').textContent = o.remoteDir || '—';
  // 组件缺失时别让复选框看起来“能开”：开了也不会传，属于空按钮。
  const offsiteMissing = o.cliReady === false;
  if ($('#offsiteOn')) { $('#offsiteOn').checked = !!o.enabled; $('#offsiteOn').disabled = offsiteMissing; }
  if ($('#offsiteRun')) $('#offsiteRun').disabled = offsiteMissing;
  if ($('#offsiteSave')) $('#offsiteSave').disabled = offsiteMissing;
  if ($('#offsiteTip')) $('#offsiteTip').textContent = o.lastMsg || '只在 115 的「影视库/软件备份/115影视库-便携版」里放 zip 快照，不动影片；默认每天一份，远端保留最近 ' + (o.keep || 14) + ' 份。';
}
async function loadOffsite() {
  try {
    const o = await api('GET', '/api/backup/115');
    if (o && o.ok !== false) drawOffsite(o);
  } catch (e) { if ($('#offsiteState')) $('#offsiteState').textContent = '读取失败'; }
}
async function saveOffsite() {
  const want = !!$('#offsiteOn').checked;
  const r = await api('POST', '/api/backup/115', { action: 'save', enabled: want }).catch((e) => ({ ok: false, msg: e.message }));
  if (!r || !r.ok) return toast((r && r.msg) || '保存失败');
  drawOffsite(r.status || {});
  toast(want ? '115 云备份已开启' : '115 云备份已关闭');
}
async function runOffsite() {
  const b = $('#offsiteRun');
  const old = b.textContent;
  b.disabled = true; b.textContent = '上传中…';
  const r = await api('POST', '/api/backup/115', { action: 'run' }).catch((e) => ({ ok: false, msg: e.message }));
  b.disabled = false; b.textContent = old;
  if (r && r.status) drawOffsite(r.status);
  toast(r && r.ok ? ('已上传 ' + (r.file || '最新快照') + ' 到 115') : ((r && r.msg) || '上传失败'));
}
$('#offsiteSave').onclick = () => { saveOffsite().catch(() => toast('保存失败')); };
$('#offsiteRun').onclick = () => { runOffsite().catch(() => toast('上传失败')); };

function codeBackupTime(ts) {
  const d = new Date(Number(ts) || 0);
  if (!Number(ts)) return '';
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
    + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function drawCodeBackup(o) {
  o = o || {};
  const st = $('#codeBackupState');
  if (st) {
    if (!o.cliReady) st.textContent = '上传组件缺失（tools/115driver），暂不能开启';
    else if (!o.deployReady) st.textContent = '缺少一键部署 exe，需要重新打包';
    else if (o.busy) st.textContent = '正在打包上传…';
    else if (o.lastOk) st.textContent = '上次成功 · ' + (o.lastFile || '') + (o.lastAt ? ' · ' + codeBackupTime(o.lastAt) : '');
    else if (o.lastMsg) st.textContent = '上次失败：' + o.lastMsg;
    else st.textContent = o.enabled ? '已开启，等第一次打包' : '未开启';
  }
  if ($('#codeBackupFile')) {
    const bits = [];
    if (o.lastFile) bits.push(codeBackupTime(o.lastAt) || '');
    bits.push(o.dirty ? '整包有更新，等下次自动打包' : '与上次整包一致');
    if (o.lastBytes) bits.push(cacheFmt(o.lastBytes));
    $('#codeBackupFile').textContent = bits.filter(Boolean).join(' · ');
  }
  if ($('#codeBackupOn')) { $('#codeBackupOn').checked = !!o.enabled; $('#codeBackupOn').disabled = o.cliReady === false; }
  if ($('#codeBackupRun')) $('#codeBackupRun').disabled = o.cliReady === false;
  if ($('#codeBackupSecrets')) $('#codeBackupSecrets').checked = !!o.includeSecrets;
  if ($('#codeBackupTip')) {
    const base = o.includeSecrets
      ? '完整包：程序、运行环境、115 登录态、账号密码、邮箱授权码、隧道 token 和台账一起打包；包内是明文，只放自己的 115 目录，绝不能转发。'
      : '普通包：程序、运行环境、台账和配置；不含 115 登录态、账号密码、邮箱授权码和隧道 token，换机要重新扫码登录。';
    $('#codeBackupTip').textContent = base + ' 默认每天检查一次，代码或数据没变就不重复上传。';
  }
}
async function loadCodeBackup() {
  try {
    const o = await api('GET', '/api/backup/code');
    if (o && o.ok !== false) drawCodeBackup(o);
  } catch (e) { if ($('#codeBackupState')) $('#codeBackupState').textContent = '读取失败'; }
}
async function saveCodeBackup() {
  const want = !!$('#codeBackupOn').checked;
  const secrets = !!($('#codeBackupSecrets') && $('#codeBackupSecrets').checked);
  if (secrets && !confirm('完整包会把 115 登录态、账号密码、邮箱授权码打包成明文 zip。\n只应放在你自己的 115 私有目录，不能转发。确定要包含吗？')) {
    if ($('#codeBackupSecrets')) $('#codeBackupSecrets').checked = false;
    return;
  }
  const r = await api('POST', '/api/backup/code', { action: 'save', enabled: want, includeSecrets: secrets }).catch((e) => ({ ok: false, msg: e.message }));
  if (!r || !r.ok) return toast((r && r.msg) || '保存失败');
  drawCodeBackup(r.status || {});
  toast(want ? ('整包备份已开启（' + (secrets ? '完整包' : '普通包') + '）') : '整包备份已关闭');
}
async function runCodeBackup() {
  const b = $('#codeBackupRun');
  const old = b.textContent;
  b.disabled = true; b.textContent = '打包中…';
  const r = await api('POST', '/api/backup/code', { action: 'run', force: true }).catch((e) => ({ ok: false, msg: e.message }));
  b.disabled = false; b.textContent = old;
  if (r && r.status) drawCodeBackup(r.status);
  toast(r && r.ok ? (r.skipped ? '代码和数据没有变化，已跳过' : ('已上传整包 ' + (r.file || '') + ' 到 115')) : ((r && r.msg) || '打包上传失败'));
}
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('#codeBackupSave, #codeBackupRun') : null;
  if (!btn) return;
  if (btn.id === 'codeBackupSave') saveCodeBackup().catch(() => toast('保存失败'));
  else runCodeBackup().catch(() => toast('打包失败'));
});

function drawStorage(s) {
  storageInfo = s;
  $('#storageTotal').textContent = cacheFmt(s.totalBytes);
  $('#storageBreak').textContent = `海报 ${cacheFmt(s.posterBytes)} / ${s.posterFiles} 张 · 刮削 ${cacheFmt(s.metaBytes)} · 同步 ${cacheFmt(s.liveBytes)} · 字幕 ${cacheFmt(s.subtitleBytes)} · SRT ${cacheFmt(s.srtBytes)} · AI 临时 ${cacheFmt(s.asrTempBytes)} · 日志 ${cacheFmt(s.logBytes)} · 上一版备份 ${cacheFmt(s.backupBytes)}`;
  const bk = s.backup;
  $('#storageBackup').textContent = bk ? `${bk.count} 份 / ${cacheFmt(bk.bytes)}${bk.latest ? ' · 最近 ' + backupTime(bk.latest) : ''}` : '未创建';
  const snaps = Array.isArray(s.snapshots) ? s.snapshots : [];
  const cur = $('#backupSelect').value;
  $('#backupSelect').innerHTML = snaps.map((x) => `<option value="${x.name}">${backupTime(x.name)}</option>`).join('');
  if (snaps.some((x) => x.name === cur)) $('#backupSelect').value = cur;
  else if (snaps.length) $('#backupSelect').value = snaps[0].name;
  $('#cacheCapMB').value = s.settings.cacheCapMB;
  $('#logCapMB').value = s.settings.logCapMB;
  if ($('#subtitleDir')) $('#subtitleDir').value = s.settings.subtitleDir || '';
  if ($('#subtitleCacheCapMB')) $('#subtitleCacheCapMB').value = s.settings.subtitleCacheCapMB;
  if ($('#srtCacheCapMB')) $('#srtCacheCapMB').value = s.settings.srtCacheCapMB;
  if ($('#asrCapMB')) $('#asrCapMB').value = s.settings.asrCapMB;
  $('#storageAutoTrim').checked = !!s.settings.autoTrim;
  $('#storageState').textContent = s.settings.autoTrim ? `自动清理 · 总上限 ${s.settings.cacheCapMB} MB` : '未开启自动清理';
  $('#storageTip').textContent = `本机缓存总上限 ${s.settings.cacheCapMB} MB · 字幕 ${cacheFmt(s.subtitleBytes)} / ${s.settings.subtitleCacheCapMB} MB · SRT ${cacheFmt(s.srtBytes)} / ${s.settings.srtCacheCapMB} MB · AI 临时 ${cacheFmt(s.asrTempBytes)} / ${s.settings.asrCapMB} MB · 日志 ${cacheFmt(s.logBytes)} / ${s.settings.logCapMB} MB。字幕目录：${s.subtitleDir || '—'}（${s.subtitleDirFiles || 0} 个文件，${cacheFmt(s.subtitleDirBytes)}）。`;
  if ($('#subtitleDirTip')) $('#subtitleDirTip').textContent = `当前目录：${s.subtitleDir || '未设置'}，扫到 ${s.subtitleDirFiles || 0} 个字幕文件（${cacheFmt(s.subtitleDirBytes)}）。播放时按片名和集号自动匹配，优先用这里的字幕；只读扫描，不会改动或删除你的文件。`;
  drawOffsite(s.offsite || {});
  drawCodeBackup(s.code || {});
  if (typeof CUR_SEC !== 'undefined' && CUR_SEC === 'ovw') paintOverview();
}
async function loadStorage() {
  STORAGE_LAST = Date.now();
  // 这一块只有超级管理员能看。以前非 owner 直接 return，导致「读取中…」永远不消失，
  // 看起来像接口卡住了；这里明确写成「仅超级管理员可查看」，别让人干等。
  const set = (id, txt) => { const el = $('#' + id); if (el) el.textContent = txt; };
  if (!window.IS_OWNER) {
    ['storageTotal', 'offsiteState', 'codeBackupState', 'storageBackup'].forEach((id) => set(id, '仅超级管理员可查看'));
    if (typeof CUR_SEC !== 'undefined' && CUR_SEC === 'ovw') paintOverview();
    return;
  }
  try {
    const s = await api('GET', '/api/storage', null, { noRetry: true, quiet: true });
    if (!s || !s.ok) {
      ['storageTotal', 'offsiteState', 'codeBackupState'].forEach((id) => set(id, (s && s.msg) || '读取失败'));
      if (typeof CUR_SEC !== 'undefined' && CUR_SEC === 'ovw') paintOverview();
      return;
    }
    drawStorage(s);
    if (s.offsite) drawOffsite(s.offsite);
  } catch (e) {
    ['storageTotal', 'offsiteState', 'codeBackupState'].forEach((id) => set(id, '读取失败'));
    if (typeof CUR_SEC !== 'undefined' && CUR_SEC === 'ovw') paintOverview();
  }
}

/* ---------------- 网盘目录：影视库根目录 / 云下载目录 ----------------
 * 别人的 115 目录名不一定叫「影视库」「云下载」，这里让人自己选；
 * 没选过就按默认名字找，选了以后立刻按新目录读库。 */
let PATH_INFO = { lib: null, cloud: null };
let PATH_PICK = null;   // { kind, cid, name, stack:[{cid,name}] }

function drawPaths(r) {
  const libEl = $('#pathLibName'), cloudEl = $('#pathCloudName'), st = $('#pathsState');
  PATH_INFO = { lib: (r && r.lib) || null, cloud: (r && r.cloud) || null };
  if (libEl) {
    libEl.textContent = r && r.lib && r.lib.found
      ? (r.lib.name || '已选目录') + (r.lib.dirs && r.lib.dirs.length ? ' · ' + r.lib.dirs.join(' / ') : ' · 还没分类文件夹')
      : '没找到，可以点「一键建库」';
  }
  if (cloudEl) {
    cloudEl.textContent = r && r.cloud && r.cloud.found ? (r.cloud.name || '已选目录') : '没找到，点「选择」指定';
  }
  if (st) st.textContent = r && r.err ? '（读不到：' + r.err + '）' : '';
}

async function loadPaths() {
  try {
    const r = await api('GET', '/api/paths', null, { noRetry: true, quiet: true });
    if (!r || !r.ok) { const st = $('#pathsState'); if (st) st.textContent = (r && r.msg) || '读取失败'; return; }
    drawPaths(r);
  } catch (e) {
    const st = $('#pathsState'); if (st) st.textContent = '读取失败';
  }
}

function pathPickUi() {
  let m = $('#pathPickMask');
  if (m) return m;
  m = document.createElement('div');
  m.id = 'pathPickMask';
  m.style.cssText = 'position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;padding:14px;background:rgba(4,6,10,.62)';
  m.innerHTML = '<div style="width:100%;max-width:520px;max-height:82vh;display:flex;flex-direction:column;overflow:hidden;border-radius:16px;border:1px solid var(--line2,rgba(255,255,255,.13));background:var(--card,#10141c);color:var(--text,#f0f3f8);box-shadow:0 24px 60px rgba(0,0,0,.5)">'
    + '<div style="padding:.8rem 1rem;border-bottom:1px solid var(--line,rgba(255,255,255,.07));display:flex;align-items:center;gap:.5rem">'
    + '<b id="ppTitle" style="font-size:.95rem">选择文件夹</b>'
    + '<button type="button" class="ghost sm" id="ppClose" style="margin-left:auto">关闭</button></div>'
    + '<div id="ppCrumb" style="padding:.45rem 1rem;font-size:.78rem;color:var(--sub,#9aa4b5);word-break:break-all">115 根目录</div>'
    + '<div id="ppList" style="flex:1;overflow:auto;padding:.3rem .5rem">读取中…</div>'
    + '<div style="padding:.6rem 1rem;border-top:1px solid var(--line,rgba(255,255,255,.07));display:flex;align-items:center;gap:.6rem">'
    + '<span id="ppTip" style="flex:1;font-size:.76rem;color:var(--sub,#9aa4b5);line-height:1.5">点文件夹可以进去看，确定是它就点右边</span>'
    + '<button type="button" class="sm" id="ppPick">选这个文件夹</button></div></div>';
  document.body.appendChild(m);
  $('#ppClose').onclick = () => { m.style.display = 'none'; };
  m.onclick = (e) => { if (e.target === m) m.style.display = 'none'; };
  $('#ppPick').onclick = () => { pickPathHere(); };
  return m;
}

async function pathBrowse(cid, push) {
  const m = pathPickUi();
  m.style.display = 'flex';
  $('#ppTitle').textContent = PATH_PICK.kind === 'lib' ? '选择 影视库根目录' : '选择 云下载目录';
  $('#ppTip').textContent = PATH_PICK.kind === 'lib'
    ? '选存放电影/剧集的那个文件夹；确认后库就按它读'
    : '选 115 离线下载的落点文件夹（跟你 115 客户端里设置的一致）';
  if (push) PATH_PICK.stack.push({ cid: String(cid), name: '' });
  PATH_PICK.cid = String(cid);
  $('#ppCrumb').textContent = PATH_PICK.stack.map((x) => x.name || '115 根目录').join(' / ');
  const box = $('#ppList');
  box.textContent = '读取中…';
  try {
    const r = await api('GET', '/api/paths/browse?cid=' + encodeURIComponent(cid), null, { noRetry: true, quiet: true });
    if (!r || !r.ok) { box.textContent = (r && r.msg) || '读取失败'; return; }
    const items = r.items || [];
    box.innerHTML = '';
    if (PATH_PICK.stack.length > 1) {
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'ghost sm';
      up.style.cssText = 'width:100%;text-align:left;margin:.15rem 0';
      up.textContent = '↑ 上一级';
      up.onclick = () => {
        PATH_PICK.stack.pop();
        const prev = PATH_PICK.stack[PATH_PICK.stack.length - 1];
        pathBrowse(prev.cid, false);
      };
      box.appendChild(up);
    }
    if (!items.length) {
      const em = document.createElement('div');
      em.style.cssText = 'padding:.9rem;color:var(--sub,#9aa4b5);font-size:.85rem';
      em.textContent = '这个目录里没有子文件夹';
      box.appendChild(em);
    }
    items.forEach((x) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:.5rem;padding:.5rem .6rem;border-radius:10px';
      row.innerHTML = '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">📁 ' + esc(x.name) + '</span>';
      const go = document.createElement('button');
      go.type = 'button'; go.className = 'ghost sm'; go.textContent = '进去';
      go.onclick = () => { PATH_PICK.stack[PATH_PICK.stack.length - 1].name = x.name; pathBrowse(x.cid, true); };
      row.appendChild(go);
      box.appendChild(row);
    });
  } catch (e) {
    box.textContent = '读取失败：' + e.message;
  }
}

function pathPickStart(kind) {
  PATH_PICK = { kind, cid: '0', name: '', stack: [{ cid: '0', name: '115 根目录' }] };
  pathBrowse('0', false);
}

async function pickPathHere() {
  if (!PATH_PICK) return;
  const cur = PATH_PICK.stack[PATH_PICK.stack.length - 1] || { cid: '0', name: '' };
  const cid = String(PATH_PICK.cid || '0');
  const name = (cur && cur.name) || '';
  if (cid === '0') return toast('请先进到具体文件夹，再点「选这个文件夹」');
  const body = {
    libCid: PATH_PICK.kind === 'lib' ? cid : (PATH_INFO.lib && PATH_INFO.lib.cid) || '',
    libName: PATH_PICK.kind === 'lib' ? name : (PATH_INFO.lib && PATH_INFO.lib.name) || '',
    cloudCid: PATH_PICK.kind === 'cloud' ? cid : (PATH_INFO.cloud && PATH_INFO.cloud.cid) || '',
    cloudName: PATH_PICK.kind === 'cloud' ? name : (PATH_INFO.cloud && PATH_INFO.cloud.name) || '',
  };
  const r = await api('POST', '/api/paths', body);
  if (!r || !r.ok) return toast((r && r.msg) || '保存失败');
  const m = $('#pathPickMask'); if (m) m.style.display = 'none';
  toast(r.msg || '已保存');
  await loadPaths();
  if (typeof loadLibrary === 'function') { try { loadLibrary(true); } catch (e) { /* 忽略 */ } }
}

async function pathInitLib() {
  if (!window.confirm('会在 115 顶层建「影视库」并补齐 电影 / 剧集 / 动画 / 4K原盘电影 / _回收站，已有的不会动。继续？')) return;
  const r = await api('POST', '/api/paths/init', { name: '影视库' });
  if (!r || !r.ok) return toast((r && r.msg) || '建库失败');
  toast(r.msg || '已建好');
  await loadPaths();
}

async function pathResetDefault() {
  if (!window.confirm('恢复成按名字找：影视库根目录找「影视库」，云下载找「云下载」。继续？')) return;
  const r = await api('POST', '/api/paths', { libCid: '', libName: '', cloudCid: '', cloudName: '' });
  if (!r || !r.ok) return toast((r && r.msg) || '恢复失败');
  toast(r.msg || '已恢复默认');
  await loadPaths();
}

if ($('#pathLibPick')) $('#pathLibPick').onclick = () => pathPickStart('lib');
if ($('#pathCloudPick')) $('#pathCloudPick').onclick = () => pathPickStart('cloud');
if ($('#pathInit')) $('#pathInit').onclick = () => pathInitLib();
if ($('#pathReset')) $('#pathReset').onclick = () => pathResetDefault();
async function saveStorageCaps() {
  const cacheCapMB = Number($('#cacheCapMB').value);
  const logCapMB = Number($('#logCapMB').value);
  const subtitleCacheCapMB = Number($('#subtitleCacheCapMB') ? $('#subtitleCacheCapMB').value : 128);
  const srtCacheCapMB = Number($('#srtCacheCapMB') ? $('#srtCacheCapMB').value : 256);
  const asrCapMB = Number($('#asrCapMB') ? $('#asrCapMB').value : 1024);
  if (!Number.isFinite(cacheCapMB) || cacheCapMB < 50 || cacheCapMB > 10240) return toast('本机缓存总上限填 50–10240 MB');
  if (!Number.isFinite(logCapMB) || logCapMB < 2 || logCapMB > 200) return toast('日志上限填 2–200 MB');
  if (!Number.isFinite(subtitleCacheCapMB) || subtitleCacheCapMB < 10 || subtitleCacheCapMB > 10240) return toast('字幕缓存上限填 10–10240 MB');
  if (!Number.isFinite(srtCacheCapMB) || srtCacheCapMB < 10 || srtCacheCapMB > 10240) return toast('SRT 缓存上限填 10–10240 MB');
  if (!Number.isFinite(asrCapMB) || asrCapMB < 10 || asrCapMB > 20480) return toast('AI 临时缓存上限填 10–20480 MB');
  const body = {
    action: 'save', cacheCapMB, logCapMB, subtitleCacheCapMB, srtCacheCapMB, asrCapMB,
    autoTrim: $('#storageAutoTrim').checked,
  };
  if ($('#subtitleDir')) body.subtitleDir = String($('#subtitleDir').value || '').trim();
  const r = await api('POST', '/api/storage', body);
  if (!r || !r.ok) return toast((r && r.msg) || '保存失败');
  drawStorage(r);
  toast('缓存上限和字幕目录已保存');
}
async function cleanStorage(target) {
  const names = { posters: '海报缓存', metadata: '刮削缓存', subtitle: '字幕文本缓存', srt: 'SRT 原始文件缓存', 'asr-temp': 'AI 识别临时文件', logs: '访问日志' };
  const label = names[target] || target;
  const extra = target === 'posters' ? '海报会重新慢慢补回来，不影响片子本身。'
    : target === 'srt' ? '在线找过的原始字幕会重新下载，不影响已经挂到 115 的字幕。'
      : target === 'asr-temp' ? '只清 AI 识别过程中的音频临时文件，已经生成的字幕保留。'
        : '不影响影视库台账。';
  if (!confirm(`确定清理${label}？` + extra)) return;
  const r = await api('POST', '/api/storage', { action: 'clean', target });
  if (!r || !r.ok) return toast((r && r.msg) || '清理失败');
  drawStorage(r);
  toast(`已清理${label}${r.removed ? ' ' + r.removed + ' 项' : ''}，释放 ${cacheFmt(r.freed)}`);
}
async function backupNow() {
  const r = await api('POST', '/api/storage', { action: 'backup' });
  if (!r || !r.ok) return toast((r && r.msg) || '备份失败');
  drawStorage(r);
  toast(`已创建台账快照，共 ${r.backup.count} 份`);
}
async function restoreBackup() {
  const snapshot = $('#backupSelect').value;
  if (!snapshot) return toast('还没有可恢复的快照');
  if (!confirm(`确定恢复到 ${backupTime(snapshot)} 的快照？\n会先自动备份当前状态；只恢复台账、收藏、追更、每日推荐和观看进度，不动账号和密钥。`)) return;
  const r = await api('POST', '/api/backup', { action: 'restore', snapshot });
  if (!r || !r.ok) return toast((r && r.msg) || '恢复失败');
  await loadStorage();
  toast(`已恢复 ${backupTime(snapshot)} 的快照；刷新页面后生效，恢复前状态另存为 ${r.safety}`);
}
$('#storageSave').onclick = () => { saveStorageCaps().catch(() => toast('保存失败')); };
$('#storageBackupNow').onclick = () => { backupNow().catch(() => toast('备份失败')); };
$('#backupRestore').onclick = () => { restoreBackup().catch(() => toast('恢复失败')); };
$('#cleanPoster').onclick = () => { cleanStorage('posters').catch(() => toast('清理失败')); };
$('#cleanMeta').onclick = () => { cleanStorage('metadata').catch(() => toast('清理失败')); };
if ($('#cleanSubtitle')) $('#cleanSubtitle').onclick = () => { cleanStorage('subtitle').catch(() => toast('清理失败')); };
if ($('#cleanSrt')) $('#cleanSrt').onclick = () => { cleanStorage('srt').catch(() => toast('清理失败')); };
if ($('#cleanAsr')) $('#cleanAsr').onclick = () => { cleanStorage('asr-temp').catch(() => toast('清理失败')); };
$('#cleanLog').onclick = () => { cleanStorage('logs').catch(() => toast('清理失败')); };

/* 远程访问：地址 + 访问密码 */
// 取不到数据时不能再挂着「— / 未检测到 / 检测中…」那几个初始占位：
// 那会让人以为「Tailscale 没开」，其实是这一刻根本没拿到数据。写成失败态 + 点一下重试。
const NET_FAIL_TIP = '读取失败 · 点这里重试';
function netFailRows() {
  return ['#urlLocal', '#urlLan', '#urlHttps', '#urlTs', '#tsPeers', '#tsFrom', '#discState', '#urlTunnel', '#urlTs2'];
}
function netFail() {
  netFailRows().forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.textContent = NET_FAIL_TIP;
    el.style.color = 'var(--danger)';
    el.dataset.url = '';
    el.title = '没拿到服务端的网络信息：可能那一刻请求失败了，或者页面断线了';
    el.onclick = () => {
      el.textContent = '正在重新读取…';
      el.style.color = 'var(--sub)';
      loadNet();
    };
  });
}
async function loadNet() {
  try {
    const n = await api('GET', '/api/net');
    if (!n || !n.local) return netFail();
    netFailRows().forEach((sel) => {
      const el = $(sel);
      if (el) { el.onclick = null; el.title = ''; }
    });
    $('#urlLocal').textContent = n.local;
    $('#urlLocal').dataset.url = n.local;
    const lan = (n.lan || [])[0];
    if (lan) {
      $('#urlLan').textContent = lan.url; $('#urlLan').dataset.url = lan.url; $('#urlLan').classList.remove('dim');
    } else {
      $('#urlLan').textContent = '没找到局域网地址'; $('#urlLan').classList.add('dim'); delete $('#urlLan').dataset.url;
    }
    // 自发现：UDP 在监听就写上端口，没监听写清楚原因，不让它变成一句空话
    const dRow = $('#discState');
    if (dRow) {
      const d = n.discovery || {};
      if (d.listening) dRow.textContent = '开（UDP ' + d.port + '，收到 ' + (d.probes || 0) + ' 次问询）';
      else dRow.textContent = '未开启' + (d.err ? '（' + d.err + '）' : '');
    }
    // HTTPS：有证书才显示地址，没有就写清楚「未开启」，不做成死链
    const hs = n.https;
    const hRow = $('#urlHttps');
    if (hRow) {
      const hLan = hs && hs.on && (hs.lan || [])[0];
      if (hLan) { hRow.textContent = hLan.url; hRow.dataset.url = hLan.url; hRow.classList.remove('dim'); }
      else { hRow.textContent = '未开启（data/secrets/https 里没证书）'; hRow.classList.add('dim'); delete hRow.dataset.url; }
    }
    const ts = (n.ts || [])[0];
    if (ts) {
      $('#urlTs').textContent = ts.url; $('#urlTs').dataset.url = ts.url; $('#urlTs').classList.remove('dim');
    } else {
      $('#urlTs').textContent = '未检测到（还没装 Tailscale）'; $('#urlTs').classList.add('dim'); delete $('#urlTs').dataset.url;
    }
    const t2 = $('#urlTs2');
    if (t2) {
      if (ts) { t2.textContent = ts.url; t2.dataset.url = ts.url; t2.style.color = 'var(--accent)'; }
      else { t2.textContent = '（还没检测到 Tailscale 地址）'; delete t2.dataset.url; t2.style.color = 'var(--sub)'; }
    }
    // 手机连不上最常见的原因：手机根本没加入同一个 tailnet（只有这台电脑一台设备）
    const pe = $('#tsPeers');
    if (pe) {
      const t = n.tailscale;
      if (!t || !t.ok) {
        pe.textContent = '查不到 Tailscale 状态（可能没装或没登录）';
        pe.style.color = 'var(--sub)';
      } else {
        const online = (t.peers || []).filter((p) => p.online);
        if (!t.peers.length) {
          pe.innerHTML = '<span style="color:var(--warn)">只有这台电脑 1 台 —— 手机还没连上</span>';
        } else {
          pe.innerHTML = `${t.peers.length + 1} 台（在线 ${online.length + 1}）：这台电脑${t.peers.length ? ' · ' + t.peers.map((p) => esc(p.name) + (p.online ? '' : '（离线）')).join(' · ') : ''}`;
          pe.style.color = 'var(--ok)';
        }
      }
    }
    // 你这台设备：Tailscale 那几行只代表「服务器这台电脑」，手机上开着却显示未检测到就是这里缺一节
    const fr = $('#tsFrom');
    if (fr) {
      const c = n.client;
      fr.onclick = null; fr.title = '';
      if (!c) { fr.textContent = '—'; fr.style.color = 'var(--sub)'; }
      else if (c.kind === 'local') { fr.textContent = '本机（服务器这台电脑）'; fr.style.color = 'var(--sub)'; }
      else if (c.kind === 'computer') { fr.textContent = 'Tailscale：' + (c.name || c.ip) + '（就是这台服务器）'; fr.style.color = 'var(--ok)'; }
      else if (c.kind === 'lan') { fr.textContent = '同一 Wi-Fi（' + c.ip + '）'; fr.style.color = 'var(--ok)'; }
      else if (c.kind === 'tailscale') {
        fr.textContent = (c.name || c.ip) + '（' + (c.online ? '在线 · 同一个 tailnet' : '离线，连不上') + '）';
        fr.style.color = c.online ? 'var(--ok)' : 'var(--warn)';
      } else { fr.textContent = '公网 IP（' + c.ip + '，走的是隧道或转发）'; fr.style.color = 'var(--warn)'; }
    }
    // 手机免安装隧道（cloudflared 快速隧道）：手机上什么都不用装，浏览器打开一个 https 地址
    const tu = $('#urlTunnel');
    if (tu) {
      const t = n.tunnel || {};
      if (t.url) {
        tu.textContent = t.url;
        tu.dataset.url = t.url;
        if (!t.passSet) { tu.textContent = t.url + '（先设访问密码才会放行）'; tu.style.color = 'var(--danger)'; }
        else if (!t.alive) { tu.textContent = t.url + '（隧道没在运行，重新双击 bat）'; tu.style.color = 'var(--warn)'; }
        else tu.style.color = 'var(--accent)';
      } else {
        tu.textContent = t.alive ? '隧道在跑，但没读到地址，等 10 秒再刷新' : '未开启（双击项目里的「手机远程访问.bat」）';
        delete tu.dataset.url;
        tu.style.color = 'var(--sub)';
      }
    }
  } catch (e) { netFail(); }
}
/* 播放器接入：把 WebDAV 地址、账号和密码一次拼好，别让用户手抄 */
let DAV_INFO = null;
let DAV_NETS = [];
let DAV_PICK = '';
let DAV_SHOW_PASS = false;

function davSetState(txt, color) {
  const el = $('#davState');
  if (el) { el.textContent = txt; el.style.color = color || 'var(--sub)'; }
}
function davOptions(net) {
  const out = [];
  const lan = net && net.lan && net.lan[0];
  const ts = net && net.ts && net.ts[0];
  if (lan && lan.url) out.push({ key: 'lan', url: lan.url, label: '局域网 · ' + (lan.ip || lan.url) });
  if (ts && ts.url) out.push({ key: 'ts', url: ts.url, label: 'Tailscale · ' + (ts.ip || ts.url) });
  if (!out.length && net && net.local) out.push({ key: 'local', url: net.local, label: '本机 · ' + net.local });
  return out;
}
function davEndpoint() {
  const pick = DAV_NETS.find((x) => x.key === DAV_PICK) || DAV_NETS[0];
  if (!pick) return null;
  try {
    const u = new URL(pick.url);
    return { u, scheme: u.protocol.replace(':', ''), host: u.hostname, port: u.port || (u.protocol === 'https:' ? '443' : '80') };
  } catch (e) { return null; }
}
function davDeepLink(path) {
  const ep = davEndpoint();
  if (!ep || !DAV_INFO) return '';
  const i = DAV_INFO;
  const q = [
    'import=webdav',
    'name=115-yingshiku',
    'scheme=' + encodeURIComponent(ep.scheme),
    'host=' + encodeURIComponent(ep.host),
    'port=' + encodeURIComponent(ep.port),
    'username=' + encodeURIComponent(i.username || 'dav'),
    'password=' + encodeURIComponent(i.password || ''),
    'path=' + encodeURIComponent(path),
  ];
  return 'https://bmh.163.com/la/?' + q.join('&');
}
function davManual(path) {
  const ep = davEndpoint();
  if (!ep || !DAV_INFO) return '';
  const i = DAV_INFO;
  return ['名称：115影视库', '协议：' + ep.scheme.toUpperCase(), '地址：' + ep.host, '端口：' + ep.port,
    '用户名：' + (i.username || 'dav'), '密码：' + (i.password || ''), '路径：' + path].join('\n');
}
function davCopyText(v, okMsg) {
  const fail = () => toast('复制失败，长按选中再复制');
  const legacy = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = v; ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select(); ta.setSelectionRange(0, v.length);
      const ok = document.execCommand('copy');
      ta.remove();
      ok ? toast(okMsg) : fail();
    } catch (e) { fail(); }
  };
  if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
    navigator.clipboard.writeText(v).then(() => toast(okMsg)).catch(legacy);
  } else legacy();
}
function davApply() {
  const ep = davEndpoint();
  if (!ep) { davSetState('没读到可用地址', 'var(--danger)'); return; }
  const strm = ep.u.origin + '/strm';
  const origin = ep.u.origin + '/dav';
  const setUrl = (id, v) => { const el = $(id); if (el) { el.textContent = v; el.dataset.davUrl = v; } };
  setUrl('#davStrmUrl', strm);
  setUrl('#davOriginUrl', origin);
  $('#davUser').textContent = (DAV_INFO && DAV_INFO.username) || 'dav';
  $('#davPass').textContent = DAV_SHOW_PASS ? ((DAV_INFO && DAV_INFO.password) || '—') : '••••••';
  $('#davEye').textContent = DAV_SHOW_PASS ? '隐藏' : '显示';
  const link = davDeepLink('/strm');
  const manual = davManual('/strm');
  const pop = $('#davCopyPopcorn'); if (pop) pop.dataset.davValue = link;
  const man = $('#davCopyManual'); if (man) man.dataset.davValue = manual;
  const op = $('#davOpenPopcorn'); if (op) op.dataset.davValue = link;
  const tip = $('#davTip');
  if (tip) {
    tip.innerHTML = '爆米花优先用 <b>STRM 目录</b>：只扫小文本，不会反复遍历 115 目录，风控少很多；播放器不认 .strm 再用原片目录；爆米花有的版本不会带路径，看到路径空着就手填 /strm；点开没跳 App 就用「复制手动填写信息」照填。' +
      (link ? ' 这条链接含 WebDAV 密码，别发到群里。' : '');
  }
}
async function loadDavConfig() {
  if (!window.IS_OWNER || !$('#davGroup')) return;
  davSetState('读取中…', 'var(--sub)');
  try {
    const [info, net] = await Promise.all([api('GET', '/api/dav/info'), api('GET', '/api/net')]);
    if (!info || !info.ok) throw new Error((info && info.msg) || '读取失败');
    DAV_INFO = info;
    DAV_NETS = davOptions(net || {});
    if (!DAV_NETS.length) throw new Error('没找到可用地址');
    const here = location.hostname;
    const same = DAV_NETS.find((x) => x.url.indexOf('//' + here + ':') >= 0 || x.url.indexOf('//' + here + '/') >= 0);
    DAV_PICK = (same || DAV_NETS.find((x) => x.key === 'ts') || DAV_NETS.find((x) => x.key === 'lan') || DAV_NETS[0]).key;
    const sel = $('#davHostSel');
    if (sel) {
      sel.innerHTML = DAV_NETS.map((x) => `<option value="${esc(x.key)}">${esc(x.label)}</option>`).join('');
      sel.value = DAV_PICK;
    }
    const row = $('#davHostRow');
    if (row) row.style.display = DAV_NETS.length > 1 ? '' : 'none';
    davApply();
    davSetState('已读取', 'var(--ok)');
  } catch (e) {
    davSetState('读取失败', 'var(--danger)');
    toast('播放器配置读取失败：' + (e.message || '稍后再试'));
  }
}
$('#davHostSel').onchange = () => { DAV_PICK = $('#davHostSel').value; davApply(); };
$('#davEye').onclick = () => { DAV_SHOW_PASS = !DAV_SHOW_PASS; davApply(); };
$('#davCopyUser').onclick = () => davCopyText((DAV_INFO && DAV_INFO.username) || 'dav', '已复制用户名');
$('#davCopyPass').onclick = () => davCopyText((DAV_INFO && DAV_INFO.password) || '', '已复制密码，粘到密码栏就行');
$('#davCopyPopcorn').onclick = () => { const v = $('#davCopyPopcorn').dataset.davValue; if (v) davCopyText(v, '已复制爆米花一键链接'); };
$('#davCopyManual').onclick = () => { const v = $('#davCopyManual').dataset.davValue; if (v) davCopyText(v, '已复制手动填写信息'); };
$('#davOpenPopcorn').onclick = () => { const v = $('#davOpenPopcorn').dataset.davValue; if (v) window.open(v, '_blank', 'noopener'); };
if ($('#davOpenLog')) $('#davOpenLog').onclick = () => {
  PLY_FILTER = '';
  setLogKind('player');
  setSec('logs');
};
['#davStrmUrl', '#davOriginUrl'].forEach((sel) => {
  const el = $(sel);
  if (el) el.onclick = () => { const v = el.dataset.davUrl; if (v) davCopyText(v, '已复制：' + v); };
});

// 默认认为「远程」：没拿到网络范围前，宁可先低码率起播（本地会由 loadAccess 改成 true）
window.IS_LOCAL = false;

// 登录态 / 网络范围：原来 3 个地方各问一次，刷新一次页面要连读好几遍状态。
// 合并成同一个请求 + 60 秒缓存，前台刷新不再重复读。
let AUTH_S = null, AUTH_P = null, AUTH_AT = 0;
function getAuthState(force) {
  if (!force && AUTH_S && Date.now() - AUTH_AT < 60000) return Promise.resolve(AUTH_S);
  if (AUTH_P) return AUTH_P;
  AUTH_P = api('GET', '/api/auth/state').then((s) => {
    AUTH_S = s; AUTH_AT = Date.now(); AUTH_P = null;
    return s;
  }).catch((e) => { AUTH_P = null; throw e; });
  return AUTH_P;
}

async function loadAccess() {
  try {
    const s = await getAuthState();
    // 本机 = 同一个 Wi-Fi 里直连；远程（隧道/外网）就按低码率起播。
    // Tailscale 只有在双方 P2P 直连时才接近局域网；当前家里到服务器常常落到
    // 洛杉矶/纽伦堡中继，再按“本地”抢 4K 会一直停在 0:00。所以 tailscale
    // 一律按远程慢链路处理，先出画面、再交给 ABR 升档。
    window.IS_LOCAL = s.scope === 'local' || s.scope === 'lan';
    try { if (window.__tsHintCheck) window.__tsHintCheck(s); } catch (e) { /* 提示不影响主流程 */ }
    $('#passState').textContent = s.enabled ? '已开启' : '未设置';
    $('#passState').style.color = s.enabled ? 'var(--ok)' : 'var(--warn)';
    $('#accOff').style.display = s.enabled ? '' : 'none';
    // 浮动标签：字段名由 label 承担，placeholder 只留一个空格，免得标签和灰字叠在一起
    $('#accPass').placeholder = ' ';
    { const ap = $('#accPass'), al = ap && ap.parentNode.querySelector('label'); if (al) al.textContent = s.enabled ? '新密码（≥6 位）' : '设置访问密码（≥6 位）'; }
    const scopeName = { local: '本机', lan: '局域网', tailscale: 'Tailscale（外网可用）', public: '公网（已拦截）' }[s.scope] || s.scope || '—';
    if ($('#secScope')) {
      $('#secScope').textContent = scopeName + (s.https ? ' · HTTPS 加密' : ' · HTTP 未加密');
      $('#secScope').style.color = s.scope === 'public' ? 'var(--danger)' : (s.scope === 'tailscale' ? 'var(--accent)' : 'var(--sub)');
    }
    if ($('#secTip')) {
      $('#secTip').innerHTML = s.enabled
        ? '公网 IP 默认<b>直接拒绝</b>；当前只允许本机、局域网、Tailscale。密码用 scrypt 加盐存储，连错 5 次锁 10 分钟。'
        : '<span style="color:var(--warn)">建议设置访问密码</span>：现在同一 Wi-Fi 或 Tailscale 里的设备不用密码就能进。公网 IP 仍会被直接拒绝。';
    }
  } catch (e) { /* 忽略 */ }
}
$('#setDrawer').addEventListener('click', (e) => {
  const el = e.target.closest('[data-copy]');
  if (!el) return;
  const url = el.dataset.url || el.textContent;
  if (!/^http/.test(url) || !navigator.clipboard) return;
  navigator.clipboard.writeText(url).then(() => toast('已复制 ' + url)).catch(() => {});
});
$('#accSave').onclick = async () => {
  const p = $('#accPass').value.trim();
  if (p.length < 6) { toast('至少 6 位，建议字母+数字'); return; }
  const r = await api('POST', '/api/access', { password: p });
  toast(r.ok ? '密码已保存，之后从外面访问要输这个' : ('失败：' + (r.msg || '')));
  if (r.ok) { $('#accPass').value = ''; loadAccess(); }
};
$('#accOff').onclick = async () => {
  if (!confirm('关闭访问密码？关掉之后，任何能连到这台机器的人都能直接打开。')) return;
  const r = await api('POST', '/api/access', { disable: true });
  toast(r.ok ? '已关闭访问密码' : '失败');
  loadAccess();
};
$('#setJump').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.v) {
    if (b.dataset.v === document.body.dataset.v) { closeSet(); return; }
    closeSetSilent();
    switchView(b.dataset.v, false, { noPush: true });
    return;
  }
  const el = document.getElementById(b.dataset.go);
  if (!el) { toast('这一项已经移到别处了'); return; }
  const flash = () => {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1500);
  };
  // 「容量守则 / 重复检测」等卡片已经搬进设置抽屉，
  // 必须先把抽屉和对应分区打开再滚，否则点了像没反应
  if (el.closest('#setDrawer')) {
    const g = el.closest('.dgroup[data-sec]');
    openSet();
    if (g) setSec(g.dataset.sec);
    setTimeout(flash, 120);
    return;
  }
  // 目标卡片可能在别的分区，先切过去再滚（复用当前这条历史，避免 closeSet 的 back 把新页拽回去）
  const v = (el.closest('[data-view]') || {}).dataset;
  if (v && v.view && v.view !== document.body.dataset.v) {
    closeSetSilent();
    switchView(v.view, false, { noPush: true });
  } else {
    closeSet();
  }
  setTimeout(flash, 180);
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSet(); closeQrLogin(); }
  if (e.key === '/' && document.activeElement !== $('#q')) {
    e.preventDefault();
    // 在影视库里 / 就是「筛库」，不再把人莫名切到找片区
    if (['sub', 'me'].includes(document.body.dataset.v)) switchView('lib', false);
    setTimeout(() => $('#q').focus(), 60);
  }
});

applyTheme(); applyFs(); applySync();
loadAccess().catch(() => {});      // 先问一次「你在本机还是远程」，决定播放起播码率

/* ---------------- 影视库批量操作 ---------------- */
let libSel = new Set();
let libIsTrash = false;
function updateBulk() {
  const lib = $('#library');
  if (!lib) return;
  const boxes = lib.querySelectorAll('input.lib-row-check');
  const ids = new Set([...boxes].map((c) => c.dataset.i));
  libSel.forEach((id) => { if (!ids.has(id)) libSel.delete(id); });
  const n = libSel.size;
  $('#bulkCnt').textContent = `已选 ${n} 项`;
  $('#bulkbar').classList.toggle('on', n > 0);
  $('#bulkAll').checked = n > 0 && boxes.length > 0 && n === boxes.length;
  $('#bulkDel').style.display = libIsTrash ? 'none' : '';
  $('#bulkPurge').style.display = libIsTrash ? '' : 'none';
  $('#bulkDelUndo').style.display = libIsTrash ? '' : 'none';
  // 回收站里的条目已经不在库里，收藏/取消收藏没有意义
  $('#bulkStar').style.display = libIsTrash ? 'none' : '';
  $('#bulkUnstar').style.display = libIsTrash ? 'none' : '';
}
async function bulkAct(kind, on) {
  const ids = [...libSel];
  if (!ids.length) return;
  const hasPrivate = ids.some((id) => {
    const it = (LIB.items || []).concat(LIB.trash || []).find((x) => x.id === id);
    return !!(it && it.private);
  });
  if ((kind === 'del' || kind === 'purge') && !confirm(
    `确定${kind === 'purge' ? '彻底删除' : '移回收站'}选中的 ${ids.length} 项？`
    + (hasPrivate ? `\n其中包含私人影片：${kind === 'purge' ? '彻底删除' : '移入回收站'}后也只有你能看到，管理员和其他成员都看不到。` : '')
  )) return;
  let ok = 0;
  for (const id of ids) {
    const it = (LIB.items || []).concat(LIB.trash || []).find((x) => x.id === id);
    const name = it ? it.name : '', dir = it ? it.dir : '';
    let r = null;
    if (kind === 'star') r = await api('POST', '/api/star', { id, name, dir, on });
    else if (kind === 'del') r = await api('POST', '/api/file/delete', { id, dir, name });
    else if (kind === 'purge') r = await api('POST', '/api/file/purge', { id, name });
    else if (kind === 'restore') r = await api('POST', '/api/file/restore', { id, dir, name });
    if (r && r.ok) ok++;
  }
  toast(`已处理 ${ok} 项`);
  libSel.clear();
  if (kind === 'del' || kind === 'purge') ids.forEach((id) => dropLibraryItem(id));
  loadLibrary(false, true);
}
$('#bulkAll').onchange = () => {
  const on = $('#bulkAll').checked;
  $('#library').querySelectorAll('input.lib-row-check').forEach((c) => { c.checked = on; if (on) libSel.add(c.dataset.i); else libSel.delete(c.dataset.i); });
  updateBulk();
};
$('#bulkClear').onclick = () => { libSel.clear(); updateBulk(); renderLibrary(); };
$('#bulkStar').onclick = () => bulkAct('star', true);
$('#bulkUnstar').onclick = () => bulkAct('star', false);
$('#bulkDel').onclick = () => bulkAct('del');
$('#bulkPurge').onclick = () => bulkAct('purge');
$('#bulkDelUndo').onclick = () => bulkAct('restore');

/* ---------------- 订阅更新通知 ---------------- */
// 有新版本时也走这个小铃铛：没提示的话，铃铛只看追更就浪费了。
function updSeenVer() { try { return localStorage.getItem('wb-upd-seen') || ''; } catch (e) { return ''; } }
async function updNotify() {
  if (!window.IS_OWNER) return null;   // 更新是超级管理员的事，成员看到也点不动
  try {
    const n = await api('GET', '/api/update/notify', null, { noRetry: true, timeoutMs: 8000 });
    return n && n.ok ? n : null;
  } catch (e) { return null; }
}
function updUnread(up) {
  return !!(up && up.hasUpdate && up.latest && updSeenVer() !== up.latest);
}
function updItemHtml(up) {
  if (!up || !up.hasUpdate) return '';
  return `<div class="np-item upd-item ${updUnread(up) ? 'unread' : ''}" data-upd="1">
      <div class="nt">发现新版本 ${esc(up.latest)} → 点这里去更新</div>
      <div class="nm">${esc(up.notes || '自动下载、校验、替换，重启后生效，不动你的账号和观看记录')}</div>
      <div class="ntime">当前 ${esc(up.current || '')}</div>
    </div>`;
}
function updBindItem(list, up) {
  const el = list.querySelector('.upd-item');
  if (!el || !up) return;
  el.onclick = async () => {
    try { localStorage.setItem('wb-upd-seen', up.latest); } catch (e) { /* 忽略 */ }
    try { UPD.autoTried = true; } catch (e) { /* 忽略 */ }   // 免得开设置时又自动查一次
    el.classList.add('clicking');
    await new Promise((r) => setTimeout(r, 150));
    // 关面板但不改浏览器历史：紧接着要开设置抽屉
    notifClose(true);
    openSet();
    setSec('ovw', '#updGroup');
    setTimeout(() => { try { updCheck(true); } catch (e) { /* 忽略 */ } }, 260);
    loadNotifications();
  };
}

async function loadNotifications() {
  try {
    const [n, up] = await Promise.all([api('GET', '/api/notifications'), updNotify()]);
    const u = (n.unread || 0) + (updUnread(up) ? 1 : 0);
    $('#notifBtn').classList.toggle('has', u > 0);
    $('#vnNotif').textContent = u > 99 ? '99+' : u;
    const list = $('#notifList');
    if (!list) return;
    const upHtml = updItemHtml(up);
    if (!n.items.length && !upHtml) { list.innerHTML = '<div class="np-empty">还没有更新通知。<br>订阅的剧出了新集会在这里提醒你。</div>'; return; }
    // 同一部剧同一集可能被反复检出，列表里只留最新一条，别刷屏
    const seen = new Set();
    const items = (n.items || []).filter((x) => {
      const k = String(x.title) + '#' + String(x.latest);
      if (seen.has(k)) return false;
      seen.add(k); return true;
    });
    list.innerHTML = upHtml + items.map((x) => `<div class="np-item ${x.read ? '' : 'unread'}" data-id="${esc(x.id)}">
      <div class="nt">${esc(x.title)} → 第 ${x.latest} 集${x.type === 'downloading' ? '（已自动下载）' : '（待你确认）'}</div>
      <div class="nm">${esc(x.foundTitle || x.msg || '')}</div>
      <div class="ntime">${agoTxt(x.at)}</div>
    </div>`).join('');
    updBindItem(list, up);
    list.querySelectorAll('.np-item[data-id]').forEach((it) => {
      it.onclick = async () => {
        if (it.dataset.busy) return;
        it.dataset.busy = '1';
        // 先给这一条播一下点击反馈，再标已读、跳追更；只点铃铛不会走到这里
        it.classList.add('clicking');
        await new Promise((r) => setTimeout(r, 170));
        try { await api('POST', '/api/notifications/read', { id: it.dataset.id }); } catch (e) {}
        it.classList.remove('unread');
        it.classList.add('read-flash');
        await new Promise((r) => setTimeout(r, 220));
        // 用 silent 关面板：这里紧接着要切到追更页，不能再让 history.back() 把视图拽回影视库
        notifClose(true);
        switchView('sub', false, { noPush: true });
        loadNotifications();
        loadSubs();
      };
    });
  } catch (e) {}
}
function notifClose(silent) {
  const p = $('#notifPanel');
  if (p) p.classList.remove('on');
  const m = $('#notifMask');
  if (m) m.classList.remove('on');
  if (silent === true) {
    // 只关掉面板，不动浏览器历史（点消息后马上切页时用）；
    // 但要把当前这条历史里的 notif 标记清掉，否则返回/刷新会以为面板还开着。
    const i = hubLayers.lastIndexOf('notif');
    if (i >= 0) hubLayers.splice(i, 1);
    try { if (history.state && history.state.hub === 'notif') history.replaceState(null, '', location.href); } catch (e) { /* 忽略 */ }
    return;
  }
  hubPop('notif');
}
$('#notifBtn').onclick = (e) => {
  e.stopPropagation();
  const btn = $('#notifBtn');
  // 铃铛本身的按压反馈；这里只开关面板，不标已读
  if (btn) {
    btn.classList.remove('clicked');
    void btn.offsetWidth;
    btn.classList.add('clicked');
    setTimeout(() => btn.classList.remove('clicked'), 380);
  }
  const p = $('#notifPanel');
  const m = $('#notifMask');
  const on = p.classList.toggle('on');
  if (m) m.classList.toggle('on', on);
  if (on) { loadNotifications(); hubPush('notif'); }
  else hubPop('notif');
};
// 绑定事件会把 event 传进来，必须用箭头函数，别让 notifClose 把事件对象当成 silent
if ($('#notifMask')) $('#notifMask').onclick = () => notifClose();
$('#notifAll').onclick = async () => {
  try { const up = await updNotify(); if (up && up.latest) localStorage.setItem('wb-upd-seen', up.latest); } catch (e) { /* 忽略 */ }
  await api('POST', '/api/notifications/read', {});
  loadNotifications();
};
document.addEventListener('click', (e) => {
  const p = $('#notifPanel');
  if (!p.classList.contains('on')) return;
  if (p.contains(e.target) || e.target === $('#notifBtn') || e.target.closest('#notifMask')) return;
  notifClose();
});
let notifLast = 0, notifInit = false;
async function notifPoll() {
  try {
    const [n, up] = await Promise.all([api('GET', '/api/notifications'), updNotify()]);
    const u = (n.unread || 0) + (updUnread(up) ? 1 : 0);
    $('#notifBtn').classList.toggle('has', u > 0);
    $('#vnNotif').textContent = u > 99 ? '99+' : u;
    if (notifInit && u > notifLast && 'Notification' in window && Notification.permission === 'granted') {
      // 有新版本时优先报版本，别让追更消息把更新提示盖住
      if (updUnread(up)) new Notification('115 影视库助手有新版本', { body: '发现 ' + up.latest + '，点铃铛就能去更新' });
      else {
        const top = (n.items || [])[0];
        if (top) new Notification('115 影视库助手', { body: `${top.title} 更新到第 ${top.latest} 集` });
      }
    }
    notifLast = u;
    notifInit = true;
  } catch (e) {}
}
$('#notifBtn').addEventListener('click', () => {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
});
setInterval(notifPoll, 30000);
notifPoll();

/* ---------------- 第二片源管理 ---------------- */
/* ---------------- 边缘加速 ---------------- */
async function loadEdge() {
  // 秒播直连依赖浏览器原生 HLS：iPhone/iPad/Mac Safari 能用；桌面 Edge/国产浏览器
  // 就算选了也会被 preferredMode 回落成兼容/原画，是个「点了没用」的假选项。
  // 这类设备把选项藏起来，别让人以为点一下会更快；能用的设备原样保留。
  try {
    const directOpt = document.querySelector('#playModeSel option[value="direct"]');
    if (directOpt) {
      const nativeOk = canNativeHls();
      directOpt.hidden = !nativeOk;
      directOpt.disabled = !nativeOk;
      if (!nativeOk && playModePref() === 'direct') setPlayModePref('');
    }
  } catch (e) { /* 忽略 */ }
  if (!window.IS_OWNER) return;
  try {
    const r = await api('GET', '/api/edge');
    if (!r.ok) return;
    $('#edgeBase').value = r.base || '';
    window.EDGE_ON = !!r.active;
    if (r.base) window.EDGE_BASE = String(r.base).replace(/\/+$/, '');
    $('#edgeState').textContent = r.active ? '已开启' : '未开启';
    $('#edgeState').style.color = r.active ? 'var(--ok)' : 'var(--sub)';
    const sel = $('#playModeSel');
    if (sel) {
      sel.value = playModePref() || '';
      sel.onchange = () => {
        setPlayModePref(sel.value);
        window.__pAutoProxy = false; window.__pTriedDirect = false;
        toast(sel.value === 'proxy' ? '默认改为兼容线路' : (sel.value === 'direct' ? '默认改为秒播直连' : '默认改为自动选择'));
      };
    }
  } catch (e) { /* 忽略 */ }
}
$('#edgeSave').onclick = async () => {
  const base = $('#edgeBase').value.trim();
  const r = await api('POST', '/api/edge', { base });
  if (r.ok) { toast(base ? '已开启边缘加速' : '已关闭边缘加速'); loadEdge(); } else toast(r.msg || '保存失败');
};
$('#edgeTest').onclick = async () => {
  const b = $('#edgeTest');
  b.disabled = true; b.textContent = '测试中…';
  const r = await api('POST', '/api/edge/test', {});
  b.disabled = false; b.textContent = '测试';
  toast(r.ok ? (r.msg || '边缘在线') : (r.msg || '连不上'));
};
$('#edgeCookie').onclick = async () => {
  const r = await api('GET', '/api/edge/cookie');
  if (!r.ok) { toast(r.msg || '读取失败'); return; }
  try {
    await navigator.clipboard.writeText(r.cookie);
    toast('Cookie 已复制，粘到 Worker 的 COOKIE 变量里（保密）');
  } catch (e) {
    window.prompt('复制下面这串，粘到 Worker 的 COOKIE 变量：', r.cookie);
  }
};

/* ---------------- 设置分区导航 ---------------- */
// 一级分区：概览 / 媒体库 / 找片与刮削 / 账号与权限 / 访问与安全 / 日志
// 日志不再藏进「高级设置」，账号筛选（看全部 / 看某个号）就在日志页第一行
const SET_SECS = ['ovw', 'lib', 'media', 'acct', 'dav', 'logs'];
const SET_SEC_OLD = { basic: 'ovw', media: 'media', acct: 'acct', adv: 'acct', net: 'acct', acc: 'acct', player: 'dav', webdav: 'dav', tools: 'logs', logs: 'logs' };
let CUR_SEC = 'ovw';
try {
  const last = localStorage.getItem('wb-set-sec');
  if (last) CUR_SEC = SET_SECS.includes(last) ? last : (SET_SEC_OLD[last] || 'ovw');
} catch (e) { /* 忽略 */ }
function paintOverview() {
  const pick = (id) => { const el = $('#' + id); return el ? (el.textContent || '').trim() : ''; };
  const set = (id, v) => { const el = $('#' + id); if (el && v) el.textContent = v; };
  set('ovw115', pick('d115txt'));
  const cache = pick('storageTotal');
  // 存储接口还没回来时保持「读取中…」，不要先写一条杠；drawStorage 回来会再刷一次。
  set('ovwCache', cache && cache !== '读取中…' ? cache : '读取中…');
}
function applySetSec() {
  if (!SET_SECS.includes(CUR_SEC)) CUR_SEC = 'ovw';
  // 没有权限的分区连标签都不显示，避免“点进去全是空的”或看到不该看的系统项。
  const canSee = {
    ovw: true,
    lib: !!window.IS_OWNER,
    media: !!window.IS_OWNER,
    acct: !!window.IS_OWNER,
    dav: !!window.IS_OWNER,
    logs: !!window.IS_ADMIN,
  };
  if (!canSee[CUR_SEC]) CUR_SEC = window.IS_ADMIN ? 'logs' : 'ovw';
  document.querySelectorAll('#setNav button[data-sec]').forEach((b) => {
    b.style.display = canSee[b.dataset.sec] ? '' : 'none';
    b.classList.toggle('on', b.dataset.sec === CUR_SEC);
  });
  document.querySelectorAll('.dbody > .dgroup[data-sec]').forEach((g) => {
    const noAdmin = g.getAttribute('data-noAdmin') === '1' && !window.IS_ADMIN;
    const noOwner = g.getAttribute('data-noOwner') === '1' && !window.IS_OWNER;
    g.style.display = ((g.dataset.sec === CUR_SEC) && !noAdmin && !noOwner) ? '' : 'none';
    g.querySelectorAll('[data-noOwner]').forEach((el) => {
      el.style.display = window.IS_OWNER ? '' : 'none';
    });
  });
  try { localStorage.setItem('wb-set-sec', CUR_SEC); } catch (e) {}
  // 账号日志 / 系统日志的切换放在「日志」页里面，不再挂在标签行上
  const lk = $('#logKinds');
  if (lk) {
    lk.hidden = !(CUR_SEC === 'logs' && canSee.logs);
    const sysTab = $('#logSysTab');
    if (sysTab) sysTab.style.display = window.IS_OWNER ? '' : 'none';
  }
  paintTabPills();
  // 概览里的「日志 / 运行统计 / 源健康」是管理员才有的排查入口，普通成员不显示
  document.querySelectorAll('#ovwGroup [data-jump]').forEach((b) => {
    b.style.display = window.IS_ADMIN ? '' : 'none';
  });
  if (CUR_SEC === 'ovw') { paintOverview(); setTimeout(maybeAutoCheckUpdate, 400); }
}
let OPS_LAST = 0;
function ensureOps() {
  if (Date.now() - OPS_LAST < 30000) return;
  OPS_LAST = Date.now();
  try { loadOps(); } catch (e) { /* 忽略 */ }
}
let STORAGE_LAST = 0;
function ensureStorage() {
  if (Date.now() - STORAGE_LAST < 30000) return;
  STORAGE_LAST = Date.now();
  try { loadStorage(); } catch (e) { /* 忽略 */ }
}
function setSec(sec, focusSel) {
  // 老的深链还在传 basic/adv/net/tools，统一换算到新分区
  if (SET_SEC_OLD[sec]) sec = SET_SEC_OLD[sec];
  if (!SET_SECS.includes(sec)) return;
  CUR_SEC = sec; applySetSec();
  const groups = [...document.querySelectorAll('.dbody > .dgroup[data-sec]')].filter((g) => g.style.display !== 'none');
  replayPaneSwap(groups[0]);
  const body = document.querySelector('.dbody'); if (body) body.scrollTop = 0;
  if (sec === 'logs') { loadTools(); loadLogs(); }
  if (sec === 'dav') loadDavConfig();
  if (sec === 'ovw') paintOverview();
  if (sec === 'acct') ensureOps();
  if (sec === 'lib') ensureStorage();
  if (focusSel) setTimeout(() => { const el = $(focusSel); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
}
// 概览里的「看日志 / 运行统计 / 源健康」：切到日志分区再滚到对应卡片
document.querySelectorAll('#ovwGroup [data-jump]').forEach((b) => {
  b.onclick = () => {
    const target = b.dataset.jump === 'logs-src' ? '#srcHealth' : (b.dataset.jump === 'logs-diagnose' ? '#toolsGroup' : '#logsGroup');
    setSec('logs');
    setTimeout(() => { const el = $(target); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 120);
  };
});
$('#setNav').onclick = (e) => { const b = e.target.closest('button[data-sec]'); if (b) setSec(b.dataset.sec); };
applySetSec();

/* ---------------- 在线更新（超级管理员） ---------------- */
// 一条路走完：检查 → 下载 → 校验就绪 → 点一下重启。用户不用管压缩包、路径、命令。
const UPD = { timer: null, autoTried: false, mode: 'idle', latest: '' };

// 更新完成后 /api/update/state 会一直带着 applied。以前每次打开页面看到 applied 就 reload，
// 结果更新完的页面自己把自己刷成了死循环。这里按版本记一次：同一个版本只允许自动刷一次。
function updAppliedSeen(version) {
  const v = String(version || '');
  if (!v) return true;                       // 没版本号就不刷，宁可让用户手动刷新
  const key = 'hub115:upd-applied:' + v;
  try {
    if (localStorage.getItem(key) === '1') return true;
    localStorage.setItem(key, '1');
    return false;
  } catch (e) {
    // 隐私模式/存储被禁时用 window.name 兜底；连这个也写不了就干脆不刷，绝不死循环
    try {
      if (String(window.name || '').indexOf(key) >= 0) return true;
      window.name = (window.name ? window.name + '|' : '') + key;
      return false;
    } catch (e2) { return true; }
  }
}

// 2.1.10 > 2.1.9：按段比数字，本地和服务端都要同一个口径，免得两边说的不一样
function updCmp(a, b) {
  const sp = (v) => String(v || '0').trim().replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const x = sp(a), y = sp(b), n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) { const l = x[i] || 0, r = y[i] || 0; if (l !== r) return l > r ? 1 : -1; }
  return 0;
}

function updPaint(s) {
  const cur = $('#updCur'), st = $('#updState'), go = $('#updGo'), tip = $('#updTip');
  if (!st) return;
  if (cur) cur.textContent = (s && s.current) || '—';
  // 下载那条只认服务端给的百分比；没有进度就整条藏起来，不做“假装在走”的动画
  const ubar = $('#updBar');
  const paintBar = (pct) => {
    if (!ubar) return;
    if (pct == null) { ubar.hidden = true; return; }
    ubar.hidden = false;
    const fill = ubar.firstElementChild;
    if (fill) fill.style.width = Math.max(0, Math.min(100, Number(pct) || 0)) + '%';
  };
  const p = (s && s.progress) || {};
  if (p.phase === 'downloading') {
    st.textContent = '正在下载 ' + (p.percent || 0) + '%';
    paintBar(p.percent || 0);
    if (tip) tip.textContent = p.msg || '下载中，别关这个页面就行。';
    if (go) go.style.display = 'none';
    return;
  }
  if (p.phase === 'staging') {
    st.textContent = '正在解压校验…';
    paintBar(100);
    return;
  }
  paintBar(null);
  if (p.phase === 'error') {
    st.textContent = '下载失败';
    if (go) { go.style.display = ''; go.textContent = '重试下载'; go.dataset.mode = 'download'; }
    if (tip) tip.textContent = (p.msg ? p.msg + '　' : '') + '点“重试下载”再来一次。';
    return;
  }
  if (s && s.canApply && s.latest) {
    st.textContent = '新版本 ' + s.latest + ' 已就绪';
    if (go) { go.style.display = ''; go.textContent = '立即重启并更新'; go.dataset.mode = 'apply'; }
    if (tip) tip.textContent = '已下载并校验通过。点“立即重启并更新”，服务会重启一次，十几秒后页面自动刷新。';
    return;
  }
  // 只有「清单版本比本地高」才算有新版本；本地比清单新（自己刚升过）时不能喊“发现新版本”，
  // 否则会显示成「当前 2.1.4 / 发现新版本 2.1.2」，点下载又什么都不做。
  const hasUp = s && s.latest ? (typeof s.hasUpdate === 'boolean' ? s.hasUpdate : updCmp(s.latest, s.current) > 0) : false;
  if (s && s.latest && hasUp) {
    st.textContent = '发现新版本 ' + s.latest;
    if (go) { go.style.display = ''; go.textContent = '下载更新'; go.dataset.mode = 'download'; }
    if (tip) tip.textContent = (s.notes ? s.notes.replace(/\s*包大小约[^。；]*[。；]?/g, '') + '　' : '') +
      '包大小约 ' + Math.round((s.size || 0) / 1048576) + ' MB。点“下载更新”，下完会出现“立即重启并更新”。';
    return;
  }
  if (s && s.latest) {
    st.textContent = '已是最新';
    if (go) go.style.display = 'none';
    if (tip) tip.textContent = '当前 ' + (s.current || '—') + ' 就是最新版。出了新版本这里会直接给出“下载更新”。';
    return;
  }
  if (s && s.error) {
    st.textContent = '检查失败';
    if (tip) tip.textContent = s.error + '（不影响使用，稍后再点一次）';
    return;
  }
  st.textContent = '还没检查';
}

function updStopPoll() {
  if (UPD.timer) { clearInterval(UPD.timer); UPD.timer = null; }
}

async function updPoll() {
  const r = await api('GET', '/api/update/state', null, { noRetry: true, timeoutMs: 20000 });
  if (r && r.ok) {
    updPaint(r);
    if (r.applied && !updAppliedSeen(r.applied.version)) {
      // applied 是历史记录，不是“每次打开都要再刷一次”的信号
      location.reload();
      return;
    }
    if (r.canApply) updStopPoll();            // 已经就绪，别再刷了
    if (r.progress && r.progress.phase === 'error') updStopPoll();
  }
}

async function updCheck(force, silent) {
  const st = $('#updState');
  if (st && !silent) st.textContent = '正在检查…';
  const r = await api('POST', '/api/update/check', { force: !!force }, { noRetry: true, timeoutMs: 25000 });
  if (!r || r.ok === false) {
    if (!silent && st) st.textContent = '检查失败';
    const tip = $('#updTip');
    if (!silent && tip) tip.textContent = (r && r.msg) || '检查失败，稍后再试';
    return r;
  }
  UPD.latest = r.latest || '';
  updPaint({ current: r.current, latest: r.latest, hasUpdate: !!r.hasUpdate, notes: r.notes, size: r.size, canApply: false, error: '' });
  // 检查结果只有“版本号”，装没装好要看 state（包已下载完时这里要变成“立即重启并更新”）
  updPoll().catch(() => {});
  return r;
}

async function updDownload() {
  const r = await api('POST', '/api/update/download', {}, { noRetry: true, timeoutMs: 20000 });
  if (!r || r.ok === false) { toast((r && r.msg) || '下载没能开始'); return; }
  const go = $('#updGo');
  if (go) go.style.display = 'none';
  updStopPoll();
  UPD.timer = setInterval(() => { updPoll().catch(() => {}); }, 900);
  updPoll().catch(() => {});
}

async function updApply() {
  if (!window.confirm('现在重启服务并更新？正在看片的话会被打断，可以先选“取消”，下次再更新。')) return;
  const st = $('#updState'), tip = $('#updTip'), go = $('#updGo');
  if (st) st.textContent = '正在更新…';
  if (tip) tip.textContent = '服务马上会重启一次，页面自己会刷新，别关浏览器。';
  if (go) go.style.display = 'none';
  // 先记下“现在”的版本：重启期间旧进程可能还会应答，不能拿空值做比较，否则会立刻刷回旧页面
  let before = '';
  try { const v = await api('GET', '/api/version', null, { noRetry: true, timeoutMs: 4000 }); before = (v && v.version) || ''; } catch (e) { /* 记不到就退化成只看服务是否恢复 */ }
  const r = await api('POST', '/api/update/apply', {}, { noRetry: true, timeoutMs: 60000 });
  if (!r || r.ok === false) {
    if (st) st.textContent = '更新失败';
    if (tip) tip.textContent = (r && r.msg) || '更新失败，旧文件已备份在 _update_backup 里';
    return;
  }
  // 等新版起来：版本号变了就刷新页面
  let n = 0;
  const wait = setInterval(async () => {
    n++;
    try {
      const v = await api('GET', '/api/version', null, { noRetry: true, timeoutMs: 4000 });
      if (v && v.ok && v.version && before && v.version !== before) {
        clearInterval(wait);
        updAppliedSeen(v.version);   // 先记账再刷新，新页面不会再因为 applied 刷第二次
        location.reload();
        return;
      }
      if (v && v.ok && v.version && !before && n > 4) {
        clearInterval(wait);
        updAppliedSeen(v.version);
        location.reload();
        return;
      }
    } catch (e) { /* 重启中连不上是正常的 */ }
    if (n > 100) { clearInterval(wait); if (st) st.textContent = '已更新，请手动刷新页面'; }
  }, 1500);
}

// 打开设置概览时静默查一次（服务端有 6 小时缓存，不会每次都打网络）。只给超级管理员。
function maybeAutoCheckUpdate() {
  try {
    if (!window.IS_OWNER || UPD.autoTried) return;
    UPD.autoTried = true;
    updPoll().catch(() => {});
    updCheck(false, true).catch(() => {});
  } catch (e) { /* 更新模块还没就绪就算了 */ }
}

function initUpdate() {
  const chk = $('#updCheck'), go = $('#updGo');
  if (chk) chk.onclick = () => updCheck(true);
  if (go) {
    go.onclick = () => {
      if (go.dataset.mode === 'apply') return updApply();
      return updDownload();
    };
  }
  // 当前版本不依赖管理员权限，先填上；更新检查仍只给超级管理员跑。
  api('GET', '/api/version', null, { noRetry: true, timeoutMs: 8000 })
    .then((v) => { const cur = $('#updCur'); if (cur && v && v.version) cur.textContent = v.version; })
    .catch(() => {});
  if (!window.IS_OWNER) return;
  updPoll().catch(() => {});
}
initUpdate();

/* ---------------- 字幕自动补全：开关 + 队列状态 ---------------- */
function paintSubq(s) {
  if (!s || !s.ok) return;
  const on = !!s.enabled;
  document.querySelectorAll('#segSubq button').forEach((b) => {
    const v = b.dataset.v === '1';
    b.classList.toggle('on', v === on);
    b.setAttribute('aria-pressed', v === on ? 'true' : 'false');
  });
  const el = $('#subqState'), tip = $('#subqTip');
  if (el) {
    const gq = Number(s.guardQueued) || 0;
    el.textContent = !on
      ? '已关，不自动找'
      : (s.running ? '正在跑：还剩 ' + s.queue + ' 部' : (s.queue ? '排队 ' + s.queue + ' 部' : '空闲')) +
        ' · 今日 ' + s.used + '/' + s.dailyLimit + ' · 成功 ' + s.okCount + ' 失败 ' + s.failCount +
        (gq ? ' · 剧集待补 ' + gq + ' 集' : '');
  }
  if (tip && (s.guardLast || s.last)) tip.textContent = s.guardPaused ? ('字幕识别暂停中：' + (s.guardLast || '连续失败')) : (s.guardLast || s.last);
}
let SUBQ_BUSY = false;
async function refreshSubq() {
  if (!window.IS_OWNER || SUBQ_BUSY) return;
  SUBQ_BUSY = true;
  try { paintSubq(await api('GET', '/api/subtitle/queue', null, { noRetry: true, timeoutMs: 8000 })); }
  catch (e) { /* 后端没起来就算了 */ }
  finally { SUBQ_BUSY = false; }
}
function initSubq() {
  // 绑定不依赖登录态：IS_OWNER 是异步拿到的，早退会让按钮永远没反应
  document.querySelectorAll('#segSubq button').forEach((b) => {
    b.onclick = async () => {
      try { paintSubq(await api('POST', '/api/subtitle/queue', { action: 'toggle', enabled: b.dataset.v === '1' })); }
      catch (e) { toast('这个操作没成功，等会儿再试'); }
    };
  });
  const fill = $('#subqFill');
  if (fill) fill.onclick = async () => {
    fill.disabled = true;
    try { paintSubq(await api('POST', '/api/subtitle/queue', { action: 'backfill', limit: 20 }, { timeoutMs: 20000 })); toast('已排队，后台一部一部找'); }
    catch (e) { toast('排队没成功，等会儿再试'); }
    finally { fill.disabled = false; }
  };
  refreshSubq();
  const setBtn = $('#setBtn');
  if (setBtn) setBtn.addEventListener('click', () => setTimeout(refreshSubq, 300));
  setInterval(() => { const d = $('#setDrawer'); if (!d || !d.classList.contains('on')) return; refreshSubq(); }, 5000);
}
initSubq();

/* ---------------- 待审批账号：不用打开设置也能看到 ---------------- */
let PENDING_N = 0, PENDING_SEEN = false;
async function refreshPending(state, force) {
  let s = state;
  if (!s) { try { s = await getAuthState(force); } catch (e) { return; } }
  const isOwner = !!(s && s.owner);
  // 审批是超级管理员的事：普通管理员即使能看到账号日志，也不能看到待审批数量或审批入口。
  const n = isOwner ? Number((s && s.pending) || 0) : 0;
  window.IS_ADMIN = !!(s && s.admin);
  window.IS_OWNER = isOwner;
  window.ME_ID = (s && s.user && s.user.id) || '';
  document.body.dataset.owner = window.IS_OWNER ? '1' : '0';
  if (!window.IS_ADMIN && CUR_SEC === 'logs') CUR_SEC = 'ovw';
  if (!window.IS_OWNER && ['lib', 'media', 'acct', 'dav'].includes(CUR_SEC)) CUR_SEC = window.IS_ADMIN ? 'logs' : 'ovw';
  const logNav = $('#navLogs');
  if (logNav) logNav.style.display = window.IS_ADMIN ? '' : 'none';
  // 非管理员一开始就不该看到审批区（不用等他打开设置才纠正）
  const ug = $('#userGroup');
  if (ug) ug.setAttribute('data-noAdmin', (s && s.admin) ? '' : '1');
  applySetSec();
  const btn = $('#setBtn'), bar = $('#apBar'), tab = $('#setNav button[data-sec="acct"]');
  const badge = $('#vnAdmin'), tabBadge = $('#vnAcct'), cnt = $('#apCount'), cardCnt = $('#apCardCount'), card = $('#apCard');
  if (btn) btn.classList.toggle('has', n > 0);
  if (badge) badge.textContent = n > 99 ? '99+' : String(n);
  if (tab) tab.classList.toggle('has', n > 0);
  if (tabBadge) tabBadge.textContent = String(n);
  if (bar) bar.classList.toggle('on', n > 0);
  if (cnt) cnt.textContent = String(n);
  if (cardCnt) cardCnt.textContent = String(n);
  if (card) card.classList.toggle('has', n > 0);
  const pb = $('#pendingBadge'); if (pb) pb.textContent = n ? `（${n} 个待审批）` : '';
  if (PENDING_SEEN && n > PENDING_N) toast(`有新的账号申请，共 ${n} 个等你审批`);
  PENDING_SEEN = true; PENDING_N = n;
}
function openApprovals() {
  if (!window.IS_OWNER) return;
  openSet();
  setSec('acct', '#userGroup');
}
$('#apBar').onclick = openApprovals;
$('#apBar').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openApprovals(); } };
$('#apCopy').onclick = async () => {
  if (!window.IS_OWNER) return;
  const url = location.origin + '/register.html';
  try { await navigator.clipboard.writeText(url); toast('已复制：' + url); }
  catch (e) { window.prompt('把这个地址发给对方：', url); }
};
$('#apRefresh').onclick = async () => { if (window.IS_OWNER) { await loadUsers(); toast('已刷新申请列表'); } };
// 审批提醒：只有超级管理员才需要轮询，1 分钟一次；页面在后台完全不请求
setInterval(() => {
  if (document.hidden || !window.IS_OWNER) return;
  refreshPending(null, true);
}, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshPending(null, true); });
refreshPending();

/* ---------------- 账号管理（管理员） ---------------- */
let USERS_CACHE = [];
let OWNER_UID = '';
async function loadUsers() {
  try {
    const s = await getAuthState();
    const group = $('#userGroup');
    window.IS_ADMIN = !!s.admin;
    window.IS_OWNER = !!s.owner;
    window.ME_ID = (s.user && s.user.id) || '';
    // 是否管理员交给分区逻辑统一判断，别直接改 display，否则会把分区筛选冲掉
    group.setAttribute('data-noAdmin', s.admin ? '' : '1');
    group.setAttribute('data-noOwner', s.owner ? '' : '1');
    if ($('#regOpen')) $('#regOpen').checked = !!(s.registration && s.registration.open);
    refreshPending(s);
    applySetSec();
    if (!s.owner) return;
    // 账号列表含手机号、测试账号等敏感信息，只给超级管理员看。
    const r = await api('GET', '/api/admin/users');
    if (!r.ok) { $('#userList').innerHTML = `<div class="dtip">${esc(r.msg || '读取失败')}</div>`; return; }
    USERS_CACHE = r.items || [];
    OWNER_UID = String(r.ownerUid || '');
    renderUsers();
    loadMail();
  } catch (e) { /* 忽略 */ }
}
$('#nuCreate').onclick = async () => {
  const name = ($('#nuName').value || '').trim();
  const phone = ($('#nuPhone').value || '').trim();
  const password = ($('#nuPass').value || '').trim();
  if (!name || !phone || !password) {
    // 哪一格空着就写在哪一格下面，别让人对着一条提示满屏找
    fieldErr($('#nuName'), name ? '' : '称呼要填，家里人认得出就行');
    fieldErr($('#nuPhone'), phone ? '' : '手机号要填，这是登录名');
    fieldErr($('#nuPass'), password ? '' : '登录密码要填，至少 6 位');
  $('#nuName').focus();
    toast('还有没填的，看框下面');
    return;
  }
  ['#nuName', '#nuPhone', '#nuPass'].forEach((id) => fieldErr($(id), ''));
  const b = $('#nuCreate');
  b.disabled = true;
  const role = ($('#nuRole').value === 'admin') ? 'admin' : 'member';
  const r = await api('POST', '/api/admin/user', { act: 'create', name, phone, password, role }).catch((e) => ({ ok: false, msg: e.message }));
  b.disabled = false;
  if (!r.ok) { toast(r.msg || '创建失败'); return; }
  $('#nuName').value = ''; $('#nuPhone').value = ''; $('#nuPass').value = '';
  if ($('#nuRole')) $('#nuRole').value = 'member';
  toast(role === 'admin' ? '管理员账号已创建，可以直接登录了' : '普通成员账号已创建，可以直接登录了');
  loadUsers(); loadSecurity();
};

function renderUsers() {
  const box = $('#userList');
  const order = { pending: 0, active: 1, blocked: 2 };
  const list = USERS_CACHE.slice().sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.createdAt || 0) - (a.createdAt || 0));
  if (!list.length) { box.innerHTML = '<div class="dtip">还没有人申请。把网址发给他们，让他们点「申请账号」。</div>'; return; }
  const stName = { pending: '待审批', active: '正常', blocked: '已停用' };
  box.innerHTML = list.map((u) => {
    const acts = [];
    const isOwner = OWNER_UID && String(u.id) === String(OWNER_UID);
    if (u.status === 'pending') acts.push(`<button class="sm" data-u="approve" data-id="${esc(u.id)}" data-name="${esc(u.name)}">通过</button>`, `<button class="sm danger" data-u="reject" data-id="${esc(u.id)}" data-name="${esc(u.name)}">拒绝</button>`);
    else if (u.status === 'active' && u.role !== 'admin') acts.push(`<button class="sm ghost" data-u="block" data-id="${esc(u.id)}" data-name="${esc(u.name)}">停用</button>`);
    else if (u.status === 'blocked') acts.push(`<button class="sm ghost" data-u="unblock" data-id="${esc(u.id)}" data-name="${esc(u.name)}">恢复</button>`);
    if (u.role !== 'admin') acts.push(`<button class="sm ghost" data-u="admin" data-id="${esc(u.id)}" data-name="${esc(u.name)}">设为管理员</button>`);
    else if (!isOwner) acts.push(`<button class="sm ghost" data-u="member" data-id="${esc(u.id)}" data-name="${esc(u.name)}">取消管理员</button>`);
    if (u.status !== 'pending') acts.push(`<button class="sm ghost" data-u="reset" data-id="${esc(u.id)}" data-name="${esc(u.name)}">重置密码</button>`);
    return `<div class="urow ${u.status === 'pending' ? 'pending' : ''}">
      <span class="un">${esc(u.name)}</span>
      <span class="up">${esc(u.phone)}${u.note ? ' · ' + esc(u.note) : ''}</span>
      <span class="ust ${esc(u.status)}">${stName[u.status] || u.status}${u.role === 'admin' ? (isOwner ? ' · 超级管理员' : ' · 管理员') : ''}</span>
      <span class="uacts">${acts.join('')}</span>
    </div>`;
  }).join('');
  box.querySelectorAll('button[data-u]').forEach((b) => {
    b.onclick = async () => {
      const act = b.dataset.u;
      const nm = b.dataset.name || '这个账号';
      if (act === 'reject' && !confirm('确定拒绝并删除这个申请？')) return;
      if (act === 'member' && !confirm(`取消「${nm}」的管理员权限？取消后他不能改设置、不能管理账号。`)) return;
      const body = { act, id: b.dataset.id };
      if (act === 'reset') {
        const np = prompt(`给「${nm}」设置新密码：至少 8 位，必须同时有字母和数字。\n\n重置后，这个账号之前登录的所有设备都会掉线。`);
        if (np === null) return;
        if (!np.trim()) { toast('密码不能为空'); return; }
        body.password = np.trim();
      }
      b.disabled = true;
      const r = await api('POST', '/api/admin/user', body);
      b.disabled = false;
      toast(r.ok ? (r.msg || '已处理') : (r.msg || '操作失败'));
      await loadUsers();
    };
  });
}
let LOG_KIND = 'account';
let LOG_LIMIT = 160;
// 日志列表缓存 + 类型筛选（点「播放 20」这种小胶囊就只看播放）
let LOG_ROWS = [];
let LOG_FILTER = '';
// 系统日志：解析成行 + 按级别筛选（错误置顶）
let SYS_ROWS = [];
let SYS_FILTER = '';
// 播放器日志：爆米花 / Infuse 走 WebDAV 的请求，单文件 10MB 上限
let PLY_ROWS = [];
let PLY_FILTER = '';
let PLY_CAP = 10;
const LOG_ACTIONS = {
  login: '登录', 'login:admin': '管理员登录', logout: '退出登录', register: '注册申请',
  'admin:create': '创建账号', 'admin:approve': '通过申请', 'admin:reject': '拒绝申请',
  'admin:block': '停用账号', 'admin:unblock': '恢复账号', 'admin:admin': '设为管理员',
  'admin:member': '取消管理员', 'admin:reset': '重置密码',
  security: '安全操作', play: '播放', cast: '投屏', edge: '边缘加速',
  search: '搜索', download: '下载', 'download:best': '自动下载', playnow: '点开就播',
  'playnow:pan': '转存播放', 'queue:switch': '换源', 'queue:remove': '移除队列',
  'star:add': '收藏', 'star:remove': '取消收藏',
  trash: '移入回收站', restore: '找回', purge: '彻底删除', settings: '修改设置',
};
function logActionName(a) {
  const s = String(a || '');
  if (LOG_ACTIONS[s]) return LOG_ACTIONS[s];
  if (s === 'star') return '收藏';
  if (s === 'unstar') return '取消收藏';
  if (s.startsWith('admin:')) return '账号操作';
  return s || '—';
}
function logKind(a) {
  const s = String(a || '');
  if (s.startsWith('login') || s === 'logout' || s === 'register') return 'login';
  if (s.startsWith('admin:') || s === 'security') return 'admin';
  if (s === 'search') return 'search';
  if (s === 'play' || s === 'cast' || s === 'edge') return 'play';
  if (s.startsWith('download') || s.startsWith('playnow') || s.startsWith('queue:')) return 'download';
  if (s.startsWith('star')) return 'star';
  if (s === 'trash' || s === 'restore' || s === 'purge') return 'trash';
  if (s === 'settings') return 'settings';
  return 'other';
}
function logTimeShort(v) {
  const raw = String(v || '');
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.replace('T', ' ').replace('Z', '').slice(5, 16) || '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function logTime(v) {
  const raw = String(v || '');
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.replace('T', ' ').replace('Z', '').slice(0, 19) || '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function localizeLogLine(line) {
  if (typeof line !== 'string') return String(line || '');
  return line.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (m) => logTime(m));
}
function logShortDetail(s) {
  let t = String(s || '').trim();
  t = t.replace(/\.(mp4|mkv|avi|ts|mov|rmvb|flv|wmv|m2ts|iso)$/i, '');
  // 「剧名 · 文件名」只留剧名，集号从文件名补进来，别把片名写两遍
  const cut = t.indexOf(' · ');
  if (cut > 0) {
    const a = t.slice(0, cut).trim();
    const b = t.slice(cut + 3).trim();
    const ep = (b.match(/S\d{1,2}\s*E\d{1,3}/i) || b.match(/第\s*\d+\s*[集话期]/) || [])[0] || '';
    if (!ep) return a;
    const epClean = ep.replace(/\s+/g, '');
    const season = a.match(/S\d{1,2}(\s*E\d{1,3})?/i);
    if (season) return a.replace(season[0], epClean);
    return a + ' · ' + epClean;
  }
  return t;
}
function logShortIp(ip) {
  const s = String(ip || '');
  if (!s) return '';
  if (s.indexOf(':') >= 0) return s.split(':').slice(0, 2).join(':') + '…';
  return s;
}
function logRowNode(x) {
  const row = document.createElement('div');
  row.className = 'logrow';
  const line1 = document.createElement('div');
  line1.className = 'logline';
  const time = document.createElement('span');
  time.className = 'logtime';
  time.textContent = logTimeShort(x.at);
  time.title = logTime(x.at);
  const act = document.createElement('span');
  act.className = 'logact act-' + logKind(x.action);
  act.textContent = logActionName(x.action);
  const detail = (() => {
    if (!String(x.action || '').startsWith('login')) return x.detail || logActionName(x.action);
    if (!x.detail || x.detail === '登录成功' || x.detail === x.name) return '登录成功';
    // 旧日志只有「时间 IP 登录 账号名」四列，detail 其实是账号名
    if (!x.name && !x.uid) return '登录成功';
    return x.detail;
  })();
  const main = document.createElement('span');
  main.className = 'logmain';
  main.textContent = logShortDetail(detail) || logActionName(x.action);
  main.title = detail;
  line1.appendChild(time);
  line1.appendChild(act);
  line1.appendChild(main);

  const line2 = document.createElement('div');
  line2.className = 'logsubl';
  const roleName = x.role === 'owner' ? '超级管理员' : (x.role === 'admin' ? '管理员' : (x.role === 'member' ? '普通账号' : ''));
  const oldLoginWho = String(x.action || '').startsWith('login') && x.detail && x.detail !== '登录成功' ? x.detail : '';
  const who = (x.name || x.uid || oldLoginWho) ? (x.name || x.uid || oldLoginWho) + (roleName ? '（' + roleName + '）' : '') : '未知账号';
  const meta = document.createElement('span');
  meta.className = 'logwho';
  meta.textContent = who + ' · ' + (x.device || '设备未记录');
  line2.appendChild(meta);
  const geo = x.geo ? String(x.geo) : '';
  const ip = logShortIp(x.ip);
  if (geo || ip) {
    const place = document.createElement('span');
    place.className = 'logip';
    place.textContent = '· ' + [geo, ip].filter(Boolean).join(' · ');
    place.title = [(x.geo ? 'IP 归属地（参考）：' + x.geo : ''), x.ip || ''].filter(Boolean).join(' · ') + '（点击复制）';
    place.onclick = () => {
      const full = [x.geo, x.ip].filter(Boolean).join(' ');
      if (navigator.clipboard) navigator.clipboard.writeText(full).then(() => toast('已复制：' + full)).catch(() => {});
    };
    line2.appendChild(place);
  }
  row.appendChild(line1);
  row.appendChild(line2);
  return row;
}
function logSummaryText(rows) {
  const counts = {};
  (rows || []).forEach((x) => {
    const k = logKind(x.action);
    counts[k] = (counts[k] || 0) + 1;
  });
  const labels = [
    ['login', '登录'], ['search', '搜索'], ['play', '播放'], ['download', '下载'],
    ['star', '收藏'], ['trash', '删除'], ['settings', '改设置'], ['admin', '账号操作'],
  ];
  const parts = labels.filter(([k]) => counts[k]).map(([k, n]) => n + ' ' + counts[k]);
  return '共 ' + (rows || []).length + ' 条' + (parts.length ? ' · ' + parts.join(' · ') : '');
}
function logSummaryHtml(rows) {
  const counts = {};
  (rows || []).forEach((x) => {
    const k = logKind(x.action);
    counts[k] = (counts[k] || 0) + 1;
  });
  const labels = [
    ['login', '登录'], ['search', '搜索'], ['play', '播放'], ['download', '下载'],
    ['star', '收藏'], ['trash', '删除'], ['settings', '改设置'], ['admin', '账号操作'],
  ];
  let h = '<span class="lsum">共 ' + (rows || []).length + ' 条</span>';
  h += '<button type="button" class="lchip' + (LOG_FILTER ? '' : ' on') + '" data-k="">全部</button>';
  for (const [k, name] of labels) {
    if (!counts[k]) continue;
    h += '<button type="button" class="lchip' + (LOG_FILTER === k ? ' on' : '') + '" data-k="' + k + '">' + name + ' ' + counts[k] + '</button>';
  }
  return h;
}
function renderAccountLogs(rows) {
  const list = $('#logList');
  const sum = $('#logSummary');
  if (!list) return;
  LOG_ROWS = rows || [];
  const view = LOG_FILTER ? LOG_ROWS.filter((x) => logKind(x.action) === LOG_FILTER) : LOG_ROWS;
  list.innerHTML = '';
  if (!view.length) {
    const empty = document.createElement('div');
    empty.className = 'logempty';
    empty.textContent = LOG_ROWS.length
      ? '这个类型暂时没有记录，点上面的「全部」看所有动作。'
      : '这个范围还没有账号动作。新的搜索、播放、下载、收藏、删除、改设置会记在这里。';
    list.appendChild(empty);
  } else {
    view.forEach((x) => list.appendChild(logRowNode(x)));
  }
  if (sum) sum.innerHTML = LOG_ROWS.length ? logSummaryHtml(LOG_ROWS) : '';
}
// ---- 系统日志：把每组纯文本行解析成「级别 + 来源 + 内容」 ----
const SYS_LEVELS = [['error', '错误'], ['warn', '警告'], ['info', '信息']];
function sysLevelName(k) {
  const hit = SYS_LEVELS.find(([v]) => v === k);
  return hit ? hit[1] : '信息';
}
function sysLevelGuess(text, key) {
  if (key === 'err' || key === 'tunnelErr') return 'error';
  const t = String(text || '');
  if (/(^|[^\w])(ERROR|FATAL|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|EACCES|ENOSPC)([^\w]|$)/i.test(t)) return 'error';
  if (/(失败|错误|异常|崩溃|报错)/.test(t)) return 'error';
  if (/(^|[^\w])(WARN|WARNING)([^\w]|$)/i.test(t)) return 'warn';
  if (/(警告|超时|重试|断开|连不上)/.test(t)) return 'warn';
  return 'info';
}
function parseSysLine(raw, g) {
  let text = String(raw || '').replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '');
  let at = '';
  let level = '';
  const cols = text.split('\t');
  if (/^\d{4}-\d{2}-\d{2}T/.test(cols[0] || '') && cols.length >= 5) {
    // 访问日志：时间 / IP / 方法 / 路径 / 状态码 / 耗时
    at = cols[0];
    const st = Number(cols[4]);
    text = [cols[2], cols[3]].filter(Boolean).join(' ') + '  ' + cols[4] + (cols[5] ? ' · ' + cols[5] : '');
    if (cols[1] && cols[1] !== '-') text += ' · ' + cols[1];
    level = st >= 500 ? 'error' : (st >= 400 ? 'warn' : 'info');
  } else {
    const m = text.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s*(.*)$/);
    if (m) { at = m[1]; text = m[2]; }
  }
  if (!level) level = sysLevelGuess(text, g.key);
  return { at, level, msg: text, src: g.name || g.key || '系统', key: g.key || '' };
}
function parseSysGroups(groups) {
  const rows = [];
  for (const g of (groups || [])) {
    for (const line of (g.lines || [])) {
      const s = String(line || '');
      // 堆栈/续行并到上一条，免得一行一条刷屏
      if (rows.length && (/^\s+at\s/.test(s) || /^\s{2,}\S/.test(s))) {
        rows[rows.length - 1].msg += ' ' + s.trim();
        continue;
      }
      if (!s.trim()) continue;
      rows.push(parseSysLine(s, g));
    }
  }
  return rows;
}
function sysRowNode(x) {
  const row = document.createElement('div');
  row.className = 'logrow sysrow';
  const line1 = document.createElement('div');
  line1.className = 'logline';
  if (x.at) {
    const time = document.createElement('span');
    time.className = 'logtime';
    time.textContent = logTimeShort(x.at);
    time.title = logTime(x.at);
    line1.appendChild(time);
  }
  const lv = document.createElement('span');
  lv.className = 'lchip lvl lv-' + x.level;
  lv.textContent = sysLevelName(x.level);
  line1.appendChild(lv);
  const src = document.createElement('span');
  src.className = 'lsrc';
  src.textContent = x.src;
  line1.appendChild(src);
  const line2 = document.createElement('div');
  line2.className = 'logsubl sysmsg';
  line2.textContent = x.msg;
  row.title = x.msg + '（点击复制）';
  row.appendChild(line1);
  row.appendChild(line2);
  row.onclick = () => {
    const full = [x.at ? logTime(x.at) : '', x.src, x.msg].filter(Boolean).join(' ');
    if (navigator.clipboard) navigator.clipboard.writeText(full).then(() => toast('已复制这行日志')).catch(() => {});
  };
  return row;
}
function sysSummaryHtml(rows) {
  const n = (rows || []).length;
  let h = '<span class="lsum">共 ' + n + ' 行</span>';
  h += '<button type="button" class="lchip' + (SYS_FILTER ? '' : ' on') + '" data-k="">全部</button>';
  for (const [k, name] of SYS_LEVELS) {
    const c = (rows || []).filter((x) => x.level === k).length;
    if (!c) continue;
    h += '<button type="button" class="lchip lv-' + k + (SYS_FILTER === k ? ' on' : '') + '" data-k="' + k + '">' + name + ' ' + c + '</button>';
  }
  return h;
}
function renderSystemLogs(groups) {
  const list = $('#logList');
  const sum = $('#logSummary');
  if (!list) return;
  if (groups) SYS_ROWS = parseSysGroups(groups);
  // 错误置顶，其余保持服务端给的「新的在前」
  const ordered = SYS_ROWS.filter((x) => x.level === 'error').concat(SYS_ROWS.filter((x) => x.level !== 'error'));
  const view = SYS_FILTER ? ordered.filter((x) => x.level === SYS_FILTER) : ordered;
  list.innerHTML = '';
  if (!view.length) {
    const empty = document.createElement('div');
    empty.className = 'logempty';
    empty.textContent = SYS_ROWS.length ? '这一类暂时没有记录，点「全部」看所有行。' : '还没有系统日志。服务跑起来、有请求之后这里就会有内容。';
    list.appendChild(empty);
  } else {
    view.forEach((x) => list.appendChild(sysRowNode(x)));
  }
  if (sum) sum.innerHTML = SYS_ROWS.length ? sysSummaryHtml(SYS_ROWS) : '';
}
// ---- 播放器日志：谁调了哪个文件、成没成 ----
function plyKind(x) {
  const m = String((x && x.method) || '').toUpperCase();
  if (m === 'GET') return 'play';
  if (m === 'PROPFIND') return 'browse';
  return 'head';
}
function plyBytes(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v >= 1024 * 1024 * 1024) return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}
function plyDecodeSeg(s) {
  if (!/%[0-9A-Fa-f]{2}/.test(s)) return s;
  let out = '';
  let bytes = [];
  const flush = () => {
    if (!bytes.length) return;
    try { out += new TextDecoder('utf-8').decode(new Uint8Array(bytes)); } catch (e) { out += String.fromCharCode.apply(null, bytes); }
    bytes = [];
  };
  for (let i = 0; i < s.length;) {
    if (s[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      flush();
      out += s[i];
      i += 1;
    }
  }
  flush();
  return out;
}
function plyPath(x) {
  const raw = String((x && x.path) || '');
  const clean = raw.split('?')[0];
  if (/^\/play\/?$/.test(clean)) return { label: '播放直链', full: raw || '/play' };
  // 逐段解码：坏掉的 % 只影响那一段，不会把整条路径卡成编码串
  const segs = clean.split('/').map(plyDecodeSeg).filter(Boolean);
  return { label: segs[segs.length - 1] || clean || '/', full: '/' + segs.join('/') };
}
function plyRowNode(x) {
  const row = document.createElement('div');
  row.className = 'logrow plyrow';
  const line1 = document.createElement('div');
  line1.className = 'logline';
  const time = document.createElement('span');
  time.className = 'logtime';
  time.textContent = logTimeShort(x.at);
  time.title = logTime(x.at);
  const act = document.createElement('span');
  act.className = 'logact act-' + plyKind(x);
  act.textContent = x.method || 'GET';
  const info = plyPath(x);
  const main = document.createElement('span');
  main.className = 'logmain';
  main.textContent = info.label;
  main.title = info.full;
  line1.appendChild(time);
  line1.appendChild(act);
  line1.appendChild(main);

  const line2 = document.createElement('div');
  line2.className = 'logsubl plysub';
  const who = document.createElement('span');
  who.className = 'plywho';
  who.textContent = (x.client || '播放器') + (x.ip ? ' · ' + x.ip : '');
  who.title = x.ua || who.textContent;
  line2.appendChild(who);
  const st = document.createElement('span');
  st.className = 'plystat' + (Number(x.status) >= 400 ? ' bad' : '');
  st.textContent = String(x.status || '—');
  st.title = 'HTTP ' + (x.status || '—');
  line2.appendChild(st);
  const extra = [];
  const sz = plyBytes(x.bytes);
  if (sz) extra.push(sz);
  if (Number(x.ms)) extra.push(x.ms + 'ms');
  if (x.range) extra.push(x.range);
  if (extra.length) {
    const more = document.createElement('span');
    more.className = 'plymore';
    more.textContent = '· ' + extra.join(' · ');
    line2.appendChild(more);
  }
  row.title = info.full + '（点击复制这行）';
  row.appendChild(line1);
  row.appendChild(line2);
  row.onclick = () => {
    const full = [logTime(x.at), x.method, info.full, x.status, x.client, x.ip].filter(Boolean).join(' ');
    if (navigator.clipboard) navigator.clipboard.writeText(full).then(() => toast('已复制这行播放器日志')).catch(() => {});
  };
  return row;
}
function plySummaryHtml(rows) {
  const list = rows || [];
  const play = list.filter((x) => plyKind(x) === 'play').length;
  const browse = list.filter((x) => plyKind(x) === 'browse').length;
  const fail = list.filter((x) => Number(x.status) >= 400).length;
  let h = '<span class="lsum">' + list.length + ' 条 · 上限 ' + PLY_CAP + 'MB</span>';
  h += '<button type="button" class="lchip' + (PLY_FILTER ? '' : ' on') + '" data-k="">全部</button>';
  if (play) h += '<button type="button" class="lchip' + (PLY_FILTER === 'play' ? ' on' : '') + '" data-k="play">播放 ' + play + '</button>';
  if (browse) h += '<button type="button" class="lchip' + (PLY_FILTER === 'browse' ? ' on' : '') + '" data-k="browse">浏览 ' + browse + '</button>';
  if (fail) h += '<button type="button" class="lchip lv-error' + (PLY_FILTER === 'fail' ? ' on' : '') + '" data-k="fail">失败 ' + fail + '</button>';
  return h;
}
function renderPlayerLogs(items) {
  const list = $('#logList');
  const sum = $('#logSummary');
  if (!list) return;
  if (items) PLY_ROWS = items;
  let view = PLY_ROWS;
  if (PLY_FILTER === 'play') view = PLY_ROWS.filter((x) => plyKind(x) === 'play');
  else if (PLY_FILTER === 'browse') view = PLY_ROWS.filter((x) => plyKind(x) === 'browse');
  else if (PLY_FILTER === 'fail') view = PLY_ROWS.filter((x) => Number(x.status) >= 400);
  list.innerHTML = '';
  if (!view.length) {
    const empty = document.createElement('div');
    empty.className = 'logempty';
    empty.textContent = PLY_ROWS.length
      ? '这一类暂时没有记录，点「全部」看所有请求。'
      : '还没有播放器请求。用网易爆米花或 Infuse 通过 WebDAV 打开一次影视库，这里就会出现谁调了哪部片、成功还是失败。';
    list.appendChild(empty);
  } else {
    view.forEach((x) => list.appendChild(plyRowNode(x)));
  }
  if (sum) sum.innerHTML = PLY_ROWS.length ? plySummaryHtml(PLY_ROWS) : '';
}
function updateLogUsers() {
  const sel = $('#logUser');
  if (!sel) return;
  const cur = sel.value;
  const opts = ['<option value="">全部账号</option>'];
  for (const u of (USERS_CACHE || [])) {
    opts.push(`<option value="${esc(u.id)}">${esc(u.name || u.phone || u.id)}${u.role === 'admin' ? '（管理员）' : ''}</option>`);
  }
  sel.innerHTML = opts.join('');
  if (cur && (USERS_CACHE || []).some((u) => String(u.id) === String(cur))) sel.value = cur;
}
function setLogKind(kind) {
  const okKind = (kind === 'system' || kind === 'player') && window.IS_OWNER;
  LOG_KIND = okKind ? kind : 'account';
  document.querySelectorAll('#logKinds button').forEach((b) => b.classList.toggle('on', b.dataset.log === LOG_KIND));
  const userRow = $('#logUserRow');
  if (userRow) userRow.style.display = LOG_KIND === 'account' ? '' : 'none';
  const tip = $('#logTip');
  if (tip) tip.textContent = LOG_KIND === 'system'
    ? '系统日志只有超级管理员能看到；错误的行自动顶到最上面，点「错误 / 警告 / 信息」只看某一类，点某一行复制原文。'
    : (LOG_KIND === 'player'
      ? '播放器日志：爆米花、Infuse 这类走 WebDAV / STRM 的请求都记在这里，能看到谁、什么时候、调了哪部片、成功还是失败；文件到 10MB 自动删最旧的行。'
      : (window.IS_OWNER
        ? '超级管理员：可看全部账号日志；切到「系统日志」看运行、错误、访问和隧道。IP 归属地只作参考，运营商出口可能显示成别的城市，街道门牌无法从 IP 得到。'
        : '普通管理员只能看账号日志，不能看系统日志；普通账号看不到这个入口。IP 归属地只作参考，街道门牌无法从 IP 得到。'));
}
async function syncLogCapQuick() {
  if (!window.IS_OWNER) return;
  const el = $('#logCapQuick');
  if (!el) return;
  try {
    const s = await api('GET', '/api/storage');
    if (s && s.ok && s.settings) {
      el.value = s.settings.logCapMB || 50;
      const old = $('#logCapMB');
      if (old) old.value = s.settings.logCapMB || 50;
    }
  } catch (e) { /* 读不到就保留当前值 */ }
}
async function saveLogCapQuick() {
  const el = $('#logCapQuick');
  if (!el) return;
  const v = Number(el.value);
  if (!Number.isFinite(v) || v < 2 || v > 200) return toast('日志上限填 2–200 MB');
  try {
    const s = await api('GET', '/api/storage');
    if (!s || !s.ok || !s.settings) return toast((s && s.msg) || '读取设置失败');
    const r = await api('POST', '/api/storage', {
      action: 'save',
      cacheCapMB: s.settings.cacheCapMB,
      logCapMB: v,
      autoTrim: !!s.settings.autoTrim,
    });
    if (!r || !r.ok) return toast((r && r.msg) || '保存失败');
    toast('日志缓存上限已保存');
    await syncLogCapQuick();
    loadLogs();
  } catch (e) {
    toast('保存失败：' + e.message);
  }
}
async function loadLogs() {
  const box = $('#logBox');
  const list = $('#logList');
  const sum = $('#logSummary');
  if (!box || !window.IS_ADMIN) return;
  const kindAt = LOG_KIND;                       // 切标签很快时，旧请求回来不许盖掉新标签的内容
  if (!(USERS_CACHE || []).length) await loadUsers().catch(() => {});
  if (LOG_KIND !== kindAt) return;
  updateLogUsers();
  setLogKind(LOG_KIND);
  syncLogCapQuick();
  const roleHint = $('#logRoleHint');
  if (roleHint) {
    roleHint.textContent = window.IS_OWNER ? '超级管理员' : '管理员';
    roleHint.style.display = LOG_KIND === 'player' ? 'none' : '';
  }
  box.textContent = '读取中…';
  box.hidden = false;
  if (list) { list.hidden = true; list.innerHTML = ''; }
  if (sum) sum.textContent = '';
  try {
    if (LOG_KIND === 'account') {
      const uid = ($('#logUser') && $('#logUser').value) || '';
      const r = await api('GET', '/api/logs/account?uid=' + encodeURIComponent(uid) + '&limit=' + LOG_LIMIT);
      if (LOG_KIND !== kindAt) return;
      if (!r.ok) { box.textContent = r.msg || '读取失败'; return; }
      const rows = r.items || [];
      box.hidden = true;
      if (sum) sum.hidden = false;
      if (list) list.hidden = false;
      renderAccountLogs(rows);
    } else if (LOG_KIND === 'player') {
      if (!window.IS_OWNER) { box.textContent = '只有超级管理员能看播放器日志'; return; }
      const r = await api('GET', '/api/logs/player?lines=' + LOG_LIMIT);
      if (LOG_KIND !== kindAt) return;
      if (!r.ok) { box.textContent = r.msg || '读取失败'; return; }
      PLY_CAP = Number(r.capMB) || 10;
      box.textContent = '';
      box.hidden = true;
      if (sum) sum.hidden = false;
      if (list) list.hidden = false;
      renderPlayerLogs(r.items || []);
    } else {
      if (!window.IS_OWNER) { box.textContent = '只有超级管理员能看系统日志'; return; }
      const r = await api('GET', '/api/logs/system?lines=' + LOG_LIMIT);
      if (LOG_KIND !== kindAt) return;
      if (!r.ok) { box.textContent = r.msg || '读取失败'; return; }
      const groups = r.groups || [];
      box.textContent = '';
      box.hidden = true;
      if (sum) sum.hidden = false;
      if (list) list.hidden = false;
      renderSystemLogs(groups);
    }
  } catch (e) {
    box.hidden = false;
    if (list) list.hidden = true;
    if (sum) sum.hidden = true;
    box.textContent = '读取失败：' + e.message;
  }
}
$('#logKinds').onclick = (e) => {
  const b = e.target.closest('button[data-log]');
  if (!b) return;
  if ((b.dataset.log === 'system' || b.dataset.log === 'player') && !window.IS_OWNER) return;
  LOG_FILTER = '';
  SYS_FILTER = '';
  PLY_FILTER = '';
  setLogKind(b.dataset.log);
  loadLogs();
};
// 汇总行做成筛选胶囊：点「播放 20」就只看播放，再点「全部」回来
if ($('#logSummary')) $('#logSummary').onclick = (e) => {
  const b = e.target.closest('button[data-k]');
  if (!b) return;
  if (LOG_KIND === 'system') {
    SYS_FILTER = b.dataset.k || '';
    renderSystemLogs();
    return;
  }
  if (LOG_KIND === 'player') {
    PLY_FILTER = b.dataset.k || '';
    renderPlayerLogs();
    return;
  }
  LOG_FILTER = b.dataset.k || '';
  renderAccountLogs(LOG_ROWS);
};
if ($('#logUser')) $('#logUser').onchange = () => { LOG_FILTER = ''; loadLogs(); };
if ($('#logReload')) $('#logReload').onclick = () => loadLogs();
if ($('#logLines')) $('#logLines').onchange = () => {
  LOG_LIMIT = Math.max(20, Math.min(300, Number($('#logLines').value) || 160));
  loadLogs();
};
if ($('#logCapQuickSave')) $('#logCapQuickSave').onclick = () => saveLogCapQuick();

let MAIL_CFG = null;
async function loadMail() {
  try {
    const m = await api('GET', '/api/mail');
    if (!m.ok) return;
    MAIL_CFG = m;
    $('#mailHost').value = m.host || '';
    $('#mailUser').value = m.user || '';
    $('#mailTo').value = m.to || '';
    $('#mailPass').placeholder = ' ';
    { const mp = $('#mailPass'), ml = mp && mp.parentNode.querySelector('label'); if (ml) ml.textContent = m.passSet ? '授权码（已保存）' : '授权码'; }
    $('#mailState').textContent = m.host ? (m.passSet ? '已配置：' + m.user + ' → ' + m.to : '缺授权码') : '未配置（只在站内提醒）';
  } catch (e) { /* 忽略 */ }
}
$('#mailSave').onclick = async () => {
  const host = $('#mailHost').value.trim();
  const user = $('#mailUser').value.trim();
  const to = $('#mailTo').value.trim();
  const pass = $('#mailPass').value;
  if (!host || !user || !to) { toast('服务器 / 发信邮箱 / 收件邮箱 都要填'); return; }
  const r = await api('POST', '/api/mail', { host, user, to, pass, port: 465, secure: true });
  if (r.ok) { toast('已保存'); loadMail(); } else toast(r.msg || '保存失败');
};
$('#mailTest').onclick = async () => {
  const b = $('#mailTest');
  b.disabled = true; b.textContent = '发送中…';
  const r = await api('POST', '/api/mail/test', {});
  b.disabled = false; b.textContent = '发测试';
  toast(r.ok ? '已发送，去邮箱看' : (r.msg || '发送失败'));
};

async function loadSources() {
  if (!window.IS_OWNER) return;
  try {
    const r = await api('GET', '/api/sources');
    const list = $('#srcList');
    if (!list) return;
    if (!r.items.length) { list.innerHTML = '<div class="dtip">还没有配置站源。下面添加一个，搜不到时多一条出路。</div>'; return; }
    list.innerHTML = r.items.map((s) => `<div class="src-row" data-id="${esc(s.id)}">
      <span class="src-name">${esc(s.name)}</span>
      <span class="src-url">${esc(s.url)}</span>
      <span class="src-parser">${s.parser === 'json' ? 'JSON' : '磁力'}</span>
      <button class="ghost sm src-toggle" data-id="${esc(s.id)}" data-en="${s.enabled !== false}">${s.enabled !== false ? '已启用' : '已停用'}</button>
      <button class="ghost sm src-del" data-id="${esc(s.id)}">删除</button>
    </div>`).join('');
    list.querySelectorAll('.src-del').forEach((b) => { b.onclick = async () => { await api('POST', '/api/sources/remove', { id: b.dataset.id }); loadSources(); }; });
    list.querySelectorAll('.src-toggle').forEach((b) => { b.onclick = async () => { const en = b.dataset.en !== 'true'; await api('POST', '/api/sources', { id: b.dataset.id, enabled: en }); loadSources(); }; });
  } catch (e) {}
}
// 名称框里写 root=data.list;title=name;hash=info_hash;size=size_gb 时，作为 JSON 字段映射
function parseJsonFields(str) {
  const keys = ['root', 'title', 'hash', 'magnet', 'size'];
  if (!/(^|;)\s*(root|title|hash|magnet|size)\s*=/i.test(str)) return null;
  const out = {};
  str.split(';').forEach((seg) => {
    const eq = seg.indexOf('=');
    if (eq < 0) return;
    const k = seg.slice(0, eq).trim().toLowerCase();
    const v = seg.slice(eq + 1).trim();
    if (keys.includes(k)) out[k] = v;
  });
  return Object.keys(out).length ? out : null;
}
$('#srcAdd').onclick = async () => {
  let name = $('#srcName').value.trim();
  const url = $('#srcUrl').value.trim(), cookie = $('#srcCookie').value.trim(), parser = $('#srcParser').value;
  if (!url) { toast('先填搜索地址'); return; }
  if (/\s/.test(url)) { toast('搜索地址里不能有空格'); return; }
  let jsonFields = null;
  if (parser === 'json') { jsonFields = parseJsonFields(name); if (jsonFields) name = ''; }
  const body = { name: name || (url.split('/')[2] || '源'), url, cookie, parser };
  if (jsonFields) body.jsonFields = jsonFields;
  const r = await api('POST', '/api/sources', body);
  if (r.ok) { $('#srcName').value = ''; $('#srcUrl').value = ''; $('#srcCookie').value = ''; toast('已添加：' + r.item.name); loadSources(); }
  else toast(r.msg || '添加失败');
};
$('#srcParser').onchange = () => { $('#srcJsonTip').style.display = $('#srcParser').value === 'json' ? 'block' : 'none'; };

/* ---------------- 分区导航：影视库（首页）/ 找片 / 追更 / 我的 ---------------- */
const VIEW_KEY = 'wb-view';
const VIEW_LOADED = {};
const FIND_TABS = ['search', 'queue', 'daily', 'ai'];
const FT_KEY = 'wb-find-tab';
function findTabNow() {
  const t = document.body.dataset.ft;
  return FIND_TABS.includes(t) ? t : 'search';
}
// 轻量内容切换：只给一个容器做 opacity/位移，不逐卡片或逐行动画。
function replayPaneSwap(el) {
  if (!el) return;
  if (el.__paneSwapT) clearTimeout(el.__paneSwapT);
  el.classList.remove('pane-swap-in');
  void el.offsetWidth;
  el.classList.add('pane-swap-in');
  el.__paneSwapT = setTimeout(() => {
    el.classList.remove('pane-swap-in');
    el.__paneSwapT = null;
  }, 260);
}
function setFindTab(tab, opts) {
  if (!FIND_TABS.includes(tab)) tab = 'search';
  const o = opts || {};
  const prev = document.body.dataset.ft;
  document.body.dataset.ft = tab;
  const bar = $('#findTabs');
  if (bar) bar.querySelectorAll('button[data-ft]').forEach((b) => b.classList.toggle('on', b.dataset.ft === tab));
  paintTabPills();
  try { localStorage.setItem(FT_KEY, tab); } catch (e) { /* 忽略 */ }
  if (document.body.dataset.v === 'find') {
    try { ensureViewData('find'); } catch (e) { /* 忽略 */ }
    if (tab === 'queue' && typeof loadQueue === 'function') { loadQueue(); if (typeof markQuickRead === 'function') markQuickRead(); }
    if (tab === 'daily' && typeof loadDaily === 'function') loadDaily();
    if (tab === 'search' && typeof renderSearchIdle === 'function') renderSearchIdle();
    if (tab === 'ai') {
      if (typeof aiLoadHistory === 'function' && !AI_HISTORY.length) {
        Promise.resolve(aiLoadHistory(true)).then(() => { if (typeof aiSyncActiveConversation === 'function') aiSyncActiveConversation(); });
      } else if (typeof aiSyncActiveConversation === 'function') aiSyncActiveConversation();
      if (typeof syncAiViewport === 'function') {
        requestAnimationFrame(() => { syncAiViewport(); requestAnimationFrame(syncAiViewport); });
      }
    }
    if (prev !== tab) {
      const cardId = tab === 'queue' ? 'card-queue' : tab === 'daily' ? 'card-daily' : tab === 'ai' ? 'card-ai' : 'card-res';
      replayPaneSwap($('#' + cardId));
    }
  }
  // 地址栏带上 ft，刷新/返回还能回到同一个二级分区；二级切换只替换当前历史，不额外堆返回栈
  if (!o.noHash && document.body.dataset.v === 'find') {
    try {
      const q = new URLSearchParams(location.hash.slice(1));
      q.set('view', 'find');
      q.set('ft', tab);
      const h = '#' + q.toString();
      if (location.hash !== h) history.replaceState(history.state, '', h);
    } catch (e) { /* 忽略 */ }
  }
  if (!o.noScroll && document.body.dataset.v === 'find') window.scrollTo({ top: 0, behavior: 'smooth' });
}
(function bindFindTabs() {
  const bar = $('#findTabs');
  if (!bar) return;
  bar.querySelectorAll('button[data-ft]').forEach((b) => {
    b.onclick = () => {
      setFindTab(b.dataset.ft);
      if (b.dataset.ft === 'daily') setDailySub('list');
    };
  });
})();

/* ---------------- AI 找片：说一句话自动找，过程实时可见 ---------------- */
let AI_SEQ = 0, AI_ABORT = null, AI_TIMEOUT = null, AI_CUR = null;
let AI_LAST_UPDATE_SIG = '', AI_UPDATE_SEEN = new Set(), AI_SYNC_BUSY = false;
let AI_CID = null, AI_HISTORY = [], AI_TURN_SEQ = 0, AI_HIST_BUSY = false;
// AI 找片是整页对话：卡片高度按当前视口算死，消息区自己滚，输入框始终留在视口里。
function syncAiViewport() {
  const card = $('#card-ai');
  if (!card) return;
  if (document.body.dataset.v !== 'find' || document.body.dataset.ft !== 'ai') return;
  if (!card.offsetParent) return;
  const docTop = card.getBoundingClientRect().top + (window.scrollY || 0);
  const nav = document.querySelector('.vnav');
  let navH = 0;
  if (nav) {
    const cs = getComputedStyle(nav);
    if (cs.display !== 'none' && cs.position === 'fixed') {
      const nr = nav.getBoundingClientRect();
      if (nr.height) navH = Math.max(0, window.innerHeight - nr.top);
    }
  }
  const bottomGap = Math.max(12, navH + 10);
  const avail = Math.floor(window.innerHeight - docTop - bottomGap);
  // 手机端矮屏（账号告警条把卡片往下挤时）不能再拿 340px 兜底，否则卡片会压到固定底栏；
  // 按实际剩余高度算，只保留一个很低的最小可用高度。
  const minH = window.innerWidth <= 760 ? 180 : 280;
  const h = Math.max(minH, avail);
  card.style.height = h + 'px';
  card.scrollTop = 0;
  const th = $('#aiThread');
  if (th) th.scrollTop = Math.min(th.scrollTop, Math.max(0, th.scrollHeight - th.clientHeight));
}
function aiSetStatus(msg) {
  const el = $('#aiStatus');
  if (el) el.textContent = msg || '';
  const st = $('#aiStop');
  if (st) st.hidden = !msg;
}
function aiPoster(name) {
  const p = POSTERS[name];
  if (p) return `<img src="/api/poster?u=${encodeURIComponent(p)}" loading="lazy" alt="">`;
  const ch = String(name || '影').trim().slice(0, 1) || '影';
  return `<div class="rph">${esc(ch)}</div>`;
}
function aiMetaOf(x) {
  const bits = [];
  if (x.dir) bits.push(x.dir);
  if (x.year) bits.push(x.year + ' 年');
  if (x.rate && Number(x.rate) > 0) bits.push('豆瓣 ' + x.rate);
  if (Array.isArray(x.types) && x.types.length) bits.push(x.types.slice(0, 3).join(' / '));
  else if (x.region) bits.push(x.region);
  return bits.join(' · ');
}
function aiFmtWhen(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n), now = new Date();
  const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `今天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}
function aiHistCountUpdate() {
  const n = AI_HISTORY.length;
  const badge = $('#aiHistCount');
  if (badge) { badge.textContent = n > 99 ? '99+' : String(n); badge.hidden = !n; }
  const newBtn = $('#aiNew');
  const th = $('#aiThread');
  const hasTurns = !!(th && th.classList.contains('has-turns'));
  if (newBtn) newBtn.hidden = !(n || hasTurns);
}
function aiHistRender() {
  const list = $('#aiHistList');
  if (!list) return;
  if (!AI_HISTORY.length) {
    list.innerHTML = '<div class="ai-hist-empty">还没有对话记录，问一句就会自动存下来</div>';
    return;
  }
  list.innerHTML = AI_HISTORY.map((c) => `<div class="ai-hist-item${c.id === AI_CID ? ' on' : ''}" data-ai-cid="${esc(c.id)}" role="button" tabindex="0">
    <div class="ai-hist-txt"><b>${esc(c.title || '未命名对话')}</b><em>${Number(c.turns) || 0} 轮 · ${esc(aiFmtWhen(c.updatedAt))}</em></div>
    <button type="button" class="ai-hist-del" data-ai-del="${esc(c.id)}" title="删除这条对话记录" aria-label="删除这条对话记录">✕</button>
  </div>`).join('');
  list.querySelectorAll('.ai-hist-item').forEach((el) => {
    const open = () => aiOpenConv(el.dataset.aiCid || '');
    el.onclick = (ev) => { if (ev.target && ev.target.closest && ev.target.closest('.ai-hist-del')) return; open(); };
    el.onkeydown = (ev) => { if (ev.target && ev.target.closest && ev.target.closest('.ai-hist-del')) return; if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); } };
  });
  list.querySelectorAll('.ai-hist-del').forEach((b) => {
    b.onclick = (ev) => { ev.stopPropagation(); aiDeleteConv(b.dataset.aiDel || ''); };
  });
}
function aiCloseHist() {
  const box = $('#aiHist'), btn = $('#aiHistBtn');
  if (box) box.hidden = true;
  if (btn) { btn.classList.remove('on'); btn.setAttribute('aria-expanded', 'false'); }
}
function aiToggleHist(force) {
  const box = $('#aiHist'), btn = $('#aiHistBtn');
  if (!box || !btn) return;
  const open = force === undefined ? box.hidden : !!force;
  box.hidden = !open;
  btn.classList.toggle('on', open);
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) aiHistRender();
}
async function aiLoadHistory(autoRestore) {
  if (AI_HIST_BUSY) return;
  AI_HIST_BUSY = true;
  try {
    const r = await api('GET', '/api/v3/ai-find/history', undefined, { quiet: true, timeoutMs: 12000 });
    if (r && r.ok) {
      AI_HISTORY = Array.isArray(r.items) ? r.items : [];
      aiHistRender();
      aiHistCountUpdate();
      const th = $('#aiThread');
      const hasTurns = !!(th && th.classList.contains('has-turns'));
      if (autoRestore && !AI_CID && !hasTurns && AI_HISTORY.length) await aiOpenConv(AI_HISTORY[0].id, { silent: true });
    }
  } catch (e) { /* 历史记录加载失败不影响找片 */ }
  finally { AI_HIST_BUSY = false; }
}
function aiConvUpdateKey(t) {
  return String((t && (t.updateKey || t.id)) || '').trim();
}
function aiConvUpdateSig(conv) {
  const turns = (conv && Array.isArray(conv.turns)) ? conv.turns : [];
  return turns.filter((t) => t && t.kind === 'update').map(aiConvUpdateKey).filter(Boolean).join('|');
}
function aiResetConversation() {
  AI_CID = null;
  AI_LAST_UPDATE_SIG = '';
  AI_UPDATE_SEEN = new Set();
  const thread = $('#aiThread'), hero = $('#aiHero');
  if (thread) {
    thread.querySelectorAll('.ai-turn').forEach((el) => el.remove());
    thread.classList.remove('has-turns');
    thread.scrollTop = 0;
  }
  if (hero) hero.hidden = false;
  aiHistCountUpdate();
  aiHistRender();
}
function aiRenderSavedConv(conv, opts) {
  const thread = $('#aiThread'), hero = $('#aiHero');
  if (!thread || !conv) return;
  thread.querySelectorAll('.ai-turn').forEach((el) => el.remove());
  const turns = Array.isArray(conv.turns) ? conv.turns : [];
  if (!turns.length) { aiResetConversation(); return; }
  AI_CID = conv.id;
  if (hero) hero.hidden = true;
  thread.classList.add('has-turns');
  const updates = turns.filter((t) => t && t.kind === 'update');
  const resolvedByTurn = new Map();
  const resolvedTitles = [];
  updates.forEach((u) => {
    const title = String(u.title || '').trim();
    if (title && !resolvedTitles.includes(title)) resolvedTitles.push(title);
    const tid = String(u.forTurnId || '').trim();
    if (!tid) return;
    if (!resolvedByTurn.has(tid)) resolvedByTurn.set(tid, []);
    resolvedByTurn.get(tid).push(u);
  });
  const seen = new Set();
  turns.forEach((t) => {
    if (!t || typeof t !== 'object') return;
    // 系统入库通知：只画机器人气泡，不画「用户提问」气泡
    if (t.kind === 'update') {
      const upEl = document.createElement('div');
      upEl.className = 'ai-turn bot ai-update';
      upEl.dataset.turnId = String(t.id || '');
      upEl.dataset.updateKey = aiConvUpdateKey(t);
      upEl.innerHTML = '<div class="ai-avatar" aria-hidden="true">✦</div><div class="ai-bot"><div class="ai-result"></div></div>';
      aiPaintResult(upEl, t.result || { ok: false, msg: '这条入库通知没有内容' });
      thread.appendChild(upEl);
      seen.add(aiConvUpdateKey(t));
      return;
    }
    const userEl = document.createElement('div');
    userEl.className = 'ai-turn user';
    const bubble = document.createElement('div');
    bubble.className = 'ai-bubble';
    bubble.textContent = String(t.q || '');
    userEl.appendChild(bubble);
    thread.appendChild(userEl);
    const botEl = document.createElement('div');
    botEl.className = 'ai-turn bot';
    botEl.dataset.turnId = String(t.id || '');
    botEl.innerHTML = '<div class="ai-avatar" aria-hidden="true">✦</div><div class="ai-bot"><div class="ai-result"></div></div>';
    const resolved = resolvedByTurn.get(String(t.id || '')) || [];
    aiPaintResult(botEl, t.result || { ok: false, msg: '这条回答没有保存成功' }, { resolved, resolvedTitles });
    thread.appendChild(botEl);
  });
  aiBindTurn(thread);
  AI_UPDATE_SEEN = seen;
  AI_LAST_UPDATE_SIG = aiConvUpdateSig(conv);
  requestAnimationFrame(() => {
    thread.scrollTop = thread.scrollHeight;
    aiHistCountUpdate();
    if (opts && opts.fromSync && opts.scrollNew) thread.scrollTop = thread.scrollHeight;
  });
}
async function aiOpenConv(cid, opts) {
  const id = String(cid || '').trim();
  if (!id) return;
  if (AI_ABORT || AI_CUR) aiStopCurrent('已切换到另一条对话。');
  try {
    const r = await api('GET', '/api/v3/ai-find/history?cid=' + encodeURIComponent(id), undefined, { quiet: true, timeoutMs: 12000 });
    if (!r || !r.ok || !r.conversation) throw new Error((r && r.msg) || '读取对话记录失败');
    aiRenderSavedConv(r.conversation);
    aiCloseHist();
    aiHistRender();
    if (typeof syncAiViewport === 'function') requestAnimationFrame(syncAiViewport);
  } catch (e) {
    if (!opts || !opts.silent) toast((e && e.message) || '读取对话记录失败');
  }
}
// 轮询当前对话有没有新追加的「入库完成」消息；只在 AI 找片页可见且没有正在提问时拉取
async function aiSyncActiveConversation() {
  if (AI_SYNC_BUSY || !AI_CID || AI_ABORT || AI_CUR) return;
  if (document.body.dataset.v !== 'find' || document.body.dataset.ft !== 'ai') return;
  AI_SYNC_BUSY = true;
  const cid = AI_CID;
  try {
    const r = await api('GET', '/api/v3/ai-find/history?cid=' + encodeURIComponent(cid), undefined, { quiet: true, timeoutMs: 10000 });
    if (AI_CID !== cid || AI_ABORT || AI_CUR) return;
    if (document.body.dataset.v !== 'find' || document.body.dataset.ft !== 'ai') return;
    if (!r || !r.ok || !r.conversation) return;
    const sig = aiConvUpdateSig(r.conversation);
    if (sig === AI_LAST_UPDATE_SIG) return;
    const updates = (r.conversation.turns || []).filter((t) => t && t.kind === 'update');
    const fresh = updates.filter((t) => !AI_UPDATE_SEEN.has(aiConvUpdateKey(t)));
    aiRenderSavedConv(r.conversation, { fromSync: true, scrollNew: fresh.length > 0 });
    if (fresh.length) {
      const last = fresh[fresh.length - 1];
      const msg = (last.result && last.result.answer && last.result.answer.title) || '有一部片已经入库，可以直接播放了';
      toast(msg);
    }
    aiLoadHistory(false);
  } catch (e) { /* 同步失败不影响当前对话 */ }
  finally { AI_SYNC_BUSY = false; }
}
async function aiDeleteConv(cid) {
  const id = String(cid || '').trim();
  if (!id) return;
  try {
    const r = await api('POST', '/api/v3/ai-find/history/delete', { cid: id }, { quiet: true, noRetry: true, timeoutMs: 10000 });
    if (!r || !r.ok) throw new Error((r && r.msg) || '删除失败');
    AI_HISTORY = AI_HISTORY.filter((x) => x.id !== id);
    if (AI_CID === id) aiResetConversation();
    aiHistRender();
    aiHistCountUpdate();
    toast('已删除这条对话记录');
  } catch (e) { toast((e && e.message) || '删除对话记录失败'); }
}
function aiNowPlay(btn) {
  const title = String((btn && btn.dataset && btn.dataset.aiNow) || '').trim();
  if (!title) return;
  if (typeof quickPlay !== 'function') { toast('播放器还没准备好，刷新页面再试'); return; }
  const turnEl = btn && btn.closest ? btn.closest('.ai-turn.bot') : null;
  const turnId = String((turnEl && turnEl.dataset.turnId) || '').trim();
  // 复用找片页的「入库并播」：自动找种、入库、下完自动起播；没有完全同名时会先弹确认
  return quickPlay({ q: title, title, noIso: true, aiCid: AI_CID || '', aiTurnId: turnId, aiTitle: title }, btn);
}
function aiItemRow(x) {
  const name = String(x.name || x.title || '影片');
  const meta = aiMetaOf(x);
  const reason = String(x.reason || x.intro || '').trim();
  return `<div class="ai-row" data-id="${esc(x.id || '')}" data-d="${esc(x.dir || '')}" data-n="${esc(name)}" role="button" tabindex="0" title="点击直接播放">
    <div class="ai-poster">${aiPoster(name)}</div>
    <div class="ai-main">
      <div class="ai-name">${esc(name)}</div>
      ${meta ? `<div class="ai-meta">${esc(meta)}</div>` : ''}
      ${reason ? `<div class="ai-reason">${esc(reason)}</div>` : ''}
    </div>
    <span class="ai-row-go ai-play-go" aria-hidden="true">▶ 播放</span>
  </div>`;
}
function aiPickRow(w, resolvedTitles) {
  const title = String(w.title || '');
  const done = !!(resolvedTitles && resolvedTitles.some((t) => String(t || '').trim() === title.trim()));
  const ch = title.trim().slice(0, 1) || '影';
  const meta = [w.year ? w.year + ' 年' : '', w.rating ? '豆瓣 ' + w.rating : '', w.type === 'tv' ? '电视剧' : (w.type === 'movie' ? '电影' : '')].filter(Boolean).join(' · ');
  const cover = w.cover
    ? `<img src="/api/poster?u=${encodeURIComponent(w.cover)}" data-ph="${esc(ch)}" loading="lazy" alt="">`
    : `<div class="rph">${esc(ch)}</div>`;
  return `<div class="ai-pick">
    <div class="ai-pick-info">
      <span class="ai-pick-poster">${cover}</span>
      <span class="ai-pick-main"><b>${esc(title)}</b><em>${meta ? esc(meta) + ' · ' : ''}${done ? '已入库' : '库里没有'}</em></span>
    </div>
    <div class="ai-pick-acts">
      ${done
        ? '<span class="ai-pick-done">已入库，看下面最新消息点开播放</span>'
        : `<button type="button" class="ai-pick-want" data-ai-want="${esc(title)}">＋ 加入想看</button>
      <button type="button" class="ai-pick-now" data-ai-now="${esc(title)}" title="立即找片入库并开始播放">⚡ 立即入库观看</button>`}
    </div>
  </div>`;
}
function aiActionHtml(a) {
  if (!a || typeof a !== 'object') return '';
  if (a.type === 'now') {
    const title = String(a.title || '');
    return `<button type="button" class="ai-act primary" data-ai-now="${esc(title)}">⚡ ${esc(a.label || '立即入库观看')}</button>`;
  }
  if (a.type === 'want') {
    const title = String(a.title || '');
    return `<button type="button" class="ai-act" data-ai-want="${esc(title)}">＋ ${esc(a.label || '加入想看')}</button>`;
  }
  if (a.type === 'ask') {
    const q = String(a.q || '');
    return `<button type="button" class="ai-act ghost" data-ai-ask="${esc(q)}">↪ ${esc(a.label || q)}</button>`;
  }
  return '';
}
function aiMissHtml(m) {
  const title = String(m.title || '');
  const ch = title.trim().slice(0, 1) || '影';
  const meta = [
    m.year ? m.year + ' 年' : '',
    m.episode ? m.episode + ' 集' : '',
    m.kind || '',
    (m.genres || []).filter((g) => g && g !== m.kind).slice(0, 2).join(' / '),
  ].filter(Boolean).join(' · ');
  const poster = m.poster
    ? `<img src="/api/poster?u=${encodeURIComponent(m.poster)}" data-ph="${esc(ch)}" loading="lazy" alt="">`
    : `<div class="rph">${esc(ch)}</div>`;
  return `<div class="ai-sec"><div class="ai-sec-h">片子资料 <span>豆瓣查到的</span></div>
    <div class="ai-miss">
      <div class="ai-miss-poster">${poster}</div>
      <div class="ai-miss-main">
        <b>${esc(title)}</b>
        ${meta ? `<span>${esc(meta)}</span>` : ''}
        <p>片库里暂时没有能直接播放的片源，点下面「立即入库观看」马上找片入库播放，或点「加入想看」让每日推荐继续帮你盯着找。</p>
      </div>
    </div>
  </div>`;
}
function aiUpsertStep(turnEl, step) {
  const bot = turnEl && turnEl.querySelector('.ai-bot');
  if (!bot || !step || !step.key) return;
  let ul = bot.querySelector('.ai-steps');
  if (!ul) {
    ul = document.createElement('ul');
    ul.className = 'ai-steps';
    bot.insertBefore(ul, bot.firstChild);
  }
  let li = ul.querySelector('.ai-step[data-sk="' + String(step.key).replace(/"/g, '') + '"]');
  if (!li) {
    li = document.createElement('li');
    li.dataset.sk = String(step.key);
    li.innerHTML = '<span class="ai-step-ic" aria-hidden="true"></span><span class="ai-step-body"><b></b><em></em></span>';
    ul.appendChild(li);
  }
  const st = ['active', 'done', 'skip', 'fail'].includes(step.state) ? step.state : 'active';
  li.className = 'ai-step ' + st;
  const b = li.querySelector('b'), em = li.querySelector('em');
  if (b) b.textContent = step.label || '';
  if (em) { em.textContent = step.detail || ''; em.style.display = step.detail ? '' : 'none'; }
  const stTxt = st === 'done' ? '完成' : st === 'skip' ? '跳过' : st === 'fail' ? '没查到' : '进行中';
  li.setAttribute('aria-label', (step.label || '') + ' ' + stTxt + (step.detail ? '：' + step.detail : ''));
}
function aiNearBottom(th) {
  if (!th) return true;
  return th.scrollHeight - th.scrollTop - th.clientHeight < 150;
}
function aiScrollThread(force) {
  const th = $('#aiThread');
  if (!th) return;
  if (force || aiNearBottom(th)) th.scrollTop = th.scrollHeight;
}
function aiBindTurn(turnEl) {
  turnEl.querySelectorAll('.ai-row[data-id]').forEach((el) => {
    if (!el.dataset.id) return;
    const play = () => playItem(el.dataset.id, el.dataset.d || '', el.dataset.n || '');
    el.onclick = play;
    el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); } };
  });
  turnEl.querySelectorAll('[data-ai-ask]').forEach((b) => { b.onclick = () => aiAsk(b.dataset.aiAsk || ''); });
  turnEl.querySelectorAll('[data-ai-want]').forEach((b) => { b.onclick = () => aiAddWant(b); });
  turnEl.querySelectorAll('[data-ai-now]').forEach((b) => { b.onclick = () => aiNowPlay(b); });
  turnEl.querySelectorAll('.ai-miss-poster img, .ai-pick-poster img').forEach((img) => {
    img.onerror = () => {
      const box = img.parentNode;
      if (box) box.innerHTML = '<div class="rph">' + esc(img.dataset.ph || '影') + '</div>';
    };
  });
}
async function aiAddWant(btn) {
  const title = String(btn.dataset.aiWant || '').trim();
  if (!title) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在加入…';
  try {
    const r = await api('POST', '/api/requests', { title }, { timeoutMs: 12000, noRetry: true });
    if (!r || !r.ok) throw new Error((r && r.msg) || '加入想看失败');
    btn.textContent = '已加入想看 ✓';
    btn.classList.add('ghost');
    toast(r.msg || '已加入每日推荐，系统会自己找片下载');
  } catch (e) {
    btn.disabled = false;
    btn.textContent = old;
    toast((e && e.message) || '加入想看失败');
  }
}
function aiPaintResult(turnEl, d, opts) {
  const bot = turnEl.querySelector('.ai-bot');
  const host = turnEl.querySelector('.ai-result');
  if (!bot || !host) return;
  if (Array.isArray(d.steps) && d.steps.length) d.steps.forEach((s) => aiUpsertStep(turnEl, s));
  const busy = bot.querySelector('.ai-working');
  if (busy) busy.remove();
  const resolved = (opts && Array.isArray(opts.resolved)) ? opts.resolved : [];
  const resolvedTitles = (opts && Array.isArray(opts.resolvedTitles)) ? opts.resolvedTitles : [];
  const normT = (s) => String(s || '').trim();
  const resSet = new Set(resolvedTitles.map(normT).filter(Boolean));
  const missTitle = d.miss && d.miss.title ? normT(d.miss.title) : '';
  const missResolved = !!(missTitle && resSet.has(missTitle));
  const parts = [];
  const a = d.answer || {};
  if (d.ok === false) {
    parts.push(`<div class="ai-err">${esc(d.msg || 'AI 找片暂时不可用')}</div>`);
  } else {
    if (a.title || a.text) {
      parts.push(`<div class="ai-answer">${a.title ? `<div class="ai-atitle">${esc(a.title)}</div>` : ''}${a.text ? `<div class="ai-atext">${esc(a.text)}</div>` : ''}</div>`);
    }
    const items = Array.isArray(d.items) ? d.items : [];
    if (items.length) {
      const listHead = d.updateKind ? '已经入库，现在就能看' : `你库里找到 ${items.length} 部`;
      parts.push(`<div class="ai-sec"><div class="ai-sec-h">${listHead} <span>点一下直接播放</span></div><div class="ai-list">${items.map(aiItemRow).join('')}</div></div>`);
    }
    const picks = Array.isArray(d.shortlist) ? d.shortlist : [];
    if (picks.length) {
      const ptype = (d.intent && d.intent.form === 'movie') ? '电影' : ((d.intent && d.intent.form === 'tv') ? '电视剧' : '作品');
      const isSeries = d.kind === 'series' && d.series;
      const who = (d.person && d.person.name) ? d.person.name : '';
      const total = isSeries && Array.isArray(d.series.titles) ? d.series.titles.length : 0;
      const head = isSeries ? `“${d.series.name}”系列${ptype}` : `${who}口碑靠前的${ptype}`;
      const sub = isSeries
        ? (total ? `系列共 ${total} 部，` : '') + '可立即入库观看或加想看'
        : '库里没有，可立即入库观看或加想看';
      parts.push(`<div class="ai-sec"><div class="ai-sec-h">${esc(head)} <span>${esc(sub)}</span></div><div class="ai-picks">${picks.map((w) => aiPickRow(w, resolvedTitles)).join('')}</div></div>`);
    }
    if (d.miss && !missResolved) parts.push(aiMissHtml(d.miss));
    if (d.miss && missResolved) {
      parts.push(`<div class="ai-update-hint">《${esc(d.miss.title)}》已经入库好了，看下面最新一条消息，点一下就能直接播放。</div>`);
    }
    let acts = Array.isArray(d.actions) ? d.actions.slice() : [];
    if (resSet.size) {
      acts = acts.filter((x) => !(x && (x.type === 'now' || x.type === 'want') && resSet.has(normT(x.title))));
    }
    if (missResolved) acts = acts.filter((x) => !(x && (x.type === 'now' || x.type === 'want')));
    const actHtml = acts.map(aiActionHtml).filter(Boolean);
    if (actHtml.length) parts.push(`<div class="ai-actions">${actHtml.join('')}</div>`);
    if (!parts.length) {
      parts.push('<div class="ai-atext">这轮没找到很贴的结果，换个说法再问一次试试，比如带上片名、演员名或“科幻 / 悬疑”。</div>');
    }
  }
  host.innerHTML = parts.join('');
  turnEl.classList.remove('is-running');
  turnEl.dataset.done = '1';
  aiBindTurn(turnEl);
}
function aiPaintError(turnEl, msg, q) {
  const bot = turnEl.querySelector('.ai-bot');
  const host = turnEl.querySelector('.ai-result');
  if (!bot || !host) return;
  const busy = bot.querySelector('.ai-working');
  if (busy) busy.remove();
  host.innerHTML = `<div class="ai-err">${esc(msg || 'AI 找片暂时不可用')}</div>
    <div class="ai-actions"><button type="button" class="ai-act ghost" data-ai-ask="${esc(q || '')}">↻ 重新问一次</button></div>`;
  turnEl.classList.remove('is-running');
  aiBindTurn(turnEl);
}
function aiMarkStale(turnEl, note) {
  if (!turnEl || turnEl.dataset.done === '1') return;
  turnEl.classList.add('is-stale');
  turnEl.classList.remove('is-running');
  turnEl.querySelectorAll('.ai-step.active').forEach((li) => { li.classList.remove('active'); li.classList.add('skip'); });
  const busy = turnEl.querySelector('.ai-working');
  if (busy) busy.remove();
  const bot = turnEl.querySelector('.ai-bot');
  if (bot && note && !turnEl.querySelector('.ai-stopped')) {
    const p = document.createElement('div');
    p.className = 'ai-stopped';
    p.textContent = note;
    bot.appendChild(p);
  }
}
function aiStopCurrent(note) {
  AI_SEQ++;
  const cur = AI_CUR;
  if (AI_ABORT) { try { AI_ABORT.abort(); } catch (e) { /* 忽略 */ } AI_ABORT = null; }
  if (AI_TIMEOUT) { clearTimeout(AI_TIMEOUT); AI_TIMEOUT = null; }
  AI_CUR = null;
  if (cur && cur.turn) aiMarkStale(cur.turn, note || '已停止这轮查找。');
  aiSetStatus('');
}
function aiGrow() {
  const el = $('#aiQ');
  if (!el) return;
  el.style.height = 'auto';
  const h = Math.max(38, Math.min(120, el.scrollHeight || 38));
  el.style.height = h + 'px';
}
async function aiAsk(rawQ) {
  const q = String(rawQ == null ? (($('#aiQ') && $('#aiQ').value) || '') : (rawQ || '')).trim().slice(0, 120);
  if (!q) {
    const inp = $('#aiQ');
    if (inp) inp.focus();
    toast('先说说你想看什么，比如“杨幂的电视剧”或“成龙电影”');
    return;
  }
  if (AI_ABORT) aiStopCurrent('你已经换了新问题，这轮先停下。');
  if (AI_TIMEOUT) { clearTimeout(AI_TIMEOUT); AI_TIMEOUT = null; }
  const seq = ++AI_SEQ;
  const ctrl = new AbortController();
  AI_ABORT = ctrl;

  const thread = $('#aiThread'), hero = $('#aiHero'), inp = $('#aiQ');
  if (inp) inp.value = '';
  aiGrow();
  if (hero) hero.hidden = true;
  if (thread) thread.classList.add('has-turns');

  const userEl = document.createElement('div');
  userEl.className = 'ai-turn user';
  const bubble = document.createElement('div');
  bubble.className = 'ai-bubble';
  bubble.textContent = q;
  userEl.appendChild(bubble);
  thread.appendChild(userEl);

  const botEl = document.createElement('div');
  botEl.className = 'ai-turn bot is-running';
  botEl.innerHTML = '<div class="ai-avatar" aria-hidden="true">✦</div><div class="ai-bot"><div class="ai-result"></div></div>';
  const botCard = botEl.querySelector('.ai-bot');
  const resultEl = botEl.querySelector('.ai-result');
  const working = document.createElement('div');
  working.className = 'ai-working';
  working.setAttribute('aria-hidden', 'true');
  working.innerHTML = '<i></i><i></i><i></i><span>正在开找…</span>';
  botCard.insertBefore(working, resultEl);
  thread.appendChild(botEl);
  const newBtn = $('#aiNew');
  if (newBtn) newBtn.hidden = false;
  aiHistCountUpdate();
  const turnId = 't_' + Date.now().toString(36) + '_' + (++AI_TURN_SEQ);
  botEl.dataset.turnId = turnId;
  const reqBody = { q, cid: AI_CID || '', turnId };
  AI_CUR = { seq, turn: botEl, q };
  aiSetStatus('正在帮你找…');
  thread.scrollTop = thread.scrollHeight;

  AI_TIMEOUT = setTimeout(() => {
    if (seq === AI_SEQ && AI_ABORT === ctrl) {
      try { ctrl.abort(); } catch (e) { /* 忽略 */ }
    }
  }, 55000);

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (hubToken()) headers['x-hub-token'] = hubToken();
    let res = await fetch('/api/v3/ai-find/stream', { method: 'POST', credentials: 'include', headers, body: JSON.stringify(reqBody), signal: ctrl.signal });
    if (seq !== AI_SEQ) return;
    if (res.status === 401) { goLogin(); return; }
    const ct = String(res.headers.get('content-type') || '');
    let result = null;
    if (res.ok && ct.includes('ndjson') && res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const dec = new TextDecoder('utf-8');
      let buf = '', done = false;
      while (!done) {
        const rd = await reader.read();
        done = !!rd.done;
        buf += dec.decode(rd.value || new Uint8Array(), { stream: !done });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let obj = null;
          try { obj = JSON.parse(line); } catch (e) { continue; }
          if (seq !== AI_SEQ) { try { reader.cancel(); } catch (e) { /* 忽略 */ } return; }
          if (obj.type === 'step' && obj.step) {
            const near = aiNearBottom(thread);
            aiUpsertStep(botEl, obj.step);
            if (near) thread.scrollTop = thread.scrollHeight;
          } else if (obj.type === 'result' && obj.data) {
            result = obj.data;
          } else if (obj.type === 'error') {
            throw new Error(obj.msg || 'AI 找片暂时不可用');
          }
        }
      }
      const tail = buf.trim();
      if (tail && seq === AI_SEQ) {
        let obj = null;
        try { obj = JSON.parse(tail); } catch (e) { obj = null; }
        if (obj) {
          if (obj.type === 'result' && obj.data) result = obj.data;
          else if (obj.type === 'step' && obj.step) aiUpsertStep(botEl, obj.step);
          else if (obj.type === 'error') throw new Error(obj.msg || 'AI 找片暂时不可用');
        }
      }
    }
    if (!result && seq === AI_SEQ) {
      // 流式通道不可用（老版本/代理吞流）时，退回普通接口拿同一份结果
      const d = await api('POST', '/api/v3/ai-find', reqBody, { timeoutMs: 50000, noRetry: true, quiet: true });
      if (!d || d.ok === false) throw new Error((d && d.msg) || 'AI 找片暂时不可用');
      result = d;
    }
    if (seq !== AI_SEQ) return;
    if (!result) throw new Error('这轮没拿到结果，稍后再试一次');
    if (result.conversationId) AI_CID = result.conversationId;
    if (result.turnId) botEl.dataset.turnId = String(result.turnId);
    const near = aiNearBottom(thread);
    aiPaintResult(botEl, result);
    // 结果出来后停在回复开头，先让用户看到「片库里哪部能直接播」，不要一上来滚到最底下的想看清单
    if (near) thread.scrollTop = Math.max(0, botEl.offsetTop - 8);
    aiHistCountUpdate();
    aiLoadHistory(false);
  } catch (e) {
    if (seq !== AI_SEQ) return;
    const aborted = !!(ctrl.signal && ctrl.signal.aborted);
    const msg = aborted ? '这轮找片超过 55 秒还没回来，先停下了。可以稍后再试，或把问题说具体一点。' : ((e && e.message) || 'AI 找片暂时不可用');
    aiPaintError(botEl, msg, q);
  } finally {
    if (seq === AI_SEQ) {
      AI_ABORT = null;
      AI_CUR = null;
      if (AI_TIMEOUT) { clearTimeout(AI_TIMEOUT); AI_TIMEOUT = null; }
      aiSetStatus('');
    }
  }
}
(function initAiFind() {
  const form = $('#aiForm'), qEl = $('#aiQ'), stopBtn = $('#aiStop'), newBtn = $('#aiNew');
  if (!form || !qEl) return;
  form.addEventListener('submit', (e) => { e.preventDefault(); aiAsk(); });
  qEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      aiAsk();
    }
  });
  qEl.addEventListener('input', aiGrow);
  if (stopBtn) stopBtn.onclick = () => aiStopCurrent('已停止这轮查找，可以换个说法再问。');
  if (newBtn) newBtn.onclick = () => {
    if (AI_ABORT || AI_CUR) aiStopCurrent('已开始新对话。');
    aiCloseHist();
    aiResetConversation();
    if (qEl) qEl.focus();
  };
  const histBtn = $('#aiHistBtn'), histClose = $('#aiHistClose');
  if (histBtn) histBtn.onclick = (e) => { e.stopPropagation(); aiToggleHist(); };
  if (histClose) histClose.onclick = () => aiCloseHist();
  document.addEventListener('click', (e) => {
    const box = $('#aiHist');
    if (!box || box.hidden) return;
    if (box.contains(e.target) || (histBtn && histBtn.contains(e.target))) return;
    aiCloseHist();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { const box = $('#aiHist'); if (box && !box.hidden) aiCloseHist(); }
  });
  // 进页面就把当前账号的历史对话拉回来；有记录默认续上最近一条，没有就停在空白引导页
  aiLoadHistory(true);
  // 下载/入库完成后服务端会往当前对话追加可播放消息；停在 AI 找片页时定时拉一下，不用手动刷新
  setInterval(() => {
    if (document.hidden) return;
    if (document.body.dataset.v === 'find' && document.body.dataset.ft === 'ai') aiSyncActiveConversation();
  }, 6000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && document.body.dataset.v === 'find' && document.body.dataset.ft === 'ai') aiSyncActiveConversation();
  });
  window.addEventListener('resize', () => { if (document.body.dataset.ft === 'ai') syncAiViewport(); });
  window.addEventListener('orientationchange', () => setTimeout(syncAiViewport, 120));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => { if (document.body.dataset.ft === 'ai') syncAiViewport(); });
  // 顶部提示条/搜索栏/账号告警出现时会把卡片往下挤，自动按新位置重算高度，输入栏不会被顶出视口
  let aiSyncQueued = false;
  const queueAiSync = () => {
    if (aiSyncQueued || document.body.dataset.ft !== 'ai') return;
    aiSyncQueued = true;
    requestAnimationFrame(() => { aiSyncQueued = false; syncAiViewport(); });
  };
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(queueAiSync);
    [document.querySelector('header'), document.querySelector('.findtabs'), document.querySelector('.wrap')].forEach((el) => { if (el) ro.observe(el); });
  }
  if (window.MutationObserver) {
    const mo = new MutationObserver(queueAiSync);
    mo.observe(document.body, { childList: true, subtree: true });
  }
})();

function setDailySub(tab) {
  if (!['list', 'rules'].includes(tab)) tab = 'list';
  const bar = $('#dailyTabs');
  if (bar) bar.querySelectorAll('button[data-dt]').forEach((b) => b.classList.toggle('on', b.dataset.dt === tab));
  paintTabPills();
  const list = $('#dailyListPane'), rules = $('#dailyRulesPane');
  if (list) list.classList.toggle('on', tab === 'list');
  if (rules) rules.classList.toggle('on', tab === 'rules');
  replayPaneSwap(tab === 'list' ? list : rules);
  if (document.body.dataset.v === 'find' && document.body.dataset.ft === 'daily') {
    try {
      const q = new URLSearchParams(location.hash.slice(1));
      q.set('view', 'find'); q.set('ft', 'daily'); q.set('dt', tab);
      const h = '#' + q.toString();
      if (location.hash !== h) history.replaceState(history.state, '', h);
    } catch (e) { /* 忽略 */ }
  }
}
(function bindDailyTabs() {
  const bar = $('#dailyTabs');
  if (!bar) return;
  bar.querySelectorAll('button[data-dt]').forEach((b) => { b.onclick = () => setDailySub(b.dataset.dt); });
})();
// 各分区的数据按需加载：打开网页时只取「看片」要用的，别的一律等点到那一块再拉
function ensureViewData(v) {
  if (v === 'me') {
    loadStatus(); loadProgress(); loadScrapeSettings(); pollScrape();
    return;
  }
  if (VIEW_LOADED[v]) return;
  VIEW_LOADED[v] = true;
  if (v === 'find') { loadQueue(); loadDaily(); loadScrapeSettings(); }
  else if (v === 'sub') { setSubTab(SUB_TAB); loadSubs(); }
}
// ---------------- 电脑端液态玻璃融合层 ----------------
// 目标胶囊先亮起，旧胶囊作为拖尾追上去；两块放在同一个 SVG goo 滤镜里，
// 靠近时边缘先粘连拉桥、合成一整块，再收成目标胶囊。手机端不启用。
function ensureGooDefs() {
  if (document.getElementById('vgooFilter')) return;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
  svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
  svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
  const defs = document.createElementNS(NS, 'defs');
  const filter = document.createElementNS(NS, 'filter');
  filter.setAttribute('id', 'vgooFilter');
  filter.setAttribute('x', '-24%'); filter.setAttribute('y', '-90%');
  filter.setAttribute('width', '148%'); filter.setAttribute('height', '280%');
  filter.setAttribute('color-interpolation-filters', 'sRGB');
  const blur = document.createElementNS(NS, 'feGaussianBlur');
  blur.setAttribute('in', 'SourceGraphic'); blur.setAttribute('stdDeviation', '9'); blur.setAttribute('result', 'blur');
  const goo = document.createElementNS(NS, 'feColorMatrix');
  goo.setAttribute('in', 'blur'); goo.setAttribute('mode', 'matrix');
  goo.setAttribute('values', '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 24 -10');
  goo.setAttribute('result', 'goo');
  // 阈值会把半透明玻璃压成不透明色块；这里在融合后的形状外缘补一圈细亮边，
  // 对应原 .vpill 的 1px accent 描边，避免液态胶囊看起来变平。
  const erode = document.createElementNS(NS, 'feMorphology');
  erode.setAttribute('in', 'goo'); erode.setAttribute('operator', 'erode');
  erode.setAttribute('radius', '1.1'); erode.setAttribute('result', 'gooInner');
  const rimCut = document.createElementNS(NS, 'feComposite');
  rimCut.setAttribute('in', 'goo'); rimCut.setAttribute('in2', 'gooInner');
  rimCut.setAttribute('operator', 'out'); rimCut.setAttribute('result', 'rimMask');
  const rimFlood = document.createElementNS(NS, 'feFlood');
  rimFlood.setAttribute('id', 'vgooRim');
  rimFlood.setAttribute('flood-color', '#4f8bc2'); rimFlood.setAttribute('flood-opacity', '0.85');
  rimFlood.setAttribute('result', 'rimColor');
  const rimIn = document.createElementNS(NS, 'feComposite');
  rimIn.setAttribute('in', 'rimColor'); rimIn.setAttribute('in2', 'rimMask');
  rimIn.setAttribute('operator', 'in'); rimIn.setAttribute('result', 'rim');
  const glass = document.createElementNS(NS, 'feComposite');
  glass.setAttribute('in', 'rim'); glass.setAttribute('in2', 'goo');
  glass.setAttribute('operator', 'over'); glass.setAttribute('result', 'glass');
  const shadow = document.createElementNS(NS, 'feDropShadow');
  shadow.setAttribute('in', 'glass'); shadow.setAttribute('dx', '0'); shadow.setAttribute('dy', '5');
  shadow.setAttribute('stdDeviation', '6'); shadow.setAttribute('flood-color', '#000'); shadow.setAttribute('flood-opacity', '0.2');
  filter.append(blur, goo, erode, rimCut, rimFlood, rimIn, glass, shadow);
  defs.append(filter); svg.append(defs); document.body.append(svg);
}
function ensureGooLayer(nav) {
  let gs = nav.__gooPill;
  if (gs && gs.layer && nav.contains(gs.layer)) return gs;
  ensureGooDefs();
  nav.querySelectorAll(':scope > .vgoo').forEach((n) => n.remove());
  const layer = document.createElement('span');
  layer.className = 'vgoo'; layer.setAttribute('aria-hidden', 'true');
  const dest = document.createElement('i'); dest.className = 'vgoo-dest';
  const trail = document.createElement('i'); trail.className = 'vgoo-trail';
  layer.append(dest, trail);
  nav.insertBefore(layer, nav.firstChild);
  gs = nav.__gooPill = { layer, dest, trail, anim: null, last: null };
  return gs;
}
function setGooRect(el, r) {
  el.style.left = r.x + 'px'; el.style.top = r.y + 'px';
  el.style.width = Math.max(0, r.w) + 'px'; el.style.height = Math.max(0, r.h) + 'px';
}
function paintGooPill(nav, x, y, w, h, instant, prevRect) {
  const gs = ensureGooLayer(nav);
  const prev = prevRect || gs.last;
  const trailNow = gs.anim && gs.anim.trailRect ? gs.anim.trailRect : null;
  if (gs.anim) { cancelAnimationFrame(gs.anim.raf); gs.anim = null; }
  const rect = { x, y, w, h };
  setGooRect(gs.dest, rect);
  const from = trailNow || prev;
  const dist = from ? Math.hypot((rect.x + rect.w / 2) - (from.x + from.w / 2),
    (rect.y + rect.h / 2) - (from.y + from.h / 2)) : 0;
  const changed = !!(from && from.w > 0 && from.h > 0 &&
    (dist > 4 || Math.abs(rect.w - from.w) > 4));
  if (instant === true || !changed) {
    gs.trail.style.display = 'none';
    gs.last = rect;
    return;
  }
  const startRect = { x: from.x, y: from.y, w: from.w, h: from.h };
  const destAt = (p) => {
    const pop = Math.min(1, p / .52);
    const ep = 1 - Math.pow(1 - pop, 3);
    const dw = rect.w * (.58 + .42 * ep);
    return { x: rect.x + (rect.w - dw) / 2, y: rect.y, w: dw, h: rect.h };
  };
  setGooRect(gs.dest, destAt(0));
  gs.trail.style.display = 'block';
  setGooRect(gs.trail, startRect);
  const dur = Math.min(620, Math.max(420, 340 + dist * 1.4));
  const startAt = performance.now();
  const anim = { raf: 0, dur, startAt, startRect, to: rect, trailRect: startRect };
  gs.anim = anim;
  gs.last = rect;
  const ease = (t) => (t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const tick = (now) => {
    if (gs.anim !== anim) return;
    const p = Math.min(1, (now - startAt) / dur);
    setGooRect(gs.dest, destAt(p));
    let tr;
    if (p <= .72) {
      const u = ease(p / .72);
      const cx0 = startRect.x + startRect.w / 2, cy0 = startRect.y + startRect.h / 2;
      const cx1 = rect.x + rect.w / 2, cy1 = rect.y + rect.h / 2;
      const cx = cx0 + (cx1 - cx0) * u, cy = cy0 + (cy1 - cy0) * u;
      const tw = startRect.w + (rect.w - startRect.w) * u * .86;
      const th = startRect.h + (rect.h - startRect.h) * u;
      tr = { x: cx - tw / 2, y: cy - th / 2, w: tw, h: th };
    } else {
      const v = (p - .72) / .28;
      const e = 1 - Math.pow(1 - v, 2);
      const tw = rect.w * (1 - e);
      const th = rect.h * (1 - e * .55);
      tr = { x: rect.x + (rect.w - tw) / 2, y: rect.y + (rect.h - th) / 2, w: tw, h: th };
    }
    anim.trailRect = tr;
    setGooRect(gs.trail, tr);
    if (p < 1) anim.raf = requestAnimationFrame(tick);
    else {
      gs.anim = null;
      setGooRect(gs.dest, rect);
      gs.trail.style.display = 'none';
      gs.last = rect;
    }
  };
  anim.raf = requestAnimationFrame(tick);
}
// ---------------- 顶部/底部主菜单：一块玻璃胶囊滑到当前项 ----------------
// 只动 transform/left/width，胶囊里没有文字，重绘范围很小；横向快速连点也能跟上。
let vnavPillAnim = null;
function paintVnavPill(instant) {
  const nav = $('#vnav'), pill = $('#vnavPill');
  if (!nav || !pill) return;
  const active = nav.querySelector('button.on') || nav.querySelector('button[data-v]');
  if (!active) { pill.style.opacity = '0'; return; }
  const x = active.offsetLeft, y = active.offsetTop, w = active.offsetWidth, h = active.offsetHeight;
  if (!w || !h) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const lite = liteGlassUI();
  if (!lite && !reduce) {
    nav.classList.add('goo-on');
    paintGooPill(nav, x, y, w, h, instant, null);
    return;
  }
  nav.classList.remove('goo-on');
  const first = !pill.dataset.ready;
  const prevX = Number(pill.dataset.x || x);
  const dx = x - prevX;
  const apply = () => {
    pill.style.left = x + 'px';
    pill.style.top = y + 'px';
    pill.style.width = w + 'px';
    pill.style.height = h + 'px';
    pill.dataset.x = String(x);
    pill.dataset.ready = '1';
  };
  if (instant === true || first || reduce || lite) {
    if (vnavPillAnim) { try { vnavPillAnim.cancel(); } catch (e) { /* 忽略 */ } vnavPillAnim = null; }
    pill.style.transition = 'none';
    pill.style.transform = 'none';
    pill.style.transformOrigin = 'center';
    apply();
    pill.style.opacity = '1';
    return;
  }
  const dur = Math.min(520, Math.max(300, 250 + Math.abs(dx) * 1.4));
  pill.style.transition = `left ${dur}ms cubic-bezier(.22,.9,.28,1.08), top .24s ease, width ${dur}ms cubic-bezier(.22,.9,.28,1.08), height .24s ease, opacity .18s ease`;
  if (vnavPillAnim) { try { vnavPillAnim.cancel(); } catch (e) { /* 忽略 */ } vnavPillAnim = null; }
  // 移动方向决定拉伸的锚点：往右走拉左端，往左走拉右端；到位后回弹成原宽。
  const stretch = Math.min(.14, .025 + Math.abs(dx) / Math.max(140, w) * .08);
  pill.style.transformOrigin = dx >= 0 ? 'left center' : 'right center';
  if (Math.abs(dx) > 6 && stretch > .02) {
    vnavPillAnim = pill.animate([
      { transform: 'scaleX(1)' },
      { transform: `scaleX(${1 + stretch})`, offset: .48 },
      { transform: 'scaleX(1)' }
    ], { duration: dur + 40, easing: 'cubic-bezier(.18,.82,.24,1.1)' });
    vnavPillAnim.onfinish = () => {
      vnavPillAnim = null;
      pill.style.transformOrigin = 'center';
    };
  }
  apply();
  pill.style.opacity = '1';
}
function initVnavPill() {
  const nav = $('#vnav'), pill = $('#vnavPill');
  if (!nav || !pill) return;
  paintVnavPill(true);
  requestAnimationFrame(() => paintVnavPill(true));
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => paintVnavPill(true)).catch(() => {});
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      // 字体加粗/徽标变化会让按钮宽高变一点，ResizeObserver 如果这时立刻
      // 重定位，会把正在滑的胶囊「啪」地按到终点；动画期间只让动画自己跑完。
      if (vnavPillAnim || (nav.__gooPill && nav.__gooPill.anim) ||
        (pill.getAnimations && pill.getAnimations().some((a) => a.playState === 'running'))) return;
      paintVnavPill(true);
    });
    ro.observe(nav);
    nav.querySelectorAll('button[data-v]').forEach((b) => ro.observe(b));
  }
}
// ---------------- 其它分区标签：同一颗玻璃胶囊，同一套滑动/拉伸/回弹 ----------------
// 主菜单之外还有找片、追更、每日热门、影视库筛选、设置分区和下载队列几排标签。
// 只改这几排当前项的底色，胶囊统一由这里定位；动画逻辑和主菜单保持一致。
function ensureTabPill(nav) {
  let pill = nav.querySelector(':scope > .vpill');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'vpill';
    pill.setAttribute('aria-hidden', 'true');
    nav.insertBefore(pill, nav.firstChild);
  }
  return pill;
}
function paintTabPill(nav, instant) {
  if (!nav) return;
  const pill = ensureTabPill(nav);
  const active = nav.querySelector('button.on, .tab.on, .chip.on');
  if (!active) { pill.style.opacity = '0'; return; }
  const x = active.offsetLeft, y = active.offsetTop, w = active.offsetWidth, h = active.offsetHeight;
  if (!w || !h) { pill.style.opacity = '0'; return; }
  let st = nav.__tabPill;
  if (!st) st = nav.__tabPill = { pill, anim: null, x: x, y: y, w: w, h: h, ready: false };
  else if (st.pill !== pill) {
    // 队列标签每轮会重建按钮，胶囊跟着换节点；先按旧位置铺好，再滑到新位置。
    if (st.anim) { try { st.anim.cancel(); } catch (e) { /* 忽略 */ } st.anim = null; }
    const oldPill = st.pill;
    st.pill = pill;
    if (st.ready && oldPill) {
      pill.style.transition = 'none';
      pill.style.left = (st.x != null ? st.x : x) + 'px';
      pill.style.top = (st.y != null ? st.y : y) + 'px';
      pill.style.width = (st.w != null ? st.w : w) + 'px';
      pill.style.height = (st.h != null ? st.h : h) + 'px';
      pill.style.opacity = '1';
      void pill.offsetWidth;
    }
  }
  const first = !st.ready;
  const prevX = Number(st.x != null ? st.x : x);
  const dx = x - prevX;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const lite = liteGlassUI();
  if (!lite && !reduce) {
    const prevRect = st.ready ? { x: st.x, y: st.y, w: st.w, h: st.h } : null;
    if (st.anim) { try { st.anim.cancel(); } catch (e) { /* 忽略 */ } st.anim = null; }
    nav.classList.add('goo-on');
    st.x = x; st.y = y; st.w = w; st.h = h; st.ready = true;
    paintGooPill(nav, x, y, w, h, instant === true || first, prevRect);
    return;
  }
  nav.classList.remove('goo-on');
  const apply = () => {
    pill.style.left = x + 'px';
    pill.style.top = y + 'px';
    pill.style.width = w + 'px';
    pill.style.height = h + 'px';
    st.x = x;
    st.y = y;
    st.w = w;
    st.h = h;
    st.ready = true;
  };
  if (instant === true || first || reduce || lite) {
    if (st.anim) { try { st.anim.cancel(); } catch (e) { /* 忽略 */ } st.anim = null; }
    pill.style.transition = 'none';
    pill.style.transform = 'none';
    pill.style.transformOrigin = 'center';
    apply();
    pill.style.opacity = '1';
    return;
  }
  const dur = Math.min(520, Math.max(300, 250 + Math.abs(dx) * 1.4));
  pill.style.transition = `left ${dur}ms cubic-bezier(.22,.9,.28,1.08), top .24s ease, width ${dur}ms cubic-bezier(.22,.9,.28,1.08), height .24s ease, opacity .18s ease`;
  if (st.anim) { try { st.anim.cancel(); } catch (e) { /* 忽略 */ } st.anim = null; }
  const stretch = Math.min(.14, .025 + Math.abs(dx) / Math.max(140, w) * .08);
  pill.style.transformOrigin = dx >= 0 ? 'left center' : 'right center';
  if (Math.abs(dx) > 6 && stretch > .02) {
    st.anim = pill.animate([
      { transform: 'scaleX(1)' },
      { transform: `scaleX(${1 + stretch})`, offset: .48 },
      { transform: 'scaleX(1)' }
    ], { duration: dur + 40, easing: 'cubic-bezier(.18,.82,.24,1.1)' });
    st.anim.onfinish = () => {
      st.anim = null;
      pill.style.transformOrigin = 'center';
    };
  }
  apply();
  pill.style.opacity = '1';
}
function paintTabPills(instant) {
  document.querySelectorAll('#findTabs,#subTabs,#dailyTabs,#tabs,#setNav,#qTabs,#toolbar,.dpfilter').forEach((nav) => {
    nav.classList.add('pillbar');
    paintTabPill(nav, instant);
  });
}
function initTabPills() {
  paintTabPills(true);
  requestAnimationFrame(() => paintTabPills(true));
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => paintTabPills(true)).catch(() => {});
  if (!window.ResizeObserver) return;
  document.querySelectorAll('#findTabs,#subTabs,#dailyTabs,#tabs,#setNav,#qTabs,#toolbar,.dpfilter').forEach((nav) => {
    const ro = new ResizeObserver(() => {
      const st = nav.__tabPill;
      if (st && (st.anim || (nav.__gooPill && nav.__gooPill.anim) ||
        (st.pill.getAnimations && st.pill.getAnimations().some((a) => a.playState === 'running')))) return;
      paintTabPill(nav, true);
    });
    ro.observe(nav);
    nav.querySelectorAll('button,.tab,.chip').forEach((b) => ro.observe(b));
  });
  let pillResizeT = 0;
  window.addEventListener('resize', () => {
    clearTimeout(pillResizeT);
    pillResizeT = setTimeout(() => {
      try { paintVnavPill(true); paintTabPills(true); } catch (e) { /* 忽略 */ }
    }, 120);
  }, { passive: true });
}
function switchView(v, scroll, opts) {
  if (!['lib', 'find', 'sub', 'me'].includes(v)) v = 'lib';
  // 切页时把设置抽屉/详情/通知这类浮层一起收掉；手机上级别高的抽屉
  // 不能“跟着页面走”，否则切到影视库还全屏盖着。
  try { dismissForNavigation(); } catch (e) { /* 忽略 */ }
  const prev = document.body.dataset.v;
  const noPush = !!(opts && opts.noPush);
  document.body.dataset.v = v;
  // 方向感：按导航顺序判断是「往后翻」还是「往前翻」，切页动画跟着方向走
  const ORD = { lib: 0, find: 1, sub: 2, me: 3 };
  document.body.dataset.vdir = (ORD[v] >= ORD[prev]) ? 'fwd' : 'back';
  $('#vnav').querySelectorAll('button').forEach((b) => {
    const on = b.dataset.v === v;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  paintVnavPill();
  paintTabPills();
  try { localStorage.setItem(VIEW_KEY, v); } catch (e) { /* 无痕模式就算了 */ }
  // 地址栏始终跟着当前页走：以前点刷新会掉回影视库，因为找片/追更时地址栏还停在根路径。
  // 现在手动切页会「压一条历史」，电脑鼠标侧键 / 手机返回键按一下就能回上一页；
  // 初次进入、从地址栏恢复、程序内部跳转则只替换当前这条，不制造多余历史。
  try {
    const q = new URLSearchParams(location.hash.slice(1));
    q.set('view', v);
    q.delete('set');                          // set=1 只是从控制台一次性的深链，切页后作废
    const h = '#' + q.toString();
    if (location.hash !== h) {
      if (!noPush && prev && prev !== v) history.pushState({ hubView: v }, '', h);
      else history.replaceState(history.state, '', h);
    }
  } catch (e) { /* 忽略 */ }
  if (typeof syncSearchBar === 'function') syncSearchBar();
  ensureViewData(v);
  // 切回影视库时，如果手里的列表已经放了一分钟以上，就安静地拉一次缓存
  // （服务端在归档成功时会直接把新片塞进缓存，这里能立刻看到，不用手动点刷新）
  if (v === 'lib' && typeof LIB !== 'undefined' && LIB && Date.now() - (Number(LIB.at) || 0) > 60000) {
    try { loadLibrary(false, true); } catch (e) { /* 忽略 */ }
  }
  if (scroll !== false) window.scrollTo({ top: 0, behavior: 'smooth' });
}
$('#vnav').querySelectorAll('button').forEach((b) => {
  b.onclick = () => {
    switchView(b.dataset.v);
    // 从别的页点回「找片」默认落在搜索，不要停在上次的下载列表
    if (b.dataset.v === 'find') setFindTab('search');
  };
});
initVnavPill();
initTabPills();
// 顶栏入口：AI 找片直接进找片的 AI 分区；电视台走 /live.html
if ($('#hdrAi')) $('#hdrAi').onclick = () => {
  switchView('find', false);
  setFindTab('ai');
  window.scrollTo({ top: 0, behavior: 'smooth' });
};
// 我的页快捷入口：收藏夹 = 影视库 + ★收藏夹分类
if ($('#hdrFav')) $('#hdrFav').onclick = () => {
  switchView('lib', false);
  const t = document.querySelector('#tabs .tab[data-f="__fav"]');
  if (t) t.click();
  window.scrollTo({ top: 0, behavior: 'smooth' });
};
// 「我的」里的私人片库 / AI 找片：直接落到对应页和分区，不用再翻菜单
if ($('#mePrivate')) $('#mePrivate').onclick = () => {
  switchView('lib', false);
  const t = $('#tabPrivate');
  if (t && ME_PRIV) t.click();
  else toast('当前账号没有私人片库权限');
  window.scrollTo({ top: 0, behavior: 'smooth' });
};
if ($('#meAi')) $('#meAi').onclick = () => {
  switchView('find', false);
  setFindTab('ai');
  window.scrollTo({ top: 0, behavior: 'smooth' });
};
// 容量守则 / 重复检测属于「维护」，搬进设置抽屉的「库维护」里，
// 影视库页面只留列表本身（不然看片要滚过两屏设置）
(() => {
  const slot = $('#maintSlot');
  if (!slot) return;
  ['#card-dup'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.classList.add('in-drawer');
    slot.appendChild(el);
  });
})();
(() => {
  let v = null, set = null, ft = null, dt = null;
  try {
    const q = new URLSearchParams(location.hash.slice(1));
    v = q.get('view');
    set = q.get('set');
    ft = q.get('ft');
    dt = q.get('dt');
  } catch (e) {}
  // 地址栏里的 view 可能过期（比如返回键关浮层时留下旧 hash）：刷新要回到「你眼前那一页」
  let navType = 'navigate';
  try { navType = (performance.getEntriesByType('navigation')[0] || {}).type || 'navigate'; } catch (e) {}
  if (navType === 'reload') {
    let ls = null;
    try { ls = localStorage.getItem(VIEW_KEY); } catch (e) {}
    if (['lib', 'find', 'sub', 'me'].includes(ls)) v = ls;
    if (!FIND_TABS.includes(ft)) {
      try { const f = localStorage.getItem(FT_KEY); if (FIND_TABS.includes(f)) ft = f; } catch (e) { /* 忽略 */ }
    }
  }
  if (!['lib', 'find', 'sub', 'me'].includes(v)) v = 'lib';
  switchView(v, false);
  // 刷新时恢复找片内部的二级分区：默认搜索，保留上次的下载列表/每日推荐
  setFindTab(FIND_TABS.includes(ft) ? ft : 'search', { noHash: true, noScroll: true });
  if ((FIND_TABS.includes(ft) ? ft : 'search') === 'daily' && ['list', 'rules'].includes(dt)) {
    setDailySub(dt);
  }
  // 桌面控制台点「115 账号 / 站点密码」，直接把这页的设置抽屉拉开，少点两下
  if (set === '1') { try { switchView('me', false); openSet(); } catch (e) {} }
})();

// 刷新后把原来开着的那一层接回来：播放器接着放、详情/设置/通知不会一刷新就没了。
// history.state 会跟着这条历史活过刷新，BOOT_LAYER 在脚本最前面就已经存下来了。
// 必须等整个脚本跑完再恢复：openSet 里用到的几个 load 函数是后面才赋值的常量，
// 现在立刻调用会撞上「初始化前访问」，抽屉就静默打不开了。
(() => {
  const b = BOOT_LAYER;
  if (!b) return;
  setTimeout(() => {
    const data = b.data || {};
    BOOT_RESTORING = true;
    // 详情还在播放器下面时，刷新后先把详情层接回来，再盖播放器
    const restoreDetailUnder = () => {
      if (data.detail && data.detail.id && !($('#detail') && $('#detail').classList.contains('on'))) {
        openDetail(String(data.detail.id), String(data.detail.dir || ''), String(data.detail.name || ''));
      }
    };
    const openPlayerByData = () => {
      if (data.kind === 'pc' && data.pc) { playPc(String(data.pc), data.title); return true; }
      if (data.id) { playItem(String(data.id), String(data.dir || ''), String(data.title || '')); return true; }
      return false;
    };
    try {
      if (b.tag === 'player') {
        restoreDetailUnder();
        openPlayerByData();
      } else if (b.tag === 'eps') {
        restoreDetailUnder();
        openPlayerByData();
        setTimeout(() => {
          try {
            if (pEpsList && pEpsList.length && $('#pEpsBtn') && !pEpsOpen) {
              window.__hubNoPushOnce = 'eps';   // 顶上本来就有 eps 历史，别再压一条
              $('#pEpsBtn').click();
            }
          } catch (e) { /* 忽略 */ }
          finally { delete window.__hubNoPushOnce; }
        }, 1500);
      } else if (b.tag === 'detail' && data.id) {
        openDetail(String(data.id), String(data.dir || ''), String(data.name || ''));
      } else if (b.tag === 'set') {
        openSet();
      } else if (b.tag === 'notif') {
        const p = $('#notifPanel'), m = $('#notifMask');
        if (p && m) { p.classList.add('on'); m.classList.add('on'); loadNotifications(); }
      }
    } catch (e) { /* 忽略 */ }
    setTimeout(() => { BOOT_RESTORING = false; }, 800);
  }, 350);
})();

$('#qrRefresh').onclick = refreshQr;
$('#qrClose').onclick = closeQrLogin;
$('#qrFromSet').onclick = () => { closeSet(); openQrLogin(); };

/* 设置抽屉右上角常驻「115 登录状态」：一眼能看到，掉线点一下直接扫码。
   以前只在「账号与权限」里有一行小字，得切分区才看得到。 */
let D115_BAD = false;
let d115WatchT = null;
// 「115 检测中…」是 index.html 里的初始文案：谁也没给它兜底，状态一直没回来它就永远挂着，
// 看着像卡死。10 秒还没结果就先写「状态未知」，别让用户等一句永远不变的话。
function armD115Watch(ms) {
  clearTimeout(d115WatchT);
  d115WatchT = setTimeout(() => {
    const t = $('#d115txt');
    if (t && /检测中/.test(t.textContent || '')) paintD115(undefined);
  }, ms || 10000);
}
function paintD115(ok) {
  clearTimeout(d115WatchT);
  const btn = $('#d115'), dot = $('#d115dot'), txt = $('#d115txt');
  if (!btn || !dot || !txt) return;
  D115_BAD = ok === false;
  if (ok === true) {
    dot.style.background = 'var(--ok)';
    txt.textContent = '115 已登录';
    btn.style.color = 'var(--sub)';
    btn.title = '115 网盘登录正常，点一下看账号详情';
  } else if (ok === 'verify') {
    dot.style.background = 'var(--danger)';
    txt.textContent = '115 需验证 · 手机App激活';
    btn.style.color = 'var(--danger)';
    btn.title = '115 账号异常，请到手机 115 App 验证激活；点一下看账号详情';
  } else if (ok === false) {
    dot.style.background = 'var(--danger)';
    txt.textContent = '115 已掉线 · 点此扫码';
    btn.style.color = 'var(--danger)';
    btn.title = '115 网盘登录已失效，点一下扫码重新登录';
  } else {
    dot.style.background = 'var(--sub)';
    txt.textContent = '115 状态未知';
    btn.style.color = 'var(--sub)';
    btn.title = '暂时读不到 115 状态，点一下看账号详情';
  }
  if (CUR_SEC === 'ovw') paintOverview();
}
// 已登录 → 去账号分区看详情；已掉线 → 直接扫码；还没结果 → 点一下当场重查（不再点了没反应）
$('#d115').onclick = () => {
  if (D115_BAD) { openQrLogin(); return; }
  const t = $('#d115txt');
  const txt = t ? t.textContent || '' : '';
  if (/检测中|状态未知/.test(txt)) {
    if (t) t.textContent = '115 检测中…';
    armD115Watch(10000);
    loadStatus();
    return;
  }
  setSec('acct', '#acc115');
};
armD115Watch(10000);
// 首屏不读状态（怕拖慢看片），这里只补一次：让顶上那颗胶囊自己落地，不用等用户点开设置
setTimeout(() => {
  if ($('#d115txt') && /检测中/.test($('#d115txt').textContent || '')) loadStatus();
}, 2500);

/* ---------------- 状态：静默，不占首屏 ----------------
   以前一进页面就打「正在连接服务…」，刷新一次读一次，看片的人根本不关心这些数字。
   现在只在切到「我的」或真的出故障时读，结果写进个人中心，异常才浮一条细横幅。 */
async function loadStatus() {
  const bar = $('#status'), mine = $('#meStatus');
  try {
    let s = await api('GET', '/api/status');
    // 首次请求先回本地快照，云状态在后台补；稍后再拉一次拿真实数据。
    for (let i = 0; i < 4 && s && s.pending; i++) {
      await new Promise((r) => setTimeout(r, 1200));
      s = await api('GET', '/api/status');
    }
    if (s.n115 && s.n115.needVerify) {
      bar.innerHTML = '<span class="stmsg"><span class="st-ic" aria-hidden="true">!</span><span class="st-tx"><b>115 账号异常</b><span>请到手机 115 App 验证激活后重试</span></span></span>';
      bar.classList.add('has-alert');
      if ($('#acc115')) $('#acc115').innerHTML = '<span style="color:var(--danger)">账号异常，需手机App验证</span>';
      if (mine) mine.textContent = '115 账号异常，请在手机 115 App 验证激活';
      paintD115('verify');
      return;
    }
    if (s.n115 && s.n115.ok === false) {
      bar.innerHTML = '<button type="button" class="stmsg" id="qrOpen"><span class="st-ic" aria-hidden="true">!</span><span class="st-tx"><b>115 登录已失效</b><span>扫码重新登录即可恢复</span></span><span class="st-go">扫码登录</span></button>';
      bar.classList.add('has-alert');
      $('#qrOpen').onclick = openQrLogin;
      if ($('#acc115')) $('#acc115').innerHTML = '<span style="color:var(--danger)">已掉线</span>';
      if (mine) mine.textContent = '115 登录已失效，扫码后恢复';
      paintD115(false);
      return;
    }
    bar.classList.remove('has-alert');
    bar.innerHTML = '';
    if ($('#acc115')) $('#acc115').innerHTML = '<span style="color:var(--ok)">已登录</span>';
    paintD115(true);
    // 空间与额度改成两条进度条，不再堆一行行文字（paintMeSpace 负责画）
    paintMeSpace(s);
  } catch (e) {
    bar.innerHTML = '<span class="stmsg"><span class="st-ic" aria-hidden="true">!</span><span class="st-tx">连不上本地服务，请确认「115 影视库助手」还在运行</span></span>';
    bar.classList.add('has-alert');
    if (mine) mine.innerHTML = '<div class="sp-empty">暂时读不到空间</div>';
    paintD115(undefined);
  }
}

/* 「我的」上面的空间条：网盘、离线额度各一条，数字靠右，容量看得见比例 */
function paintMeSpace(s) {
  const box = $('#meStatus');
  if (!box) return;
  if (!s || (!s.space && !s.offline && !s.spaceError)) {
    box.innerHTML = '<div class="sp-empty">状态正常</div>';
    return;
  }
  const rows = [];
  if (s.space) {
    const total = Number(s.space.total) || 0;
    const used = Number(s.space.used) || 0;
    const remain = Number(s.space.remain) || 0;
    const pct = total ? Math.min(100, Math.max(0, used / total * 100)) : 0;
    // 85% 起变橙、95% 起变红，平时保持蓝色，不天天吓人
    const tone = pct >= 95 ? 'hot' : pct >= 85 ? 'warn' : '';
    rows.push(`<div class="sp-row">
      <div class="sp-hd"><span class="mk">网盘空间</span><span class="sp-val"><b>${fmt(used)}</b> / ${fmt(total)}</span></div>
      <div class="sp-bar"><i class="${tone}" style="width:${pct.toFixed(1)}%"></i></div>
      <div class="sp-ft"><span>已用 ${pct.toFixed(1)}%</span><span>剩 ${fmt(remain)}</span></div>
    </div>`);
  }
  if (s.offline) {
    const q = Number(s.offline.quota) || 0;
    const qt = Number(s.offline.quotaTotal) || 0;
    const pct = qt ? Math.min(100, Math.max(0, q / qt * 100)) : 0;
    rows.push(`<div class="sp-row">
      <div class="sp-hd"><span class="mk">离线额度</span><span class="sp-val"><b>${q}</b> / ${qt}</span></div>
      <div class="sp-bar thin"><i class="ok" style="width:${pct.toFixed(1)}%"></i></div>
      <div class="sp-ft"><span>单文件上限 ${fmt(s.offline.singleLimit)}</span><span>还剩 ${Math.max(0, qt - q)} 个</span></div>
    </div>`);
  }
  if (s.spaceError) rows.push(`<div class="sp-err">${esc(s.spaceError)}</div>`);
  box.innerHTML = rows.length ? rows.join('') : '<div class="sp-empty">状态正常</div>';
}

/* ---------------- 115 扫码登录 ---------------- */
let qrTimer = null;
async function openQrLogin() {
  $('#qrModal').classList.add('on');
  await refreshQr();
}
function closeQrLogin() {
  $('#qrModal').classList.remove('on');
  if (qrTimer) { clearTimeout(qrTimer); qrTimer = null; }
}
async function refreshQr() {
  $('#qrMsg').textContent = '二维码获取中…';
  $('#qrImg').src = '';
  try {
    const r = await api('GET', '/api/115/qr');
    if (!r.ok) throw new Error(r.msg || '获取失败');
    $('#qrImg').src = r.img;
    $('#qrMsg').textContent = '打开手机 115 App 扫这个码';
    if (qrTimer) clearTimeout(qrTimer);
    const poll = async () => {
      try {
        const s = await api('GET', '/api/115/qr/poll');
        if (s.status === 2) {
          $('#qrMsg').textContent = '登录成功，正在恢复…';
          toast('115 重新登录成功');
          closeQrLogin();
          loadStatus(); loadQueue(); loadLibrary(false);
          return;
        }
        if (s.status === -1) { $('#qrMsg').textContent = '二维码过期了，点下面的按钮换一个'; return; }
        if (s.status === 1) $('#qrMsg').textContent = '已扫码，请在手机上点「确认登录」';
        else if (s.msg) $('#qrMsg').textContent = s.msg;
      } catch (e) { /* 轮询失败下一轮再试 */ }
      qrTimer = setTimeout(poll, 2000);
    };
    qrTimer = setTimeout(poll, 1500);
  } catch (e) {
    $('#qrMsg').textContent = '获取二维码失败：' + e.message;
  }
}

/* ---------------- 搜索 ---------------- */
var lastResults = [], curZy = '', curZyList = [], lastQuery = '', lastSuggest = [], lastCorrected = null, lastNoFix = false;
var SEARCH_PROG_TIMER = null, SEARCH_SEQ = 0;   // 每次搜索只让最新那个进度轮询改页面
var SEARCH_ACTIVE = false, SEARCH_ES = null, SEARCH_FALLBACK = null; // 搜索生命周期与停止句柄
const SEARCH_LOCAL_CACHE = new Map();          // 当前页面里搜过的结果，下一次相近查询先垫一刀
var lastFacets = null, curType = '', curYear = '', yearExpanded = false, openGrp = new Set(), facetOpen = null;
// 置顶作品卡（资源站 type=8）：卡片本身 + 该作品的季数列表；切季时只换下面的资源，不重新整页搜索
var lastWorkCard = null, lastSeasons = [], lastSeasonsRaw = [], workCardSeason = null, seasonLoading = false, workKind = '', workLabel = '季';
var SEASON_LOADING_NAME = '';
// 用户手动切过季之后，列表以这张卡为准；query 精确命中置顶卡时由 currentWorkScope 自动收口
var WORK_SCOPE_CARD = null;
var lastFinalNotes = '';   // 完整结果里的原始提示；已经按作品收口时换成更准确的说明
var SEASON_RERENDER_PENDING = false;   // 季数下拉打开时别重建结果，否则原生下拉会被 DOM 替换直接关掉
var SEASON_SELECT_HOLD = false;        // pointer/click 打开下拉时立标记；不能只靠 focus，原生弹层不一定把焦点留在 select

// 资源站组默认展开，磁力组默认收起：用户搜到片名时先看到能直接用的资源站条目。
// 只在新搜索/首批结果到达时自动加一次，用户手动收起后不会被下一次渲染强行打开。
function autoOpenResourceGroups() {
  const groups = (lastFacets && (lastFacets.groups || [])) || [];
  const resKeys = new Set((lastResults || [])
    .filter((x) => x && x.source === '资源站' && x.groupKey)
    .map((x) => x.groupKey));
  groups.forEach((g) => { if (g && resKeys.has(g.key)) openGrp.add(g.key); });
  // 搜《妈妈的朋友》时，最贴合的那组可能全是磁力、资源站那组只是
  // “善良妈妈的朋友2”。默认展开贴合度最高的那一组，用户不用手动去点。
  const nq = metaNorm(lastQuery);
  if (!nq || !groups.length) return;
  const rankOf = (g) => {
    const nl = metaNorm((g && g.label) || '');
    if (!nl) return 0;
    if (nl === nq) return 5;
    if (nl.startsWith(nq)) return 4;
    return nl.includes(nq) ? 2 : 0;
  };
  // 同名不同版本（…11、…17）经常被拆成两三个组。只展开“最贴近的那一个”，
  // 用户搜的另一个版本就会一直缩着；相关组不超过 4 个时全展开，超过才只开最贴近的。
  const hits = [];
  groups.forEach((g) => {
    const r = rankOf(g);
    if (r > 0) hits.push({ g, r });
  });
  if (!hits.length) return;
  hits.sort((a, b) => b.r - a.r);
  if (hits.length <= 4) hits.forEach((x) => openGrp.add(x.g.key));
  else openGrp.add(hits[0].g.key);
}

// 作品资料（豆瓣评分/海报/导演/主演）：按片名+年份缓存，渐进式补到分组上方
let META_MAP = {}, META_LOADING = new Set();
const metaNorm = (s) => String(s || '').toLowerCase().replace(/[\s._\-·:：,，()（）\[\]【】]/g, '');
const metaKey = (title, year) => metaNorm(title) + '|' + (year || '');

function subjectCard(m) {
  const tags = [];
  if (m.year) tags.push(`<span class="tag n">${esc(m.year)}</span>`);
  if (m.region) tags.push(`<span class="tag n">${esc(m.region)}</span>`);
  (m.types || []).slice(0, 4).forEach((t) => tags.push(`<span class="tag n">${esc(t)}</span>`));
  if (m.isTv && m.episodes) tags.push(`<span class="tag n">${esc(m.episodes)} 集</span>`);
  else if (!m.isTv && m.duration) tags.push(`<span class="tag n">${esc(m.duration)}</span>`);
  const rate = rateOk(m.rate) ? `<span class="rate"><span class="rate-k">豆瓣</span> <b>${esc(m.rate)}</b></span>` : '';
  const dir = (m.directors || []).length ? `<div class="ln">导演：${esc(m.directors.join(' / '))}</div>` : '';
  const act = (m.actors || []).length ? `<div class="ln">主演：${esc(m.actors.slice(0, 6).join(' / '))}</div>` : '';
  const cmt = m.comment ? `<div class="cmt">“${esc(m.comment)}”</div>` : '';
  return `<div class="scard">
    ${m.img ? `<img class="poster" src="/api/poster?u=${encodeURIComponent(m.img)}" loading="lazy" alt="">` : ''}
    <div class="si">
      <div class="st"><span>${esc(m.title || '')}</span>${rate}</div>
      <div class="tags">${tags.join('')}</div>
      ${dir}${act}${cmt}
    </div>
  </div>`;
}

// 搜索结果的「作品卡」：先让用户看到这是哪部片、哪一年、什么类型、评分和资源量，
// 再往下看具体资源。没有豆瓣资料的条目用磁力源自带的海报兜底，不能只剩一行文件名。
function workCardHtml(g, arr, shut) {
  // 分组没写年份时，用这批资源自己的年份补，别拿「凡人修仙传」2025 的电视剧资料
  // 去套 2020 的动画分组，海报和主演都对不上。
  const groupYear = g.year || (arr.find((x) => x && x.year) || {}).year || '';
  let m = groupYear ? (META_MAP[metaKey(g.label, groupYear)] || null) : null;
  if (m && groupYear && m.year && String(m.year) !== String(groupYear)) m = null;
  const title = g.label || '未命名';
  const year = groupYear || '';
  const type = g.typeName || '其他';
  const tags = [];
  if (m && m.region) tags.push(`<span class="tag n">${esc(m.region)}</span>`);
  if (m && m.episodes) tags.push(`<span class="tag n">${esc(m.episodes)} 集</span>`);
  else if (m && m.duration) tags.push(`<span class="tag n">${esc(m.duration)}</span>`);
  (m && m.types || []).slice(0, 3).forEach((t) => tags.push(`<span class="tag n">${esc(t)}</span>`));
  const rate = m && rateOk(m.rate) ? `<span class="wrate"><span>豆瓣</span><b>${esc(m.rate)}</b></span>` : '';
  const directors = m && (m.directors || []).length ? `导演：${personListHtml(m.directors, 4)}` : '';
  const actors = m && (m.actors || []).length ? `主演：${personListHtml(m.actors, 6)}` : '';
  const quals = [...new Set(arr.map((x) => String((x && x.quality) || '').trim()).filter(Boolean))].slice(0, 4);
  // 资源站旧海报域名 s.tutu.pm 已失效，不能继续拿来画裂图；优先用豆瓣海报，
  // 外部海报统一走本地代理，拿不到就画中性占位（不显示蓝底大字，避免像被选中）。
  const rawPoster = (m && m.img) || (arr.find((x) => x && x.poster) || {}).poster || '';
  const usablePoster = (u) => {
    const s = String(u || '').trim();
    if (!s || /^https?:\/\/s\.tutu\.pm(\/|$)/i.test(s)) return '';
    return /^https?:\/\//i.test(s) ? ('/api/poster?u=' + encodeURIComponent(s)) : s;
  };
  const poster = usablePoster(rawPoster);
  // 这类同名合集/多季资源本身不带海报，借同名前缀的作品海报当封面，实在没有才用占位。
  // 优先借同类型（动画/剧集）且年份最接近的，别拿 2025 的真人版去当 2020 动画的封面。
  let fallbackPoster = '';
  if (!poster) {
    const base = metaNorm(g.label);
    const candidates = Object.entries(META_MAP)
      .filter(([, v]) => v && v.img && base && metaNorm(v.title).startsWith(base))
      .sort(([, a], [, b]) => {
        const score = (v) => {
          const ty = (v.types || []).includes(g.type === 'ac' ? '动画' : '剧集') ? 0 : 2;
          const yy = groupYear && v.year ? Math.abs(Number(v.year) - Number(groupYear)) : 0;
          return ty + yy;
        };
        return score(a) - score(b);
      });
    if (candidates.length) fallbackPoster = '/api/poster?u=' + encodeURIComponent(candidates[0][1].img);
  }
  const finalPoster = poster || fallbackPoster;
  const subAble = g.type === 'tv' || g.type === 'ac';
  return `<div class="wcard">
    <div class="wposter${finalPoster ? '' : ' ph'}">
      <span class="wposter-ph"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg><em>${esc(g.label || '暂无海报')}</em></span>
      ${finalPoster ? `<img src="${esc(finalPoster)}" referrerpolicy="no-referrer" loading="lazy" alt="" onerror="this.parentElement.classList.add('ph');this.remove()">` : ''}
    </div>
    <div class="wmain">
      <div class="wline">
        <span class="wtype ${esc(g.type || 'na')}">${esc(type)}</span>
        <h3 title="${esc(g.label || '')}">${esc(title)}</h3>
        ${year ? `<span class="wyear">${esc(year)}</span>` : ''}
        ${rate}
      </div>
      <div class="wtags">${tags.join('')}</div>
      ${(directors || actors) ? `<div class="wcrew">${directors}${directors && actors ? ' · ' : ''}${actors}</div>` : ''}
      ${(m && m.intro) ? `<div class="wsum">${esc(String(m.intro).slice(0, 110))}</div>` : ''}
      <div class="wfoot"><span class="wcount">${arr.length} 条资源</span>${quals.map((q) => `<span class="tag n">${esc(q)}</span>`).join('')}</div>
    </div>
    <div class="wacts">
      ${subAble ? `<button class="ghost sm gsub" data-gsub="${esc(g.label || '')}" data-gyear="${groupYear || ''}" data-gdir="${esc(g.type === 'ac' ? '动画' : '剧集')}">订阅追更</button>` : ''}
      <button class="ghost sm gt" data-gt="${esc(g.key)}">${shut ? '展开资源' : '收起资源'}</button>
    </div>
  </div>`;
}

async function loadMetaFor(groups) {
  const want = [];
  const seen = new Set();
  (groups || []).forEach((g) => {
    const k = metaKey(g.label, g.year);
    if (!k || seen.has(k) || META_MAP[k] || META_LOADING.has(k)) return;
    seen.add(k);
    want.push({ key: k, title: g.label, year: g.year || '' });
  });
  if (!want.length) return;
  want.forEach((w) => META_LOADING.add(w.key));
  try {
    const r = await api('POST', '/api/meta', { items: want.map((w) => ({ title: w.title, year: w.year })) });
    if (r && r.ok && r.map) {
      let gotMeta = false;
      want.forEach((w) => {
        const m = r.map[w.key] || null;
        // 查不到资料也要记成空对象，否则下一轮重绘会把它当“没查过”再请求一次，
        // 连续触发整页重画，首屏列表和海报就会一闪一闪。
        META_MAP[w.key] = m || {};
        if (m && (m.title || m.img || m.intro || m.rate || (m.types || []).length)) gotMeta = true;
        META_LOADING.delete(w.key);
      });
      // 只有真的补到资料才重画；没资料就保持原样，避免整块重建导致图片闪一下
      if (gotMeta) renderResults(true);
    } else want.forEach((w) => META_LOADING.delete(w.key));
  } catch (e) { want.forEach((w) => META_LOADING.delete(w.key)); }
}

// ---------------- 分面工具条已移除：类型 / 年份 / 资源不再筛选结果 ----------------
function chipHtml(kind, val, label, n, on) {
  return `<span class="chip${on ? ' on' : ''}" data-fk="${kind}" data-fv="${esc(val)}">${esc(label)}`
    + (n != null ? `<em class="cn">${n}</em>` : '') + '</span>';
}

function renderFacets() {
  // 筛选条不再渲染，任何结果都不按类型 / 年份隐藏
  const box = $('#fbar');
  if (box) { box.innerHTML = ''; box.classList.remove('open'); }
}

async function doSearch(q, opts) {
  q = (q || $('#q').value).trim();
  if (!q) return;
  // 同一个词正在搜时，再点「停止/回车」= 停止并保留已找到的结果；
  // 换词则作废旧搜索，重新起一轮。
  if (SEARCH_ACTIVE && q === lastQuery) { cancelSearch(); return; }
  const keep = !!(opts && opts.keep);
  lastQuery = q;
  const mySeq = ++SEARCH_SEQ;
  const alive = () => mySeq === SEARCH_SEQ && lastQuery === q;
  const nofix = !!(opts && opts.nofix);
  lastNoFix = nofix;
  if (!keep) { curType = ''; curYear = ''; yearExpanded = false; openGrp = new Set(); }
  if (!keep) { lastWorkCard = null; lastSeasons = []; lastSeasonsRaw = []; workCardSeason = null; workKind = ''; workLabel = '季'; SEASON_RERENDER_PENDING = false; SEASON_SELECT_HOLD = false; WORK_SCOPE_CARD = null; lastFinalNotes = ''; SEASON_LOADING_NAME = ''; }
  if (!keep) {
    PREFETCH_SEQ++;
    lastResults = [];
    SEARCH_PAGES = [];
    searchPage = 1;
    searchNoMore = false;
    searchTotalPages = 0;
    lastSuggest = [];
    lastCorrected = null;
  }
  seasonLoading = false;
  SEASON_LOADING_NAME = '';

  // 旧连接/旧定时器先关掉；按钮不 disabled，用户随时能停。
  if (SEARCH_ES) { try { SEARCH_ES.close(); } catch (e) { /* 忽略 */ } SEARCH_ES = null; }
  if (SEARCH_PROG_TIMER) { clearTimeout(SEARCH_PROG_TIMER); SEARCH_PROG_TIMER = null; }
  SEARCH_ACTIVE = true;
  $('#go').disabled = false;
  $('#go').textContent = '停止';
  $('#notes').textContent = '先显示已有结果，正在搜更多…';
  $('#fixbar').style.display = 'none';
  $('#resCount').textContent = '';
  if (!keep) { $('#fbar').innerHTML = ''; lastFacets = null; }
  $('#results').innerHTML = '<div class="empty">正在搜…</div>';

  // 增量追加：本地库 / 快线 / SSE 拿到的条目先画，完整结果回来只补没有的，绝不覆盖。
  const addEarly = (items, tag, skipRender) => {
    if (!Array.isArray(items) || !items.length || !alive()) return 0;
    // 快线先到的条目有时没带 workTitle/year，完整结果回来时把作品归属字段补到已有条目上
    const seen = new Map();
    lastResults.forEach((x) => {
      const k = x && (x.hash || x.magnet || x.siteId || x.title);
      if (k) seen.set(k, x);
    });
    let added = 0;
    for (const x of items) {
      const k = x && (x.hash || x.magnet || x.siteId || x.title);
      if (!k) continue;
      const old = seen.get(k);
      if (old) {
        if (old !== x) {
          ['workId', 'workDir', 'workTitle', 'year', 'workAliases'].forEach((f) => {
            if ((old[f] == null || old[f] === '') && x[f] != null && x[f] !== '') old[f] = x[f];
          });
        }
        continue;
      }
      seen.set(k, x);
      lastResults.push(x);
      added++;
    }
    if (added) {
      lastFacets = null;
      if (!skipRender) {
        refreshSeasonsFromRaw();
        renderFacets();
        renderResults(true);
        // 收尾后快线兜底才晚到一条时，重算顶部「只显示《…》· N 条」提示，别让提示和列表条数对不上
        if (currentWorkScope() && lastFinalNotes && !SEASON_LOADING_NAME) paintSearchNotes();
        // 搜索还没收尾时才显示“还在补”；收尾后的晚到结果由 renderResults 写最终计数
        if (SEARCH_ACTIVE && !SEASON_LOADING_NAME) {
          const shownNow = visibleResults().length;
          $('#resCount').textContent = currentWorkScope()
            ? `已找到 ${shownNow} 条，还在补…`
            : `已找到 ${lastResults.length} 条，还在补…`;
        }
      }
    }
    return added;
  };

  // 作品卡和搜索并行；拿到就先画，不等完整结果。
  const topPosterUrl = (card) => {
    const raw = String((card && card.poster) || '').trim();
    if (!raw || /^https?:\/\/s\.tutu\.pm(\/|$)/i.test(raw)) return '';
    return '/api/poster?u=' + encodeURIComponent(raw);
  };
  // 先把海报拉进浏览器缓存再画卡片：否则卡片先用占位撑一下、几百毫秒后海报才贴上来，
  // 第一次搜索看着就像跳了一下。
  const preloadPoster = (url) => new Promise((resolve) => {
    if (!url) { resolve(true); return; }
    const im = new Image();
    let done = false;
    const fin = (ok) => {
      if (done) return;
      done = true;
      im.onload = im.onerror = null;
      resolve(ok);
    };
    im.onload = () => fin(im.naturalWidth > 2 && im.naturalHeight > 2);
    im.onerror = () => fin(false);
    im.src = url;
    setTimeout(() => fin(false), 1800);
  });
  const paintCard = async (w) => {
    if (!alive() || !w || !w.ok || !w.card) return;
    const posterUrl = topPosterUrl(w.card);
    if (posterUrl) {
      const ok = await preloadPoster(posterUrl);
      if (!ok) w.card.poster = '';   // 拿不到海报就直接画中性占位，别先占位再裂图
    }
    if (!alive()) return;
    lastWorkCard = w.card;
    lastSeasonsRaw = w.seasons || [];
    lastSeasons = lastSeasonsRaw.slice();
    workKind = w.kind || '';
    workLabel = w.label || '季';
    if (!workCardSeason) {
      const cur = lastSeasons.find((s) => s.current);
      workCardSeason = (cur && cur.id) || (lastSeasons[0] && lastSeasons[0].id) || w.card.id;
    }
    refreshSeasonsFromRaw();
    if (lastFinalNotes) paintSearchNotes();
    if (currentWorkScope()) PREFETCH_SEQ++;   // 已按作品收口，不用再预热后面的杂项页
    if (lastResults.length) { renderResults(true); workCardTopBind(); }
    else {
      const box = $('#results');
      const topHtml = workCardTopHtml();
      if (box) { box.innerHTML = topHtml + '<div class="empty">正在找这个作品的资源…</div>'; box.__topHtml = topHtml; workCardTopBind(); }
    }
  };
  const SOFT = { timeoutMs: 8000, noRetry: true, quiet: true };
  api('GET', '/api/workcard?q=' + encodeURIComponent(q), null, SOFT)
    .then(paintCard)
    .catch(() => { /* 作品卡失败不影响搜索 */ });

  const finishSearch = (keepEs) => {
    if (!alive()) return;
    SEARCH_ACTIVE = false;
    // done 事件先到、facets 后到：先把连接留着，等分面回来再让服务端关；
    // 否则这里一关，后面的 facets 永远收不到。
    if (!keepEs && SEARCH_ES) { try { SEARCH_ES.close(); } catch (e) { /* 忽略 */ } SEARCH_ES = null; }
    if (SEARCH_PROG_TIMER) { clearTimeout(SEARCH_PROG_TIMER); SEARCH_PROG_TIMER = null; }
    $('#go').disabled = false;
    $('#go').textContent = '搜索';
    // 首屏完成时结果已经画过一遍，但那时 SEARCH_ACTIVE 还是 true，分页条被画成禁用。
    // 这里只重画分页条，不整页闪一次。
    const pager = document.querySelector('#results .pager');
    if (pager && lastResults.length) {
      const phtml = pagerHtml();
      if (phtml) pager.outerHTML = phtml; else pager.remove();
    }
  };

  const applyFinal = (r) => {
    if (!alive() || !r) return;
    const items = Array.isArray(r.items) ? r.items : [];
    addEarly(items, '完整结果', true);   // 紧接着本函数会统一重绘一次，不要先重绘再重绘
    lastSuggest = r.suggest || [];
    if (!nofix) lastCorrected = r.corrected || null;
    if (r.zy && r.zy.length) curZyList = r.zy;
    if (r.facets) lastFacets = r.facets;
    SEARCH_PAGES = [lastResults.slice()];
    searchPage = 1;
    searchNoMore = false;
    SEARCH_BATCH = 1;
    searchTotalPages = Number(r.totalPages) || 0;
    renderFacets();
    renderFixBar(r, q, nofix);
    lastFinalNotes = [...new Set(r.notes || [])].join(' · ')
      || (lastResults.length ? `已找到 ${lastResults.length} 条` : '搜完了，没找到相关资源');
    refreshSeasonsFromRaw();
    paintSearchNotes();
    const shownN = visibleResults().length;
    $('#resCount').textContent = shownN ? `${shownN} 条` : '';
    if (lastResults.length) pushRecent(r.corrected ? r.corrected.to : q);
    renderResults();
    finishSearch(true);
    // 首屏刚收齐就预热第 2 页起；已经按置顶作品收口时不需要再翻杂项页
    if (lastResults.length && !currentWorkScope()) prefetchSearchPages(q);
  };

  const fallbackSearch = async () => {
    if (!alive()) return;
    SEARCH_FALLBACK = { seq: mySeq };
    const url = '/api/search?q=' + encodeURIComponent(q)
      + (curZy ? '&zy=' + encodeURIComponent(curZy) : '')
      + (nofix ? '&nofix=1' : '');
    let pendingRounds = 0;
    try {
      for (;;) {
        const r = await api('GET', url, null, { timeoutMs: 90000, noRetry: true, quiet: true });
        if (!alive()) return;
        // 冷查询先回资源站快线，完整结果在后台补：先画一部分，稍后再拉完整结果。
        if (r && r.pending && pendingRounds < 4) {
          addEarly(r.items || [], '快线先到');
          $('#notes').textContent = r.note || '资源站已回这些，正在补磁力…';
          pendingRounds++;
          await new Promise((resolve) => setTimeout(resolve, 1200));
          continue;
        }
        applyFinal(r);
        return;
      }
    } catch (e) {
      if (!alive()) return;
      if (lastResults.length) {
        SEARCH_PAGES = [lastResults.slice()];
        searchPage = 1; searchNoMore = false; SEARCH_BATCH = 1;
        $('#notes').textContent = `只收齐了一部分（${e.message}），先显示已找到的 ${lastResults.length} 条`;
        $('#resCount').textContent = `${lastResults.length} 条（部分结果）`;
        renderFacets(); renderResults();
      } else {
        $('#results').innerHTML = '<div class="empty">搜索失败：' + esc(e.message) + '</div>';
      }
      finishSearch();
    }
  };

  // 快线兜底：即使 SSE 被代理/浏览器挡掉，也在 ~1.4 秒内先拿到本地或磁力/资源站的第一条。
  api('GET', '/api/search/fast?q=' + encodeURIComponent(q), null,
    { timeoutMs: 4000, noRetry: true, quiet: true })
    .then((f) => { if (alive() && f && f.ok) addEarly(f.items || [], f.source === 'library' ? '影视库已有' : '快线先到'); })
    .catch(() => { /* 快线失败不影响 SSE/完整搜索 */ });

  // SSE：本地库命中先推，资源站/磁力源谁先回推谁，完整结果最后 done。
  if (window.EventSource) {
    const sURL = '/api/search/stream?q=' + encodeURIComponent(q)
      + (curZy ? '&zy=' + encodeURIComponent(curZy) : '')
      + (nofix ? '&nofix=1' : '');
    let es; let sseDone = false; let sseIdle = null; let sseHard = null; let doneN = 0;
    // 手机走热点/隧道时，SSE 常常既不报错也不来 done，人就一直停在半截列表上。
    // 所以给流装个「静默 12 秒」的看门狗：真断了就自己拉一次完整结果，别干等。
    const sseStopTimer = () => { if (sseIdle) { clearTimeout(sseIdle); sseIdle = null; } if (sseHard) { clearTimeout(sseHard); sseHard = null; } };
    const sseGiveUp = () => {
      if (sseDone || !alive()) return;
      sseDone = true;
      sseStopTimer();
      try { es.close(); } catch (e) { /* 忽略 */ }
      if (SEARCH_ES === es) SEARCH_ES = null;
      if (lastResults.length) $('#notes').textContent = `还在补结果，先显示已找到的 ${lastResults.length} 条`;
      fallbackSearch();
    };
    const ssePoke = () => { sseStopTimer(); if (!sseDone) sseIdle = setTimeout(sseGiveUp, 12000); };
    try { es = new window.EventSource(sURL); } catch (e) { es = null; }
    if (es) {
      SEARCH_ES = es;
      ssePoke();
      // 硬上限 25 秒：服务端一直发状态、流却没死也没 done（慢源在重试）时，
      // 到点就自己收尾去拉完整结果，不让界面永远停在「已先显示 N 条」。
      sseHard = setTimeout(sseGiveUp, 25000);
      es.addEventListener('open', () => { ssePoke(); });
      es.addEventListener('partial', (ev) => {
        ssePoke();
        if (sseDone) return;
        if (!alive()) return;
        try {
          const d = JSON.parse(ev.data || '{}');
          addEarly(d.items || [], d.source === 'library' ? '影视库已有' : (d.note || '先到先看'));
          if (d.note) $('#notes').textContent = d.note + (lastResults.length ? ` · 已先显示 ${lastResults.length} 条` : '');
        } catch (e) { /* 忽略坏事件 */ }
      });
      es.addEventListener('status', (ev) => {
        ssePoke();
        if (sseDone) return;
        if (!alive()) return;
        try {
          const d = JSON.parse(ev.data || '{}');
          const head = d.note || '正在搜索';
          if (!lastResults.length) $('#results').innerHTML = '<div class="empty">' + esc(head) + '</div>';
          $('#notes').textContent = head + (lastResults.length ? ` · 已先显示 ${lastResults.length} 条` : '');
        } catch (e) { /* 忽略 */ }
      });
      es.addEventListener('done', (ev) => {
        sseDone = true;
        doneN++;
        sseStopTimer();
        if (!alive()) return;
        let r = null;
        try { r = JSON.parse(ev.data || '{}'); } catch (e) { r = null; }
        // 不在这里立刻 close：服务端紧接着还会补一条 facets，先关会把分面丢掉。
        if (r) applyFinal(r); else finishSearch();
        // 服务端发完就 res.end()，浏览器会自动重连；重连再回一次 done 会把已经画好的结果
        // （尤其重连命中的空缓存）又盖一遍，手机上看就是「刚才明明有结果，一会儿变没找到」。
        // 所以：给 facets 留 3 秒，然后自己关掉这条流，不再重连。
        setTimeout(() => {
          if (SEARCH_ES !== es) return;
          try { es.close(); } catch (e) { /* 忽略 */ }
          SEARCH_ES = null;
        }, 3000);
      });
      es.addEventListener('facets', (ev) => {
        ssePoke();
        if (!alive()) return;
        try {
          const d = JSON.parse(ev.data || '{}');
          if (d.facets) { lastFacets = d.facets; renderFacets(); renderResults(true); }
        } catch (e) { /* 忽略 */ }
        if (SEARCH_ES === es) { try { es.close(); } catch (e) { /* 忽略 */ } SEARCH_ES = null; }
      });
      es.onerror = () => {
        sseStopTimer();
        if (sseDone || !alive() || !SEARCH_ACTIVE) return;
        sseDone = true;
        try { es.close(); } catch (e) { /* 忽略 */ }
        if (SEARCH_ES === es) SEARCH_ES = null;
        // SSE 断开才走旧接口兜底；正常 done 会先关连接，不会触发这里。
        fallbackSearch();
      };
      return;
    }
  }
  // 浏览器不支持 EventSource：退回原来的完整搜索接口。
  fallbackSearch();
}

// 用户主动停止：只结束这一轮工作，不把已经拿到的结果清掉。
function cancelSearch() {
  SEARCH_SEQ++;
  SEARCH_ACTIVE = false;
  SEARCH_FALLBACK = null;
  if (SEARCH_ES) { try { SEARCH_ES.close(); } catch (e) { /* 忽略 */ } SEARCH_ES = null; }
  if (SEARCH_PROG_TIMER) { clearTimeout(SEARCH_PROG_TIMER); SEARCH_PROG_TIMER = null; }
  $('#go').disabled = false;
  $('#go').textContent = '搜索';
  if (lastResults.length) {
    SEARCH_PAGES = [lastResults.slice()];
    searchPage = 1;
    searchNoMore = false;
    const shownN = visibleResults().length;
    $('#resCount').textContent = currentWorkScope()
      ? `${shownN} 条（已停止，先保留这些）`
      : `${lastResults.length} 条（已停止，先保留这些）`;
    $('#notes').textContent = `已停止搜索，保留已经找到的 ${currentWorkScope() ? shownN : lastResults.length} 条`;
    renderResults(true);
  } else {
    $('#notes').textContent = '已停止搜索';
    $('#results').innerHTML = '<div class="empty">已停止搜索，换个片名再试</div>';
  }
}

/* ---------------- 纠错提示条 ---------------- */
function renderFixBar(r, q, nofix) {
  const bar = $('#fixbar');
  if (!bar) return;

  // 资源站掉线：给个明确出路，别让人对着「未登录」三个字发呆
  if ((r.notes || []).some((n) => /资源站未登录/.test(n))) {
    bar.style.display = 'flex';
    bar.innerHTML = `<span class="fb-i">!</span>
      <span class="grow">资源站的登录过期了，先去重新登录一下，回来再搜就有结果了</span>
      <button class="ghost sm" id="siteLogin">打开登录页</button>`;
    const b = $('#siteLogin');
    if (b) b.onclick = () => { window.open('/setup.html', '_blank'); };
    return;
  }

  // 「按原词再搜」：告诉用户原词确实没结果，并给一条退回去的路
  if (nofix) {
    if (!lastResults.length) {
      const prev = lastCorrected;
      bar.style.display = 'flex';
      bar.innerHTML = `<span class="fb-i">✎</span>
        <span class="grow">按原词「<b>${esc(q)}</b>」搜了，确实没有结果${prev ? `；改回「<b>${esc(prev.to)}</b>」能搜到` : ''}</span>
        ${prev ? `<button class="ghost sm" id="fixBack">用「${esc(prev.to)}」搜</button>` : ''}`;
      const bk = $('#fixBack');
      if (bk) bk.onclick = () => { $('#q').value = prev.to; doSearch(prev.to); };
      return;
    }
    bar.style.display = 'none';
    return;
  }

  const alt = (r.suggest || []).filter((x) => !r.corrected || x.name !== r.corrected.to).slice(0, 4);
  if (!r.corrected && !alt.length) { bar.style.display = 'none'; return; }

  let html = '';
  if (r.corrected) {
    const c = r.corrected;
    html += `<span class="fb-i">✎</span>
      <span class="grow">没搜到「<b>${esc(q)}</b>」，已按「<b>${esc(c.to)}</b>」${c.year ? '(' + c.year + ')' : ''} 找到 ${(r.items || []).length} 条
      <span style="color:var(--sub)">· ${esc(c.why || '')}</span></span>
      <button class="ghost sm" id="fixOrig">按原词再搜</button>`;
  } else {
    html += `<span class="fb-i">?</span>
      <span class="grow">没直接命中，你可能在找下面这几个</span>`;
  }
  bar.style.display = 'flex';
  bar.innerHTML = html;

  if (alt.length) {
    const sug = document.createElement('div');
    sug.className = 'sug';
    sug.style.flexBasis = '100%';
    sug.innerHTML = `<span style="opacity:.8">${r.corrected ? '也可能在找：' : ''}</span>`
      + alt.map((s) => `<span class="chip" data-alt="${esc(s.name)}">${esc(s.name)}${s.year ? '<em>' + s.year + '</em>' : ''}</span>`).join('');
    bar.appendChild(sug);
    sug.querySelectorAll('.chip[data-alt]').forEach((c2) => {
      c2.onclick = () => { $('#q').value = c2.dataset.alt; curZy = ''; doSearch(c2.dataset.alt); };
    });
  }
  const o = $('#fixOrig');
  if (o) o.onclick = () => doSearch(q, { nofix: true });
}

/* ---------------- 最近搜索（按账号） ---------------- */
// 搜索词是个人痕迹：同一台电脑换账号登录，不能把上一个人搜过的片名留在下面。
// 老版本是全家共用一把 wb-recent-q，升级后第一个登录的账号认领一次，其他人从空的开始。
var REC_KEY_BASE = 'wb-recent-q';
function recQKey() { return ME_UID ? REC_KEY_BASE + '-' + ME_UID : REC_KEY_BASE + '-local'; }
function getRecent() {
  // 账号还没确认（刚刷新、loadProgress 未回来）时绝不读任何本地搜索记录，避免闪出上一个人的最近搜索
  if (!ME_UID) return [];
  const k = recQKey();
  try {
    const oldRaw = localStorage.getItem(REC_KEY_BASE);
    if (oldRaw !== null) {
      let old = [];
      try { old = JSON.parse(oldRaw || '[]'); } catch (e) { old = []; }
      let mine = [];
      try { mine = JSON.parse(localStorage.getItem(k) || '[]') || []; } catch (e) { mine = []; }
      if (!(Array.isArray(mine) && mine.length) && Array.isArray(old) && old.length) {
        // 老共享记录只给升级后第一个「自己还没有搜索记录」的账号认领一次
        const cut = old.slice(0, 8);
        localStorage.setItem(k, JSON.stringify(cut));
        localStorage.removeItem(REC_KEY_BASE);
        return cut;
      }
      // 其他情况一律清掉旧共享键：已经有自己记录的账号清了，后面的新账号也不会再拿到它
      localStorage.removeItem(REC_KEY_BASE);
    }
    const a = JSON.parse(localStorage.getItem(k) || '[]');
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}
function pushRecent(q) {
  if (!ME_UID) return; // 账号未确认前不写任何搜索记录，避免落到公共 local 键
  const a = getRecent().filter((x) => x !== q);
  a.unshift(q);
  try { localStorage.setItem(recQKey(), JSON.stringify(a.slice(0, 8))); } catch (e) { /* 忽略 */ }
  renderRecent();
}

// 搜索空态：不要一张空白卡片配两千像素黑地。
// 给出三个真能搜到的示例词，并把最近搜索一起摆出来，点一下就搜。
function searchIdleHtml() {
  const hot = ['流浪地球', '沙丘', '奥本海默'];
  return `<div class="search-idle">
    <div class="sidle-t">输入片名开始搜索</div>
    <div class="sidle-sub">支持中文名、英文名、带上年份更准</div>
    <div class="sidle-row"><span class="sidle-l">试试</span>${hot.map((x) => `<button class="chip" data-hq="${esc(x)}">${esc(x)}</button>`).join('')}</div>
  </div>`;
}
function bindSearchIdle() {
  const box = $('#results');
  if (!box) return;
  box.querySelectorAll('[data-hq]').forEach((b) => {
    b.onclick = () => { $('#q').value = b.dataset.hq; doSearch(b.dataset.hq); };
  });
  const rec = $('#sidleRecent');
  if (!rec) return;
  const a = getRecent().slice(0, 5);
  const row = rec.closest('.sidle-recent');
  if (row) row.style.display = a.length ? '' : 'none';
  rec.innerHTML = a.length
    ? a.map((q) => `<button class="chip" data-hq="${esc(q)}">${esc(q)}</button>`).join('')
    : '';
  rec.querySelectorAll('[data-hq]').forEach((b) => {
    b.onclick = () => { $('#q').value = b.dataset.hq; doSearch(b.dataset.hq); };
  });
}
function renderSearchIdle() {
  const res = $('#results');
  const go = $('#go');
  if (!res || lastQuery || (go && go.disabled)) return;
  res.innerHTML = searchIdleHtml();
  bindSearchIdle();
}
// 首次直接进「找片」时，页面是静态 HTML，不会走 tab 切换；这里补一次，
// 让「试试 / 最近」真正出现，而不是一大块只有一句话的空白卡片。
setTimeout(() => { try { renderSearchIdle(); } catch (e) { /* 忽略 */ } }, 400);
function searchSkeletonHtml() {
  return '<div class="sklist">' + Array.from({ length: 4 }, () => '<div class="skrow"><i></i><span><b></b><em></em></span></div>').join('') + '</div>';
}
function renderRecent() {
  const a = getRecent();
  if (!a.length) { $('#recent').innerHTML = ''; return; }
  $('#recent').innerHTML = `<span class="rl">最近</span>`
    + a.map((q) => `<span class="chip" data-q="${esc(q)}">${esc(q)}</span>`).join('')
    + `<span class="chip" data-clear="1" style="opacity:.65">清空</span>`;
  $('#recent').querySelectorAll('.chip').forEach((c) => {
    c.onclick = () => {
      if (c.dataset.clear) { try { localStorage.removeItem(recQKey()); } catch (e) { /* 忽略 */ } renderRecent(); return; }
      $('#q').value = c.dataset.q; curZy = ''; doSearch(c.dataset.q);
    };
  });
}

function rowHtml(x, i) {
  const isPan = x.kind === 'pan';
  const dup = x.dup || null;
  const tags = [];
  // 资源站也要挂标签：以前故意不挂，结果跟磁力番混在一起，大家都以为资源站没出结果。
  if (x.source) tags.push(`<span class="tag src">${esc(x.source)}</span>`);
  tags.push(`<span class="tag">${esc(x.quality || '其他')}</span>`);
  if (x.sub) tags.push(`<span class="tag g">${esc(x.sub)}</span>`);
  if (x.timeText) tags.push(`<span class="tag n">${esc(x.timeText)}</span>`);
  if (dup && dup.level === 'same') {
    const h = (dup.hits || [])[0] || {};
    const sz = Number(h.size) || 0;
    tags.push(`<span class="tag r" title="库里已有：${esc(h.name || '')}${sz ? ' · ' + fmt(sz) : ''}">库里已有${h.res ? ' ' + esc(h.res) : ''}${sz ? ' · ' + fmt(sz) : ''}</span>`);
  } else if (dup && dup.level === 'version') {
    const h = (dup.hits || [])[0] || {};
    const sz = Number(h.size) || 0;
    tags.push(`<span class="tag w" title="库里已有：${esc(h.name || '')}${sz ? ' · ' + fmt(sz) : ''}">库里已有${dup.exactYear ? (h.res ? ' ' + esc(h.res) : '') : (h.year ? ' ' + esc(h.year) + ' 版' : '别的版本')}${sz ? ' · ' + fmt(sz) : ''}</span>`);
  }
  const seedTxt = Number.isFinite(Number(x.seeders)) ? ` · 做种 ${x.seeders}` : '';
  const meta = isPan
    ? `${esc(x.panPlatform || x.source)} · 网盘直链${x.canSave === false ? '（需自行打开）' : ''}`
    : `${x.sizeText || fmt(x.size)}${seedTxt} · ${esc(x.source)}`;
  // 只按「同一部作品」给播放：同片同年（画质不同也行）才直接播库里那份；
  // 年份对不上（比如库里有 2025 版、这行是 2021 版）或只是同名，就老老实实给「入库」。
  const hit = dup ? ((dup.hits || [])[0] || null) : null;
  const playable = !!(hit && hit.id && (dup.level === 'same' || (dup.level === 'version' && dup.exactYear)));
  const qpBtn = `<button class="ghost sm" data-qp="${i}" title="${isPan ? '转存后自动起播，不用管队列' : '入库后自动起播，不用管队列'}">⚡ ${isPan ? '转存并播' : '入库并播'}</button>`;
  // 夸克/百度/迅雷/天翼这类网盘只能展示，系统没法代转存：给「打开链接」，别给会失败的转存钮
  const panReadOnly = isPan && x.canSave === false;
  const privBtn = (ME_PRIV && !isPan)
    ? `<button class="ghost sm" data-priv="${i}" title="仅超级管理员可见：这条下载记录只有你能看到，归档后直接进入私人片库">🔒 私人入库</button>`
    : '';
  const openBtn = `<a class="ghost sm" href="${esc(x.panUrl || '#')}" target="_blank" rel="noopener">打开链接</a>`;
  const btn = panReadOnly ? openBtn
    : playable
      ? `<button class="sm" data-lib="${i}" title="库里已有：${esc(hit.name || '')}${Number(hit.size) ? ' · ' + fmt(hit.size) : ''}；点播放的是库里这份，不是这条磁力">▶ 播库里已有${hit.res ? ' ' + esc(hit.res) : ''}</button>`
        + `<button class="ghost sm" data-i="${i}">仍要下</button>`
        + privBtn
      : `<button class="sm" data-i="${i}">${isPan ? '转存' : '入库'}</button>` + qpBtn + privBtn;
  // 资源站的旧缩略图域名 s.tutu.pm 早已失效，仍按原地址发请求会让每行左侧反复
  // 出现裂图再消失，看着就是整页跳闪；失效地址直接不渲染缩略图。
  const rawRowPoster = String(x.poster || '').trim();
  const rowPoster = rawRowPoster && !/^https?:\/\/s\.tutu\.pm(\/|$)/i.test(rawRowPoster)
    ? (/^https?:\/\//i.test(rawRowPoster) ? ('/api/poster?u=' + encodeURIComponent(rawRowPoster)) : rawRowPoster)
    : '';
  return `<div class="row">
    ${rowPoster ? `<img class="poster" src="${esc(rowPoster)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.display='none'">` : ''}
    <div class="grow">
      <div class="t" title="${esc(x.title)}">${esc(x.title)}</div>
      <div class="m">${tags.join('')}${meta}</div>
    </div>
    <div class="racts">${btn}</div>
  </div>`;
}

// ---------------- 置顶作品卡（资源站 type=8）：海报 / 评分 / 季数切换 ----------------
function workCardTopHtml() {
  const c = lastWorkCard;
  if (!c || !c.id) return '';
  const dirLabel = { mv: '电影', tv: '剧集', ac: '动画', na: '作品' }[c.dir] || '作品';
  const rates = [];
  // 评分只接受 0~10 的合法数字，异常值（比如数组被拼成 "7.26.96.7"）直接不显示
  const rateOf = (v) => { const n = Number(v); return v && Number.isFinite(n) && n > 0 && n <= 10 ? esc(v) : ''; };
  const rateDb = rateOf(c.rateDb), rateIm = rateOf(c.rateIm), rateMy = rateOf(c.rateMy);
  if (rateDb) rates.push(`<span class="wrate"><span>豆瓣</span><b>${rateDb}</b></span>`);
  if (rateIm) rates.push(`<span class="wrate"><span>IMDb</span><b>${rateIm}</b></span>`);
  if (rateMy) rates.push(`<span class="wrate"><span>猫眼</span><b>${rateMy}</b></span>`);
  const info = String(c.info || '').split('/').map((x) => x.trim()).filter(Boolean).slice(0, 4)
    .map((t) => `<span class="tag n">${esc(t)}</span>`).join('');
  const rawTopPoster = String(c.poster || '').trim();
  const poster = rawTopPoster && !/^https?:\/\/s\.tutu\.pm(\/|$)/i.test(rawTopPoster)
    ? `/api/poster?u=${encodeURIComponent(rawTopPoster)}` : '';
  const seasons = lastSeasons || [];
  const curName = (seasons.find((s) => s.id === workCardSeason) || {}).name || '';
  let seasonHtml = '';
  if (seasons.length > 1) {
    const label = workLabel || '季';
    const opts = seasons.map((s) => `<option value="${esc(s.id)}"${s.id === workCardSeason ? ' selected' : ''}>${esc(s.name)}</option>`).join('');
    seasonHtml = `<div class="wseason"><span class="wslabel">${esc(label)}</span>
      <select id="seasonSel" class="wsel">${opts}</select>
      <span class="wscount">共 ${seasons.length} ${esc(label)}</span></div>`;
  }
  return `<div class="wtop" data-wid="${esc(c.id)}" data-wdir="${esc(c.dir)}">
    <div class="wtoposter${poster ? '' : ' noimg'}">
      <span class="wtop-ph"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg><em>${esc(c.title || '暂无海报')}</em></span>
      ${poster ? `<img src="${esc(poster)}" referrerpolicy="no-referrer" decoding="async" fetchpriority="high" alt="" onerror="this.parentElement.classList.add('noimg');this.remove()">` : ''}
    </div>
    <div class="wtmain">
      <div class="wtline"><span class="wtype ${esc(c.dir || 'na')}">${esc(dirLabel)}</span>
        <h3 class="wtop-title" title="点开作品详情">${esc(c.title)}</h3>
        ${c.year ? `<span class="wyear">${esc(c.year)}</span>` : ''}${rates.join('')}</div>
      <div class="wtags">${info}</div>
      ${c.zhuyan ? `<div class="wcrew">主演：${esc(String(c.zhuyan).slice(0, 60))}</div>` : ''}
      ${seasonHtml}
      ${curName ? `<div class="wscur">当前：${esc(curName.replace(/^\[[^\]]+\]\s*/, ''))}</div>` : ''}
    </div>
    <div class="wtacts"><button class="ghost sm wtop-detail" title="打开这个作品的详情页">查看详情 ›</button></div>
  </div>`;
}

// 点某一季/某一部：按季名取该季资源 + 用 dir/id 取该季自己的作品卡信息，
// 当前页局部替换（标题/海报/评分/详情按钮一起换），不跳走、不重跑整页搜索。
async function switchSeason(id) {
  const s = (lastSeasons || []).find((x) => x.id === id && x.id);
  if (!s || seasonLoading) return;
  SEASON_SELECT_HOLD = false;   // 用户已经选定，后续由本次切季的强重绘接管
  seasonLoading = true;
  // 令牌快照：切季请求在途期间若用户换了词（SEARCH_SEQ 递增），结果一律丢弃，
  // 否则这一季的旧词条目会被写回新搜索的 lastResults 造成串台。
  const mySeq = SEARCH_SEQ, myQuery = lastQuery;
  const seasonAlive = () => mySeq === SEARCH_SEQ && myQuery === lastQuery;
  const oldSeason = workCardSeason, oldCard = lastWorkCard, oldScopeCard = WORK_SCOPE_CARD;
  WORK_SCOPE_CARD = null;   // 选新一部期间先别按旧卡收口，等这一部结果回来再切过去
  workCardSeason = id;
  const name = s.name.replace(/^\[[^\]]+\]\s*/, '').trim();
  const dir = s.workDir || (lastWorkCard && lastWorkCard.dir) || '';
  const box = $('#results');
  if (box) box.classList.add('noanim');
  const oldItems = lastResults, oldPages = SEARCH_PAGES, oldPage = searchPage, oldNoMore = searchNoMore, oldTotal = searchTotalPages;
  // 先把卡片标题/当前项切过去，给出即时反馈，资源慢慢补
  lastSeasons.forEach((x) => { x.current = x.id === id; });
  if (r_card(name, dir, id)) lastWorkCard = r_card(name, dir, id);
  // 切季请求在途时清掉上一部的旧资源，只显示“正在取…”的占位，避免旧资源挂在新标题下面
  SEASON_LOADING_NAME = name;
  // 用户已经选完（原生下拉此时已收起），这次重画要强制，不能因为 select 仍持有焦点就挂起。
  renderResults(true, true); workCardTopBind();
  $('#notes').textContent = `正在取「${name}」的资源…`;
  try {
    const url = '/api/season-resources?name=' + encodeURIComponent(name)
      + '&dir=' + encodeURIComponent(dir) + '&id=' + encodeURIComponent(id);
    const r = await api('GET', url);
    if (!seasonAlive()) return;   // 换词了：这一季的结果作废，别污染新搜索
    const items = (r && r.items) || [];
    // 切到一部没有资源的季，不要把当前已有结果清成 0 条。
    // 之前这里直接把 lastResults 换成空数组，用户看到的就是“点一下变空页”。
    if (!items.length) {
      SEASON_LOADING_NAME = '';
      workCardSeason = oldSeason;
      lastWorkCard = oldCard;
      WORK_SCOPE_CARD = oldScopeCard;
      lastSeasons.forEach((x) => { x.current = x.id === oldSeason; });
      $('#notes').textContent = `「${name}」这一部暂时没有资源，先保留刚才的结果`;
      toast(`「${name}」这一部暂时没有资源，已保留刚才的结果`);
      renderResults(true, true);
      workCardTopBind();
      return;
    }
    // 后端返回了这一季自己的作品卡就用它，标题/海报/评分/主演全跟着切
    if (r && r.card && r.card.id) lastWorkCard = r.card;
    const nextScope = (lastWorkCard && lastWorkCard.id)
      ? lastWorkCard
      : { id: String(id), dir: dir || 'mv', title: name, year: 0 };
    const scopedItems = items.filter((x) => x && x.kind !== 'pan' && workItemMatchesCard(x, nextScope));
    if (!scopedItems.length) {
      SEASON_LOADING_NAME = '';
      workCardSeason = oldSeason;
      lastWorkCard = oldCard;
      WORK_SCOPE_CARD = oldScopeCard;
      lastSeasons.forEach((x) => { x.current = x.id === oldSeason; });
      $('#notes').textContent = `「${name}」这一部暂时没有匹配的资源，先保留刚才的结果`;
      toast(`「${name}」这一部暂时没有匹配的资源，已保留刚才的结果`);
      renderResults(true, true);
      workCardTopBind();
      return;
    }
    SEASON_LOADING_NAME = '';
    WORK_SCOPE_CARD = nextScope;
    lastResults = items;
    SEARCH_PAGES = [items.slice()];
    searchPage = 1;
    searchNoMore = true;
    searchTotalPages = 1;
    $('#resCount').textContent = `${scopedItems.length} 条`;
    $('#notes').textContent = `已切到「${name}」 · ${scopedItems.length} 条资源`;
    renderResults(true, true);
    workCardTopBind();
  } catch (e) {
    if (!seasonAlive()) return;   // 换词了：连回滚都不要做，否则把旧词结果写回新搜索
    SEASON_LOADING_NAME = '';
    workCardSeason = oldSeason; lastWorkCard = oldCard;
    WORK_SCOPE_CARD = oldScopeCard;
    lastSeasons.forEach((x) => { x.current = x.id === oldSeason; });
    lastResults = oldItems; SEARCH_PAGES = oldPages; searchPage = oldPage;
    searchNoMore = oldNoMore; searchTotalPages = oldTotal;
    toast('这一季的资源没取到：' + e.message);
    renderResults(true, true);
    workCardTopBind();
  } finally {
    seasonLoading = false;
    SEASON_LOADING_NAME = '';
    const selNow = $('#seasonSel');
    if (selNow) selNow.disabled = false;   // 请求期间锁住下拉，避免请求回来时把用户刚打开的下拉顶掉
    if (box) box.classList.remove('noanim');
  }
}

// 切季即时反馈：先按季名造一张临时卡，等后端返回真实卡再替换（海报/评分以真实卡为准）
function r_card(name, dir, id) {
  const clean = String(name || '').replace(/^\[[^\]]+\]\s*/, '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
  // 季名末尾的年份单独显示在年份位，别让标题里再重复一遍（“风起天南 2020 2020”）
  const ym = clean.match(/^(.*?)[\s·\-]+((?:18|19|20)\d{2})\s*$/);
  const title = (ym && ym[1].trim()) ? ym[1].trim() : clean;
  return {
    title: title,
    year: ym ? Number(ym[2]) : (Number((clean.match(/(18|19|20)\d{2}/) || [])[0]) || 0),
    dir: dir || (lastWorkCard && lastWorkCard.dir) || 'tv',
    id: id || '',
    info: '', ename: '', daoyan: '', bianju: '', zhuyan: '',
    rateDb: '', rateIm: '', rateMy: '',
    poster: (dir && id) ? `https://s.tutu.pm/img/${dir}/${id}/256.webp` : '',
  };
}

// 绑定作品卡：点标题/海报/详情按钮 → 打开详情；季数下拉 → 切季
function workCardTopBind() {
  const sel = $('#seasonSel');
  if (sel) {
    // 切季请求在途时锁住下拉：否则用户再打开下拉，请求回来重绘会把它关掉。
    sel.disabled = seasonLoading;
    sel.onchange = () => switchSeason(sel.value);
  }
  const top = $('#results .wtop');
  if (!top) return;
  const id = top.dataset.wid, dir = top.dataset.wdir;
  const open = () => openDetailFrom(top, id, dir, (lastWorkCard && lastWorkCard.title) || '');
  const title = top.querySelector('.wtop-title');
  const poster = top.querySelector('.wtoposter');
  const detail = top.querySelector('.wtop-detail');
  if (title) title.onclick = open;
  if (poster) poster.onclick = open;
  if (detail) detail.onclick = open;
}

// 季数下拉关掉/失焦后，把刚才挂起的资料或分面重绘补上。
// 不能只监听 focus：原生 select 弹层打开时，某些浏览器/自动化环境会把焦点交给 BODY。
function flushSeasonRerenderSoon() {
  setTimeout(() => {
    if (!SEASON_RERENDER_PENDING || seasonSelectBusy()) return;
    SEASON_RERENDER_PENDING = false;
    renderResults(true);
  }, 160);
}
document.addEventListener('pointerdown', (ev) => {
  const t = ev.target;
  if (t && t.closest && t.closest('#seasonSel')) { SEASON_SELECT_HOLD = true; return; }
  if (!SEASON_SELECT_HOLD) return;
  // 点外面临近关闭下拉：先释放锁，再补画晚到的资料。
  SEASON_SELECT_HOLD = false;
  flushSeasonRerenderSoon();
}, true);
document.addEventListener('click', (ev) => {
  const t = ev.target;
  if (!seasonLoading && t && t.closest && t.closest('#seasonSel')) SEASON_SELECT_HOLD = true;
}, true);
document.addEventListener('change', (ev) => {
  if (ev.target && ev.target.id === 'seasonSel') SEASON_SELECT_HOLD = false;
}, true);
document.addEventListener('focusout', (ev) => {
  const t = ev.target;
  if (!t || t.id !== 'seasonSel') return;
  SEASON_SELECT_HOLD = false;
  flushSeasonRerenderSoon();
}, true);
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || !SEASON_SELECT_HOLD) return;
  SEASON_SELECT_HOLD = false;
  flushSeasonRerenderSoon();
}, true);

/* ---------- 作品归属：列表只显示当前置顶作品自己的资源 ----------
   注意：这里收口的是「是不是置顶作品这部片」，不是关键词/敏感词黑名单；
   原始搜索结果一条都不删，切到同系列别的部时用 season-resources 重新取。 */
const WORK_CN_NUM = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function workCnNum(s) {
  s = String(s || '');
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 1) return WORK_CN_NUM[s] || 0;
  if (s[0] === '十') return 10 + (WORK_CN_NUM[s[1]] || 0);
  if (s.includes('十')) {
    const p = s.split('十');
    return (WORK_CN_NUM[p[0]] || 0) * 10 + (p[1] ? (WORK_CN_NUM[p[1]] || 0) : 0);
  }
  let n = 0;
  for (const ch of s) {
    if (WORK_CN_NUM[ch] == null) return 0;
    n = n * 10 + WORK_CN_NUM[ch];
  }
  return n;
}
function compactSeasonNo(s) {
  return String(s || '').replace(/第\s*([零〇一二两三四五六七八九十\d]+)\s*(季|部|章|集)/g, (m, num) => {
    const n = workCnNum(num);
    return n ? String(n) : m;
  });
}
function workKeyText(s) {
  let t = String(s || '');
  // 去掉豆瓣别名末尾的 (港)/(台)/(中国大陆) 这类地区标注
  t = t.replace(/[（(]\s*(港|台|台湾|中國|中国|大陆|内地|美國|美国|日本|韓國|韩国|日|韩)\s*[)）]\s*$/g, '');
  t = compactSeasonNo(t);
  t = t.toLowerCase().replace(/(?:18|19|20)\d{2}/g, '');
  return t.replace(/[\s._\-·:：,，()（）\[\]【】'"’‘“”\/]/g, '');
}
function workSeriesBase(s) {
  const k = workKeyText(s);
  return k.replace(/\d+$/, '');
}
function workYearIn(s) {
  const m = String(s || '').match(/(?:^|[^\d])((?:18|19|20)\d{2})(?:[^\d]|$)/);
  return m ? Number(m[1]) : 0;
}
function workScopeAliases(card) {
  const set = new Set();
  const add = (v) => { const k = workKeyText(v); if (k) set.add(k); };
  if (!card) return set;
  const addShort = (v) => {
    const raw = String(v || '').trim();
    const m = raw.match(/^([^：:]{1,16}?\d+)\s*[：:]/);
    if (m) add(m[1]);
  };
  add(card.title);
  addShort(card.title);
  add(card.name);
  String(card.ename || '').split(/[\/／|]/).forEach((v) => { add(v); addShort(v); });
  return set;
}
function workKeyMatchesAliases(k, aliases) {
  if (!k) return false;
  if (aliases.has(k)) return true;
  // 搜「雷神2」命中「雷神2：黑暗世界」：查询是作品名前半段且后面不是续集编号时算同一部
  for (const a of aliases) {
    if (a.length > k.length && a.startsWith(k) && k.length >= 2) {
      const rest = a.slice(k.length);
      if (rest && !/^\d/.test(rest) && !/^[季部集章]/.test(rest)) return true;
    }
  }
  return false;
}
function queryMatchesWork(q, card) {
  if (!q || !card || !card.id) return false;
  const qk = workKeyText(q);
  if (!qk) return false;
  const aliases = workScopeAliases(card);
  if (workKeyMatchesAliases(qk, aliases)) return true;
  // 搜系列基名（如「白蛇」）时置顶卡是带编号的续作（「白蛇2：青蛇劫起」）也算命中，先按置顶作品收口
  if (qk.length >= 2 && !/\d/.test(qk)) {
    for (const a of aliases) {
      if (a.length > qk.length && a.startsWith(qk) && /^\d{1,2}(?![0-9])/.test(a.slice(qk.length))) return true;
    }
  }
  return false;
}
function currentWorkScope() {
  if (WORK_SCOPE_CARD && WORK_SCOPE_CARD.id) return WORK_SCOPE_CARD;
  const c = lastWorkCard;
  if (c && c.id && queryMatchesWork(lastQuery, c)) return c;
  return null;
}
function workItemMatchesCard(x, card) {
  if (!x || !card || !card.id) return false;
  const cid = String(card.id);
  // 带 workId 的资源站/作品页磁力：直接按作品 ID 认，最准
  if (x.workId) {
    if (String(x.workId) !== cid) return false;
    if (x.workDir && card.dir && String(x.workDir) !== String(card.dir)) return false;
    return true;
  }
  const aliases = workScopeAliases(card);
  const cYear = Number(card.year) || 0;
  const itemYear = Number(x.year) || Number(x.workYear) || workYearIn(x.title) || workYearIn(x.name) || workYearIn(x.groupKey);
  if (cYear && itemYear && itemYear !== cYear) return false;
  if (x.workTitle && workKeyMatchesAliases(workKeyText(x.workTitle), aliases)) return true;
  const gk = String(x.groupKey || '');
  if (gk) {
    const parts = gk.split(':');
    if (parts.length >= 3) {
      const gy = Number(parts[parts.length - 1]) || 0;
      if (cYear && gy && gy !== cYear) return false;
      const nm = parts.slice(1, -1).join(':');
      if (nm && workKeyMatchesAliases(workKeyText(nm), aliases)) return true;
    }
  }
  // 本地影视库条目一般没有 workId，用文件名对片名/别名 + 年份兜底
  const titleKey = workKeyText(x.title);
  if (!titleKey) return false;
  for (const a of aliases) {
    if (a.length < 2 || !titleKey.startsWith(a)) continue;
    const rest = titleKey.slice(a.length);
    if (!rest) return true;
    if (itemYear && cYear && itemYear === cYear) return true;
    // 带续集编号的片名（如「白蛇2」）后面接「之青蛇劫起」或错字仍然算同一部
    if (/\d/.test(a) && !/^\d/.test(rest) && !/^[季部集章]/.test(rest)) return true;
    if (/^(?:4k|2160p|1080p|720p|480p|uhd|hdr|dolby|bluray|bdrip|remux|web|hdtv|bd|hd|dvd|hdrip|dvdrip|mp4|mkv|avi|h\.?26[45]|x26[45]|hevc|国语|国英|粤语|英语|中字|中英|双语|蓝光|高清|超清|完整版|未删减|加长版)/i.test(rest)) return true;
    if (/^\d{3,4}[pi](?:$|[^a-z])/i.test(rest)) return true;
  }
  // 磁力站有些条目片名前面带发布组前缀（如 阳光电影 沙丘/追光寻影 3D雷神2），
  // 年份已经对齐时允许片名里包含别名，避免把同一部片误删。
  if (itemYear && cYear && itemYear === cYear) {
    for (const a of aliases) {
      if (a.length >= 2 && titleKey.includes(a)) return true;
    }
  }
  return false;
}
// 置顶作品下拉里的系列：资源站 branch B 会把同名但无关的片（如 2014/2018/2019 的《沙丘》）
// 塞进来，还会漏掉真正的续集。搜索结果里能核到 workId 的同名同类型作品更可靠，用它纠偏。
function refineSeasons(card, seasons, items) {
  const arr = Array.isArray(seasons) ? seasons.slice() : [];
  if (!card || !card.id || !card.dir) return arr;
  const base = workSeriesBase(card.title);
  if (!base) return arr;
  const works = new Map();
  (items || []).forEach((x) => {
    if (!x || !x.workId || !x.workDir) return;
    if (String(x.workDir) !== String(card.dir)) return;
    let wt = String(x.workTitle || '').trim();
    let yr = Number(x.year) || 0;
    // SSE 的完整条目有时不带 workTitle/year（只有工作页磁力带），从文件名开头和年份先兜底
    if (!yr) yr = workYearIn(x.title) || workYearIn(x.groupKey) || 0;
    if (!wt) {
      const m = String(x.title || '').match(/^([^\[\]\(\)\.\s]{1,24})/);
      wt = m ? m[1].replace(/[._\-]+$/g, '') : '';
    }
    if (!wt || !yr) return;
    if (workSeriesBase(wt) !== base) return;
    const key = String(x.workDir) + ':' + String(x.workId);
    const cur = works.get(key) || { id: String(x.workId), workDir: String(x.workDir), title: wt, year: yr, n: 0 };
    cur.n++;
    if (!cur.year) cur.year = yr;
    works.set(key, cur);
  });
  const curKey = String(card.dir) + ':' + String(card.id);
  if (!works.has(curKey)) {
    works.set(curKey, { id: String(card.id), workDir: String(card.dir), title: card.title || '', year: Number(card.year) || 0, n: 0 });
  }
  if (works.size <= 1) return arr;
  const backendIds = new Set(arr.map((s) => String((s && s.id) || '')).filter(Boolean));
  const verifiedIds = new Set([...works.keys()].map((k) => k.split(':')[1]));
  const missingVerified = [...works.values()].some((w) => !backendIds.has(w.id));
  let suspicious = 0;
  arr.forEach((s) => {
    if (!s || !s.id) return;
    const sid = String(s.id);
    if (sid === String(card.id) || verifiedIds.has(sid)) return;
    if (s.workDir && card.dir && String(s.workDir) !== String(card.dir)) return;
    if (workSeriesBase(s.name) === base) suspicious++;
  });
  if (!missingVerified && suspicious < 2) return arr;
  const list = [...works.values()].map((w) => ({
    id: w.id,
    name: (w.title || card.title || '') + (w.year ? ' ' + w.year : ''),
    current: w.id === String(card.id),
    workDir: w.workDir,
    year: w.year,
  }));
  // 后端里带系列编号的真实续集（如 沙丘3 2026）即使这页搜索没直接出现，也保留；
  // 纯同名的 2014/2018/2019 那种同名无关片没有编号，无法核实，直接清掉。
  const haveIds = new Set(list.map((w) => String(w.id)));
  arr.forEach((s) => {
    if (!s || !s.id) return;
    const sid = String(s.id);
    if (sid === String(card.id) || verifiedIds.has(sid) || haveIds.has(sid)) return;
    if (s.workDir && card.dir && String(s.workDir) !== String(card.dir)) return;
    if (workSeriesBase(s.name) !== base) return;
    const keyNoYear = workKeyText(s.name);
    if (!/\d+$/.test(keyNoYear)) return;
    haveIds.add(sid);
    list.push({
      id: sid,
      name: s.name,
      current: false,
      workDir: s.workDir || card.dir,
      year: workYearIn(s.name),
    });
  });
  list.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    const ya = Number(a.year) || workYearIn(a.name), yb = Number(b.year) || workYearIn(b.name);
    if (ya !== yb) return yb - ya;
    return String(a.name).localeCompare(String(b.name), 'zh');
  });
  return list;
}
function refreshSeasonsFromRaw() {
  if (!lastWorkCard || !lastWorkCard.id || WORK_SCOPE_CARD) return;
  lastSeasons = refineSeasons(lastWorkCard, lastSeasonsRaw, lastResults);
}
function paintSearchNotes() {
  if (SEASON_LOADING_NAME) return;
  const sc = currentWorkScope();
  if (!sc) { $('#notes').textContent = lastFinalNotes; return; }
  const warn = String(lastFinalNotes || '').split(' · ').find((s) => /未登录|失败|掉线|只收齐/.test(s));
  const shown = visibleResults().length;
  $('#notes').textContent = (warn ? warn + ' · ' : '')
    + `只显示《${sc.title}》的资源`
    + (shown ? ` · ${shown} 条` : '')
    + ' · 同系列其它部可在上方切换';
}

function visibleResults() {
  // 不再按类型 / 年份筛选；网盘分享页 115 离线不认，任何来源残留的 pan 条目一律不显示。
  // 有置顶作品卡时只留这部作品的资源；同一批原始结果还在，切季/换词不影响。
  const scoped = currentWorkScope();
  return (lastResults || []).filter((x) => {
    if (!x || x.kind === 'pan') return false;
    return scoped ? workItemMatchesCard(x, scoped) : true;
  });
}

function bindResultBtns() {
  const box = $('#results');
  bindPersonLinks(box);
  box.querySelectorAll('button[data-i]').forEach((b) => {
    b.onclick = () => grab(lastResults[+b.dataset.i], b);
  });
  box.querySelectorAll('button[data-lib]').forEach((b) => {
    const x = lastResults[+b.dataset.lib] || {};
    const h = ((x.dup || {}).hits || [])[0] || {};
    b.onclick = () => { if (h.id) playItem(String(h.id), String(h.dir || ''), String(h.name || x.title)); };
  });
  box.querySelectorAll('button[data-qp]').forEach((b) => {
    b.onclick = () => quickPlay(lastResults[+b.dataset.qp], b);
  });
  box.querySelectorAll('button[data-priv]').forEach((b) => {
    b.onclick = () => grab(lastResults[+b.dataset.priv], b, { private: true });
  });
  box.querySelectorAll('button[data-gt]').forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.gt;
      if (openGrp.has(k)) openGrp.delete(k); else openGrp.add(k);
      renderResults();
    };
  });
  box.querySelectorAll('button[data-gsub]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true; b.textContent = '订阅中';
      try {
        const r = await api('POST', '/api/subs', {
          title: b.dataset.gsub,
          year: Number(b.dataset.gyear) || undefined,
          dir: b.dataset.gdir || undefined,
        });
        if (r.ok) {
          toast(`已订阅「${b.dataset.gsub}」，有新集自动进库（在「追更」分区里看）`);
          b.textContent = '已订阅';
          loadSubs();
        } else {
          toast(r.msg || '订阅失败');
          b.disabled = false; b.textContent = '订阅追更';
        }
      } catch (e) {
        toast('订阅失败：' + e.message);
        b.disabled = false; b.textContent = '订阅追更';
      }
    };
  });
  const rst = $('#fReset');
  if (rst) rst.onclick = () => { curType = ''; curYear = ''; renderFacets(); renderResults(); };
}

/* ---------------- 傻瓜式看片：入库即播，不用再回队列里找 ---------------- */
let QP_ID = null;
let qpEl = null;

// 把一长串片名洗干净：去掉年份括号、画质/编码/原盘这些词，只留能搜的片名
function cleanQuery(s) {
  return String(s || '')
    .replace(/\.(iso|mkv|mp4|m2ts|ts)$/i, '')
    .replace(/\s*[\(（]\d{4}[\)）]\s*/g, ' ')
    .replace(/(4k|2160p|1080p|720p|原盘|remux|uhd|hdr|dv|dovi|杜比视界|蓝光|h265|hevc|x265|10bit|60fps|blu-ray|bluray|web-dl|webdl|atmos|truehd|dts|ddp|aac|flac|eac3|imax|v2|v3|国语配音|中文字幕|简繁英|简繁|简体|繁体)/gi, ' ')
    .replace(/[\[\]【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function qpBox() {
  if (qpEl) return qpEl;
  qpEl = document.createElement('div');
  qpEl.id = 'qpBox';
  qpEl.style.cssText = 'position:fixed;left:50%;bottom:7%;transform:translateX(-50%);z-index:9000;display:none;'
    + 'min-width:280px;max-width:78vw;padding:.9rem 1.1rem;border-radius:14px;'
    + 'background:rgba(22,24,30,.95);border:1px solid rgba(255,255,255,.12);'
    + 'box-shadow:0 12px 40px rgba(0,0,0,.45);color:#e9ecf3;font-size:.9rem;line-height:1.5';
  qpEl.innerHTML = '<div class="qpt" style="font-weight:600;margin-bottom:.3rem"></div>'
    + '<div class="qpm" style="color:#9aa3b2"></div>'
    + '<div class="qpb" style="height:3px;border-radius:3px;background:rgba(255,255,255,.12);margin-top:.55rem;overflow:hidden">'
    + '<i style="display:block;height:100%;width:0;background:#5b8cff;transition:width .3s"></i></div>';
  document.body.appendChild(qpEl);
  return qpEl;
}
function qpShow(title, pct, msg) {
  const el = qpBox();
  el.style.display = 'block';
  el.querySelector('.qpt').textContent = title || '';
  el.querySelector('.qpm').textContent = msg || '';
  const bar = el.querySelector('.qpb');
  bar.style.display = pct > 0 ? 'block' : 'none';
  el.querySelector('.qpb i').style.width = Math.max(0, Math.min(100, pct)) + '%';
}
function qpHide() { if (qpEl) qpEl.style.display = 'none'; }

async function quickPlay(item, btn) {
  if (!item || !item.title) return;
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '准备中'; }
  QP_ID = 'submitting';
  qpShow(item.title, 0, '正在提交给 115…');
  let r = null;
  const payload = {
    q: item.q || item.title,
    magnet: item.noIso ? '' : (item.magnet || ''),
    siteId: item.noIso ? '' : (item.siteId || ''),
    panUrl: item.noIso ? '' : (item.panUrl || ''),
    title: item.noIso ? (item.q || item.title) : item.title,
    quality: item.quality, size: item.size, hash: item.hash,
    files: item.files, pText: item.pText,
    noIso: item.noIso !== false,
    aiCid: item.aiCid || '', aiTurnId: item.aiTurnId || '', aiTitle: item.aiTitle || '',
  };
  try {
    r = await api('POST', '/api/play-now', payload);
  } catch (e) {
    QP_ID = null; qpHide(); toast('准备失败：' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = label; }
    return;
  }
  // 没完全同名时先让用户确认，避免点开就播一个不相干的片子
  if (!r.ok && r.needConfirm) {
    const p = r.pick || {};
    const yes = await confirmBox({
      title: '没有完全同名的资源',
      rows: [['你要找', item.q || item.title], ['最接近', p.title || '未知'], ['画质', p.quality || '未知']],
      note: '这不是完全同名。确认后仍会按这个最接近的结果去播放；不确定就取消，换个准确片名再搜。',
      okText: '仍要播放',
    });
    if (!yes) {
      QP_ID = null; qpHide();
      if (btn) { btn.disabled = false; btn.textContent = label; }
      return;
    }
    payload.allowApprox = true;
    try { r = await api('POST', '/api/play-now', payload); } catch (e) {
      QP_ID = null; qpHide(); toast('准备失败：' + e.message);
      if (btn) { btn.disabled = false; btn.textContent = label; }
      return;
    }
  }
  if (!r.ok) {
    QP_ID = null; qpHide();
    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (r.onlyIso || /原盘|ISO|BDMV/.test(r.msg || '')) {
      await confirmBox({
        title: '这个版本浏览器播不了',
        rows: [['文件', r.pick || item.title], ['原因', '原盘镜像（ISO / BDMV）浏览器没有对应解码']],
        note: '这类片请到「网易爆米花」里看；普通的 4K / 1080P 版本仍然可以在这里播。',
        okText: '知道了',
      });
    } else {
      toast(r.msg || '没找到能播的版本');
    }
    return;
  }

  const id = r.id;
  try { dlbKick(); } catch (e) { /* 主动下载立刻显示悬浮泡泡 */ }
  QP_ID = id;
  const t0 = Date.now();
  const LIMIT = 9000;           // 9 秒还没起播就转后台
  const tick = async () => {
    if (QP_ID !== id) return;
    let p = null;
    try { p = await api('GET', '/api/play-now/poll?id=' + encodeURIComponent(id)); } catch (e) { p = null; }
    if (p && p.stage === 'ready') {
      QP_ID = null; qpHide();
      toast('已就绪，开始播放');
      playItem(String(p.itemId), String(p.dir || ''), String(p.title || item.title));
      loadQueue(); startWatch();
      if (btn) { btn.disabled = false; btn.textContent = label; }
      return;
    }
    if (p && p.stage === 'gone') {
      QP_ID = null; qpHide();
      toast(p.msg || '这条已经不在队列里了');
      if (btn) { btn.disabled = false; btn.textContent = label; }
      return;
    }
    if (p && p.stage === 'unsupported') {
      QP_ID = null; qpHide();
      if (btn) { btn.disabled = false; btn.textContent = label; }
      const yes = await confirmBox({
        title: '这个版本浏览器播不了',
        rows: [['文件', p.title || item.title], ['原因', p.msg || '原盘 / 杜比视界没有可转码的流']],
        note: '这类片请到「网易爆米花」里看；普通的 4K / 1080P 版本仍然可以在这里播。',
        okText: '知道了',
      });
      if (yes) { /* 只是告知，不做「换个版本」的自动重搜 */ }
      return;
    }
    const pct = (p && p.percent) || 0;
    const msg = p && p.stage === 'download' ? `115 正在下载 · ${Math.round(pct)}%`
      : p && p.stage === 'queue' ? '115 正在接单…'
      : '115 已下完，正在归档进影视库…';
    qpShow(item.title, pct, msg);
    if (Date.now() - t0 >= LIMIT) {
      QP_ID = null; qpHide();
      toast('已转后台继续跑，好了我在这儿提示你，不用去队列里查');
      loadQueue(); startWatch();
      if (btn) { btn.disabled = false; btn.textContent = label; }
      return;
    }
    setTimeout(tick, 700);
  };
  setTimeout(tick, 400);
}

let WATCH_T = null;
function startWatch() {
  const run = async () => {
    let r = null;
    try { r = await api('GET', '/api/play-now/watch'); } catch (e) { return; }
    if (typeof aiSyncActiveConversation === 'function') aiSyncActiveConversation();
    let seen = [];
    try { seen = JSON.parse(localStorage.getItem('qpSeen') || '[]'); } catch (e) { seen = []; }
    if (!(seen instanceof Array)) seen = [];
    // 只推「已经真正入库」的片；还在下载/归档的不要提前喊「可以看了」
    const fresh = ((r && r.items) || []).filter((x) => {
      if (!x.itemId || x.iso) return false;
      if (x.state && x.state !== 'done') return false;
      const key = String(x.id || x.title || '');
      return key && !seen.includes(key);
    });
    if (!fresh.length) return;
    const x = fresh[0];
    const key = String(x.id || x.title || '');
    seen.push(key);
    try { localStorage.setItem('qpSeen', JSON.stringify(seen.slice(-100))); } catch (e) { /* 忽略 */ }
    qpBanner(x);
    // 有新片落地就顺手把影视库重算一遍：不然「本工具入库」「电影」这些计数还是昨天的旧快照。
    // 这是后台自动对齐，不是用户点「刷新」，所以走静默刷新，不弹「正在和网盘同步」的粘性提示。
    loadLibrary(true, true);
  };
  run();
  if (!WATCH_T) WATCH_T = setInterval(run, 20000);
}

// 进下载列表就算已读：把当前所有「可看」项一次记进 qpSeen，之后轮询不再反复弹。
async function markQuickRead() {
  try {
    const r = await api('GET', '/api/play-now/watch');
    let seen = [];
    try { seen = JSON.parse(localStorage.getItem('qpSeen') || '[]'); } catch (e) { seen = []; }
    if (!(seen instanceof Array)) seen = [];
    ((r && r.items) || []).forEach((x) => {
      const key = String((x && (x.id || x.title)) || '');
      if (key && !seen.includes(key)) seen.push(key);
    });
    try { localStorage.setItem('qpSeen', JSON.stringify(seen.slice(-120))); } catch (e) { /* 忽略 */ }
    const stack = document.getElementById('qpStack');
    if (stack) stack.remove();
  } catch (e) { /* 忽略 */ }
}

function qpBanner(x) {
  // 以前每条都是 position:fixed 钉在同一个位置，两条一起来就叠成一坨、还盖住搜索框。
  // 现在统一塞进底部一个竖排容器：一条一行，最多留 3 条，旧的自动让位。
  let stack = document.getElementById('qpStack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'qpStack';
    stack.className = 'qp-stack';
    document.body.appendChild(stack);
  }
  if (stack.querySelector('[data-qp="' + String(x.id || x.title) + '"]')) return;   // 同一部别重复弹
  while (stack.children.length >= 3) stack.removeChild(stack.firstChild);

  const el = document.createElement('div');
  el.className = 'qp-item';
  el.dataset.qp = String(x.id || x.title || '');
  const t = document.createElement('span');
  t.textContent = `《${x.title}》可以看了${x.private ? '（仅你可见）' : ''}`;
  const b = document.createElement('button');
  b.className = 'sm'; b.textContent = '▶ 播放';
  b.onclick = () => { playItem(String(x.itemId), String(x.dir || ''), String(x.title || '')); el.remove(); };
  const c = document.createElement('button');
  c.className = 'ghost sm'; c.textContent = '稍后';
  c.onclick = () => el.remove();
  el.appendChild(t); el.appendChild(b); el.appendChild(c);
  stack.appendChild(el);
  setTimeout(() => { if (el.parentNode) el.remove(); }, 10000);
}
setTimeout(startWatch, 2500);

function seasonSelectBusy() {
  const sel = document.querySelector('#results #seasonSel');
  return !!(sel && (SEASON_SELECT_HOLD || document.activeElement === sel || sel.matches(':focus')));
}

function renderResults(soft, hard) {
  // 季数下拉是浏览器原生 select：它开着的时候一旦重建 #results，
  // 原生弹层会立刻消失，用户得点第二次。资料/分面晚到、切季请求回来都会触发重绘，
  // 所以这里先挂起，等下拉失焦或用户真的选完再补画。
  if (!hard && seasonSelectBusy()) {
    SEASON_RERENDER_PENDING = true;
    return;
  }
  if (hard) SEASON_RERENDER_PENDING = false;
  const box = $('#results');
  if (box) box.classList.toggle('noanim', !!soft);
  if (SEASON_LOADING_NAME) {
    const topHtml = workCardTopHtml();
    if (box) {
      box.innerHTML = (topHtml || '') + `<div class="empty">正在取「${esc(SEASON_LOADING_NAME)}」的资源…</div>`;
      box.__topHtml = topHtml || '';
    }
    const cnt = $('#resCount');
    if (cnt) cnt.textContent = '';
    workCardTopBind();
    return;
  }
  if (!lastResults.length) {
    const topEmpty = workCardTopHtml();
    const emptyBox = $('#results');
    if (lastNoFix) {
      emptyBox.innerHTML = (topEmpty || '') + '<div class="empty">原词确实没有结果。<br><span style="color:var(--sub);font-size:.85rem">上面可以退回纠错后的片名，或者换个说法再试</span></div>';
    } else {
      // 相近片名由上面的纠错条负责显示，这里只给提示，别重复
      emptyBox.innerHTML = (topEmpty || '') + '<div class="empty">没搜到'
        + (lastSuggest.length ? '，上面列了几个最接近的片名，点一下就能搜' : '，作品库里也没找到相近的片名')
        + '。<br><span style="color:var(--sub);font-size:.85rem">试试英文名、带上年份，或者换个说法</span></div>';
    }
    if (emptyBox) emptyBox.__topHtml = topEmpty || '';
    workCardTopBind();
    return;
  }

  const scopeCard = currentWorkScope();
  const list = visibleResults();
  $('#resCount').textContent = scopeCard
    ? `${list.length} 条`
    : (list.length === lastResults.length ? `${list.length} 条` : `${lastResults.length} 条中 ${list.length} 条`);

  if (!list.length) {
    if (scopeCard) {
      const topHtml = workCardTopHtml();
      $('#results').innerHTML = (topHtml || '') + `<div class="empty">《${esc(scopeCard.title)}》暂时没有资源。<br>
        <span style="color:var(--sub);font-size:.85rem">可以在上方切到同系列其它部看看</span></div>`;
      if (box) box.__topHtml = topHtml || '';
      bindResultBtns();
      workCardTopBind();
      return;
    }
    $('#results').innerHTML = `<div class="empty">这个筛选下没有结果。<br>
      <button class="ghost sm" id="fReset" style="margin-top:.7rem">看全部 ${lastResults.length} 条</button></div>`;
    bindResultBtns();
    return;
  }

  const groups = (!scopeCard && lastFacets && (lastFacets.groups || []).length) ? lastFacets.groups : null;
  const shownGroups = [];
  let html = '';

  if (groups && groups.length >= 1) {
    // 按「作品」分堆：每堆一个标题（类型 / 片名 / 年份 / 条数）
    // 年份新的排前面，但先让有豆瓣资料、有海报的作品占首屏；
    // 像「凡人修仙传 更至178集」这种 1 条资源的零散条目，不该压着完整作品。
    const groupYearOf = (g) => {
      const gy = Number(g.year) || 0;
      if (gy) return gy;
      const hit = list.find((x) => x && x.groupKey === g.key && (Number(x.year) || 0));
      return hit ? Number(hit.year) : 0;
    };
    const hasMetaOf = (g) => {
      const gy = groupYearOf(g);
      if (!gy) return false;
      const mm = META_MAP[metaKey(g.label, gy)];
      return !!(mm && mm.img && (!mm.year || String(mm.year) === String(gy)));
    };
    // 资源站是主源：只要这一组里有资源站条目，这组就排在有海报的磁力组前面。
    // 但「资源站优先」不能压过片名相关性：搜《妈妈的朋友》时，
    // 「善良妈妈的朋友2」只是包含关键词，真正的《妈妈的朋友》应该排在它前面。
    // 组标题之外，作品页磁力自带的片名/别名也要算贴合：
    // 搜「复联5」时组标题是「复仇者联盟5」，光比标题会判 0 分，
    // 这个只有 1 条的精准作品组会被「复仇大计」等条数多的组压到首屏下面。
    const relOf = (g) => {
      const nq = metaNorm(lastQuery);
      if (!nq) return 0;
      let best = 0;
      const nl = metaNorm((g && g.label) || '');
      if (nl) {
        if (nl === nq) best = 5;
        else if (nl.startsWith(nq)) {
          const rest = nl.slice(nq.length);
          best = /^\d{0,4}(集|话|季|部|年|$)/.test(rest) ? 4 : 3;
        } else if (nl.includes(nq)) best = 2;
      }
      for (const x of list) {
        if (!x || x.groupKey !== g.key) continue;
        const names = [x.workTitle, ...String(x.workAliases || '').split('/')];
        for (const s of names) {
          const nm = metaNorm(s);
          if (!nm) continue;
          if (nm === nq) best = Math.max(best, 5);
          else if (nm.startsWith(nq)) {
            const rest = nm.slice(nq.length);
            best = Math.max(best, /^\d{0,4}(集|话|季|部|年|$)/.test(rest) ? 4 : 3);
          } else if (nm.includes(nq)) best = Math.max(best, 2);
        }
      }
      return best;
    };
    const titleRel = (x) => {
      const nq = metaNorm(lastQuery);
      const nt = metaNorm((x && (x.title || x.name)) || '');
      if (!nq || !nt) return 0;
      if (nt === nq) return 5;
      if (nt.startsWith(nq)) {
        const rest = nt.slice(nq.length);
        return /^\d{0,4}(集|话|季|部|年|$)/.test(rest) ? 4 : 3;
      }
      return nt.includes(nq) ? 2 : 0;
    };
    const hasResourceOf = (g) => list.some((x) => x && x.groupKey === g.key && x.source === '资源站');
    const orderedGroups = groups.slice().sort((a, b) => {
      const ar = hasResourceOf(a) ? 1 : 0;
      const br = hasResourceOf(b) ? 1 : 0;
      const al = relOf(a);
      const bl = relOf(b);
      if (al !== bl) return bl - al;
      if (ar !== br) return br - ar;
      const am = hasMetaOf(a) ? 1 : 0;
      const bm = hasMetaOf(b) ? 1 : 0;
      if (am !== bm) return bm - am;
      const ay = groupYearOf(a);
      const by = groupYearOf(b);
      if (ay !== by) return by - ay;
      return (Number(b.n) || 0) - (Number(a.n) || 0);
    });
    const byKey = new Map();
    list.forEach((x) => {
      const k = x.groupKey || '';
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(x);
    });
    orderedGroups.forEach((g) => {
      const arr = byKey.get(g.key);
      if (!arr || !arr.length) return;
      byKey.delete(g.key);
      shownGroups.push(g);
      // 组内也按片名贴合度排，不能先出现“妈妈的朋友的性感告白”，
      // 真正的《妈妈的朋友》反而要往下翻才看得到。
      arr.sort((a, b) => (titleRel(b) - titleRel(a))
        || ((a.source === '资源站' ? 1 : 0) - (b.source === '资源站' ? 1 : 0)));
      // 分组默认全部展开，不再按 collapse 隐藏下面的条目
      html += '<div class="grp">'
        + workCardHtml(g, arr, false)
        + `<div class="grows">` + arr.map((x) => rowHtml(x, lastResults.indexOf(x))).join('') + '</div>'
        + '</div>';
    });
    byKey.forEach((arr) => { html += arr.map((x) => rowHtml(x, lastResults.indexOf(x))).join(''); });
  } else {
    html = list.map((x) => rowHtml(x, lastResults.indexOf(x))).join('');
  }

  html += pagerHtml();
  // 置顶作品卡在最前面：海报和季数跟资源一起出，不再「先散装后冒卡片」
  const topHtml = workCardTopHtml();
  const oldTop = box ? box.querySelector(':scope > .wtop') : null;
  if (box && oldTop && box.__topHtml === topHtml) {
    // 卡片没变就保留原 DOM（连同已加载好的海报），只换下面的资源列表；
    // 否则流式结果每补一批都把海报图重建一次，首屏会一闪一闪。
    const rest = document.createElement('div');
    rest.innerHTML = html;
    while (oldTop.nextSibling) box.removeChild(oldTop.nextSibling);
    while (rest.firstChild) box.appendChild(rest.firstChild);
  } else if (box) {
    box.innerHTML = topHtml + html;
    box.__topHtml = topHtml;
  }
  bindResultBtns();
  workCardTopBind();
  if (shownGroups.length) loadMetaFor(shownGroups);   // 只补真的画出来的分组资料，异步不阻塞搜索
}

/* ---------------- 搜索结果分页：页码 + 上一页 / 下一页 + 跳页 ---------------- */
let SEARCH_PAGES = [];      // 已取到的每一页结果，[0] 就是第 1 页
const SEARCH_PAGE_JOBS = new Map(); // 正在取的页：预取和手点下一页共用同一个请求，不再各发一遍
let SEARCH_BATCH = 1;       // 一个前端页 = 源站的一页（不再把两批塞进一页）
let searchPage = 1;         // 当前正在看第几页
let searchNoMore = false;   // 源站后面没有了
let searchBusy = false;     // 正在取页，防止连点
let searchTotalPages = 0;   // 后端告诉的真实总页数；0 表示暂时只知道已加载页数

function pagerHtml() {
  if (currentWorkScope()) return '';   // 已收口到当前作品，分页条里的杂项页不再展示
  const loaded = Math.max(1, SEARCH_PAGES.length);
  const cur = searchPage;
  const known = Number(searchTotalPages) || 0;
  const total = Math.max(loaded, known);
  // 一页也不藏翻页入口：站点总页数解析不准时，让用户仍可点「下一页」去源头取。
  let nums = '';
  if (total > 1) {
    const shown = [];
    for (let i = 1; i <= total; i++) {
      // 页数很多时只画当前页附近的窗口 + 首尾，避免生成上千个按钮
      if (i > 2 && i < total - 1 && Math.abs(i - cur) > 3) continue;
      if (shown.length && i - shown[shown.length - 1] > 1) nums += '<span class="hint">…</span>';
      const has = i <= loaded;
      nums += `<button class="pg${i === cur ? ' on' : ''}" data-pg="${i}" title="${has ? '第 ' + i + ' 页' : '点开会去源站取第 ' + i + ' 页'}">${i}</button>`;
      shown.push(i);
    }
  }
  const hint = `第 ${cur} 页 · 本页 ${lastResults.length} 条 · 已加载 ${loaded} 页`
    + (searchNoMore ? ' · 没有更多新内容了' : (SEARCH_ACTIVE ? ' · 等首屏结果收齐再翻页' : (loaded < total ? ' · 后面还有，点下一页继续取' : '')));
  // 首屏还在 SSE 补结果时，分页数据（SEARCH_PAGES）还没定稿；
  // 这时允许点下一页会拿到“第 1 页”并把页码和结果搅在一起，所以先禁用，收齐后再开。
  const nextOff = !!SEARCH_ACTIVE;
  return `<div class="resmore pager">
    <button class="ghost sm" id="pgPrev"${cur <= 1 ? ' disabled' : ''}>‹ 上一页</button>
    ${nums ? `<div class="pgnums">${nums}</div>` : ''}
    <button class="ghost sm" id="pgNext"${nextOff ? ' disabled' : ''} title="${nextOff ? '等首屏结果收齐后再翻页' : '取下一页'}">下一页 ›</button>
    ${total > 1 ? `<label class="pgjump">跳到 <input id="pgGoInput" class="num" type="number" min="1" max="${total}" value="${cur}"> 页</label><button class="ghost sm" id="pgGo"${nextOff ? ' disabled' : ''}>跳转</button>` : ''}
    <span class="hint">${hint}</span>
  </div>`;}

// 后台预取只改分页条和提示，不重建整个结果列表；否则用户在读结果时页面会莫名重画闪一下。
function refreshPagerOnly() {
  if (currentWorkScope()) return;
  const box = $('#results');
  if (!box) return;
  const old = box.querySelector(':scope > .pager');
  const html = pagerHtml();
  if (old) {
    if (html) old.outerHTML = html; else old.remove();
  } else if (html) {
    box.insertAdjacentHTML('beforeend', html);
  }
}

function showSearchPage(p) {
  searchPage = p;
  lastResults = (SEARCH_PAGES[p - 1] || []).slice();
  renderFacets();
  renderResults();
  const top = $('#results');
  if (top) top.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// 首屏回来后不阻塞地预取后面几页：用户点「下一页」时多半已经就绪，点得快也只会等这一页。
// 取到空页就停（源站真的没更多了），换词会作废这一轮的预取。
let PREFETCH_SEQ = 0;
function searchPageKey(p, q) {
  return q + '|' + (curZy || '') + '|' + p;
}
// 同一个词、同一页只允许一个请求在飞：预取还没回来时用户点下一页，直接等它，不重复打源站。
function fetchSearchPage(p, q) {
  const key = searchPageKey(p, q);
  const inflight = SEARCH_PAGE_JOBS.get(key);
  if (inflight) return inflight;
  const start = 1 + (p - 1) * SEARCH_BATCH;
  const url = '/api/search?q=' + encodeURIComponent(q)
    + (curZy ? '&zy=' + encodeURIComponent(curZy) : '')
    + '&page=' + start + '&pages=' + SEARCH_BATCH;
  const job = api('GET', url, null, { timeoutMs: 90000, noRetry: true, quiet: true })
    .finally(() => { if (SEARCH_PAGE_JOBS.get(key) === job) SEARCH_PAGE_JOBS.delete(key); });
  SEARCH_PAGE_JOBS.set(key, job);
  return job;
}
function putSearchPage(p, items) {
  while (SEARCH_PAGES.length < p - 1) SEARCH_PAGES.push([]);
  SEARCH_PAGES[p - 1] = items;
}
async function prefetchSearchPages(q) {
  const seq = ++PREFETCH_SEQ;
  if (currentWorkScope()) return;
  let emptyRun = 0;
  for (let p = 2; p <= 6; p++) {
    if (seq !== PREFETCH_SEQ || lastQuery !== q || searchNoMore || (SEARCH_PAGES[p - 1] || []).length) continue;
    if (currentWorkScope()) return;
    try {
      const r = await fetchSearchPage(p, q);
      if (seq !== PREFETCH_SEQ || lastQuery !== q) return;
      if (r.totalPages) searchTotalPages = Math.max(searchTotalPages, Number(r.totalPages) || 0);
      const seen = new Set();
      SEARCH_PAGES.forEach((arr) => arr.forEach((x) => seen.add(x.magnet || x.hash || x.title)));
      const items = (r.items || []).filter((x) => {
        const k = x.magnet || x.hash || x.title;
        if (!k || seen.has(k)) return false;
        seen.add(k); return true;
      });
      // 空页不锁死翻页：磁力站假分页会整页重复，去重后为 0 很常见。
      // 连续两页空才停这一轮预取，避免第 2 页恰好整页重复就放弃第 3 页。
      if (!items.length) {
        emptyRun++;
        putSearchPage(p, []);
        if (emptyRun >= 2) break;
        continue;
      }
      emptyRun = 0;
      putSearchPage(p, items);
      // 只刷新分页条/计数，不把用户正在看的页换掉
      if (searchPage === 1) refreshPagerOnly();
    } catch (e) { break; }
  }
}

async function goSearchPage(p) {
  if (searchBusy || !lastQuery) return;
  if (SEARCH_ACTIVE) { toast('首屏还在补结果，等搜索完成再翻下一页'); return; }
  const qAtStart = lastQuery;
  const seqAtStart = SEARCH_SEQ;
  // 一页 = 源站一页；能翻多少由源站实际结果决定，不再人为设上限。
  p = Math.max(1, Number(p) || 1);
  // 已经确认没有更多时，不要再把同一个空页反复请求一遍。
  if (searchNoMore && p >= SEARCH_PAGES.length) {
    toast('已经到最后一页了，没有更多新内容');
    return;
  }
  // 已缓存的页里有内容就直接显示；空页占位要跳过，继续往后取。
  if (SEARCH_PAGES[p - 1] && SEARCH_PAGES[p - 1].length) return showSearchPage(p);

  searchBusy = true;
  let emptyRun = 0;                 // 连续空页计数：磁力站假分页会整页重复，空一页很正常
  const MAX_EMPTY = 5;              // 连着 5 页都没新内容才提示「暂时没有更多」
  const hasContentFrom = (from) => (SEARCH_PAGES.slice(Math.max(1, from) - 1) || [])
    .some((arr) => Array.isArray(arr) && arr.length > 0);
  try {
    // 目标页本身可能是空页（整页都是重复内容）。不能只取到目标页就停，
    // 否则点「下一页」会只看到一句提示、按钮却一直停在「正在取第 N 页」。
    // 一直取到目标页或它后面任意一页有内容为止，最多连续 5 页空页。
    while (SEARCH_PAGES.length < p || !hasContentFrom(p)) {
      const next = SEARCH_PAGES.length + 1;
      const btn = $('#pgNext');
      if (btn) { btn.disabled = true; btn.textContent = `正在取第 ${next} 页…`; }
      // 预取可能已经在取这一页，直接等同一个请求；用户手点和后台预取不再打两遍源站。
      const r = await fetchSearchPage(next, qAtStart);
      if (seqAtStart !== SEARCH_SEQ || qAtStart !== lastQuery) return;
      if (r.totalPages) searchTotalPages = Math.max(searchTotalPages, Number(r.totalPages) || 0);
      const seen = new Set();
      SEARCH_PAGES.forEach((arr) => arr.forEach((x) => seen.add(x.magnet || x.hash || x.title)));
      const items = (r.items || []).filter((x) => {
        const k = x.magnet || x.hash || x.title;
        if (!k || seen.has(k)) return false;
        seen.add(k); return true;
      });
      if (!items.length) {
        emptyRun++;
        SEARCH_PAGES.push([]);      // 空页占位，页码连续，继续往后翻
        // 源站自己已经报「这是最后一页」时不用再傻等下一页；
        // 但 totalPages 有时会解析错，所以只有连续空页或明确到底才停。
        const atReportedEnd = Number(r.totalPages) > 0 && Number(r.page) >= Number(r.totalPages);
        if (emptyRun >= MAX_EMPTY || (atReportedEnd && emptyRun >= 1)) {
          searchNoMore = true;
          break;
        }
        continue;
      }
      emptyRun = 0;
      SEARCH_PAGES.push(items);
    }
    // 目标页是空页就往后找第一个有内容的页显示
    let want = p;
    while (want <= SEARCH_PAGES.length && !(SEARCH_PAGES[want - 1] || []).length) want++;
    if (want > SEARCH_PAGES.length) want = Math.max(1, SEARCH_PAGES.length);
    if (SEARCH_PAGES[want - 1] && SEARCH_PAGES[want - 1].length) showSearchPage(want);
    else toast(searchNoMore ? '已经到最后一页了，没有更多新内容' : '这几页没取到新内容，可以再点下一页试试');
  } catch (e) {
    if (seqAtStart === SEARCH_SEQ && qAtStart === lastQuery) toast('翻页失败：' + e.message);
  } finally {
    if (seqAtStart === SEARCH_SEQ && qAtStart === lastQuery) {
      searchBusy = false;
      // 关键：空页路径也必须重绘分页条，否则按钮会一直停在「正在取第 N 页…」。
      renderResults(true);
    }
  }
}

// 页码按钮都走事件委托：结果区会整块重绘，绑在容器上才不会丢
$('#results').addEventListener('click', (e) => {
  const t = e.target && e.target.closest ? e.target.closest('button') : null;
  if (!t) return;
  if (t.id === 'pgPrev') { e.preventDefault(); goSearchPage(searchPage - 1); return; }
  if (t.id === 'pgNext') { e.preventDefault(); goSearchPage(searchPage + 1); return; }
  if (t.id === 'pgGo') {
    e.preventDefault();
    const inp = $('#pgGoInput');
    goSearchPage(Number(inp && inp.value) || 1);
    return;
  }
  if (t.dataset && t.dataset.pg) { e.preventDefault(); goSearchPage(Number(t.dataset.pg)); }
});
// 跳页输入框里按回车也走跳转
$('#results').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (e.target && e.target.id === 'pgGoInput') {
    e.preventDefault();
    goSearchPage(Number(e.target.value) || 1);
  }
});

async function grab(item, btn, opts) {
  if (!item) return;
  const isPan = item.kind === 'pan';
  const wantPrivate = !!(opts && opts.private) && !isPan;
  const label = isPan ? '转存' : (wantPrivate ? '🔒 私人入库' : '入库');
  const dup = item.dup || null;

  // 重复只提醒、不拦：行内已经写了「库里已有…」，这一步不再弹窗二次确认
  const forced = !!dup;

  btn.disabled = true;
  btn.textContent = '提交中';
  try {
    const r = await api('POST', isPan ? '/api/grab-pan' : '/api/grab', {
      magnet: item.magnet, title: item.title, hash: item.hash, siteId: item.siteId,
      quality: item.quality, size: item.size, url: item.panUrl, numFiles: item.files || 0,
      force: forced, ...(wantPrivate ? { private: true } : {}),
    });
    if (r.ok) {
      const p = r.preview || {};
      if (wantPrivate) {
        toast(`已提交私人入库：${p.name || ''}${p.mode === 'pack' ? `（${p.episodes} 集）` : ''} → 下载记录仅你可见，归档后自动进私人片库`,
          { kind: 'ok', duration: 6000 });
      } else {
        toast(isPan ? '已转存'
          : `已提交：${p.name || ''}${p.mode === 'pack' ? `（${p.episodes} 集）` : ''} → ${p.dir || ''}`);
      }
      btn.textContent = wantPrivate ? '已提交私人' : (isPan ? '已转存' : '已提交');
      try { dlbKick(); } catch (e) { /* 主动下载立刻显示悬浮泡泡 */ }
      loadQueue(); loadStatus();
    } else if (r.dup) {
      // 服务端也拦了一道，说明确实重复
      toast('已跳过：库里已有 ' + ((r.dup.hits || [])[0] || {}).name);
      btn.disabled = false; btn.textContent = label;
      loadDup();
    } else {
      toast('提交失败：' + (r.msg || '未知错误'));
      btn.disabled = false; btn.textContent = label;
    }
  } catch (e) {
    toast('提交失败：' + e.message);
    btn.disabled = false; btn.textContent = label;
  }
}

$('#best').onclick = async () => {
  const q = $('#q').value.trim();
  if (!q) { toast('先输入片名'); return; }
  const b = $('#best');
  b.disabled = true; b.textContent = '挑选中';
  try {
    let force = false;
    let r = await api('POST', '/api/grab-best', { q });
    // 服务端说库里已有 → 问一句再决定要不要重复下
    if (!r.ok && r.dup) {
      const h = (r.dup.hits || [])[0] || {};
      const same = r.dup.level === 'same';
      const yes = await confirmBox({
        title: same ? '库里已经有这一版' : '库里已有别的版本',
        rows: [['已有', h.name || ''], ['分类', h.dir || ''], ['本次', q]],
        note: same ? '再下一遍只会白占空间。真的还要下吗？' : '会另存一份不同画质的版本，确定吗？',
        okText: same ? '仍然下载' : '另存一份',
      });
      if (!yes) { b.disabled = false; b.textContent = '自动挑最佳版本'; return; }
      force = true;
      b.textContent = '挑选中';
      r = await api('POST', '/api/grab-best', { q, force: true });
    }
    // 没有完全同名：先问一句，不能把相近片名直接当成目标片下载
    if (!r.ok && r.needConfirm) {
      const p = r.pick || {};
      const yes = await confirmBox({
        title: '没有完全同名的资源',
        rows: [['你要找', q], ['最接近', p.title || '未知'], ['画质', p.quality || '未知'], ['大小', p.sizeText || '']],
        note: '这不是完全同名。确认后仍会按这个最接近的结果下载；不确定就点取消，换个准确片名再搜。',
        okText: '仍要下载',
      });
      if (!yes) { b.disabled = false; b.textContent = '自动挑最佳版本'; return; }
      b.textContent = '挑选中';
      r = await api('POST', '/api/grab-best', { q, force, allowApprox: true });
    }
    if (r.ok) {
      const fx = r.corrected ? `（原词没搜到，按「${r.corrected.to}」选的）` : '';
      toast(`已选 ${r.picked.quality} ${r.picked.sizeText}：${r.preview.name} → ${r.preview.dir}${fx}`);
      try { dlbKick(); } catch (e) { /* 主动下载立刻显示悬浮泡泡 */ }
      loadQueue(); loadStatus();
    } else toast('失败：' + (r.msg || ''));
    loadDup();
  } catch (e) { toast('失败：' + e.message); }
  b.disabled = false; b.textContent = '自动挑最佳版本';
};

/* ---------------- 队列 ---------------- */
const ST = { pending:['排队中','w'], downloading:['下载中','w'], settling:['归档中','w'], done:['已入库','g'], settle_failed:['入库失败','r'], dl_failed:['下载失败','r'], move_failed:['移动失败','r'], deleted:['已删除','n'], purged:['已清空','n'] };
const RUNNING = ['pending', 'downloading', 'settling', 'settle_failed', 'dl_failed', 'move_failed'];
let qFilter = 'all';     // 队列顶部状态筛选：all / downloading / pending / settling / failed / done
let qDoneSig = '';       // 已入库记录的指纹：变了就顺手刷新影视库缓存

function qClock(ts) {
  const n = Number(ts);
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  // 队列和设置页统一成年-月-日，避免同一个软件里出现两种时间写法
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function qDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s >= 3600) {
    const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
    return `${h} 小时${m ? m + ' 分钟' : ''}`;
  }
  if (s >= 60) return `${Math.ceil(s / 60)} 分钟`;
  return `${Math.max(1, s)} 秒`;
}
// 给队列每一行补一句「还差多少、什么时候下完、什么时候归档」。
// 115 的离线任务有 rateDownload 和 left_time，服务端已经原样存进队列记录。
function qDetail(x, pct) {
  if (x.state === 'downloading') {
    const total = Number(x.size) || 0;
    const rawPct = Math.max(0, Math.min(100, Number(x.percent) || pct));
    const leftB = total ? Math.max(0, total * (1 - rawPct / 100)) : 0;
    const speed = Number(x.rate) || 0;
    const leftSec = Number(x.leftTime) || (speed > 0 && leftB ? leftB / speed : 0);
    // 行首已经有一个「0%」标签了，这里不再重复写「已下 0%」
    const parts = [];
    if (leftB) parts.push(`还差 ${fmt(leftB)}`);
    if (leftSec > 0) {
      parts.push(`约 ${qDur(leftSec)}后下完`);
      parts.push(`预计 ${qClock(Date.now() + leftSec * 1000)}`);
    } else if (speed > 0) {
      parts.push(`当前 ${fmt(speed)}/s`);
    } else {
      parts.push('115 当前没速度，可能在等资源');
    }
    parts.push('下完自动归档');
    return parts.join(' · ');
  }
  if (x.state === 'pending') {
    const at = qClock(x.addedAt);
    return `排队中${at ? ` · 提交于 ${at}` : ''} · 115 开始后会显示进度，下完自动归档`;
  }
  if (x.state === 'settling') {
    const at = qClock(x.settlingAt);
    if (x.waitNote) return `115 已下完，等待归档${at ? ` · 开始于 ${at}` : ''}`;
    return `115 已下完，正在搬进影视库${at ? ` · 开始于 ${at}` : ''} · 通常 1–3 分钟`;
  }
  if (x.state === 'done') {
    const at = qClock(x.settledAt || x.addedAt);
    return `已归档${at ? ` · ${at}` : ''}`;
  }
  if (['dl_failed', 'settle_failed', 'move_failed'].includes(x.state)) {
    const at = qClock(x.failedAt || x.updatedAt);
    return `失败${at ? ` · ${at}` : ''}`;
  }
  return '';
}

async function loadQueue() {
  try {
    const r = await api('GET', '/api/library');
    const raw = (r.items || []).filter((x) => !['deleted', 'purged'].includes(x.state));
    // 同一条内容可能留下两条记录（提交磁力一条 + 云下载整理一条），这里按名字合成一条：
    // 有在跑的显示在跑的那条，否则显示一条已入库的
    const keyOf = (x) => String(x.finalName || x.title || '').toLowerCase().replace(/\s+/g, '');
    const map = new Map();
    raw.forEach((x) => {
      const k = keyOf(x);
      if (!k) return;
      const prev = map.get(k);
      if (!prev) { map.set(k, x); return; }
      const rank = (s) => (RUNNING.includes(s) ? 2 : 1);
      if (rank(x.state) > rank(prev.state)) map.set(k, x);
    });
    const items = [...map.values()];
    const nDown = items.filter((x) => x.state === 'downloading').length;
    const nPend = items.filter((x) => x.state === 'pending').length;
    const nSet = items.filter((x) => x.state === 'settling').length;
    const nFail = items.filter((x) => ['dl_failed', 'settle_failed', 'move_failed'].includes(x.state)).length;
    const nDone = items.filter((x) => !RUNNING.includes(x.state)).length;
    const tabDefs = [
      { key: 'all', label: '全部', n: items.length },
      { key: 'downloading', label: '下载中', n: nDown },
      { key: 'pending', label: '排队中', n: nPend },
      { key: 'settling', label: '归档中', n: nSet },
      { key: 'failed', label: '下载失败', n: nFail },
      { key: 'done', label: '已入库', n: nDone }
    ];
    const tabs = tabDefs;
    if (qFilter !== 'all' && !tabs.some((t) => t.key === qFilter)) qFilter = 'all';
    const qTabs = $('#qTabs');
    if (qTabs) {
      qTabs.innerHTML = tabs.map((t) =>
        `<button class="qtab ${qFilter === t.key ? 'on' : ''}" data-qf="${t.key}">${t.label}<b>${t.n}</b></button>`
      ).join('');
      qTabs.querySelectorAll('.qtab').forEach((b) => {
        b.onclick = () => {
          const changed = qFilter !== b.dataset.qf;
          qFilter = b.dataset.qf;
          const p = loadQueue();
          if (changed && p && p.then) p.then(() => replayPaneSwap($('#queue'))).catch(() => {});
        };
      });
      paintTabPill(qTabs);
    }
    // 失败记录不该一直堆着：给个一键清理，只清队列记录，不碰 115 里的任务和网盘文件
    const failN = items.filter((x) => ['dl_failed', 'settle_failed', 'move_failed'].includes(x.state)).length;
    const cbClean = $('#cleanFailQ');
    if (cbClean) {
      cbClean.style.display = failN ? '' : 'none';
      cbClean.textContent = failN ? `清理 ${failN} 条失败` : '清理失败记录';
      cbClean.disabled = false;
      cbClean.onclick = async () => {
        if (!confirm(`把 ${failN} 条失败记录从队列里清掉？\n（只清记录，115 里的任务和已经下到网盘的文件都不动）`)) return;
        cbClean.disabled = true;
        try {
          const r2 = await api('POST', '/api/queue/clean-failed', {});
          toast(r2.msg || '已清理');
        } catch (e) { toast('失败：' + e.message); }
        cbClean.disabled = false;
        loadQueue();
      };
    }
    if (!items.length) { $('#queue').innerHTML = '<div class="empty">暂无任务</div>'; return; }

    // 未完成的排前面，失败的排在未完成之后、已入库之前
    const QPRI = { downloading: 0, pending: 1, settling: 2, dl_failed: 3, settle_failed: 3, move_failed: 3 };
    const running = items.filter((x) => RUNNING.includes(x.state)).sort((a, b) => {
      const pa = QPRI[a.state] == null ? 9 : QPRI[a.state];
      const pb = QPRI[b.state] == null ? 9 : QPRI[b.state];
      return pa - pb || (Number(b.percent) || 0) - (Number(a.percent) || 0);
    });
    const done = items.filter((x) => !RUNNING.includes(x.state));
    // 队列里刚有片子归档完 → 顺手把影视库缓存拉一遍，别让人切过去看到的是旧列表
    const doneKey = done.map((x) => x.id + ':' + x.state).sort().join('|');
    if (qDoneSig && qDoneSig !== doneKey) loadLibrary(true, true);
    qDoneSig = doneKey;
    const doneShown = done;

    const allGroups = [
      { key: 'downloading', name: '下载中', cls: '', list: running.filter((x) => x.state === 'downloading') },
      { key: 'pending', name: '排队中', cls: '', list: running.filter((x) => x.state === 'pending') },
      { key: 'settling', name: '归档中', cls: '', list: running.filter((x) => x.state === 'settling') },
      { key: 'failed', name: '下载失败', cls: 'bad', list: running.filter((x) => ['dl_failed', 'settle_failed', 'move_failed'].includes(x.state)) },
      { key: 'done', name: '已入库', cls: 'ok', list: doneShown }
    ];
    const groups = qFilter === 'all'
      ? allGroups.filter((g) => g.list.length)
      : allGroups.filter((g) => g.key === qFilter);

    const rowHtml = (x) => {
      const s = ST[x.state] || [x.state, ''];
      const dl = x.state === 'downloading';
      const live = RUNNING.includes(x.state);
      const pct = dl ? Math.max(0, Math.min(100, Math.round(Number(x.percent) || 0))) : 0;
      const failed = x.state === 'dl_failed' || x.state === 'settle_failed' || x.state === 'move_failed';
      const privRec = !!x.private;
      const detail = qDetail(x, pct);
      // 卡住多久：服务端每次有进度都会刷新 progressAt；没有老记录时退回提交时间
      const since = Number(x.progressAt || x.taskAt || x.addedAt) || 0;
      const stuckMin = since ? Math.floor((Date.now() - since) / 60000) : 0;
      const switchReady = x.state === 'dl_failed'
        || (x.state === 'pending' && stuckMin >= 3)
        || (x.state === 'downloading' && (
          (pct >= 90 && stuckMin >= 30) ||
          (pct > 0 && pct < 90 && stuckMin >= 15) ||
          (pct <= 0 && stuckMin >= 3)
        ));
      const autoCount = Number(x.autoSwitchCount) || 0;
      const autoMaxed = autoCount >= 2;
      const stuckTip = live && switchReady && x.state !== 'dl_failed' && !x.switchNote && !x.waitNote
        ? (x.state === 'pending'
          ? `排队 ${stuckMin} 分钟还没开始；可以点「换源」手动试一个`
          : (autoMaxed
            ? `已卡住 ${stuckMin} 分钟，自动换源 ${autoCount} 次仍是 0%；点「换源」可以再手动试一个`
            : `已卡住 ${stuckMin} 分钟，正在自动换源；也可以点「换源」手动试`))
        : '';
      const switchText = String(x.switchNote || '').replace(/^0%\s*卡住[，,]\s*/, '');
      return `<div class="row">
        <div class="grow">
          <div class="t">${esc(x.finalName || x.title)}</div>
          <div class="m">
            <span class="tag ${s[1]}">${esc(s[0])}</span>
            ${dl ? `<span class="tag w">${pct}%</span>` : ''}
            ${x.episodes ? '<span class="tag g">' + x.episodes + ' 集</span>' : ''}
            ${x.mode === 'loose' && x.fileCount ? '<span class="tag n">整包 ' + x.fileCount + ' 文件</span>' : ''}
            ${x.dir ? '<span class="tag n">→ ' + esc(x.dir) + '</span>' : ''}
            ${privRec ? '<span class="tag" title="私人影片的下载记录只有你能看到，管理员和普通成员都看不到">仅你可见</span>' : ''}
          </div>
          ${privRec ? '<div class="qdetail" style="color:var(--accent)">私人影片：这条下载记录只有你能看到，管理员和普通成员都看不到</div>' : ''}
          ${detail ? `<div class="qdetail">${esc(detail)}</div>` : ''}
          ${live && x.waitNote ? `<div class="qdetail" style="color:var(--warn)">${esc(x.waitNote)}</div>` : ''}
          ${live && switchText ? `<div class="qdetail" style="color:var(--ok)">${esc(switchText)}</div>` : ''}
          ${live && x.switchError ? `<div class="qdetail" style="color:var(--warn)">换源没完成：${esc(x.switchError)}</div>` : ''}
          ${stuckTip ? `<div class="qdetail" style="color:var(--warn)">${esc(stuckTip)}</div>` : ''}
          ${failed && x.settleError ? `<div style="color:var(--sub);font-size:.78rem;line-height:1.5;margin-top:.3rem">${esc(x.settleError)}</div>` : ''}
          ${dl ? `<div class="pbar"><i style="width:${pct}%"></i></div>` : ''}
        </div>
        ${RUNNING.includes(x.state)
          ? `<span class="qacts">
               ${x.state === 'dl_failed' ? '' : `<button class="ghost sm" data-s="${esc(x.id)}" title="正常会自动归档；只有失败时才需要点这里重试">重试归档</button>`}
               ${switchReady ? `<button class="ghost sm" data-sw="${esc(x.id)}" title="取消当前任务，并删掉 115 云下载里没下完的文件，再换一个种子">换源</button>` : ''}
               <button class="ghost sm danger" data-x="${esc(x.id)}" title="从队列移除，并删除 115 里的离线任务（已下到网盘的文件不会删）">删除</button>
             </span>` : ''}
      </div>`;
    };
    const singleGroup = groups.length === 1;
    const html = groups.length ? groups.map((g) => {
      const count = g.key === 'done' ? done.length : g.list.length;
      // 「全部」视图顶部已经有 全部/下载中/失败/已入库 的计数胶囊；
      // 只剩一组时，分组标题也是同一句话，直接省略，少一层视觉噪音。
      const showCount = qFilter !== 'all';
      const head = singleGroup ? '' : `<div class="qgroup ${g.cls}"><b>${g.name}</b>${showCount ? `<span>${count} 条</span>` : ''}<i></i></div>`;
      return head + g.list.map(rowHtml).join('');
    }).join('') : `<div class="empty">当前没有「${(tabs.find((t) => t.key === qFilter) || {}).label || ''}」任务</div>`;

    $('#queue').innerHTML = html;

    $('#queue').querySelectorAll('button[data-s]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true; b.textContent = '处理中';
        try {
          const r2 = await api('POST', '/api/settle', { id: b.dataset.s });
          toast(r2.ok ? '已入库 → ' + r2.item.dir : '失败：' + r2.msg);
        } catch (e) { toast('失败：' + e.message); }
        b.disabled = false; b.textContent = '重试归档';
        loadQueue(); loadLibrary(false);
      };
    });

    // 换源：取消当前任务，并把 115 云下载里的半成品一起清掉，不是只删队列记录
    $('#queue').querySelectorAll('button[data-sw]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('换一个种子下载？\n会取消当前 115 任务，并把云下载里已经下到一半的文件一起删掉（不是只删队列记录）。\n如果配了回收站密钥，会直接彻底删除释放空间。')) return;
        b.disabled = true; b.textContent = '换源中';
        try {
          const r2 = await api('POST', '/api/queue/switch', { id: b.dataset.sw });
          toast(r2.ok ? (r2.msg || '已换源') : '换源失败：' + (r2.msg || '没有可用备选'), { kind: r2.ok ? 'ok' : 'warn', duration: r2.ok ? 4000 : 6000 });
        } catch (e) { toast('换源失败：' + e.message, { kind: 'warn', duration: 6000 }); }
        b.disabled = false; b.textContent = '换源';
        loadQueue(); loadStatus();
      };
    });

    // 删除这条：连 115 里的离线任务一起取消（已经下到网盘的文件不动）
    $('#queue').querySelectorAll('button[data-x]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('从下载队列删除这条？\n会同时取消 115 里的离线任务（已经下到网盘的文件不会删）。')) return;
        b.disabled = true; b.textContent = '删除中';
        try {
          let r2 = await api('POST', '/api/queue/remove', { id: b.dataset.x });
          if (!r2.ok && r2.kept) {
            const force = await confirmBox({
              title: '115 任务没删掉',
              rows: [['队列', '记录先保留着'], ['115', '任务状态没确认，可能还在下载']],
              note: '可以回到队列再点一次删除。如果确定只要把本地记录收走，115 那边仍可能继续跑，点下面按钮只移除本地记录。',
              okText: '只移除本地记录',
            });
            if (!force) {
              toast(r2.msg || '队列记录已保留', { kind: 'warn', duration: 6000 });
              loadQueue(); b.disabled = false; b.textContent = '删除';
              return;
            }
            r2 = await api('POST', '/api/queue/remove', { id: b.dataset.x, force: true });
          }
          toast(r2.ok
            ? (r2.taskDeleted === true ? '已删除，115 任务也已取消'
              : (r2.taskDeleted === false ? '已移除本地记录；115 任务可能还在跑，请到 115 确认'
                : (r2.taskCompleted ? '已移除，115 任务早已完成' : '已从队列移除')))
            : '失败：' + (r2.msg || ''), { kind: r2.ok ? 'ok' : 'warn', duration: r2.ok ? 4000 : 6000 });
        } catch (e) { toast('失败：' + e.message, { kind: 'warn', duration: 6000 }); }
        loadQueue(); loadStatus();
      };
    });
  } catch (e) { $('#queue').innerHTML = '<div class="empty">读取失败</div>'; }
}

/* ---------------- 容量守则 ---------------- */
let SET = null;
const TB = 1024 ** 4;
const GB = 1024 ** 3;

// 时长显示：秒 → 「30 分钟 / 1 小时 / 1 天 3 小时」
function durTxt(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (sec < 60) return sec + ' 秒';
  const m = Math.round(sec / 60);
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return h + ' 小时' + (rm ? ' ' + rm + ' 分' : '');
  const d = Math.floor(h / 24), rh = h % 24;
  return d + ' 天' + (rh ? ' ' + rh + ' 小时' : '');
}
// 把分钟值填进下拉；旧数据不在预设里时临时补一个选项
function setKeepSel(sel, min) {
  if (!sel) return;
  const v = String(Number(min) || 1440);
  if (![...sel.options].some((o) => o.value === v)) {
    const o = document.createElement('option');
    o.value = v; o.textContent = durTxt(Number(v) * 60);
    sel.appendChild(o);
  }
  sel.value = v;
}

async function loadSettings() {
  try { SET = await api('GET', '/api/settings'); } catch (e) { return; }
  syncQuotaInput();
  setKeepSel($('#trashKeepSel'), SET.trashKeepMin);
  $('#autoClean').checked = !!SET.autoClean;
  $('#autoTrash').checked = !!SET.autoTrash;
  if ($('#dupAuto')) $('#dupAuto').checked = SET.autoDupClean !== false;
  if ($('#regOpen')) $('#regOpen').checked = !!SET.registrationOpen;
  $('#favHint').textContent = `收藏夹 ${SET.favCount || 0} 项（不会被自动清理）`;
  renderUsage();
  if (LIB) renderLibrary();   // 让标题里的「保留 X」同步成最新设置
}

// 上限直接用 TB 填（单位跟行业口径一致），内部同样是 quotaTB 字段
function quotaTBVal() { return Number((SET && SET.quotaTB) || 20); }
function quotaGB() { return Math.round(quotaTBVal() * 1024); }
function gbText(gb) {
  const g = Math.max(1, Math.round(Number(gb) || 0));
  return g >= 1024 ? (g / 1024).toFixed(g % 1024 ? 1 : 0) + ' TB' : g + ' GB';
}
function syncQuotaInput() {
  const inp = $('#quotaTB'), eq = $('#quotaEq');
  if (inp) inp.value = quotaTBVal();
  if (eq) eq.textContent = '= ' + quotaGB() + ' GB';
}

function renderUsage() {
  if (!SET) return;
  const snap = SET.snap || {};
  const limit = (SET.quotaTB || 20) * TB;
  // 只按「手动保留」的体积算，每日推荐那批不计入上限
  const total = snap.manualTotal != null ? snap.manualTotal : (snap.total || 0);
  const autoTotal = snap.autoTotal || 0;
  const pct = limit ? Math.min(100, (total / limit) * 100) : 0;
  const bar = $('#meterBar');
  bar.style.width = pct.toFixed(1) + '%';
  bar.className = pct >= 100 ? 'over' : '';
  const lim = gbText(quotaGB());
  if (snap.building) {
    $('#usageText').innerHTML = `影视库 <b>${fmt(total)}</b> / 上限 ${lim} · <span style="color:var(--warn)">正在统计体积…</span>`;
    $('#ruleHint').textContent = snap.progress || '首次统计需要几分钟（115 限速，慢慢来）';
    setTimeout(async () => { if (SET) { const s = await api('GET', '/api/settings'); SET.snap = s.snap; renderUsage(); } }, 6000);
    return;
  }
  if (snap.bad && snap.bad.length) {
    $('#usageText').innerHTML = `已统计 <b>${fmt(total)}</b>（${esc(snap.bad.join('、'))} 没统计完）`;
    $('#ruleHint').textContent = '115 接口被限速，几分钟后自动重算';
    bar.style.width = '0%';
    return;
  }
  if (!snap.count) {
    $('#usageText').textContent = '还没统计过体积';
    return;
  }
  const over = total - limit;
  const autoNote = autoTotal > 0 ? ` · <span style="color:var(--sub)">每日推荐 ${fmt(autoTotal)} 不计入</span>` : '';
  $('#usageText').innerHTML = `已保留 <b>${fmt(total)}</b> / 上限 ${lim} · ${snap.count} 项${snap.more ? '（还在继续统计）' : ''}`
    + autoNote
    + (over > 0 ? ` · <span style="color:var(--danger)">超出 ${fmt(over)}</span>` : ' · <span style="color:var(--ok)">正常</span>');
  $('#ruleHint').textContent = snap.more
    ? '体积还在统计，稍等几分钟自动继续'
    : (over > 0
      ? (SET.autoClean ? '已超出上限，自动清理已开启' : '已超出上限，自动清理未开启')
      : '最久没看的先删，收藏和追更跳过');
}

async function saveSettings(patch) {
  const r = await api('POST', '/api/settings', patch);
  if (r.ok) { SET.quotaTB = r.quotaTB; SET.autoClean = r.autoClean; SET.trashKeepMin = r.trashKeepMin; SET.autoTrash = r.autoTrash; if (r.registrationOpen != null) SET.registrationOpen = !!r.registrationOpen; syncQuotaInput(); renderUsage(); }
  return r;
}

function setQuotaTB(tb) {
  const t = Math.max(0.5, Math.min(200, Number(tb) || 0));
  return saveSettings({ quotaTB: t }).then((r) => {
    const inp = $('#quotaTB'); if (inp) inp.value = t;
    if ($('#quotaEq')) $('#quotaEq').textContent = '= ' + Math.round(t * 1024) + ' GB';
    if (r.ok) toast('影视库上限已设为 ' + t + ' TB');
  });
}
$('#quotaTB').onchange = (e) => setQuotaTB(e.target.value).then(() => renderUsage());
document.querySelectorAll('.qset').forEach((b) => { b.onclick = () => setQuotaTB(b.dataset.tb); });
function saveKeep(min) {
  const m = Math.max(1, Number(min) || 1440);
  const prev = Number((SET && SET.trashKeepMin) || 1440);
  return saveSettings({ trashKeepMin: m }).then(() => {
    if (SET) SET.trashKeepMin = m;
    setKeepSel($('#trashKeepSel'), m);
    // 服务端的「还剩多久」是按旧保留时长算的，这里按差值就地修正，改完立刻能看到新倒计时
    const delta = (m - prev) * 60;
    if (LIB && Array.isArray(LIB.trash) && delta) {
      LIB.trash.forEach((x) => {
        const ls = x.leftSec != null ? x.leftSec : (Number(x.leftDays) || 0) * 86400;
        x.leftSec = Math.max(0, ls + delta);
        x.leftDays = Math.ceil(x.leftSec / 86400);
      });
    }
    const tbox = $('#trashBox'); if (tbox) tbox.innerHTML = '';   // 到期预览按新规则重算
    renderLibrary();
    toast('回收站保留 ' + durTxt(m * 60));
  });
}
$('#trashKeepSel').onchange = (e) => saveKeep(Number(e.target.value));
$('#autoClean').onchange = (e) => saveSettings({ autoClean: e.target.checked }).then(() => toast(e.target.checked ? '已开启自动清理' : '已关闭自动清理'));
$('#autoTrash').onchange = (e) => saveSettings({ autoTrash: e.target.checked }).then(() => toast(e.target.checked ? '已开启：到期自动移入 115 回收站' : '已关闭：到期也不再自动清'));
if ($('#dupAuto')) $('#dupAuto').onchange = (e) => saveSettings({ autoDupClean: e.target.checked }).then(() => toast(e.target.checked ? '归档时会自动删掉同版本重复件' : '已关闭：重复件只提示，不自动删'));
if ($('#regOpen')) $('#regOpen').onchange = async (e) => {
  const open = !!e.target.checked;
  e.target.disabled = true;
  try {
    const r = await saveSettings({ registrationOpen: open });
    // 旧进程没有这个字段：说明后端还没重启，不能假装保存成功。
    if (!r || !r.ok || r.registrationOpen !== open) { e.target.checked = !open; toast((r && r.msg) || '保存失败，请确认服务已更新并重启'); return; }
    AUTH_AT = 0;
    refreshPending(null, true);
    toast(open ? '已开启新用户申请' : '已关闭新用户申请');
  } catch (err) {
    e.target.checked = !open;
    toast('保存失败');
  } finally {
    e.target.disabled = false;
  }
};

$('#rebuild').onclick = async () => {
  toast('正在重新统计…');
  await api('POST', '/api/stats/rebuild');
  setTimeout(async () => { const s = await api('GET', '/api/settings'); SET.snap = s.snap; renderUsage(); }, 3000);
};

// 整理散落文件：把同一部剧散在各处的文件收进一个文件夹
$('#repack').onclick = async () => {
  const b = $('#repack');
  b.disabled = true; b.textContent = '扫描中…';
  try {
    const r = await api('POST', '/api/repack', { dry: true });
    if (!r.ok) throw new Error(r.msg || '扫描失败');
    if (!r.groups) { toast('没有发现散落的分集文件，很干净'); return; }
    const lines = r.items.filter((x) => !x.error).map((x) => `${x.dir} · ${x.folder}（${x.eps} 集）`);
    const yes = await confirmBox({
      title: `发现 ${r.groups} 组散落文件`,
      rows: [['说明', '这些分集文件目前是一个个散在分类目录里的']],
      samples: lines,
      note: '点确认会把每一组收进它自己的文件夹，并统一改名成 SxxExx。',
      okText: '整理',
    });
    if (!yes) return;
    b.textContent = '整理中…';
    const r2 = await api('POST', '/api/repack', { dry: false });
    toast(`已整理 ${r2.groups} 组`);
    loadLibrary(false);
  } catch (e) {
    toast('失败：' + e.message);
  } finally {
    b.disabled = false; b.textContent = '整理散落文件';
  }
};

$('#planClean').onclick = async () => {
  const btn = $('#planClean');
  btn.disabled = true; btn.textContent = '统计中';
  $('#planBox').innerHTML = '<div class="planbox">正在统计影视库体积（按分类扫全部视频文件，约 1 分钟）…</div>';
  try {
    let p = await api('GET', '/api/clean/plan');
    for (let i = 0; i < 40 && p.building; i++) {
      await new Promise((r) => setTimeout(r, 6000));
      $('#planBox').innerHTML = `<div class="planbox">正在统计影视库体积… ${esc((p.snap && p.snap.progress) || '')}</div>`;
      p = await api('GET', '/api/clean/plan');
    }
    if (p.building) { $('#planBox').innerHTML = '<div class="planbox">统计时间有点长，稍后再点一次。</div>'; return; }
    if (!p.ok) { $('#planBox').innerHTML = `<div class="planbox">${esc(p.msg || '失败')}</div>`; return; }
    if (!p.plan.length) {
      $('#planBox').innerHTML = `<div class="planbox"><div class="okbar">当前 ${fmt(p.total)}，没超过 ${gbText(Math.round(p.limit / GB))} 上限，不需要清理。</div></div>`;
      return;
    }
    const rows = p.plan.map((x, i) => `<div><span class="nm">${i + 1}. ${esc(x.name)}</span>`
      + `<span class="sz" style="flex:0 0 auto;color:var(--sub);font-size:.8rem;margin-left:.5rem">${esc(x.why || '')} · ${fmt(x.size)}</span></div>`).join('');
    const subG = (p.subGuard && p.subGuard.length)
      ? `<div class="okbar" style="margin-top:.45rem">已自动跳过订阅追更中的 ${p.subGuard.length} 项（${p.subGuard.slice(0, 3).map((s) => esc(s.title)).join('、')}${p.subGuard.length > 3 ? ' 等' : ''}），删了它们追更会整部重下。</div>` : '';
    const favG = p.favCount ? `<br>收藏的 ${p.favCount} 项一律不动${p.subGuard && p.subGuard.length ? '，追更中的整部也不动' : ''}。` : '';
    $('#planBox').innerHTML = `<div class="planbox">
      <div class="warnbar">当前 ${fmt(p.total)}，超上限 ${fmt(p.over)}。按「最久没看 → 最早入库」的顺序要清理下面 ${p.plan.length} 项（连同文件夹），清理后约 ${fmt(p.after)}。${favG}${p.noSize ? ` 另有 ${p.noSize} 项体积算不出来，已跳过。` : ''}${(p.incomplete && p.incomplete.length) ? `<br>注意：${p.incomplete.join('、')} 这次没统计全，数字偏小，建议刷新后再看。` : ''}</div>
      ${subG}
      <div class="planlist">${rows}</div>
      <div style="display:flex;gap:.5rem;margin-top:.7rem">
        <button class="danger solid sm" id="doClean">确认清理这 ${p.plan.length} 项</button>
        <button class="ghost sm" id="cancelClean">取消</button>
      </div></div>`;
    $('#cancelClean').onclick = () => { $('#planBox').innerHTML = ''; };
    $('#doClean').onclick = async () => {
      if (!confirm(`确定清理 ${p.plan.length} 项？\n它们会进入「影视库/_回收站」，可随时找回。`)) return;
      $('#doClean').disabled = true; $('#doClean').textContent = '清理中…';
      toast('正在清理，最多约 1 分钟…');
      try {
        const r = await api('POST', '/api/clean/run', { dry: false, quotaTB: SET.quotaTB });
        toast(r.ok ? `已清理 ${r.done} 项，释放 ${fmt(r.freed)}` : '失败：' + r.msg);
        $('#planBox').innerHTML = '';
      } catch (e) {
        toast('失败：' + e.message);
      } finally {
        loadLibrary(false); loadSettings();
      }
    };
  } catch (e) {
    $('#planBox').innerHTML = `<div class="planbox">失败：${esc(e.message)}</div>`;
  }
  btn.disabled = false; btn.textContent = '预览要删什么';
};

$('#planTrash').onclick = async () => {
  const btn = $('#planTrash');
  btn.disabled = true; btn.textContent = '读取中';
  try {
    const p = await api('GET', '/api/trash/plan');
    if (!p.ok || !p.items.length) { $('#trashBox').innerHTML = '<div class="planbox">回收站是空的。</div>'; btn.disabled = false; btn.textContent = '看谁到期了'; return; }
    const rows = p.items.slice(0, 60).map((x) => `<div><span class="nm">${esc(x.name)}</span><span class="sz">${x.expire ? '<span style="color:var(--danger)">已到期</span>' : '还剩 ' + durTxt(x.leftSec) + '（约 ' + new Date((Date.now() + x.leftSec * 1000)).toLocaleString('zh-CN') + '清理）'}</span></div>`).join('');
    $('#trashBox').innerHTML = `<div class="planbox">
      <div class="${p.expireCount ? 'warnbar' : 'okbar'}">回收站共 ${p.items.length} 项，按「保留 ${durTxt((p.keepMin || p.keep) * 60)}」规则，${p.expireCount} 项已到期。</div>
      <div class="planlist">${rows}</div>
      <div style="display:flex;gap:.5rem;margin-top:.7rem">
        <button class="danger sm" id="doTrash" ${p.expireCount ? '' : 'disabled'}>清空到期的 ${p.expireCount} 项</button>
        <button class="ghost sm" id="cancelTrash">关闭</button>
      </div></div>`;
    $('#cancelTrash').onclick = () => { $('#trashBox').innerHTML = ''; };
    if (p.expireCount) $('#doTrash').onclick = async () => {
      if (!confirm(`清空 ${p.expireCount} 项？\n会进入 115 官方回收站（30 天后彻底消失）。`)) return;
      $('#doTrash').disabled = true; $('#doTrash').textContent = '清理中…';
      toast('正在清空，最多约 1 分钟…');
      try {
        const r = await api('POST', '/api/trash/run', { dry: false });
        toast(`已清空 ${r.removed} 项`);
        $('#trashBox').innerHTML = '';
        loadLibrary(false);
      } catch (e) {
        toast('失败：' + e.message);
        $('#doTrash').disabled = false; $('#doTrash').textContent = '清空到期的项';
      }
    };
  } catch (e) {
    $('#trashBox').innerHTML = `<div class="planbox">失败：${esc(e.message)}</div>`;
  }
  btn.disabled = false; btn.textContent = '看谁到期了';
};

/* ---------------- 刮削（海报 / 评分 / 简介） ---------------- */
var SCRAPE_ST = null, scrapeTimer = null, SCRAPE_SET = null;

// 服务端刮削缓存 → 前端海报缓存。刮削过一次，换浏览器/清缓存也还在
async function mergeServerPosters() {
  try {
    const r = await api('GET', '/api/posters');
    if (!r.ok) return 0;
    let n = 0;
    let mn = 0;
    Object.entries(r.map || {}).forEach(([name, v]) => {
      if (v.img && POSTERS[name] !== v.img) { POSTERS[name] = v.img; n++; }
      if (rateOk(v.rate)) POSTERS['rate:' + name] = v.rate;
      if (v.img || v.rate) delete POSTERS['ts:' + name];
      // 地区 / 类型 / 年份：给筛选用的
      if (v.region || (v.types && v.types.length) || v.year) {
        const next = { year: v.year || '', region: v.region || '', types: v.types || [], rate: v.rate || '' };
        const cur = META_OF[name] || {};
        if (cur.year !== next.year || cur.region !== next.region || (cur.types || []).join(',') !== next.types.join(',')) {
          META_OF[name] = next; mn++;
        }
      }
    });
    if (n) savePosters();
    if (mn) saveMetaOf();
    return n;
  } catch (e) { return 0; }
}

function paintScrapeSet() {
  if (!SCRAPE_SET) return;
  document.querySelectorAll('#segScrapeOn button').forEach((b) => b.classList.toggle('on', String(SCRAPE_SET.on ? 1 : 0) === String(b.dataset.on)));
  const h = $('#scrapeHour'); if (h && document.activeElement !== h) h.value = SCRAPE_SET.hour;
  const t = $('#scrapeTmdb');
  if (t) { t.value = ''; t.placeholder = SCRAPE_SET.tmdbKey ? '已设置（留空不改）' : '可选，不填就走豆瓣'; }
}

async function loadScrapeSettings() {
  if (!window.IS_OWNER) return;
  try {
    const r = await api('GET', '/api/scrape/settings');
    if (r.ok) { SCRAPE_SET = r.settings; paintScrapeSet(); }
  } catch (e) { /* 忽略 */ }
}
async function saveScrapeSet(patch) {
  const r = await api('POST', '/api/scrape/settings', patch).catch(() => null);
  if (!r || !r.ok) { toast((r && r.msg) || '保存失败'); return; }
  SCRAPE_SET = r.settings;
  paintScrapeSet();
}
document.querySelectorAll('#segScrapeOn button').forEach((b) => {
  b.onclick = () => saveScrapeSet({ on: b.dataset.on === '1' }).then(() => toast(b.dataset.on === '1' ? '已开启：后台会自动补齐缺的海报' : '已关闭后台自动刮削'));
});
$('#scrapeHour').onchange = (e) => saveScrapeSet({ hour: Number(e.target.value) }).then(() => toast('每天 ' + e.target.value + ' 点集中补一次'));
$('#scrapeTmdbSave').onclick = async () => {
  const v = ($('#scrapeTmdb').value || '').trim();
  if (!v) { toast('要清空就直接留空，再点一次保存'); return; }
  await saveScrapeSet({ tmdbKey: v });
  $('#scrapeTmdb').value = '';
  toast('TMDB Key 已保存，下次刮削会用上');
};

function paintScrapeBar(st) {
  const bar = $('#scrapeBar');
  if (!bar) return;
  const btn = $('#scrapeBtn');
  if (!st) { bar.style.display = 'none'; return; }
  const libTotal = Number(st.libTotal) || 0;
  const have = Number(st.libWithPoster) || 0;
  const pct = st.running ? (st.total ? Math.round((st.done / st.total) * 100) : 0) : (libTotal ? Math.round((have / libTotal) * 100) : 0);
  if (btn) {
    btn.textContent = st.running ? `🖼 刮削中 ${pct}%` : '🖼 刮削';
    btn.classList.toggle('on', !!st.running);
  }
  const sstat = $('#scrapeStat');
  if (sstat) sstat.textContent = libTotal ? `${have} / ${libTotal} 部有海报` + (st.running ? ` · 正在刮 ${st.done}/${st.total}` : '') : '—';
  if (!st.running && !st.total) { bar.style.display = 'none'; return; }
  bar.style.display = '';
  bar.classList.toggle('done', !st.running && st.done > 0);
  const txt = st.running
    ? `正在刮削 ${st.done}/${st.total} · 成功 ${st.success} · 没找到 ${st.miss}${st.skip ? ' · 跳过 ' + st.skip : ''}`
    : `上次刮完：成功 ${st.success}，没找到 ${st.miss}，跳过 ${st.skip}（库里有海报 ${have}/${libTotal}）`;
  $('#sbTxt').textContent = txt;
  $('#sbBar').style.width = pct + '%';
  const log = (st.log || []).slice(-8).join('\n');
  const lb = $('#sbLog');
  if (lb && lb.textContent !== log) { lb.textContent = log; lb.scrollTop = lb.scrollHeight; }
}

async function pollScrape() {
  clearTimeout(scrapeTimer);
  try {
    const st = await api('GET', '/api/scrape/status');
    const was = SCRAPE_ST && SCRAPE_ST.running;
    SCRAPE_ST = st;
    paintScrapeBar(st);
    if (st.settings) { SCRAPE_SET = st.settings; paintScrapeSet(); }
    if (st.running) { scrapeTimer = setTimeout(pollScrape, 2500); return; }
    if (was) {
      // 刚跑完：把新海报并进来重画
      const n = await mergeServerPosters();
      if (LIB) renderLibrary(true);
      if (n) toast(`刮削完成，新增 ${n} 张海报`);
      if ($('#detail').classList.contains('on') && dCur) openDetail(dCur.id, dCur.dir, dCur.name);
    }
  } catch (e) { /* 忽略 */ }
}

async function startScrape(mode) {
  if (SCRAPE_ST && SCRAPE_ST.running) { toast('正在刮，别重复启动'); return; }
  const r = await api('POST', '/api/scrape/run', { mode }).catch((e) => ({ ok: false, msg: e.message }));
  if (!r.ok) { toast(r.msg || '启动失败'); return; }
  toast(`开始刮削 ${r.total} 部（${mode === 'all' ? '全部重刮' : '只补缺的'}），后台跑，可以关页面`);
  SCRAPE_ST = { running: true, total: r.total, done: 0, ok: 0, miss: 0, skip: 0, log: [] };
  paintScrapeBar(SCRAPE_ST);
  pollScrape();
}
$('#scrapeBtn').onclick = () => startScrape('missing');
if ($('#scrapeMissing')) $('#scrapeMissing').onclick = () => startScrape('missing');
if ($('#scrapeAll')) $('#scrapeAll').onclick = () => {
  if (!confirm('全部重刮会把已经刮好的也重新查一遍，400 多部大概要十几分钟。继续？')) return;
  startScrape('all');
};
const stopScrape = async () => {
  await api('POST', '/api/scrape/stop').catch(() => {});
  toast('已请求停止，正在收尾');
  setTimeout(pollScrape, 1200);
};
if ($('#sbStop')) $('#sbStop').onclick = stopScrape;
if ($('#scrapeStop2')) $('#scrapeStop2').onclick = stopScrape;

/* ---------------- 影视库 ---------------- */
let libFilter = 'all', timeFilter = 'all', libQ = '', libLimit = 100000;   // 不再分页折叠，一次全给
// 刷新后回到你刚才看的那个分类（电影/剧集/动画/4K/收藏…），别一律跳回「全部」
try { libFilter = localStorage.getItem('wb-libfilter') || 'all'; } catch (e) { /* 忽略 */ }
let fRegion = 'all', fYear = 'all', fType = 'all', fRate = 'all', fSort = 'time';
let META_OF = {};
try { META_OF = JSON.parse(localStorage.getItem('wb-meta') || '{}') || {}; } catch (e) { META_OF = {}; }
function saveMetaOf() {
  try {
    const ks = Object.keys(META_OF);
    if (ks.length > 1500) ks.slice(0, ks.length - 1500).forEach((k) => delete META_OF[k]);
    localStorage.setItem('wb-meta', JSON.stringify(META_OF));
  } catch (e) { /* 忽略 */ }
}
// 一条影片的「可筛信息」：年份 / 地区 / 类型 / 评分（刮削有就用刮削的，没有就从片名猜年份）
function metaOf(name) {
  const m = META_OF[name] || {};
  let year = Number(m.year) || 0;
  if (!year) {
    const hit = String(name || '').match(/(19|20)\d{2}/);
    year = hit ? Number(hit[0]) : 0;
  }
  const rate = Number(m.rate) || Number(POSTERS['rate:' + name]) || 0;
  return { year, region: m.region || '', types: Array.isArray(m.types) ? m.types : [], rate };
}
const REGION_GROUP = {
  大陆: ['中国大陆', '内地'],
  港台: ['中国香港', '香港', '中国台湾', '台湾'],
  日韩: ['日本', '韩国'],
  欧美: ['美国', '英国', '法国', '德国', '意大利', '西班牙', '加拿大', '澳大利亚', '新西兰', '俄罗斯', '瑞典', '丹麦', '挪威', '荷兰', '比利时', '波兰', '爱尔兰', '奥地利', '瑞士', '芬兰', '葡萄牙', '希腊', '以色列', '巴西', '阿根廷', '墨西哥'],
};
function regionGroupOf(r) {
  if (!r) return '';
  // 按空格/顿号拆开逐个匹配：不能用 includes('中国')，否则「中国香港」「中国台湾」会被算成大陆
  const parts = String(r).split(/[\s、,，/|]+/).filter(Boolean);
  for (const part of parts) {
    for (const [k, list] of Object.entries(REGION_GROUP)) if (list.includes(part)) return k;
  }
  return '其他';
}
// 筛选条件是否不是默认（用来显示「清空筛选」和区分「筛没了」与「库里没有」）
function hasExtraFilter() {
  return fRegion !== 'all' || fYear !== 'all' || fType !== 'all' || fRate !== 'all';
}
function applyFilters(rows) {
  let out = rows;
  if (fRegion !== 'all') out = out.filter((x) => regionGroupOf(metaOf(x.name).region) === fRegion);
  if (fYear !== 'all') {
    out = out.filter((x) => {
      const y = metaOf(x.name).year;
      if (!y) return false;
      if (fYear === '2020s') return y >= 2020;
      if (fYear === '2010s') return y >= 2010 && y <= 2019;
      if (fYear === '2000s') return y >= 2000 && y <= 2009;
      if (fYear === '1990s') return y >= 1990 && y <= 1999;
      return y < 1990;
    });
  }
  if (fType !== 'all') out = out.filter((x) => metaOf(x.name).types.some((t) => String(t).includes(fType)));
  if (fRate !== 'all') {
    out = out.filter((x) => {
      const r = metaOf(x.name).rate;
      if (fRate === 'none') return !r;
      return r >= Number(fRate);
    });
  }
  if (fSort !== 'time') {
    out = out.slice().sort((a, b) => {
      if (fSort === 'rate') return (metaOf(b.name).rate || 0) - (metaOf(a.name).rate || 0);
      if (fSort === 'year') return (metaOf(b.name).year || 0) - (metaOf(a.name).year || 0);
      if (fSort === 'size') return (b.size || 0) - (a.size || 0);
      if (fSort === 'name') return String(a.name).localeCompare(String(b.name), 'zh-CN');
      return 0;
    });
  }
  return out;
}

// 清空所有筛选条件（片名、时间、地区、年份、类型、评分、排序）
function clearAllFilters() {
  fRegion = 'all'; fYear = 'all'; fType = 'all'; fRate = 'all'; fSort = 'time'; timeFilter = 'all'; libQ = '';
  const q = $('#q'); if (q) q.value = '';
  document.querySelectorAll('#toolbar .chip').forEach((c) => c.classList.toggle('on', c.dataset.t === 'all'));
  [['fRegion', 'all'], ['fYear', 'all'], ['fType', 'all'], ['fRate', 'all'], ['fSort', 'time']].forEach(([id, v]) => {
    const el = $('#' + id); if (el) el.value = v;
  });
  renderLibraryAnimated();
  paintTabPill($('#toolbar'));
}

// 库里没搜到 → 直接切到「找片」搜网上，搜到点一下就能入库
function goFindOnline(q, autoBest) {
  const kw = String(q || '').trim();
  if (!kw) return;
  libQ = '';
  switchView('find', false);
  const input = $('#q');
  if (input) input.value = kw;
  if (autoBest) {
    $('#best').click();
  } else {
    submitSearch();
    toast('正在网上的资源站找「' + kw + '」');
  }
}
// 海报墙 / 列表 两种视图，默认海报墙（不传参数时沿用上次选择）
try { window.libView = localStorage.getItem('wb-libview') || 'grid'; } catch (e) { window.libView = 'grid'; }
var LIB = null;
var LIB_SYNCED = false;   // 是否已经从服务端对过一轮；本地旧缓存里的已删卡片先别预取，避免启动瞬间的 404
let libPendingDel = new Set();   // 已点了删除、后台还没确认的 id；渲染时先藏起来
let libSyncT = null;
let libRetry = 0;
let lastLibRev = -1;      // 服务端影视库版本号；变了才拉全量
let libRevT = null;
let libSyncOn = false, libSyncT0 = 0, libSyncProg = null, libSyncTick = null;   // 手动刷新时的进度提示

// 手动刷新要读一遍网盘，实测十来秒；以前只弹一句「正在和网盘同步…」就没了下文
function libSyncTip() {
  const sec = Math.max(1, Math.round((Date.now() - libSyncT0) / 1000));
  const p = libSyncProg;
  const where = p && p.dir ? p.dir : '分类目录';
  const n = p && p.total ? '（' + p.done + '/' + p.total + '）' : '';
  toast('正在和网盘同步：' + where + n + '，已用 ' + sec + ' 秒…', { sticky: true, kind: 'info' });
}
function libSyncStart() {
  libSyncOn = true; libSyncT0 = Date.now(); libSyncProg = null;
  libSyncTip();
  clearInterval(libSyncTick);
  libSyncTick = setInterval(() => { if (libSyncOn) libSyncTip(); }, 1000);
}
function libSyncEnd(msg, kind) {
  libSyncOn = false;
  clearInterval(libSyncTick); libSyncTick = null;
  if (msg) toast(msg + '，用时 ' + Math.max(1, Math.round((Date.now() - libSyncT0) / 1000)) + ' 秒', { kind });
}

// fresh=true 才真的去网盘读；平时先用服务端缓存秒开，后台自动对齐
function libSig(x) {
  if (!x) return '';
  return [(x.items || []).length, (x.trash || []).length, (x.items || []).filter((i) => i.star).length, x.at || 0, x.rev || 0, x.stale ? 1 : 0].join('|');
}
const isSideItem = (x) => x && !x.isDir && /\.(nfo|txt|jpg|jpeg|png|webp|gif|srt|ass|ssa|vtt|sup|sub|idx|log|cue|url|dat|xml|json)$/i.test(String(x.name || ''));
async function loadLibrary(fresh, silentBg) {
  // 跨境链路抖动时，先用上次存下的库把首页立刻铺满，不让访客盯着「加载中…」。
  // 影视库是全站共享的（和按账号分开的观看记录不同），缓存一份不会串号。
  let usedCache = false, cacheAt = 0;
  if (!LIB) {
    try {
      const raw = JSON.parse(localStorage.getItem('wb-lib-cache') || 'null');
      const cached = raw && raw.data ? raw.data : raw;      // 兼容旧格式
      cacheAt = (raw && Number(raw.at)) || 0;
      if (cached && Array.isArray(cached.items) && cached.items.length) {
        // 本地快照只存公共内容：私人影片、私人回收站记录、以及上一个人的星标都不能落盘，
        // 否则同一台设备换家人登录时会从 localStorage 把私人条目或星标状态翻出来。
        const stripStar = (x) => {
          if (!x || x.star === undefined) return x;
          const { star, ...rest } = x;
          return rest;
        };
        cached.items = cached.items.filter((x) => !isSideItem(x) && !x.private).map(stripStar);
        if (Array.isArray(cached.trash)) cached.trash = cached.trash.filter((x) => !isSideItem(x) && !x.private).map(stripStar);
        LIB = cached; usedCache = true;
        if (cached.rev != null) lastLibRev = Number(cached.rev) || 0;
        renderLibrary();
      }
    } catch (e) { /* 缓存坏了就照常走网络 */ }
  }
  if (!LIB) $('#library').innerHTML = '<div class="empty">正在加载影视库…</div>';
  if (fresh && !silentBg && !libSyncOn) libSyncStart();   // 已经在同步中就不重新计时
  // 只要有快照就先铺满：不管它放了多久，都不让访客/家人对着「正在加载影视库…」等网络。
  // 快照新的（10 分钟内）等 15 秒再后台核对；旧的就在 2 秒后核对一次，
  // 页面这时已经能滚能点了，网慢也只是数据晚一点刷新，不会空白。
  // 以前超过 10 分钟就整库重拉一遍，跨境链路上就是一次 8 秒的白等。
  if (!fresh && !silentBg && usedCache) {
    const fresh10 = cacheAt && Date.now() - cacheAt < 10 * 60 * 1000;
    clearTimeout(libSyncT);
    // 本地快照只负责“先有画面”。服务端可能刚删过东西，不能为了省一次请求
    // 让已删除的卡片继续挂 15 秒；1 秒内就去核对一次。
    libSyncT = setTimeout(() => { loadLibrary(false, true); }, fresh10 ? 1000 : 600);
    return;
  }
  const prev = libSig(LIB);
  try {
    // 手动刷新实测十来秒，默认 15 秒就超时；这里给足 45 秒，并且超时后不自动再发一次
    const next = await api('GET', '/api/library/live' + (fresh ? '?fresh=1' : ''), undefined, fresh ? { timeoutMs: 45000, noRetry: true } : undefined);
    // 115 还没登录：不要当 500/空库，给明确的扫码引导；已有缓存时保留缓存
    if (next && next.need115) {
      const msg = next.msg || '115 尚未登录，请先扫码登录';
      if (!LIB || !Array.isArray(LIB.items) || !LIB.items.length) {
        LIB = { ok: false, need115: true, items: [], trash: [], msg };
        LIB_SYNCED = false;
        renderLibrary();
      }
      if (fresh && libSyncOn) libSyncEnd('115 尚未登录，请先扫码登录', 'warn');
      return;
    }
    // 服务端旧缓存里可能混着原盘附带的 .nfo / 字幕 / 小图（不是片子，点开还播不了）；前端也过滤一层，刷新页面立刻干净
    if (Array.isArray(next.items)) next.items = next.items.filter((x) => !isSideItem(x));
    if (Array.isArray(next.trash)) next.trash = next.trash.filter((x) => !isSideItem(x));
    const changed = usedCache || libSig(next) !== prev;
    LIB = next;
    LIB_SYNCED = true;
    if (next.rev != null) lastLibRev = Number(next.rev) || 0;
    if (changed) { await mergeServerPosters(); renderLibrary(); if (DUPS) loadDup(); }
    else if (document.body.dataset.v === 'lib' && !SEARCH_ACTIVE && LIB.stale && LIB.msg) $('#notes').textContent = LIB.msg;
    // 存一份给下次秒开；太大就跳过，别把 localStorage 占满。
    // 私人影片/私人回收站记录不写进本机快照，避免同一浏览器换账号登录时泄露。
    try {
      const stripStar = (x) => {
        if (!x || x.star === undefined) return x;
        const { star, ...rest } = x;
        return rest;
      };
      const pubCache = {
        ...next,
        items: (next.items || []).filter((x) => !x.private).map(stripStar),
        trash: (next.trash || []).filter((x) => !x.private).map(stripStar),
      };
      const s = JSON.stringify({ at: Date.now(), rev: Number(next.rev) || 0, data: pubCache });
      if (s.length < 3 * 1024 * 1024) localStorage.setItem('wb-lib-cache', s);
    } catch (e) { /* 配额满不影响看片 */ }
    if (drawerEl.classList.contains('on')) drawSetInfo();
    if (fresh && libSyncOn) libSyncEnd(next.stale && next.msg ? '同步没读完，先显示上次的结果' : '已和网盘同步', next.stale && next.msg ? 'warn' : 'ok');
  } catch (e) {
    if (fresh && libSyncOn) libSyncEnd('和网盘同步失败：' + e.message, 'warn');
    if (!LIB) $('#library').innerHTML = '<div class="empty">读取失败：' + esc(e.message) + '</div>';
    // 已经有画面了就安静等下一次刷新，别弹错误打扰看片
    return;
  }
  // 服务端说正在后台重新核对 → 过几秒再取一次（那会儿已经是新缓存，几乎瞬间返回）
  clearTimeout(libSyncT);
  if (LIB && LIB.refreshing && libRetry < 3) {
    libRetry++;
    libSyncT = setTimeout(() => loadLibrary(false), 4000);
  } else if (!LIB || !LIB.refreshing) libRetry = 0;
}

// 下载完成归档后，服务端只改内存里的影视库列表；页面不能干等 60 秒的整库同步。
// 每 5 秒问一个几十字节的版本号，真变了再拉一次列表。
async function pollLibraryRev() {
  if (document.hidden) return;
  const v = document.body.dataset.v;
  if (v && v !== 'lib') return;      // 找片页有自己的队列轮询，别重复拉
  if (!LIB) return;
  try {
    const r = await api('GET', '/api/library/rev');
    if (!r || !r.ok) return;
    // 刷新进行中：把服务端读到哪个分类了拿到提示条上
    if (libSyncOn && r.prog) libSyncProg = r.prog;
    const rev = Number(r.rev) || 0;
    if (lastLibRev < 0) { lastLibRev = rev; return; }
    if (rev !== lastLibRev) {
      lastLibRev = rev;
      loadLibrary(false, true);
    }
  } catch (e) { /* 版本号接口失败不影响看片 */ }
}
setInterval(pollLibraryRev, 5000);

// 删除/彻底删除先在本地把卡片和计数拿掉，接口成功后不用等服务端缓存回包。
// 以前只隐藏卡片、LIB 里还留着那条，标题上的“全部 378”会一直不动。
function dropLibraryItem(id) {
  if (!LIB) return;
  const k = String(id || '');
  if (!k) return;
  LIB.items = (LIB.items || []).filter((x) => String(x.id) !== k);
  LIB.trash = (LIB.trash || []).filter((x) => String(x.id) !== k);
  try { localStorage.removeItem('wb-lib-cache'); } catch (e) { /* 忽略 */ }
  renderLibrary();
}

// 删除先乐观隐藏：点了就先把卡片从眼前拿走；接口失败再恢复。
function optimisticHideCard(el, id) {
  const k = String(id || '');
  if (!k) return () => {};
  libPendingDel.add(k);
  const card = el && el.closest ? (el.closest('.pcard, .row') || el) : null;
  const prev = card ? card.style.display : '';
  if (card) card.style.display = 'none';
  return () => {
    libPendingDel.delete(k);
    if (card && card.isConnected) card.style.display = prev;
    else renderLibrary();
  };
}

// 以前手机上长按海报，弹的是浏览器自己的「保存图片 / 分享图片」，
// 想删一部片得先滚回页面顶部去批量删。这里把长按接管过来：
// 压住 480ms 直接出菜单（播放 / 收藏 / 订阅 / 移回收站 / 彻底删），不用滚。
function openCardSheet(el, pos) {
  const id = el.dataset.detail;
  const dir = el.dataset.d || '';
  const name = el.dataset.n || '';
  const isTrash = libFilter === '__trash';
  const item = (isTrash ? (LIB.trash || []) : (LIB.items || [])).find((x) => String(x.id) === String(id)) || {};
  const canSub = !isTrash && item.isDir && /^(剧集|动画)$/.test(String(item.dir || dir));

  const wrap = document.createElement('div');
  wrap.className = pos ? 'asheet asctx' : 'asheet';
  const btns = [];
  if (isTrash) {
    btns.push(['找回（放回影视库）', '', 'restore']);
    btns.push(['彻底删除，释放空间', 'danger', 'purge']);
  } else {
    btns.push(['播放', '', 'play']);
    btns.push([item.star ? '★ 取消收藏' : '☆ 加入收藏', '', 'star']);
    if (ME_PRIV) btns.push([item.private ? '取消私人（放回公共库）' : '设为私人（仅自己可见）', '', 'private']);
    if (canSub) btns.push(['订阅追更', '', 'sub']);
    btns.push(['移入回收站（可找回）', 'danger', 'del']);
  }
  wrap.innerHTML = `<div class="asbox">
    <div class="ashd">${esc(name)}</div>
    ${btns.map((b) => `<button data-k="${b[2]}" class="${b[1]}">${esc(b[0])}</button>`).join('')}
    <button class="cancel" data-k="cancel">取消</button>
  </div>`;
  document.body.appendChild(wrap);
  if (pos) {
    const box = wrap.querySelector('.asbox');
    const w = box.offsetWidth, h = box.offsetHeight;
    box.style.left = Math.max(8, Math.min(pos.x, innerWidth - w - 8)) + 'px';
    box.style.top = Math.max(8, Math.min(pos.y, innerHeight - h - 8)) + 'px';
  }
  const close = () => { wrap.remove(); };
  wrap.onclick = (ev) => { if (ev.target === wrap) close(); };
  wrap.querySelectorAll('button').forEach((b) => {
    b.onclick = async () => {
      const k = b.dataset.k;
      if (k === 'cancel') { close(); return; }
      if (k === 'play') { close(); playItem(id, dir, name); return; }
      if (k === 'star') {
        close();
        const r = await api('POST', '/api/star', { id, name, dir, on: !item.star });
        toast(r.msg || (r.ok ? '已更新收藏' : '失败'));
        if (r.ok) loadLibrary(false);
        return;
      }
      if (k === 'private') {
        close();
        const on = !item.private;
        toast(on ? '正在设为私人，文件夹会读一遍子文件…' : '正在取消私人…', { sticky: true });
        try {
          const r = await api('POST', on ? '/api/v3/private/add' : '/api/v3/private/remove', { id, name, dir });
          toast(r.msg || (on ? '已设为私人' : '已取消私人'), { kind: r.ok ? 'ok' : 'warn', duration: 5000 });
          if (r.ok) loadLibrary(false);
        } catch (e) {
          toast('操作失败：' + (e.message || '请重试'), { kind: 'warn', duration: 5000 });
        }
        return;
      }
      if (k === 'sub') {
        close();
        const r = await api('POST', '/api/subs', { folderCid: id, name, dir });
        toast(r.msg || (r.ok ? '已订阅' : '订阅失败'));
        if (r.ok) loadSubs();
        return;
      }
      if (k === 'del') {
        close();
        const privDel = item.private ? '\n这是私人影片：移入回收站后也只有你能看到，管理员和其他成员都看不到。' : '';
        if (!confirm(`把「${name}」移到回收站？\n之后可以随时找回。${privDel}`)) return;
        const restore = optimisticHideCard(el, id);
        toast('正在移入回收站…', { sticky: true });
        try {
          const r = await api('POST', '/api/file/delete', { id, dir, name });
          if (r.ok) {
            toast(r.msg || '已移入回收站', { kind: 'ok' });
            dropLibraryItem(id);
            loadLibrary(false, true);
          } else {
            toast(r.msg || '删除失败', { kind: 'warn', duration: 5000 });
            restore();
          }
        } catch (e) {
          toast('删除失败：' + (e.message || '请重试'), { kind: 'warn', duration: 5000 });
          restore();
        }
        return;
      }
      if (k === 'restore') {
        close();
        const r = await api('POST', '/api/file/restore', { id, dir, name });
        toast(r.msg || '');
        if (r.ok) loadLibrary(false);
        return;
      }
      if (k === 'purge') {
        close();
        const tip = RBPASS_SET
          ? '会直接物理删除、立刻释放空间，无法找回。'
          : '会先进 115 回收站，30 天后才释放空间。都无法找回。';
        if (!confirm(`彻底删除「${name}」？\n${tip}`)) return;
        const r = await api('POST', '/api/file/purge', { id, name });
        toast(r.msg || '');
        if (r.ok) { dropLibraryItem(id); loadLibrary(false, true); }
        return;
      }
    };
  });
}

function bindLongPress(nodes) {
  nodes.forEach((el) => {
    let timer = null, sx = 0, sy = 0;
    const clear = () => { clearTimeout(timer); timer = null; };
    const start = (ev) => {
      if (ev.target.closest('input') || ev.target.closest('.pcheck')) return;
      const p = (ev.touches && ev.touches[0]) || ev;
      sx = p.clientX; sy = p.clientY;
      clear();
      timer = setTimeout(() => {
        timer = null;
        el.__lp = true;
        try { if (navigator.vibrate) navigator.vibrate(25); } catch (e) {}
        openCardSheet(el);
      }, 480);
    };
    const move = (ev) => {
      if (!timer) return;
      const p = (ev.touches && ev.touches[0]) || ev;
      if (Math.abs(p.clientX - sx) > 14 || Math.abs(p.clientY - sy) > 14) clear();
    };
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchmove', move, { passive: true });
    el.addEventListener('touchend', clear);
    el.addEventListener('touchcancel', clear);
    // 长按后紧跟着的那次 click 要吞掉，否则会顺手打开详情页
    const orig = el.onclick;
    el.onclick = (ev) => {
      if (el.__lp) { el.__lp = false; ev.preventDefault(); ev.stopPropagation(); return; }
      if (orig) orig.call(el, ev);
    };
    // 桌面端右键也给同一套菜单
    el.addEventListener('contextmenu', (ev) => { ev.preventDefault(); openCardSheet(el, { x: ev.clientX, y: ev.clientY }); });
  });
}

let libSwapTimer = null;
function replayLibSwap() {
  const box = $('#libSwap');
  if (!box) return;
  // 连续快速点标签时，先把上一轮动画摘掉再重放，避免旧动画停在半透明状态
  box.classList.remove('lib-swap-in');
  void box.offsetWidth;
  box.classList.add('lib-swap-in');
  if (libSwapTimer) clearTimeout(libSwapTimer);
  libSwapTimer = setTimeout(() => {
    libSwapTimer = null;
    box.classList.remove('lib-swap-in');
  }, 380);
}
// 筛选条件变化和分类切换一样，内容区走同一段过渡，不要一处动一处硬切
function renderLibraryAnimated() {
  renderLibrary();
  replayLibSwap();
}

function renderLibrary(noPoster) {
  if (!LIB) return;
  const isTrash = libFilter === '__trash';
  const isFav = libFilter === '__fav';
  const isTool = libFilter === '__tool';
  const isDaily = libFilter === '__daily';
  const isPrivate = libFilter === '__private';
  // 回收站是独立场景：保留时长这类设置只在进「回收站」时才露出来
  document.body.classList.toggle('trashing', isTrash);
  const tb = $('#trashBar'); if (tb) tb.classList.toggle('on', isTrash);
  const tlb = $('#toolbar'); if (tlb) tlb.classList.toggle('trash-mode', isTrash);
  const lvBtn = $('#libView'); if (lvBtn) lvBtn.style.display = isTrash ? 'none' : '';
  const fbar = $('#libFilters'); if (fbar) fbar.style.display = isTrash ? 'none' : '';
  const fbox = $('#libFilterBox'); if (fbox) fbox.style.display = isTrash ? 'none' : '';
  if (isTrash) collapseRecentRow();
  let rows = isTrash ? (LIB.trash || []) : (LIB.items || []);
  // 点过删除但后台还没确认的条目先不画；服务端确认已经不在库里后，再把 pending 清掉。
  const presentIds = new Set((LIB.items || []).map((x) => String(x.id)));
  libPendingDel.forEach((id) => { if (!presentIds.has(id)) libPendingDel.delete(id); });
  if (!isTrash && libPendingDel.size) rows = rows.filter((x) => !libPendingDel.has(String(x.id)));
  // 私人片库：owner 的公共分类里不出现，只在「私人片库」里看；
  // 普通成员/管理员能看到的 private 条目只有 owner 共享给他的，继续留在公共库里。
  if (!isTrash && ME_PRIV) {
    rows = isPrivate ? rows.filter((x) => x.private) : rows.filter((x) => !x.private);
  }
  if (isFav) rows = rows.filter((x) => x.star);
  else if (isTool) rows = rows.filter((x) => x.tracked);
  else if (isDaily) rows = rows.filter((x) => x.auto && (!x.state || x.state === 'done'));
  else if (!isTrash && !isPrivate && libFilter !== 'all') rows = rows.filter((x) => x.dir === libFilter);
  if (libQ) {
    const k = libQ.toLowerCase();
    rows = rows.filter((x) => String(x.name).toLowerCase().includes(k));
  }
  if (timeFilter !== 'all') {
    const days = Number(timeFilter);
    const cut = Date.now() / 1000 - days * 86400;
    rows = rows.filter((x) => x.time >= cut);
  }
  rows = applyFilters(rows);
  const filteredOut = hasExtraFilter() || !!libQ || timeFilter !== 'all';
  // 筛选栏：选中项高亮、清空按钮、筛出多少
  const fc = $('#fCount');
  if (fc) fc.textContent = filteredOut ? `筛出 ${rows.length} 部` : '';
  const fcl = $('#fClear');
  if (fcl) fcl.style.display = filteredOut ? '' : 'none';
  const fN = $('#libFilterN');
  if (fN) {
    const n = (timeFilter !== 'all' ? 1 : 0)
      + ['fRegion', 'fYear', 'fType', 'fRate'].filter((id) => {
        const v = { fRegion, fYear, fType, fRate }[id];
        return v && v !== 'all';
      }).length;
    fN.textContent = n ? `· ${n}` : '';
    const btn = $('#libFilterBtn');
    if (btn) btn.classList.toggle('on', n > 0);
  }
  [['fRegion', fRegion], ['fYear', fYear], ['fType', fType], ['fRate', fRate], ['fSort', fSort]].forEach(([id, v]) => {
    const el = $('#' + id);
    if (el) el.classList.toggle('on', v !== 'all' && !(id === 'fSort' && v === 'time'));
  });
  syncSelWraps();

  // owner 的公共统计不含私人片；私人片只在「私人片库」标签里单独算。
  const ownerPrivate = ME_PRIV ? (LIB.items || []).filter((x) => x.private) : [];
  const baseItems = ME_PRIV ? (LIB.items || []).filter((x) => !x.private) : (LIB.items || []);
  const totalSize = baseItems.reduce((a, x) => a + (x.size || 0), 0);
  const byDir = {};
  baseItems.forEach((x) => { byDir[x.dir] = (byDir[x.dir] || 0) + 1; });
  const favCount = baseItems.filter((x) => x.star).length;
  const toolCount = baseItems.filter((x) => x.tracked).length;
  const dailyCount = baseItems.filter((x) => x.auto && (!x.state || x.state === 'done')).length;
  // tab 上带数量，一眼看出每个分类有多少
  const nOf = { all: baseItems.length, __fav: favCount, __trash: (LIB.trash || []).length, __tool: toolCount, __daily: dailyCount, __private: ownerPrivate.length };
  document.querySelectorAll('#tabs .tab').forEach((t) => {
    const f = t.dataset.f;
    const n = (f in nOf) ? nOf[f] : (byDir[f] || 0);
    t.innerHTML = `${esc(t.dataset.base || f)} <span class="tnum">${n}</span>`;
  });
  const staleTag = LIB.stale ? '<span class="tag w">缓存</span> ' : '';
  const toolSize = baseItems.filter((x) => x.tracked).reduce((a, x) => a + (x.size || 0), 0);
  const dailySize = baseItems.filter((x) => x.auto && (!x.state || x.state === 'done')).reduce((a, x) => a + (x.size || 0), 0);
  // 有筛选词时，先说「筛出几条」，别让人以为库里只剩这么多
  const filterTag = libQ ? `<span class="tag g">筛出 ${rows.length}</span> ` : '';
  const trashSize = (LIB.trash || []).reduce((a, x) => a + (x.size || 0), 0);
  const privTrashCount = (LIB.trash || []).filter((x) => x.private).length;
  const rbSummary = $('#rbSummary');
  if (rbSummary) rbSummary.textContent = isTrash
    ? ((LIB.trash || []).length ? `${(LIB.trash || []).length} 项 · ${fmt(trashSize)}` : '空')
    : '—';
  const rbHint = $('#rbHint');
  if (rbHint) rbHint.textContent = (isTrash && privTrashCount)
    ? `删除的条目先放这儿；其中 ${privTrashCount} 项是私人影片：只有你能看到，管理员和其他成员都看不到`
    : '删除的条目先放这儿；到期后可找回，也可以彻底删掉';
  $('#libStat').innerHTML = filterTag + staleTag + (isTrash
    ? `回收站 ${(LIB.trash || []).length} 项${trashSize ? ' · ' + fmt(trashSize) : ''}${privTrashCount ? ` · 含 ${privTrashCount} 项私人影片（仅你可见）` : ''}`
    : isPrivate ? `私人片库 ${ownerPrivate.length} 项 · ${fmt(ownerPrivate.reduce((a, x) => a + (x.size || 0), 0))} · 只有你能看到`
    : isTool ? `本工具入库 ${toolCount} 项 · ${fmt(toolSize)}`
    : isDaily ? `每日推荐入库 ${dailyCount} 项 · ${fmt(dailySize)}`
    : `${baseItems.length} 项 · ${fmt(totalSize)} · 电影${byDir['电影'] || 0} 剧集${byDir['剧集'] || 0} 动画${byDir['动画'] || 0} 原盘${byDir['4K原盘电影'] || 0} · ★${favCount}`);
  $('#vnLib').textContent = baseItems.length ? String(baseItems.length) : '';
  if (document.body.dataset.v === 'lib' && !SEARCH_ACTIVE && LIB.stale && LIB.msg) $('#notes').textContent = LIB.msg;

  if (!rows.length) {
    let msg = '没有符合条件的条目';
    let extra = '';
    const kw = String(libQ || '').trim();
    if (LIB.need115) {
      msg = esc(LIB.msg || '115 尚未登录，请先扫码登录');
      extra = `<div style="margin-top:.8rem"><button class="sm" id="emptyQr">扫码登录 115</button></div>`;
    } else if (isTrash) msg = '回收站是空的';
    else if (isPrivate) msg = '私人片库还是空的：在公共影视库里右键/长按一部，点「设为私人」';
    else if (isFav) msg = '还没有星标条目，点条目右边的 ☆ 就能收藏';
    else if (isTool) msg = '本工具还没有入库过东西';
    else if (isDaily) msg = '每日推荐还没有入库条目（每天到点自动下，或在「每日热门」里点立即执行）';
    else if (hasExtraFilter()) {
      // 是筛选条件把结果筛没了，不是库里没有
      msg = '当前筛选条件下没有影片';
      extra = `<div style="margin-top:.8rem"><button class="ghost sm" id="emptyClear">清空筛选条件</button></div>`;
    } else if (kw) {
      // 库里真没有 → 直接给「去网上找这部」，搜到就能一键入库
      msg = `库里没有「${esc(kw)}」`;
      extra = `<div style="margin-top:.8rem;display:flex;gap:.5rem;justify-content:center;flex-wrap:wrap">
        <button class="sm" id="emptyFind">🔍 去网上找「${esc(kw)}」</button>
        <button class="ghost sm" id="emptyBest" title="自动搜索并下载一个最佳版本">⚡ 自动下载最佳版本</button>
      </div>
      <div style="margin-top:.5rem;font-size:.78rem;color:var(--sub)">会在资源站搜片名，挑最好的一个下到 115，下完自动进影视库，回来就能看</div>`;
    }
    $('#library').innerHTML = `<div class="empty">${msg}${extra}</div>`;
    const ec = $('#emptyClear');
    if (ec) ec.onclick = () => clearAllFilters();
    const eqr = $('#emptyQr');
    if (eqr) eqr.onclick = () => openQrLogin();
    const ef = $('#emptyFind');
    if (ef) ef.onclick = () => goFindOnline(kw, false);
    const eb = $('#emptyBest');
    if (eb) eb.onclick = () => goFindOnline(kw, true);
    if (!isTrash) renderContinueRow();
    libIsTrash = isTrash;
    updateBulk();
    return;
  }

  const show = rows;
  const grid = window.libView === 'grid' && !isTrash ? ' pgrid' : '';
  // 原盘分类顶部先说清楚：这类是镜像文件，浏览器放不了，别让用户一张张点开试。
  const diskNotice = (libFilter === '4K原盘电影' && !isTrash)
    ? '<div class="disk-notice">这一类是<b>原盘镜像</b>（ISO / BDMV / m2ts），浏览器无法在线播放。要看请下载到本地，或用「网易爆米花」打开；普通的 4K / 1080P 版本在「电影 / 剧集」里可以直接播。</div>'
    : '';
  $('#library').innerHTML = diskNotice + (grid ? '<div class="pgrid">' : '') + show.map((x) => {
    const act = isTrash
      ? `<button class="sm" data-act="restore" data-i="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}">找回</button>
         <button class="sm danger" data-act="purge" data-i="${esc(x.id)}" data-n="${esc(x.name)}">彻底删</button>`
      : `<button class="sm danger" data-act="del" data-i="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}">删除</button>`;
    // 只有剧集/动画的文件夹才值得订阅追更
    const canSub = !isTrash && x.isDir && /^(剧集|动画)$/.test(String(x.dir));
    const subBtn = canSub
      ? `<button class="sm ghost" data-sub="${esc(x.id)}" data-n="${esc(x.name)}" data-d="${esc(x.dir)}" title="订阅这部，以后有新集自动下载入库">订阅</button>`
      : '';
    const starMark = x.star ? '★' : '☆';
    const starTip = x.star ? '取消星标' : '加入收藏夹（不会被自动清理）';
    const starBtn = isTrash ? '' : `<button class="star ${x.star ? 'on' : ''}" data-star="${esc(x.id)}" data-n="${esc(x.name)}" data-d="${esc(x.dir)}" title="${starTip}" aria-pressed="${x.star ? 'true' : 'false'}">${starMark}</button>`;
    const pStarBtn = isTrash ? '' : `<button class="pstar ${x.star ? 'on' : ''}" data-star="${esc(x.id)}" data-n="${esc(x.name)}" data-d="${esc(x.dir)}" title="${starTip}" aria-label="${starTip}" aria-pressed="${x.star ? 'true' : 'false'}">${starMark}</button>`;
    if (grid) {
      const post = POSTERS[x.name];
      const rateRaw = POSTERS['rate:' + x.name];
      const rate = rateOk(rateRaw) ? rateRaw : '';
      const thumb = post
        ? `<img src="/api/poster?u=${encodeURIComponent(post)}" loading="lazy" alt="" data-name="${esc(x.name)}">`
        : `<div class="pnoimg" style="background:linear-gradient(150deg,hsl(${hashHue(x.name)} 26% 26%),hsl(${(hashHue(x.name) + 40) % 360} 30% 16%))"><span>${esc(x.name.replace(/\s*[(（].*$/, '').slice(0, 12))}</span></div>`;
      const disk = isDiskImage(x);
      return `<div class="pcard${disk ? ' is-disk' : ''}" data-detail="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}" title="${esc(x.name)} ｜ 点开看详情">
        <div class="pthumb">
          ${thumb}
          ${rate ? `<span class="prate"><span class="pch">豆瓣</span><b>${esc(rate)}</b></span>` : ''}
          ${pStarBtn}
          <input type="checkbox" class="pcheck lib-row-check" data-i="${esc(x.id)}" ${libSel.has(x.id) ? 'checked' : ''} title="勾选后可批量操作">
          ${disk ? '' : `<button class="pplay" data-play="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}" title="在线播放">▶</button>`}
        </div>
        <div class="pname">${esc(x.name)}</div>
        <div class="pmeta">
          <span class="tag n">${esc(x.dir)}</span>
          ${x.private ? `<span class="tag ${x.privateOwner ? 'w' : 'g'}" title="${isTrash ? '私人影片的回收站记录只有你能看到，管理员和其他成员都看不到' : ''}">${isTrash ? '🔒 私人 · 仅你可见' : (x.privateOwner ? '私人' : '共享')}</span>` : ''}
          ${x.size ? '<span>' + fmt(x.size) + '</span>' : ''}
          ${x.tracked ? '<span class="tag g">本工具</span>' : ''}
          ${x.auto ? '<span class="tag w">每日</span>' : ''}
          ${disk ? diskBadgeHtml() : ''}
        </div>
      </div>`;
    }
    const disk = isDiskImage(x);
    return `<div class="row${disk ? ' is-disk' : ''}" data-detail="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}">
      <input type="checkbox" class="rcheck lib-row-check" data-i="${esc(x.id)}" ${libSel.has(x.id) ? 'checked' : ''}>
      ${starBtn}
      <div class="grow">
        <div class="t" title="${esc(x.name)}">${esc(x.name)}</div>
        <div class="m">
          <span class="tag n">${esc(x.dir)}</span>
          ${x.private ? `<span class="tag ${x.privateOwner ? 'w' : 'g'}" title="${isTrash ? '私人影片的回收站记录只有你能看到，管理员和其他成员都看不到' : ''}">${isTrash ? '🔒 私人 · 仅你可见' : (x.privateOwner ? '私人' : '共享')}</span>` : ''}
          <span>${dstr(x.time)}</span>
          ${x.size ? '<span>' + fmt(x.size) + '</span>' : ''}
          ${x.isDir ? '<span class="tag n">文件夹</span>' : ''}
          ${x.tracked ? '<span class="tag g">本工具入库</span>' : ''}
          ${x.auto ? '<span class="tag w">每日推荐</span>' : ''}
          ${disk ? diskBadgeHtml() : ''}
          ${isTrash ? (() => { const ls = x.leftSec != null ? x.leftSec : (Number(x.leftDays) || 0) * 86400; return '<span class="tag w">' + (ls > 0 ? '还剩 ' + durTxt(ls) : '已到期') + '</span>'; })() : ''}
        </div>
      </div>
      <div class="rowacts">
        ${isTrash || disk ? '' : `<button class="sm ghost" data-play="${esc(x.id)}" data-d="${esc(x.dir)}" data-n="${esc(x.name)}" title="在线播放">▶ 播放</button>`}
        ${subBtn}${act}
      </div>
    </div>`;
  }).join('') + (rows.length > show.length
    ? `<div class="more"><button class="ghost sm" id="more">还有 ${rows.length - show.length} 条，点这里加载</button></div>`
    : '') + (grid ? '</div>' : '');

  // 海报墙：只给「看得见」的卡片补海报，滚到哪儿补到哪儿（省请求、也快）
  if (grid && !noPoster) observePosters();
  if (!isTrash) renderContinueRow();

  const more = $('#more');
  if (more) more.onclick = () => { libLimit += 120; renderLibrary(); };

  // 点海报/播放键 → 在线播放；点勾选框只选中，不触发播放
  $('#library').querySelectorAll('[data-play]').forEach((el) => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      playItem(el.dataset.play, el.dataset.d, el.dataset.n);
    };
  });
  // 点海报/整行 → 先看详情（简介、选集、同类片），再决定播不播
  $('#library').querySelectorAll('[data-detail]').forEach((el) => {
    el.onclick = (ev) => {
      if (ev.target.closest('[data-play]') || ev.target.closest('input') || ev.target.closest('button')) return;
      if (el.classList.contains('pcard')) openDetailFrom(el, el.dataset.detail, el.dataset.d, el.dataset.n);
      else openDetail(el.dataset.detail, el.dataset.d, el.dataset.n);
    };
  });
  // 长按 / 右键直接出操作菜单（删、收藏、订阅不用滚回顶部）
  bindLongPress($('#library').querySelectorAll('[data-detail]'));
  $('#library').querySelectorAll('.pcheck').forEach((c) => {
    c.onclick = (ev) => ev.stopPropagation();
  });

  $('#library').querySelectorAll('button[data-star]').forEach((b) => {
    b.onclick = async (ev) => {
      if (ev) ev.stopPropagation();
      const on = !b.classList.contains('on');
      const r = await api('POST', '/api/star', { id: b.dataset.star, name: b.dataset.n, dir: b.dataset.d, on });
      if (r.ok) {
        b.classList.toggle('on', on);
        b.textContent = on ? '★' : '☆';
        b.title = on ? '取消星标' : '加入收藏夹（不会被自动清理）';
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        const it = (LIB.items || []).find((x) => x.id === b.dataset.star);
        if (it) it.star = on;
        toast(r.msg);
        if (isFav) renderLibrary();
        else {
          // 不在收藏夹页时也要让顶部「★ 收藏夹 N」和统计行的 ★N 跟着变
          const favN = (LIB.items || []).filter((x) => x.star).length;
          const ft = document.querySelector('#tabs .tab[data-f="__fav"]');
          if (ft) ft.innerHTML = `${esc(ft.dataset.base || '★ 收藏夹')} <span class="tnum">${favN}</span>`;
          const stat = $('#libStat');
          if (stat && !isTrash && !isTool && !isDaily) stat.innerHTML = stat.innerHTML.replace(/★\s*\d+/, '★' + favN);
        }
      } else toast(r.msg || '操作失败');
    };
  });

  $('#library').querySelectorAll('button[data-sub]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      b.textContent = '订阅中…';
      const r = await api('POST', '/api/subs', { folderCid: b.dataset.sub, name: b.dataset.n, dir: b.dataset.d });
      b.disabled = false;
      if (r.ok) {
        b.textContent = '已订阅';
        toast((r.first && r.first.msg) || '已订阅，有新集会自动下载');
        loadSubs();
      } else {
        b.textContent = '订阅';
        toast(r.msg || '订阅失败');
      }
    };
  });

  $('#library').querySelectorAll('button[data-act]').forEach((b) => {
    b.onclick = async () => {
      const act = b.dataset.act;
      const name = b.dataset.n || '';
      const id = b.dataset.i;
      const dir = b.dataset.d || '';
      if (act === 'del') {
        const privRow = (LIB.items || []).find((x) => String(x.id) === String(id));
        const privDel = privRow && privRow.private ? '\n这是私人影片：移入回收站后也只有你能看到，管理员和其他成员都看不到。' : '';
        if (!confirm(`把「${name}」移到回收站？\n之后可以随时找回。${privDel}`)) return;
        b.disabled = true;
        const restore = optimisticHideCard(b, id);
        toast('正在移入回收站…', { sticky: true });
        try {
          const r = await api('POST', '/api/file/delete', { id, dir, name });
          if (r.ok) {
            toast(r.msg || '已删除', { kind: 'ok' });
            dropLibraryItem(id);
            loadLibrary(false, true);
          } else {
            b.disabled = false;
            toast(r.msg || '删除失败', { kind: 'warn', duration: 5000 });
            restore();
          }
        } catch (e) {
          b.disabled = false;
          toast('删除失败：' + (e.message || '请重试'), { kind: 'warn', duration: 5000 });
          restore();
        }
      } else if (act === 'restore') {
        b.disabled = true;
        const r = await api('POST', '/api/file/restore', { id, dir, name });
        toast(r.msg || '');
        if (r.ok) { loadLibrary(false); } else b.disabled = false;
      } else if (act === 'purge') {
        const tip = RBPASS_SET
          ? '会直接物理删除、立刻释放空间，无法找回。'
          : '会先进 115 回收站，30 天后才释放空间（在回收站里设了「密钥」就能立刻释放）。都无法找回。';
        if (!confirm(`彻底删除「${name}」？\n${tip}`)) return;
        b.disabled = true;
        const r = await api('POST', '/api/file/purge', { id, name });
        toast(r.msg || '');
        if (r.ok) { dropLibraryItem(id); loadLibrary(false, true); } else b.disabled = false;
      }
    };
  });

  $('#library').querySelectorAll('input.lib-row-check').forEach((c) => {
    c.onchange = () => {
      if (c.checked) libSel.add(c.dataset.i); else libSel.delete(c.dataset.i);
      updateBulk();
    };
  });
  libIsTrash = isTrash;
  updateBulk();
}

/* ---------------- 订阅追更 ---------------- */
let SUBS = null;

function agoTxt(ts) {
  if (!ts) return '还没检查过';
  const d = Date.now() - ts;
  if (d < 60e3) return '刚刚';
  if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
  if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
  return Math.floor(d / 86400e3) + ' 天前';
}

async function loadSubs() {
  try {
    SUBS = await api('GET', '/api/subs');
  } catch (e) {
    SUBS = { ok: false, items: [] };
  }
  const inp = $('#subInt');
  if (inp && document.activeElement !== inp) inp.value = SUBS.intervalH || 6;
  renderSubs();
}

/* ---------------- 每日热门 ---------------- */
var DAILY = null;
var DAILY_FILTER = 'all';   // 每日推荐：all / 电影 / 剧集 / 动画
var DAILY_PAGE = 1;         // 每日推荐当前一组（每组 6 张卡，2×3，三行）
var DAILY_PAGE_SIZE = 6;  // 一次放 6 部：两列三行，翻页不会只露半个名字
var DAILY_BASE = null;   // 最近一次服务端已保存的值；和表单不一致时才算「有改动」
var DAILY_KEEP_BUSY = false;

function dailyKeepDaysOf(st) {
  const n = Number(st && st.keepDays);
  return Number.isFinite(n) ? Math.max(1, Math.min(30, Math.floor(n))) : 1;
}
function paintDailyKeepState(txt, ok) {
  const el = $('#dailyKeepState');
  if (!el) return;
  el.textContent = txt || '';
  el.style.color = ok === false ? 'var(--danger)' : (ok ? 'var(--ok)' : 'var(--sub)');
}
async function saveDailyKeepDays(n) {
  if (DAILY_KEEP_BUSY) return;
  const v = Math.max(1, Math.min(30, Math.floor(Number(n) || 1)));
  const inp = $('#dailyKeepDays');
  if (inp) inp.value = String(v);
  const prev = dailyKeepDaysOf(DAILY && DAILY.settings);
  if (v === prev) { paintDailyKeepState('已保存', true); return; }
  DAILY_KEEP_BUSY = true;
  paintDailyKeepState('保存中…');
  const minus = $('#dailyKeepMinus'), plus = $('#dailyKeepPlus');
  if (minus) minus.disabled = true;
  if (plus) plus.disabled = true;
  try {
    const r = await api('POST', '/api/daily/settings', { keepDays: v });
    if (!r || !r.ok) throw new Error((r && r.msg) || '服务端没接受这次保存');
    if (DAILY) {
      DAILY.settings = r.settings || { ...(DAILY.settings || {}), keepDays: v };
      if (r.nextRun) DAILY.nextRun = r.nextRun;
    }
    const saved = dailyKeepDaysOf(DAILY && DAILY.settings);
    if (inp) inp.value = String(saved);
    paintDailyKeepState('已保存', true);
    toast(`保留天数已改为 ${saved} 天`);
    renderDaily();
  } catch (e) {
    if (inp) inp.value = String(prev);
    paintDailyKeepState('没保存上', false);
    toast('保存失败：' + e.message);
  } finally {
    DAILY_KEEP_BUSY = false;
    if (minus) minus.disabled = false;
    if (plus) plus.disabled = false;
  }
}
function batchPurgeLabel(batch, keepDays) {
  const m = String(batch || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  dt.setDate(dt.getDate() + Math.max(1, Number(keepDays) || 1));
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (dt.getTime() <= today.getTime()) return '已到期，下次开跑前清理';
  return `${dt.getMonth() + 1}月${dt.getDate()}日开跑前清理`;
}

async function loadDaily() {
  try { DAILY = await api('GET', '/api/daily'); } catch (e) { DAILY = DAILY || null; }
  renderDaily();
}
// 只拿「上次跑没跑 / 下次几点」的轻量状态：重接口挂了也不影响这行字
let DAILY_STATUS = null;
async function loadDailyStatus() {
  try {
    DAILY_STATUS = await api('GET', '/api/daily/status');
    paintDailySchedule();
  } catch (e) { /* 忽略 */ }
}

function paintDailyFilter() {
  const box = $('#dailyBox');
  if (!box) return;
  const f = DAILY_FILTER;
  box.querySelectorAll('.dpfilter button').forEach((b) => {
    const on = b.dataset.dpfilter === f;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const filterBar = box.querySelector('.dpfilter');
  if (filterBar) paintTabPill(filterBar);
  const all = [...box.querySelectorAll('.dplan')];
  const matched = all.filter((el) => f === 'all' || String(el.dataset.dir || '') === f);
  const pages = Math.max(1, Math.ceil(matched.length / DAILY_PAGE_SIZE));
  DAILY_PAGE = Math.max(1, Math.min(pages, DAILY_PAGE || 1));
  const from = (DAILY_PAGE - 1) * DAILY_PAGE_SIZE;
  const to = from + DAILY_PAGE_SIZE;
  all.forEach((el) => { el.style.display = 'none'; });
  matched.slice(from, to).forEach((el) => { el.style.display = ''; });
  const count = box.querySelector('#dpCount');
  if (count) count.textContent = matched.length
    ? `第 ${DAILY_PAGE}/${pages} 组 · 显示 ${from + 1}–${Math.min(to, matched.length)}，共 ${matched.length} 部`
    : '这个分类今天没有推荐';
  const prev = box.querySelector('#dpPrev');
  const next = box.querySelector('#dpNext');
  if (prev) prev.disabled = DAILY_PAGE <= 1;
  if (next) next.disabled = DAILY_PAGE >= pages;
  replayPaneSwap(box.querySelector('.daily-planlist'));
}
function renderDaily() {
  const d = DAILY;
  if (!d) { $('#dailyBox').innerHTML = '<div class="empty">读取失败</div>'; return; }
  const st = d.settings || {};
  $('#dailyOn').checked = !!st.enabled;
  if (document.activeElement !== $('#dailyHour')) $('#dailyHour').value = st.hour;
  if (document.activeElement !== $('#dailyQuota')) $('#dailyQuota').value = st.quotaGB;
  if ($('#dailyActualCap') && document.activeElement !== $('#dailyActualCap')) $('#dailyActualCap').value = st.actualCapGB != null ? st.actualCapGB : 2048;
  if (document.activeElement !== $('#dailySrc')) $('#dailySrc').value = st.recoSource === 'site' ? 'site' : (st.recoSource === 'douban' ? 'douban' : 'mixed');
  const cm = st.catMin || {};
  [['#dailyMinMovie', '电影', 20], ['#dailyMinSeries', '剧集', 25], ['#dailyMinAnime', '动画', 10]].forEach(([sel, key, def]) => {
    const el = $(sel);
    if (el && document.activeElement !== el) el.value = cm[key] != null ? cm[key] : def;
  });
  const keepInp = $('#dailyKeepDays');
  if (keepInp && document.activeElement !== keepInp) keepInp.value = String(dailyKeepDaysOf(st));
  if ($('#dailyKeepState') && !DAILY_KEEP_BUSY) paintDailyKeepState('');
  setDailyBase(st);

  const a = d.auto || {};
  const b = d.batchStats || {};
  const lr = d.lastRun || null;
  let hintBase = '还没跑过';
  let hintReason = '';
  // 跑过但入库 0 条时，旧逻辑因为 a.count/b.submitted 都是 0，会退回“还没跑过”。
  // 这里先以上一次运行记录为准，把“跑过、失败/空结果”如实显示出来。
  if (lr && (lr.at || lr.batch)) {
    const when = lr.at
      ? new Date(lr.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      : (lr.batch || '上次');
    const count = a.count || (Array.isArray(lr.added) ? lr.added.length : 0);
    const size = a.size || Number(lr.totalSize) || 0;
    const state = lr.status === 'error' ? '失败' : lr.status === 'running' ? '运行中' : '已跑';
    hintBase = `上次 ${when} · ${state} · 入库 ${count} 项${size ? ' · ' + fmt(size) : ''}`;
    hintReason = lr.error || lr.shortReason || '';
  }
  if (a.count || b.submitted) {
    // 这里说的是「今天这一批推荐」入库多少，不是全库总量（全库在影视库分类 tab 上），
    // 加「本批」避免和库里几百项对不上时让人以为统计错了。
    hintBase = a.count ? `本批已入库 ${a.count} 项 · ${fmt(a.size || 0)}` : '本批还没有入库';
    // 400GB 是提交配额，不是“已入库体积”。把“已提交/下载中”一起写出来，
    // 否则只看到几项已入库，会误以为 400GB 只下了这么点。
    if (b.submitted > a.count) {
      const planSize = b.plannedSubmittedSize != null ? b.plannedSubmittedSize : b.submittedSize;
      hintBase += `　本批已提交 ${b.submitted} 项 · 计划 ${fmt(planSize || 0)}`;
      if (b.actualSubmittedSize != null) hintBase += ` / 实际 ${fmt(b.actualSubmittedSize || 0)}`;
      if (b.switchExtraSize) hintBase += ` · 换源追加 ${fmt(b.switchExtraSize)}`;
    }
    if (b.downloading) hintBase += `　下载中 ${b.downloading} 项`;
    if (b.failed) hintBase += `　失败 ${b.failed} 项`;
    if (d.lastRun && d.lastRun.shortReason) {
      // 顶部同时展示「本批已入库」和历史 lastRun 的原因时，把失败轮次的时间写出来，
      // 避免旧一轮的报错看起来像当前这批下载也失败了。
      const lr2 = d.lastRun;
      const when2 = lr2.at ? new Date(lr2.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      hintReason = lr2.status === 'error' && when2
        ? `上次运行 ${when2} 失败：${lr2.error || lr2.shortReason}`
        : lr2.shortReason;
    }
  }
  if (hintReason) hintBase += `　（${String(hintReason).replace(/超过单任务上限/g, '超过 150G 整包上限')}）`;
  $('#dailyHint').textContent = hintBase;
  paintDailySchedule();

  // 回收站密钥状态（只报状态，改的地方在「我的 → 设置 → 安全与账号」）
  const pass = d.rbPass || {};
  RBPASS_SET = !!pass.set;
  paintRbPass();
  $('#passHint').innerHTML = pass.set
    ? '<span style="color:var(--ok)">✓ 回收站密钥已配置：这批到期会自动彻底删除并释放空间（要改去「我的 → 设置 → 安全与账号」）</span>'
    : '<span style="color:var(--warn)">还没配回收站密钥：到期只会移进 115 回收站、不释放空间（去「我的 → 设置 → 安全与账号」配）</span>';
  const rbState = $('#rbPassState');
  if (rbState) {
    rbState.textContent = pass.set ? '已配置（6 位，只存本机）' : '未配置';
    rbState.style.color = pass.set ? 'var(--ok)' : 'var(--warn)';
  }

  // 空间与今日实际可用
  if (d.space && d.space.remain) {
    const st2 = d.settings || {};
    const want = Number(st2.quotaGB) || 5120;
    const reserve = Number(st2.reserveGB) || 200;
    const canGB = Math.max(0, (d.space.remain / 1024 ** 3) - reserve);
    const real = Math.min(want, canGB);
    const tail = canGB < want
      ? `<span style="color:var(--warn)">（剩余空间只够 ${canGB.toFixed(0)}GB，今天按这个下）</span>`
      : '';
    $('#dailyHint').innerHTML = `${hintBase}　`
      + `剩余 ${(d.space.remain / 1024 ** 3).toFixed(0)}GB · 今日可下 ${real.toFixed(0)}GB ${tail}`;
  }
  if (d.pending) {
    $('#dailyHint').innerHTML += ` <span style="color:var(--warn)">· ${d.pending} 条待彻底删除</span>`;
  }
  if (d.waiting && d.waiting.count) {
    const ww = Array.isArray(d.waiting.items) ? d.waiting.items.filter((x) => x && x.want).length : 0;
    $('#dailyHint').innerHTML += ` <span style="color:var(--sub)">· 等片源 ${d.waiting.count} 部${ww ? `（含想看 ${ww} 部）` : ''}</span>`;
  }
  const nx = d.nextRun || null;
  if (nx && nx.retryAt) {
    const rt = new Date(nx.retryAt);
    const hh = String(rt.getHours()).padStart(2, '0') + ':' + String(rt.getMinutes()).padStart(2, '0');
    $('#dailyHint').innerHTML += ` <span style="color:var(--warn)">· ${hh} 自动重试（第 ${nx.retryNext || 1}/${nx.retryMax || 3} 次）</span>`;
  } else if (nx && nx.failedToday) {
    $('#dailyHint').innerHTML += ' <span style="color:var(--danger)">· 今天自动重试已用完，明天再跑</span>';
  }

  const t = d.taste || {};
  const words = Object.entries(t.terms || {}).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, v]) => k);
  const dirs = Object.entries(t.dirs || {}).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => k);
  $('#tasteHint').textContent = (words.length || dirs.length)
    ? `偏好：${dirs.join(' / ') || '—'}${words.length ? ' · 常搜 ' + words.join('、') : ''}`
    : '还没有偏好数据 —— 搜几次片名、入几次库，它就会学着按你的口味挑';

  let h = '';
  const plan = d.plan && Array.isArray(d.plan.items) ? d.plan.items : [];
  const ownedSkip = Number((d.plan && d.plan.ownedSkip) || 0);
  if (plan.length) {
    const skipTxt = ownedSkip > 0 ? ` · <span style="color:var(--sub)">已跳过 ${ownedSkip} 部（库里已有，不再重复下载）</span>` : '';
    const dislikeSkip = Number((d.plan && d.plan.dislikeSkip) || 0);
    const disTxt = dislikeSkip > 0 ? ` · <span style="color:var(--sub)">已跳过不想看的 ${dislikeSkip} 部</span>` : '';
    const rep = (d.plan && d.plan.rep) || {};
    const repTxt = rep.checked
      ? ` · 评论核过 ${rep.checked} 部（剔除翻车 ${rep.bad || 0} 部、样本不足 ${rep.unknown || 0} 部）${rep.webChecked ? ` · 搜索核过 ${rep.webChecked} 部` : ''}`
      : '';
    const catN = { 电影: 0, 剧集: 0, 动画: 0 };
    plan.forEach((x) => { if (catN[x.dir] != null) catN[x.dir]++; });
    const active = DAILY_FILTER;
    const fbtn = (k, label, n) => `<button data-dpfilter="${k}" class="${active === k ? 'on' : ''}">${label} <em>${n}</em></button>`;
    const rows = plan.map((x, i) => {
      // 之前把 quality 和豆瓣分都展开，页面会出现「豆瓣 8.7 · 豆瓣 8.7」这种重复。
      // 这里只在 quality 确实是另一项信息时才显示。
      const q = x.quality && String(x.quality) !== String(x.douban) ? ` · ${esc(x.quality)}` : '';
      const yr = x.year ? ` · ${esc(x.year)}` : '';
      const genres = Array.isArray(x.genres) && x.genres.length ? ` · ${esc(x.genres.slice(0, 3).join(' / '))}` : '';
      const meta = [
        esc(x.from || x.dir || ''),
        active !== 'all' && String(x.dir || '') === active ? '' : esc(x.dir || ''),
        x.douban ? `豆瓣 ${esc(x.douban)}` : '',
        x.maoyan ? `猫眼 ${esc(x.maoyan)}` : '',
        yr,
        genres,
      ].filter(Boolean).join(' · ');
      const rep = x.rep || null;
      const badge = rep ? rep.label : x.badge;
      const badgeCls = rep ? rep.verdict : '';
      const web = (rep && rep.web) || {};
      const webTxt = web.ok && web.total
        ? ` · 搜索 ${web.total} 条（好评 ${web.pos || 0} / 差评 ${web.neg || 0}）`
        : (web.ok ? ' · 搜索无相关结果' : '');
      const repCount = rep
        ? `评论 ${rep.total || 0} 条 · 好评 ${rep.pos || 0} · 差评 ${rep.neg || 0}${webTxt}`
        : '';
      const wp = x.watch || null;
      const watchTxt = wp && wp.total && (wp.watched || wp.unseen <= 1)
        ? `全家 ${wp.total} 人 · ${wp.watched || 0} 人已看 · ${wp.unseen || 0} 人没看`
        : '';
      const hide = active !== 'all' && String(x.dir || '') !== active ? ' style="display:none"' : '';
      const stKey = x.status || 'notdown';
      const stLabel = x.statusLabel || ({ inlib: '已入库', downloading: '下载中', failed: '没下成' }[stKey] || '未下载');
      const reasonShort = x.reasonShort || '按你的口味挑的';
      return `<div class="dplan" data-dir="${esc(x.dir || '')}" data-di="${i}" role="button" tabindex="0" aria-label="查看推荐：${esc(x.name || '')}"${hide}>
        <div class="dplan-top"><span class="nm">${esc(x.name)}</span>${badge ? `<span class="dpbadge ${esc(badgeCls)}">${esc(badge)}</span>` : ''}<span class="dpstatus ${esc(stKey)}">${esc(stLabel)}</span></div>
        <div class="sz">${meta}${q}</div>
        ${repCount ? `<div class="dpwhy">${esc(repCount)}${rep.reason ? ' · ' + esc(rep.reason) : ''}</div>` : ''}
        ${watchTxt ? `<div class="dpwhy">${esc(watchTxt)}</div>` : ''}
        <div class="dpfoot"><span class="dpopen">看详情 ›</span><span class="dpreason" title="${esc(reasonShort)}">${esc(reasonShort)}</span><button type="button" class="dpdislike" data-dislike="${i}" aria-label="对《${esc(x.name || '')}》不感兴趣">不感兴趣</button></div>
      </div>`;
    }).join('');
    h += `<div class="planbox daily-planbox"><div class="okbar">推荐 ${plan.length} 条 · 按口碑、观看和收藏挑的${skipTxt}${disTxt}${repTxt}</div>
      <div class="dpfilter pillbar">${fbtn('all', '全部', plan.length)}${fbtn('电影', '电影', catN['电影'])}${fbtn('剧集', '剧集', catN['剧集'])}${fbtn('动画', '动画', catN['动画'])}</div>
      <div class="planlist daily-planlist">${rows}</div>
      <div class="daily-planpager">
        <button class="ghost sm" id="dpPrev" type="button">‹ 上一组</button>
        <span class="hint" id="dpCount"></span>
        <button class="ghost sm" id="dpNext" type="button">下一组 ›</button>
      </div>
    </div>`;
  }

  const waiting = (d.waiting && Array.isArray(d.waiting.items)) ? d.waiting.items : [];
  if (waiting.length) {
    const waitTotal = Math.max(waiting.length, Number(d.waiting && d.waiting.count) || 0);
    const waitWantN = waiting.filter((x) => x && x.want).length;
    const wrows = waiting.map((x) => {
      const why = x.why || '没搜到种子';
      const days = Math.max(0, Number(x.waitedDays) || 0);
      const waitTxt = days >= 1 ? `已等 ${days} 天` : '今天刚加入';
      const tries = Number(x.tries) || 0;
      const yr = x.year ? ` · ${esc(x.year)}` : '';
      const rel = x.release ? ` · 上映 ${esc(String(x.release).slice(0, 10))}` : '';
      const triesTxt = tries ? ` · 已搜 ${tries} 次` : '';
      const lt = Number(x.lastTry) || 0;
      const ltTxt = lt
        ? ` · 上次搜 ${String(new Date(lt).getMonth() + 1).padStart(2, '0')}-${String(new Date(lt).getDate()).padStart(2, '0')} ${String(new Date(lt).getHours()).padStart(2, '0')}:${String(new Date(lt).getMinutes()).padStart(2, '0')}`
        : '';
      const isWant = !!x.want;
      return `<div class="dwait-item${isWant ? ' is-want' : ''}">
        <div class="dplan-top"><span class="nm">${esc(x.name)}</span><span class="dpbadge ${isWant ? 'want' : 'unknown'}">${isWant ? '想看' : '等片源'}</span></div>
        <div class="sz">${isWant ? '想看清单 · 优先找片' : esc(x.dir || '电影')}${yr}${rel}</div>
        <div class="dpwhy">原因：${esc(why)} · ${waitTxt}${triesTxt}${ltTxt}${x.onShow ? ' · 仍在院线' : ''}</div>
      </div>`;
    }).join('');
    h += `<div class="planbox waiting-box">
      <div class="waitbar"><b>等片源 ${waitTotal} 部${waitWantN ? `（含想看 ${waitWantN} 部）` : ''}</b><span>${waitWantN ? '「想看」优先；' : ''}院线在映片每周搜一次；其他每天分批重搜（普通等待每次最多 30 部，想看和久没搜到的优先），出源就自动补下；连续 30 天没资源自动移出${waitTotal > waiting.length ? ` · 先显示前 ${waiting.length} 部` : ''}</span></div>
      <div class="waitlist">${wrows}</div>
    </div>`;
  }

  const items = a.items || [];
  if (items.length) {
    const keepDays = dailyKeepDaysOf(st);
    const byBatch = {};
    items.forEach((x) => { (byBatch[x.batch] = byBatch[x.batch] || []).push(x); });
    h += `<div class="ledger-head"><span>待清理台账（这些还在库里、没删；保留 ${keepDays} 天，到期后开跑前按台账逐条彻底删除，正在看和星标的不动）</span><button type="button" class="ghost sm" id="ledgerKeepBtn">调整保留天数</button></div>`;
    Object.keys(byBatch).sort().reverse().forEach((b) => {
      const arr = byBatch[b];
      const sz = arr.reduce((s, x) => s + (x.size || 0), 0);
      // 台账只写「N 项」看不出是谁，删没删、删了哪条全靠猜：逐条列出来，自己能核对
      const names = arr.map((x) => esc(x.name || '（无名）')).join('<br>');
      const dueTxt = batchPurgeLabel(b, keepDays);
      h += `<div class="rline" style="border-top:1px solid var(--line2);padding-top:.5rem">
        <span style="flex:1">${esc(b)} · ${arr.length} 项 · ${fmt(sz)}${dueTxt ? ` · ${esc(dueTxt)}` : ''} <span style="color:var(--warn)">（待清理）</span></span>
        <button class="danger sm" data-purge="${esc(b)}">彻底删除这批</button></div>
        <details style="margin:.35rem 0 0"><summary style="cursor:pointer;color:var(--sub);font-size:.8rem">查看这 ${arr.length} 项是什么</summary>
          <div style="font-size:.8rem;line-height:1.7;color:var(--sub);margin-top:.3rem">${names}</div></details>`;
    });
  }
  // 已删掉的批次单独列成「记录日志」，不再和待清理台账混在一起，也不给删除按钮。
  // 日志最多保留最近 30 条（后端 purgeLog 已截断），只留文字记录，文件已经不在库里。
  const purgeLog = Array.isArray(d.purgeLog) ? d.purgeLog.slice(0, 30) : [];
  if (purgeLog.length) {
    h += '<div style="margin-top:1rem;font-size:.86rem;color:var(--sub)">已清理记录（已删除，仅保留记录日志 · 最多保留最近 30 条）</div>';
    purgeLog.forEach((g) => {
      const cnt = Number(g.count) || 0;
      const dropped = Number(g.dropped) || 0;
      const sz = Number(g.size) || 0;
      const its = Array.isArray(g.items) ? g.items : [];
      const names = its.map((x) => esc(x.name || '（无名）') + (x.dropped ? '（发现时已不在库里）' : '')).join('<br>');
      const atTxt = g.at ? new Date(g.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      const head = cnt ? '已删除，仅保留记录日志' : '已不在库里，仅保留记录日志';
      const meta = [];
      if (cnt) meta.push(`已删 ${cnt} 项${sz ? ' · 释放 ' + fmt(sz) : ''}`);
      if (dropped) meta.push(`${dropped} 项发现时已不在库里`);
      if (atTxt) meta.push(atTxt);
      const total = cnt + dropped;
      h += `<div class="rline plog-item" style="border-top:1px solid var(--line2);padding-top:.5rem">
        <span style="flex:1"><span style="color:var(--ok)">${esc(g.batch)} ${head}</span><span style="color:var(--sub)">${meta.length ? ' · ' + esc(meta.join(' · ')) : ''}</span></span></div>
        ${total ? `<details style="margin:.35rem 0 0"><summary style="cursor:pointer;color:var(--sub);font-size:.8rem">查看这 ${total} 项是什么</summary>
          <div style="font-size:.8rem;line-height:1.7;color:var(--sub);margin-top:.3rem">${names}</div></details>` : ''}`;
    });
  }
  if (!h) h = '<div class="empty">还没跑过。点右上「生成今日推荐」看看会挑什么。</div>';
  $('#dailyBox').innerHTML = h;
  $('#dailyBox').querySelectorAll('.dpfilter button').forEach((b) => {
    b.onclick = () => { DAILY_FILTER = b.dataset.dpfilter || 'all'; DAILY_PAGE = 1; paintDailyFilter(); };
  });
  const prev = $('#dailyBox').querySelector('#dpPrev');
  const next = $('#dailyBox').querySelector('#dpNext');
  if (prev) prev.onclick = () => { DAILY_PAGE = Math.max(1, DAILY_PAGE - 1); paintDailyFilter(); };
  if (next) next.onclick = () => { DAILY_PAGE += 1; paintDailyFilter(); };
  $('#dailyBox').querySelectorAll('.dplan').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('button,a')) return;
      openDailyDetail(Number(el.dataset.di));
    });
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      openDailyDetail(Number(el.dataset.di));
    });
  });
  $('#dailyBox').querySelectorAll('button[data-dislike]').forEach((b) => {
    b.onclick = async (ev) => {
      ev.stopPropagation();
      const x = plan[Number(b.dataset.dislike)];
      if (!x) return;
      if (!confirm(`以后少推《${x.name}》和同类？\n点过的这部不再出现，同分类/同题材的也会靠后一点。`)) return;
      b.disabled = true; b.textContent = '处理中…';
      try {
        const r = await api('POST', '/api/daily/dislike', { name: x.name, dir: x.dir || '', genres: Array.isArray(x.genres) ? x.genres : [] });
        if (!r || !r.ok) throw new Error((r && r.msg) || '标记失败');
        toast(`已标记不感兴趣：${x.name}`);
        await loadDaily();
      } catch (e) {
        toast('失败：' + e.message);
        b.disabled = false; b.textContent = '不感兴趣';
      }
    };
  });
  const ledgerBtn = $('#dailyBox').querySelector('#ledgerKeepBtn');
  if (ledgerBtn) ledgerBtn.onclick = () => {
    const bar = $('#dailyKeepBar');
    if (bar && bar.scrollIntoView) bar.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const inp = $('#dailyKeepDays');
    if (inp) setTimeout(() => { inp.focus(); if (inp.select) inp.select(); }, 220);
  };
  paintDailyFilter();

  $('#dailyBox').querySelectorAll('button[data-purge]').forEach((b) => {
    b.onclick = async () => {
      const batch = b.dataset.purge;
      if (!confirm(`彻底删除 ${batch} 这批「本工具自动入库」的内容？\n只按台账逐条核对删除，你自己放进回收站的东西不会动。\n（星标和正在看的会保留）`)) return;
      b.disabled = true; b.textContent = '清理中…';
      toast('正在清理，最多约 1 分钟…');
      try {
        const r = await api('POST', '/api/daily/purge', { batch });
        if (!r.ok) toast('失败：' + r.msg);
        else if (r.count) toast(`已彻底删除 ${r.count} 项，释放 ${fmt(r.freed)}（已记入清理记录日志）` + (r.dropped ? `；另有 ${r.dropped} 项已不在库里，从台账移除` : ''));
        else if (r.dropped) toast(`台账已清理：${r.dropped} 项文件已不在库里`);
        else toast('没有可清理的条目');
      } catch (e) {
        toast('失败：' + e.message);
      } finally {
        b.disabled = false; b.textContent = '彻底删除这批';
        loadDaily(); loadLibrary(false);
      }
    };
  });
}

function openDailyDetail(i) {
  const x = DAILY && DAILY.plan && Array.isArray(DAILY.plan.items) ? DAILY.plan.items[i] : null;
  if (!x) return;
  const old = document.getElementById('dailyDetail');
  if (old) old.remove();
  const rep = x.rep || null;
  const web = (rep && rep.web) || {};
  const genres = Array.isArray(x.genres) && x.genres.length ? x.genres.slice(0, 5).join(' / ') : '';
  const meta = [
    x.from ? esc(x.from) : '',
    x.year ? esc(x.year) : '',
    genres ? esc(genres) : '',
    x.douban ? `豆瓣 ${esc(x.douban)}` : '',
    x.maoyan ? `猫眼 ${esc(x.maoyan)}` : '',
    `状态：${esc(x.statusLabel || '未下载')}`,
  ].filter(Boolean).join(' · ');
  const repText = rep
    ? `评论 ${rep.total || 0} 条 · 好评 ${rep.pos || 0} · 差评 ${rep.neg || 0}`
      + (web.ok && web.total ? ` · 搜索 ${web.total} 条（好 ${web.pos || 0} / 差 ${web.neg || 0}）` : '')
    : '还没有评论样本';
  const div = document.createElement('div');
  div.id = 'dailyDetail';
  div.className = 'daily-detail';
  div.innerHTML = `<div class="dd-mask" data-ddclose></div>
    <div class="dd-card" role="dialog" aria-modal="true" aria-label="${esc(x.name)} 推荐详情" tabindex="-1">
      <button class="dd-x" type="button" data-ddclose aria-label="关闭">✕</button>
      <div class="dd-kicker">每日推荐 · ${esc(x.dir || '其他')}</div>
      <h3>${esc(x.name)}</h3>
      <div class="dd-meta">${meta || '—'}</div>
      <div class="dd-score"><b>${esc(x.reasonShort || '推荐给你')}</b><span>${esc(rep ? (rep.label || x.badge || '') : (x.badge || ''))}${x.statusLabel ? ' · ' + esc(x.statusLabel) : ''}</span></div>
      <div class="dd-sect"><b>为什么推荐</b><p>${esc(x.reasonLong || (rep && rep.reason) || '按你的观看、收藏和口碑挑进了今天这一批。')}</p></div>
      <div class="dd-sect"><b>口碑</b><p>${esc(repText)}</p></div>
      <div class="dd-actions">
        <button class="dd-go" type="button" id="ddSearch">去找资源</button>
        <button class="ghost sm" type="button" id="ddDislike">不感兴趣</button>
        ${x.url ? `<a class="ghost sm" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">看豆瓣页</a>` : ''}
      </div>
    </div>`;
  document.body.appendChild(div);
  const returnFocus = document.activeElement;
  const close = () => {
    document.removeEventListener('keydown', onKey);
    div.classList.remove('on');
    if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
    setTimeout(() => div.remove(), 160);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  div.querySelectorAll('[data-ddclose]').forEach((el) => { el.onclick = close; });
  const go = div.querySelector('#ddSearch');
  if (go) go.onclick = () => {
    const title = x.name;
    close();
    switchView('find', false);
    setFindTab('search');
    $('#q').value = title;
    doSearch(title);
  };
  const ddDislike = div.querySelector('#ddDislike');
  if (ddDislike) ddDislike.onclick = async () => {
    if (!confirm(`以后少推《${x.name}》和同类？\n点过的这部不再出现，同分类/同题材的也会靠后一点。`)) return;
    ddDislike.disabled = true; ddDislike.textContent = '处理中…';
    try {
      const r = await api('POST', '/api/daily/dislike', { name: x.name, dir: x.dir || '', genres: Array.isArray(x.genres) ? x.genres : [] });
      if (!r || !r.ok) throw new Error((r && r.msg) || '标记失败');
      toast(`已标记不感兴趣：${x.name}`);
      close();
      await loadDaily();
    } catch (e) {
      toast('失败：' + e.message);
      ddDislike.disabled = false; ddDislike.textContent = '不感兴趣';
    }
  };
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => { div.classList.add('on'); });
  const card = div.querySelector('.dd-card');
  if (card) card.focus();
}


function dailyCatMinForm() {
  const num = (sel, def) => {
    const el = $(sel);
    const n = el ? Number(el.value) : def;
    return Number.isFinite(n) ? n : def;
  };
  return {
    电影: num('#dailyMinMovie', 20),
    剧集: num('#dailyMinSeries', 25),
    动画: num('#dailyMinAnime', 10),
  };
}
function dailyCatMinBase(st) {
  const c = (st && st.catMin) || {};
  return {
    电影: c['电影'] != null ? Number(c['电影']) : 20,
    剧集: c['剧集'] != null ? Number(c['剧集']) : 25,
    动画: c['动画'] != null ? Number(c['动画']) : 10,
  };
}
function sameDailyCatMin(a, b) {
  return ['电影', '剧集', '动画'].every((k) => Number(a && a[k]) === Number(b && b[k]));
}
function dailyForm() {
  const src = $('#dailySrc') ? $('#dailySrc').value : 'mixed';
  return {
    enabled: !!($('#dailyOn') && $('#dailyOn').checked),
    hour: Number($('#dailyHour') && $('#dailyHour').value),
    quotaGB: Number($('#dailyQuota') && $('#dailyQuota').value),
    actualCapGB: Number($('#dailyActualCap') && $('#dailyActualCap').value),
    recoSource: src === 'site' ? 'site' : (src === 'douban' ? 'douban' : 'mixed'),
    catMin: dailyCatMinForm(),
  };
}
function setDailyBase(st) {
  DAILY_BASE = {
    enabled: !!(st && st.enabled),
    hour: Number(st && st.hour) || 4,
    quotaGB: Number(st && st.quotaGB) || 5120,
    actualCapGB: st && st.actualCapGB != null ? Number(st.actualCapGB) : 2048,
    recoSource: st && st.recoSource === 'site' ? 'site' : (st && st.recoSource === 'douban' ? 'douban' : 'mixed'),
    catMin: dailyCatMinBase(st),
  };
  paintDailySave();
}
function dailyChanged() {
  if (!DAILY_BASE) return false;
  const f = dailyForm();
  return f.enabled !== DAILY_BASE.enabled
    || f.hour !== DAILY_BASE.hour
    || f.quotaGB !== DAILY_BASE.quotaGB
    || f.actualCapGB !== DAILY_BASE.actualCapGB
    || f.recoSource !== DAILY_BASE.recoSource
    || !sameDailyCatMin(f.catMin, DAILY_BASE.catMin);
}
function paintDailySave() {
  const b = $('#dailySave');
  if (!b) return;
  const dirty = dailyChanged();
  b.disabled = !dirty;
  b.textContent = dirty ? '保存设置' : '已保存';
}
async function dailySaveNow() {
  const f = dailyForm();
  if (!Number.isFinite(f.hour) || f.hour < 0 || f.hour > 23) return toast('运行时间要填 0–23 点');
  if (!Number.isFinite(f.quotaGB) || f.quotaGB < 10 || f.quotaGB > 10240) return toast('单日上限要填 10–10240 GB');
  if (!Number.isFinite(f.actualCapGB) || f.actualCapGB < 0 || f.actualCapGB > 10240) return toast('实际体积硬顶要填 0–10240 GB，0 表示不限制');
  const catKeys = ['电影', '剧集', '动画'];
  for (const k of catKeys) {
    if (!Number.isFinite(f.catMin[k]) || f.catMin[k] < 0 || f.catMin[k] > 60) return toast(`${k}保底要填 0–60 条`);
  }
  const catTotal = catKeys.reduce((a, k) => a + f.catMin[k], 0);
  if (catTotal > 60) return toast(`三类保底加起来 ${catTotal} 条，超过每天展示的 60 条，改小一点`);
  const b = $('#dailySave');
  b.disabled = true; b.textContent = '保存中…';
  try {
    const r = await api('POST', '/api/daily/settings', f);
    if (!r.ok) throw new Error(r.msg || '服务端没接受这次保存');
    if (DAILY) {
      DAILY.settings = r.settings || f;
      if (r.nextRun) DAILY.nextRun = r.nextRun;
    }
    setDailyBase(r.settings || f);
    paintDailySchedule();
    toast('每日热门设置已保存');
  } catch (e) {
    toast('保存失败：' + e.message);
    paintDailySave();       // 保存失败时保留亮色，别让用户以为已经存进去了
  }
}

// 「每天几点跑」不是摆设：把上次跑没跑、下一次几点，直接写在设置页上
function paintDailySchedule() {
  const el = $('#dailySchedule');
  if (!el) return;
  const src = DAILY || DAILY_STATUS;
  if (!src) return;
  const st = src.settings || {};
  const nx = src.nextRun || null;
  const last = src.lastRun || null;
  const show = (ts) => {
    const d = new Date(ts);
    return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  if (!st.enabled) { el.textContent = '每日自动入库已关闭，不会自动跑。'; return; }
  const parts = [];
  parts.push(last && last.at ? `上次运行：${show(last.at)}` : '上次运行：还没有跑过');
  if (nx && nx.retryAt) {
    const rAt = new Date(nx.retryAt);
    const mins = Math.max(0, Math.round((rAt.getTime() - Date.now()) / 60000));
    const eta = mins >= 60 ? `${Math.floor(mins / 60)} 小时 ${mins % 60} 分后` : `${mins} 分钟后`;
    parts.push(`下次自动重试：${show(nx.at)}（${eta}，第 ${nx.retryNext || 1}/${nx.retryMax || 3} 次）`);
  } else if (nx && nx.at) {
    const mins = Math.max(0, Math.round((nx.at - Date.now()) / 60000));
    const eta = mins >= 60 ? `${Math.floor(mins / 60)} 小时 ${mins % 60} 分后` : `${mins} 分钟后`;
    parts.push(`下次：${show(nx.at)}（${eta}）`);
  }
  if (nx && nx.failedToday) parts.push('今天自动重试已用完，明天再跑');
  if (nx && nx.todayDone) parts.push('今天这批已经跑过');
  el.textContent = parts.join(' · ');
}

$('#dailyOn').onchange = paintDailySave;
$('#dailyHour').oninput = paintDailySave;
$('#dailyHour').onchange = paintDailySave;
$('#dailyQuota').oninput = paintDailySave;
$('#dailyQuota').onchange = paintDailySave;
if ($('#dailyActualCap')) {
  $('#dailyActualCap').oninput = paintDailySave;
  $('#dailyActualCap').onchange = paintDailySave;
}
$('#dailySrc').onchange = paintDailySave;
['#dailyMinMovie', '#dailyMinSeries', '#dailyMinAnime'].forEach((sel) => {
  const el = $(sel);
  if (!el) return;
  el.oninput = paintDailySave;
  el.onchange = paintDailySave;
});
$('#dailySave').onclick = dailySaveNow;
// 保留天数：点 −/+ 立刻保存，也能直接输入数字后回车/离开输入框保存
if ($('#dailyKeepMinus')) $('#dailyKeepMinus').onclick = () => {
  const cur = Number($('#dailyKeepDays') && $('#dailyKeepDays').value) || dailyKeepDaysOf(DAILY && DAILY.settings);
  saveDailyKeepDays(cur - 1);
};
if ($('#dailyKeepPlus')) $('#dailyKeepPlus').onclick = () => {
  const cur = Number($('#dailyKeepDays') && $('#dailyKeepDays').value) || dailyKeepDaysOf(DAILY && DAILY.settings);
  saveDailyKeepDays(cur + 1);
};
if ($('#dailyKeepDays')) {
  $('#dailyKeepDays').onchange = () => saveDailyKeepDays($('#dailyKeepDays').value);
  $('#dailyKeepDays').onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    $('#dailyKeepDays').blur();
  };
}
$('#rbPassSave').onclick = async () => {
  const v = ($('#rbPass').value || '').trim();
  if (!/^\d{6}$/.test(v)) return toast('安全密钥是 6 位数字');
  const r = await api('POST', '/api/daily/pass', { password: v });
  if (!r.ok) return toast('失败：' + (r.msg || '未知错误'));
  $('#rbPass').value = '';
  toast('密钥已存到本机（不会上传）');
  await loadDaily();
};

// 回收站密钥：改的地方统一在「我的 → 设置 → 安全与账号」，别处只显示状态
var RBPASS_SET = false;
function paintRbPass() {
  const h = $('#rbHint');
  if (h) h.textContent = RBPASS_SET
    ? '「找回」放回原分类；「彻底删」会立刻真删、当场释放空间'
    : '「找回」放回原分类；「彻底删」只移进 115 回收站，密钥在「我的 → 设置 → 安全与账号」里填';
}
$('#tasteReset').onclick = async () => {  if (!confirm('清空学到的偏好？之后会重新学。')) return;
  await api('POST', '/api/daily/taste/reset');
  toast('偏好已重置'); loadDaily();
};
$('#dailyPlan').onclick = async (e) => {
  const b = e.target;
  b.disabled = true; b.textContent = '抓取中…';
  try {
    const r = await api('POST', '/api/daily/plan');
    toast(r.ok ? `挑出 ${r.count} 部候选` : '失败：' + r.msg);
    await loadDaily();
  } catch (err) { toast('失败：' + err.message); }
  b.disabled = false; b.textContent = '生成今日推荐';
};
$('#dailyRun').onclick = async (e) => {
  // 有未保存改动时先把它们落盘，再按新设置跑，避免「看到的 6 点、实际还是旧时间」
  if (dailyChanged()) {
    await dailySaveNow();
    if (dailyChanged()) return;
  }
  const st = (DAILY && DAILY.settings) || {};
  const keepDays = dailyKeepDaysOf(st);
  if (!confirm(`现在就跑一次？\n会先清掉超过保留天数（当前 ${keepDays} 天）的旧自动入库，正在看和星标的不动；再按上限 ${st.quotaGB || 5120}GB 转存今天的推荐。\n（要跑几分钟，可以关掉页面）`)) return;
  const b = e.target;
  b.disabled = true; b.textContent = '执行中…';
  toast('已开始，跑完这里会更新');
  try {
    const r = await api('POST', '/api/daily/run');
    toast(r.ok ? `转入 ${r.added.length} 项 · ${fmt(r.totalSize || 0)}` : '失败：' + r.msg);
    await loadDaily(); loadQueue();
  } catch (err) { toast('失败：' + err.message); }
  b.disabled = false; b.textContent = '立即执行一次';
};

/* ---------------- 重复检测 ---------------- */
let DUPS = null;

async function loadDup() {
  if (!LIB) { $('#dupHint').textContent = '等影视库读出来…'; return; }
  try { DUPS = await api('GET', '/api/dup/scan'); } catch (e) { DUPS = null; }
  renderDup();
}

function renderDup() {
  const box = $('#dupBox');
  const d = DUPS;
  if (!d || !d.ok) { box.innerHTML = '<div class="empty">还没扫过。点右上「扫一遍」。</div>'; $('#dupHint').textContent = ''; return; }
  const s = d.summary || {};
  $('#dupHint').textContent = s.groups
    ? `${d.total} 项里 ${s.groups} 组重复（同版本 ${s.strong} 组 · 不同版本 ${s.weak} 组），最多白占 ${fmt(s.waste || 0)}`
    : `查了 ${d.total} 项，没有重复`;
  if (!s.groups) { box.innerHTML = '<div class="empty">库里很干净，没有重复。</div>'; return; }

  box.innerHTML = d.groups.map((g, gi) => {
    const title = `${esc(g.base)}${g.year ? ' (' + g.year + ')' : ''}${g.season ? ' S' + String(g.season).padStart(2, '0') : ''}`;
    const badge = g.level === 'strong' ? '<span class="tag r">同版本</span>' : '<span class="tag w">不同版本</span>';
    const rows = g.items.map((it) => {
      const keep = String(it.id) === String(g.keep);
      return `<div>
        <span style="flex:none;display:flex;align-items:center;gap:.4rem">
          <input type="checkbox" data-g="${gi}" data-id="${esc(it.id)}" ${keep ? '' : 'checked'}>
          ${keep ? '<span class="tag g" style="font-size:.7rem">建议保留</span>' : ''}
        </span>
        <span class="nm" title="${esc(it.name)}">${esc(it.name)}</span>
        <span class="sz">${esc(it.dir)} · ${esc(it.res || '—')} · ${fmt(it.size)}${it.star ? ' · ★' : ''}</span>
      </div>`;
    }).join('');
    return `<div class="planbox" style="border-top:1px solid var(--line2)">
      <div style="display:flex;gap:.5rem;align-items:center;margin-bottom:.35rem">
        <span style="flex:1;font-size:.88rem">${title} ${badge}</span>
        <button class="ghost sm" data-del="${gi}">删掉勾选的</button>
      </div>
      <div class="planlist">${rows}</div>
    </div>`;
  }).join('');

  box.querySelectorAll('button[data-del]').forEach((b) => {
    b.onclick = async () => {
      const gi = +b.dataset.del;
      const g = d.groups[gi];
      const ids = [...box.querySelectorAll(`input[data-g="${gi}"]:checked`)].map((x) => x.dataset.id);
      if (!ids.length) return toast('先勾要删的');
      if (ids.length >= g.items.length) return toast('一组至少留一条');
      const names = ids.map((id) => (g.items.find((x) => String(x.id) === String(id)) || {}).name).filter(Boolean);
      if (!confirm(`彻底删除这 ${ids.length} 条（不可恢复）？\n\n${names.join('\n')}`)) return;
      b.disabled = true; b.textContent = '删除中';
      const r = await api('POST', '/api/dup/clean', { ids, ack: true });
      if (!r.ok) toast('失败：' + r.msg);
      else if (r.count) toast(`删掉 ${r.count} 条，释放 ${fmt(r.freed || 0)}`);
      else {
        const why = (r.items || []).map((x) => x.why).filter(Boolean)[0]
          || (r.skipped || []).map((x) => x.why).filter(Boolean)[0] || '没有删除任何条目';
        toast('没删掉：' + why);
      }
      await loadDup(); loadLibrary(false);
    };
  });
}

$('#dupScan').onclick = async (e) => {
  const b = e.target;
  b.disabled = true; b.textContent = '扫描中';
  await loadDup();
  b.disabled = false; b.textContent = '扫一遍';
};

$('#dupAutoClean').onclick = async (e) => {
  const d = DUPS;
  if (!d || !d.ok) return toast('先扫一遍');
  const strong = (d.groups || []).filter((g) => g.level === 'strong');
  const ids = [];
  let waste = 0;
  strong.forEach((g) => {
    g.items.forEach((it) => { if (String(it.id) !== String(g.keep)) { ids.push(String(it.id)); waste += Number(it.size) || 0; } });
  });
  if (!ids.length) return toast('没有「同版本」重复可清');
  if (!confirm(`清掉 ${ids.length} 条同版本重复件，释放约 ${fmt(waste)}？\n（不同画质的不会被删，星标不动）`)) return;
  const b = e.target;
  b.disabled = true; b.textContent = '清理中';
  const r = await api('POST', '/api/dup/clean', { ids, ack: true });
  if (!r.ok) toast('失败：' + r.msg);
  else if (r.count) toast(`删掉 ${r.count} 条，释放 ${fmt(r.freed || 0)}`);
  else {
    const why = (r.items || []).map((x) => x.why).filter(Boolean)[0] || '没有删除任何条目';
    toast('没删掉：' + why);
  }
  b.disabled = false; b.textContent = '一键清理同版本重复';
  await loadDup(); loadLibrary(false);
};

function renderSubs() {  const el = $('#subs');
  if (!SUBS) return;
  const items = (SUBS.items || []).slice();
  $('#subHint').textContent = items.length ? `${items.length} 部在追 · 每 ${SUBS.intervalH || 6} 小时查一次` : '';
  $('#vnSub').textContent = items.length ? items.length : '';
  if (!items.length) {
    el.innerHTML = '<div class="empty">还没有订阅。在影视库里点某部剧的「订阅」按钮，或直接在上面输入剧名。</div>';
    return;
  }
  el.innerHTML = items.map((s) => {
    const eps = s.eps || 0;
    const pend = s.pending && Number(s.pending.eps) > eps ? Number(s.pending.eps) : 0;
    const task = s.task;
    let badge;
    if (task) badge = `<span class="tag w">下载中 ${task.percent}%</span>`;
    else if (pend) badge = `<span class="tag r">有新集 ${pend}</span>`;
    else if (!s.enabled) badge = `<span class="tag n">已暂停</span>`;
    else badge = `<span class="tag g">已最新</span>`;

    const canManage = s.canManage !== false;
    const mine = !!(s.ownerUid && window.ME_ID && String(s.ownerUid) === String(window.ME_ID));
    const ownerTag = `<span class="tag n" title="谁订阅的">${mine ? '我订阅的' : '订阅人：' + esc(s.ownerLabel || s.ownerName || '超级管理员')}</span>`;
    const acts = [];
    if (canManage) {
      if (pend && !task) acts.push(`<button class="sm" data-sact="grab" data-sid="${esc(s.id)}">下载第 ${pend} 集</button>`);
      acts.push(`<button class="sm ghost" data-sact="check" data-sid="${esc(s.id)}">检查</button>`);
      // 按钮写「点了会发生什么」，别只写一个状态词「自动」——容易以为点一下就会自动下载
      acts.push(`<button class="sm ghost" data-sact="mode" data-sid="${esc(s.id)}" title="${s.mode === 'auto' ? '现在是自动下载：发现新集直接下。点一下改成只提醒' : '现在是只提醒：发现新集等你点。点一下改成自动下载'}">${s.mode === 'auto' ? '改为仅提醒' : '开启自动下载'}</button>`);
      acts.push(`<button class="sm ghost" data-sact="resync" data-sid="${esc(s.id)}" title="重新统计库里已有的集数">↻</button>`);
      acts.push(`<button class="sm danger" data-sact="del" data-sid="${esc(s.id)}">取消</button>`);
    }

    const titleTxt = `${s.title}${s.year ? ' (' + s.year + ')' : ''}`;
    const sub2 = [s.dir, s.quality, s.folder].filter(Boolean).join(' · ');
    const modeTag = s.mode === 'auto'
      ? '<span class="tag g">自动下载</span>'
      : '<span class="tag n">仅提醒</span>';

    return `<div class="row srow">
      <div class="grow">
        <div class="t"><b>${esc(titleTxt)}</b> ${badge} ${modeTag} ${ownerTag}</div>
        <div class="m">
          <span>已有 <span class="eps">${eps}</span> 集</span>
          ${pend && s.pending.pick && s.pending.pick.size ? '<span class="tag w">包 ' + fmt(s.pending.pick.size) + '</span>' : ''}
          <span>${esc(agoTxt(s.lastCheck))}</span>
          ${sub2 ? '<span class="tag n">' + esc(sub2) + '</span>' : ''}
        </div>
        ${s.lastMsg ? '<div class="smsg">' + esc(s.lastMsg) + '</div>' : ''}
        ${canManage ? '' : `<div class="dtip sreadonly">只读：这条是「${esc(s.ownerLabel || s.ownerName || '超级管理员')}」订阅的，普通账号不能改，需管理员或超级管理员处理。</div>`}
      </div>
      <div class="sbtns">${acts.join('')}</div>
    </div>`;
  }).join('');

  el.querySelectorAll('button[data-sact]').forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.sid, act = b.dataset.sact;
      const s = (SUBS.items || []).find((x) => x.id === id);
      if (act === 'del') {
        if (!confirm(`取消订阅「${s ? s.title : ''}」？\n（库里已经下载的文件不会删）`)) return;
        const r = await api('POST', '/api/subs/remove', { id });
        toast(r.msg || ''); loadSubs(); return;
      }
      if (act === 'mode') {
        const mode = s && s.mode === 'auto' ? 'notify' : 'auto';
        await api('POST', '/api/subs/update', { id, mode });
        toast(mode === 'auto' ? '已开启自动下载：以后发现新集我直接下、自动入库，不用你再点' : '已改为仅提醒：发现新集先列出来，等你点「下载」');
        loadSubs(); return;
      }
      if (act === 'grab') {
        const pick = (s && s.pending && s.pending.pick) || {};
        const hi = s && s.pending ? s.pending.eps : 0;
        const lo = (s && s.eps ? s.eps : 0) + 1;
        const info = [
          pick.title ? '要下载的是：\n' + pick.title : '',
          pick.size ? '包大小 ' + fmt(pick.size) + ' · 共 ' + hi + ' 集' : '共 ' + hi + ' 集',
          '',
          `只会把第 ${lo}–${hi} 集改名搬进「${(s && s.folder) || (s && s.title) || ''}」，重复的集直接丢弃。`,
        ].filter(Boolean).join('\n');
        if (!confirm(info + '\n\n确认开始下载？')) return;
        b.disabled = true; b.textContent = '提交中…';
        const r = await api('POST', '/api/subs/grab', { id });
        toast(r.msg || '');
        loadSubs(); loadQueue(); return;
      }
      if (act === 'resync') {
        b.disabled = true;
        const r = await api('POST', '/api/subs/resync', { id });
        toast(r.ok ? '已重新统计：' + (r.item.eps || 0) + ' 集' : (r.msg || '失败'));
        loadSubs(); return;
      }
      if (act === 'check') {
        b.disabled = true; b.textContent = '检查中…';
        const r = await api('POST', '/api/subs/check', { id });
        toast((r.result && r.result.msg) || r.msg || '检查完成');
        loadSubs(); loadQueue();
      }
    };
  });
}

$('#subAdd').onclick = async () => {
  const q = $('#subq').value.trim();
  if (!q) { toast('先输入剧名'); return; }
  const btn = $('#subAdd');
  btn.disabled = true; btn.textContent = '订阅中…';
  try {
    let r = await api('POST', '/api/subs', { title: q });
    // 库里有同名的好几部（动画分篇章最常见），让用户自己选
    if (r.ok && r.needPick) {
      const pick = await pickBox({ title: `「${q}」在库里有 ${r.candidates.length} 个，选一个要追的`, items: r.candidates });
      if (!pick) { btn.disabled = false; btn.textContent = '＋ 订阅'; return; }
      r = await api('POST', '/api/subs', { title: q, folderCid: pick.cid, name: pick.name, dir: pick.dir });
    }
    if (r.ok) {
      $('#subq').value = '';
      toast((r.first && r.first.msg) || '已订阅，有新集会自动下载');
      loadSubs();
    } else toast(r.msg || '订阅失败');
  } catch (e) { toast('订阅失败：' + e.message); }
  btn.disabled = false; btn.textContent = '＋ 订阅';
};

$('#subq').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#subAdd').click(); });

$('#subInt').onchange = async (e) => {
  const h = Math.max(1, Math.min(72, Number(e.target.value) || 6));
  e.target.value = h;
  await saveSettings({ subIntervalH: h });
  toast('改为每 ' + h + ' 小时检查一次');
  loadSubs();
};

/* ---- 订阅追更：列表 / 更新日历 / 想看申请 三个子页 ---- */
var SUB_TAB = 'list';
function setSubTab(t) {
  if (!['list', 'cal', 'req'].includes(t)) t = 'list';
  SUB_TAB = t;
  $('#subTabs') && $('#subTabs').querySelectorAll('button[data-st]').forEach((b) => b.classList.toggle('on', b.dataset.st === t));
  paintTabPills();
  if ($('#subPaneList')) $('#subPaneList').hidden = t !== 'list';
  if ($('#subPaneCal')) $('#subPaneCal').hidden = t !== 'cal';
  if ($('#subPaneReq')) $('#subPaneReq').hidden = t !== 'req';
  replayPaneSwap(t === 'list' ? $('#subPaneList') : t === 'cal' ? $('#subPaneCal') : $('#subPaneReq'));
  if (t === 'cal') loadSubCalendar().catch(() => toast('日历读取失败'));
  if (t === 'req') loadRequests().catch(() => toast('想看清单读取失败'));
}
$('#subTabs') && ($('#subTabs').onclick = (e) => {
  const b = e.target.closest('button[data-st]');
  if (b) setSubTab(b.dataset.st);
});

function calBadge(s) {
  if (s === 'pending') return '缺集';
  if (s === 'stale') return '太久没查';
  if (s === 'off') return '已暂停';
  return '已追平';
}
function renderCalendar(r) {
  if (!$('#calSummary') || !$('#calList')) return;
  const sum = r.summary || {};
  $('#calSummary').textContent = '本周有更新 ' + (sum.updatedThisWeek || 0) + ' 部 · 缺 ' + (sum.missingEps || 0) + ' 集 · ' + (sum.stale || 0) + ' 部太久没查';
  const items = (r.items || []).slice().sort((a, b) => {
    const rank = { pending: 0, stale: 1, ok: 2, off: 3 };
    return (rank[a.state] ?? 9) - (rank[b.state] ?? 9) || String(a.title).localeCompare(String(b.title));
  });
  if (!items.length) { $('#calList').innerHTML = '<div class="empty">还没有订阅，先去「订阅列表」加一部</div>'; return; }
  $('#calList').innerHTML = items.map((x) => {
    const hist = (x.history || []).slice(0, 3).map((h) => `<div class="mini">${esc(h.atText || '')} · ${esc(h.type || '')} ${esc(h.msg || '')}</div>`).join('');
    return `<div class="calitem">
      <div class="rt">${esc(x.title)}${x.year ? ' (' + x.year + ')' : ''} <span class="reqbadge ${x.state === 'pending' ? 'pending' : x.state === 'ok' ? 'approved' : ''}">${calBadge(x.state)}</span></div>
      <div class="rm">已有 ${x.eps || 0} 集 / 查到第 ${x.latest || 0} 集${x.missing ? ' · 缺 ' + x.missing + ' 集' : ''} · ${esc(x.lastCheckText || '')}<br>${esc(x.lastMsg || '')}</div>
      ${hist || '<div class="mini">最近 7 天没有查到更新</div>'}
    </div>`;
  }).join('');
}
async function loadSubCalendar() {
  const r = await api('GET', '/api/subs/calendar');
  if (r && r.ok) renderCalendar(r);
}

/* ---- 想看清单：提交片名后自动进入每日推荐，系统自己找片下载 ---- */
const REQ_BADGE = { queued: '找片中', downloading: '正在下载', done: '已入库', expired: '已停止' };
function fmtReqTime(ms) {
  if (!ms) return '';
  return new Date(Number(ms)).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function renderRequests(r) {
  const box = $('#reqList');
  if (!box) return;
  const daily = r.daily || {};
  const sch = $('#reqSchedule');
  if (sch) {
    sch.className = 'want-note' + (daily.enabled === false ? ' warn' : '');
    sch.textContent = daily.enabled === false
      ? '每日推荐自动入库现在是关着的，清单会先记下，但系统不会自动找片；需要管理员到「每日推荐 → 规则设置」打开。'
      : `提交后自动进入每日推荐，系统每天 ${String(Number(daily.hour) >= 0 ? daily.hour : 5).padStart(2, '0')}:00 左右自动找一轮；没找到第二天接着找，最多等 30 天。`;
  }
  const items = r.items || [];
  const sum = $('#reqSummary');
  if (sum) {
    const active = items.filter((x) => x.status === 'queued' || x.status === 'downloading').length;
    const done = items.filter((x) => x.status === 'done').length;
    sum.textContent = items.length ? `${active} 部在找 · ${done} 部已入库` : '';
  }
  if (!items.length) {
    box.innerHTML = '<div class="want-empty"><b>清单还是空的</b><span>家里谁有想看的片，把片名写进上面，系统会替你去找。</span></div>';
    return;
  }
  box.innerHTML = items.map((x) => {
    const admin = !!r.admin;
    const active = x.status === 'queued' || x.status === 'downloading';
    const canRemove = admin || String(x.uid) === String((r.me && r.me.uid) || '');
    const label = x.statusLabel || REQ_BADGE[x.status] || x.status;
    const when = fmtReqTime(x.at);
    const meta = [x.name ? esc(x.name) : '', when].filter(Boolean).join(' · ');
    const bits = [];
    if (x.statusDetail) bits.push(`系统记录：${esc(x.statusDetail)}`);
    if (x.tries) bits.push(`已自动搜 ${x.tries} 次`);
    if (x.lastTry) bits.push(`上次找片 ${fmtReqTime(x.lastTry)}`);
    return `<div class="want-item ${esc(x.status)}">
      <div class="want-itemtop">
        <div class="want-title">${esc(x.title)}</div>
        <span class="want-badge ${esc(x.status)}">${esc(label)}</span>
      </div>
      <div class="want-status">${esc(x.statusNote || '')}</div>
      ${bits.length ? `<div class="want-detail">${bits.join(' · ')}</div>` : ''}
      <div class="want-itemfoot">
        <span class="want-from">${meta ? esc(meta) : '家里人提交'}</span>
        ${canRemove ? `<button class="ghost sm" data-rq="${esc(x.id)}" data-act="remove">${active ? '撤回' : '删除记录'}</button>` : ''}
      </div>
    </div>`;
  }).join('');
}
async function loadRequests() {
  const r = await api('GET', '/api/requests');
  if (r && r.ok) renderRequests(r);
  return r;
}
$('#reqAdd') && ($('#reqAdd').onclick = async () => {
  const title = ($('#reqTitle') && $('#reqTitle').value || '').trim();
  if (!title) return toast('先写片名');
  const b = $('#reqAdd'); const old = b.textContent;
  b.disabled = true; b.textContent = '提交中…';
  const r = await api('POST', '/api/requests', { title }).catch((e) => ({ ok: false, msg: e.message }));
  b.disabled = false; b.textContent = old;
  if (!r || !r.ok) return toast((r && r.msg) || '提交失败');
  $('#reqTitle').value = '';
  toast(r.msg || '已加入每日推荐，系统会自己找片下载');
  loadRequests();
});
$('#reqTitle') && $('#reqTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#reqAdd').click(); });
$('#reqList') && ($('#reqList').onclick = async (e) => {
  const b = e.target.closest('button[data-rq]');
  if (!b) return;
  const id = b.dataset.rq;
  const isActive = b.textContent.trim() === '撤回';
  if (!confirm(isActive ? '撤回后系统不再专门为这部找片，确定撤回？' : '确定删除这条记录？')) return;
  const r = await api('POST', '/api/requests/remove', { id }).catch((x) => ({ ok: false, msg: x.message }));
  if (!r || !r.ok) return toast((r && r.msg) || '删除失败');
  toast(isActive ? '已撤回' : '已删除记录'); loadRequests();
});

/* ---- 工具：运行统计 + 缺字幕 ---- */
let STATS_DATA = null;
function fmtAt(ms) {
  if (!ms) return '—';
  return new Date(Number(ms)).toLocaleString('zh-CN', { hour12: false });
}
function renderStats(r) {
  STATS_DATA = r;
  const t = r.today || {};
  if ($('#statsAt')) $('#statsAt').textContent = '更新于 ' + fmtAt(r.at);
  if ($('#statsSummary')) {
    $('#statsSummary').innerHTML = `
      <div class="statcard"><b>${t.plays || 0}</b><span>今天播放</span></div>
      <div class="statcard"><b>${t.completions || 0}</b><span>今天看完</span></div>
      <div class="statcard"><b>${t.stalls || 0}</b><span>今天卡顿</span></div>
      <div class="statcard"><b>${t.accounts || 0}</b><span>今天有人看</span></div>
      <div class="statcard"><b>${(r.downloads && r.downloads.failed) || 0}</b><span>下载失败</span></div>
      <div class="statcard"><b>${r.security24h || 0}</b><span>24h 安全事件</span></div>`;
  }
  const box = $('#statsAccounts');
  if (box) {
    const rows = (r.accounts || []).slice(0, 10);
    box.innerHTML = rows.length ? rows.map((x) => `<div class="calitem">
      <div class="rt">${esc(x.name || x.uid)} <span class="reqbadge">${esc(x.role || 'member')}</span></div>
      <div class="rm">今天 ${x.today || 0} 次 · 看完 ${x.done || 0} 次 · 最近 ${esc(x.lastTitle || '—')} ${x.lastPercent ? '· ' + x.lastPercent + '%' : ''}<br>${esc(fmtAt(x.lastAt))}</div>
    </div>`).join('') : '<div class="empty">还没有观看记录</div>';
  }
}
async function loadStats() {
  if (!window.IS_ADMIN) return;
  try {
    const r = await api('GET', '/api/stats/dashboard');
    if (r && r.ok) renderStats(r);
  } catch (e) { if ($('#statsSummary')) $('#statsSummary').textContent = '读取失败'; }
}

// 搜索源健康：只展示观测结果，不参与搜索过滤、不冷却、不剔除任何源。
async function loadSourceHealth() {
  const box = $('#srcHealth');
  if (!box) return;
  try {
    const r = await api('GET', '/api/search/source-health', null, { timeoutMs: 8000, noRetry: true, quiet: true });
    if (!r || !r.ok) { box.textContent = '读取失败'; return; }
    const items = r.items || [];
    if (!items.length) {
      box.innerHTML = '<div class="empty">还没有源请求记录，搜一次片后这里会更新</div>';
      return;
    }
    box.innerHTML = items.map((x) => {
      const ok = Number(x.ok) || 0, empty = Number(x.empty) || 0, fail = Number(x.fail) || 0;
      const state = x.lastOk === true ? (empty > ok ? '最近回空' : '最近正常') : (x.lastAt ? '最近失败/超时' : '还没请求');
      return `<div class="statcard" title="${esc(x.lastErr || '')}">
        <b>${esc(state)}</b><span>${esc(x.name || '源')} · ${Number(x.lastMs) || 0}ms</span>
        <span style="font-size:.78rem;color:var(--sub)">成功 ${ok} · 空 ${empty} · 失败 ${fail}</span>
      </div>`;
    }).join('');
  } catch (e) { box.textContent = '读取失败'; }
}
$('#srcHealthRefresh') && ($('#srcHealthRefresh').onclick = () => loadSourceHealth());

let SUBMISS = null;
function renderSubMissing() {
  const st = $('#subScanState');
  const box = $('#subMissing');
  if (!box) return;
  const r = SUBMISS || {};
  if (st) st.textContent = r.running ? '扫描中…' : (r.at ? '上次扫描 ' + fmtAt(r.at) : '还没扫过');
  const items = (r.items || []).slice(0, 30);
  if (!items.length) { box.innerHTML = '<div class="empty">' + (r.at ? '没有发现缺字幕的条目，或者已经补完了' : '点上面的「扫一遍缺字幕」开始') + '</div>'; return; }
  box.innerHTML = items.map((x, i) => `<div class="calitem">
    <div class="rt">${esc(x.title)}</div>
    <div class="rm">${esc(x.name)} · ${(Number(x.size) || 0) / 1024 ** 2 > 1 ? ((Number(x.size) / 1024 ** 2).toFixed(0) + ' MB') : (Number(x.size) / 1024).toFixed(0) + ' KB'}</div>
    <div class="row2" style="margin-top:.3rem"><button class="ghost sm" data-sm="${i}">找字幕</button></div>
  </div>`).join('') + ((r.items || []).length > 30 ? `<div class="dtip">还有 ${r.items.length - 30} 条没显示，先补前面的。</div>` : '');
}
async function loadSubMissing() {
  if (!window.IS_ADMIN) return;
  try {
    SUBMISS = await api('GET', '/api/subtitle/missing');
    renderSubMissing();
  } catch (e) { if ($('#subMissing')) $('#subMissing').textContent = '读取失败'; }
}
async function pollSubScan(n) {
  const s = await api('GET', '/api/subtitle/status').catch(() => null);
  if (s) { SUBMISS = { ...(SUBMISS || {}), ...s }; renderSubMissing(); }
  if (s && s.running && n < 90) return setTimeout(() => pollSubScan(n + 1), 4000);
  await loadSubMissing();
}
$('#subScan') && ($('#subScan').onclick = async () => {
  if (!confirm('扫一遍缺字幕？\n会逐条列 115 目录，条目多时可能要几分钟；只读目录，不动文件。')) return;
  const b = $('#subScan'); const old = b.textContent;
  b.disabled = true; b.textContent = '启动中…';
  const r = await api('POST', '/api/subtitle/scan', { limit: 60 }).catch((e) => ({ ok: false, msg: e.message }));
  b.disabled = false; b.textContent = old;
  if (!r || !r.ok) return toast((r && r.msg) || '启动失败');
  toast('开始扫了，页面可以先去干别的');
  if ($('#subScanState')) $('#subScanState').textContent = '扫描中…';
  pollSubScan(0);
});
$('#subScanRefresh') && ($('#subScanRefresh').onclick = () => loadSubMissing());
$('#subMissing') && ($('#subMissing').onclick = async (e) => {
  const b = e.target.closest('button[data-sm]');
  if (!b) return;
  const item = SUBMISS && SUBMISS.items && SUBMISS.items[Number(b.dataset.sm)];
  if (!item) return;
  const old = b.textContent; b.disabled = true; b.textContent = '找…';
  const r = await api('POST', '/api/subtitle/find', { item }).catch((x) => ({ ok: false, msg: x.message }));
  b.disabled = false; b.textContent = old;
  if (!r || !r.ok) return toast((r && r.msg) || '搜索失败');
  if (!r.items || !r.items.length) return toast(r.msg || '没找到同名字幕');
  const pick = await pickBox({ title: '给「' + (item.name || item.title) + '」选字幕', items: r.items.map((x) => ({ ...x, dir: x.score >= 8 ? '匹配' : '候选' })) });
  if (!pick) return;
  if (!confirm('把「' + pick.name + '」复制到视频所在目录？\n只复制，不删除原文件。')) return;
  const a = await api('POST', '/api/subtitle/attach', { videoCid: item.cid, subId: pick.id }).catch((x) => ({ ok: false, msg: x.message }));
  if (!a || !a.ok) return toast((a && a.msg) || '复制失败');
  toast('已复制到视频目录，下次播放就能选这条字幕');
  if (SUBMISS && SUBMISS.items) SUBMISS.items = SUBMISS.items.filter((x) => x.pc !== item.pc);
  renderSubMissing();
});
async function loadTools() {
  await Promise.allSettled([loadStats(), loadSubMissing(), loadSourceHealth()]);
}

$('#subCheckAll').onclick = async () => {
  const btn = $('#subCheckAll');
  if (!SUBS || !(SUBS.items || []).length) { toast('还没有订阅'); return; }
  btn.disabled = true; btn.textContent = '检查中…';
  try {
    const r = await api('POST', '/api/subs/check', {});
    const n = (r.items || []).filter((x) => x.newEps > 0).length;
    toast(r.checked ? `检查了 ${r.checked} 部` + (n ? `，${n} 部有新集` : '，都还是最新的') : (r.msg || '没有可检查的订阅'));
    loadSubs(); loadQueue();
  } catch (e) { toast('检查失败：' + e.message); }
  btn.disabled = false; btn.textContent = '全部检查';
};

/* ---------------- 云下载待归档 ---------------- */
async function loadCloudPending() {
  try {
    const r = await api('GET', '/api/cloud/pending');
    const list = (r.items || []).filter((x) => x.likely);
    if (!r.ok || !list.length) { $('#cloudBar').innerHTML = ''; return; }
    $('#cloudBar').innerHTML = `<div class="toolbar" style="background:var(--warn-soft)">
      <span style="flex:1;font-size:.85rem;color:var(--warn)">云下载里还有 ${list.length} 项没归档：
        ${esc(list.slice(0, 2).map((x) => x.name.slice(0, 24)).join('、'))}${list.length > 2 ? ' 等' : ''}</span>
      <button class="sm" id="doCloud">一键归档</button>
    </div>`;
    $('#doCloud').onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = '处理中';
      const rr = await api('POST', '/api/cloud/settle');
      const sk = rr.skipped && rr.skipped.length ? `，跳过 ${rr.skipped.length} 项非影视文件` : '';
      toast(rr.ok ? `已归档 ${rr.done} 项${sk}` : '失败：' + rr.msg);
      loadCloudPending(); loadLibrary(false); loadQueue();
    };
  } catch (e) { /* 忽略 */ }
}

/* ---------------- 事件 ---------------- */
// 全站只用一个搜索框：在影视库里输入即筛库，在找片里回车搜全网
function syncSearchBar() {
  const v = document.body.dataset.v;
  const bar = document.querySelector('.search');
  if (!bar) return;
  // 「追更」有自己的订阅框，「我的」不需要搜索，都收起来
  if (v === 'sub' || v === 'me') { bar.style.display = 'none'; return; }
  bar.style.display = '';
  const inLib = v === 'lib';
  const narrow = innerWidth <= 640;
  const q = $('#q');
  if (inLib) {
    q.placeholder = narrow ? '搜片名，输入即筛选' : '在影视库里找片名…（输入即筛选）';
    $('#go').style.display = 'none';        // 输入就筛了，不用再点一下「筛选」
    $('#goWeb').style.display = '';         // 库里没有 → 去网上找
    $('#best').style.display = 'none';
  } else {
    q.placeholder = narrow ? '搜片名，例如：流浪地球' : '输入片名，例如：流浪地球 / 沙丘 / 奥本海默';
    $('#go').style.display = '';
    $('#go').textContent = '搜索';
    $('#goWeb').style.display = 'none';
    $('#best').style.display = '';
  }
  // 手机端把「自动挑最佳版本」收成短标签，搜索框和两个按钮才能在一行里放下
  $('#best').textContent = narrow ? '挑最佳版本' : '自动挑最佳版本';
}
function submitSearch() {
  curZy = '';
  const q = ($('#q').value || '').trim();
  const v = document.body.dataset.v;
  if (!q) { toast('先输入片名'); return; }
  if (v === 'lib') {
    // 在影视库按回车 = 认为库里筛不到，直接跳到「找片」去全网搜（不再只是原地过滤）
    libQ = q;
    libLimit = 80;
    curZy = '';
    switchView('find', false);
    setFindTab('search');
    doSearch(q);
    return;
  }
  switchView('find', false);
  setFindTab('search');
  doSearch(q);
}

$('#go').onclick = submitSearch;
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) submitSearch(); });
window.addEventListener('resize', () => { try { syncSearchBar(); } catch (e) { /* 忽略 */ } }, { passive: true });
// 不管当前在哪，强制去资源站搜
$('#goWeb').onclick = () => {
  const q = ($('#q').value || '').trim();
  if (!q) { toast('先输入片名'); return; }
  curZy = '';
  switchView('find', false);
  setFindTab('search');
  $('#q').value = q;
  doSearch(q);
};
$('#refreshQ').onclick = () => { loadQueue(); toast('已刷新'); };
// 队列页开着就自动轮询：以前只在切页时拉一次，115 已经下完了这边还停在旧状态
setInterval(() => {
  try {
    if (document.body.dataset.v === 'find' && !document.hidden) loadQueue();
  } catch (e) { /* 忽略 */ }
}, 8000);
$('#refreshL').onclick = () => { loadLibrary(true); };
// 海报墙 / 列表切换
function syncViewBtn() {
  const b = $('#libView');
  if (!b) return;
  b.textContent = window.libView === 'grid' ? '☰ 列表' : '▦ 海报墙';
}
$('#libView').onclick = () => {
  window.libView = window.libView === 'grid' ? 'list' : 'grid';
  try { localStorage.setItem('wb-libview', window.libView); } catch (e) { /* 忽略 */ }
  syncViewBtn();
  libLimit = 80;
  renderLibraryAnimated();
};
syncViewBtn();

// 播放器按钮
$('#pClose').onclick = closePlayer;
$('#player').addEventListener('click', (e) => { if (e.target.id === 'player') closePlayer(); });

// 详情页
$('#dClose').onclick = closeDetail;
$('#detail').addEventListener('click', (e) => { if (e.target.id === 'detail') closeDetail(); });
$('#dPlay').onclick = () => {
  const c = dCur;
  if (!c) return;
  // 资料还没回来时先按库里的数据判一次（库里有的片不该因为豆瓣慢就点不动）
  if (c.inLib === null) {
    c.inLib = !!(((LIB && LIB.items) || []).find((x) => String(x.id) === String(c.id)));
  }
  // 库里没有这份文件：走「入库并播」，别再拿作品 id 去假播放（只会报打不开）
  if (c.inLib === false) {
    if (!c.src) { toast('库里没有这部片，当前搜索结果里也没找到能入库的资源'); return; }
    quickPlay(c.src, $('#dPlay'));
    return;
  }
  // 作品 id 和文件 id 不一致、但同名资源已经在库里：直接播库里那份
  if (c.libHit && c.libHit.id) {
    playItem(c.libHit.id, c.libHit.dir, c.libHit.name, { fromDetail: true });
    posterExpandToPlayer();
    return;
  }
  // 从详情去播放：不收起详情，播放器黑底淡入盖在详情上面；
  // 关掉播放器时详情原样还在下面，返回键就回到这一层。
  playItem(c.id, c.dir, c.name, { fromDetail: true });
  posterExpandToPlayer();
};
$('#dStar').onclick = async () => {
  if (!dCur) return;
  if ($('#dStar').getAttribute('aria-disabled') === '1') { toast('这部片还没入库，入库后才能收藏'); return; }
  const on = $('#dStar').dataset.on !== '1';
  const r = await api('POST', '/api/star', { id: dCur.id, name: dCur.name, dir: dCur.dir, on });
  if (r.ok) {
    $('#dStar').dataset.on = on ? '1' : '0';
    $('#dStar').textContent = on ? '★ 已收藏' : '☆ 收藏';
    const it = ((LIB && LIB.items) || []).find((x) => String(x.id) === String(dCur.id));
    if (it) it.star = on;
    const b = DETAIL_BUNDLE.get(detailKey(dCur.id, dCur.dir));
    if (b && b.detail && b.detail.item) b.detail.item.star = on;
    renderLibrary(true);
    toast(on ? '已收藏（不会被自动清理）' : '已取消收藏');
  } else toast(r.msg || '操作失败');
};
document.addEventListener('keydown', (e) => {
  if (!$('#player').classList.contains('on')) return;
  const tag = (e.target && e.target.tagName) || '';
  if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
  if (e.key === 'Escape') { closePlayer(); return; }
  // ← / → 切上一集、下一集（不是快退，快退用进度条）
  if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && e.altKey)) { if (playEp(-1)) e.preventDefault(); }
  if (e.key === 'PageDown' || (e.key === 'ArrowRight' && e.altKey)) { if (playEp(1)) e.preventDefault(); }
});
$('#tabs').addEventListener('click', (e) => {
  const t = e.target.closest('.tab'); if (!t) return;
  const prevFilter = libFilter;
  $('#tabs').querySelectorAll('.tab').forEach((x) => x.classList.remove('on'));
  t.classList.add('on');
  paintTabPills();
  libFilter = t.dataset.f; libLimit = 80;
  try { localStorage.setItem('wb-libfilter', libFilter); } catch (e) { /* 忽略 */ }
  // 换分类就把多选清掉，免得「已选」跨分类沿用、点彻底删删错东西
  libSel.clear();
  const tbox = $('#trashBox'); if (tbox) tbox.innerHTML = '';
  // 时间筛选按「入库时间」算，回收站里条目大都很老，留着会显得空，进去就归零
  if (libFilter === '__trash' && timeFilter !== 'all') {
    timeFilter = 'all';
    $('#toolbar').querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x.dataset.t === 'all'));
  }
  renderLibrary();
  paintTabPill($('#toolbar'));
  if (prevFilter !== libFilter) replayLibSwap();
});
// 启动时把「上次看的分类」点亮（电影 / 剧集 / 动画 / 4K / 收藏 …），刷新不再跳回全部
(() => {
  const tabs = $('#tabs');
  if (!tabs) return;
  tabs.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', String(t.dataset.f) === libFilter));
  paintTabPills(true);
})();
// 筛选下拉
const FILTER_HANDLERS = {
  fRegion: (v) => { fRegion = v; },
  fYear: (v) => { fYear = v; },
  fType: (v) => { fType = v; },
  fRate: (v) => { fRate = v; },
  fSort: (v) => { fSort = v; },
};
Object.keys(FILTER_HANDLERS).forEach((id) => {
  const el = $('#' + id);
  if (el) el.onchange = () => { FILTER_HANDLERS[id](el.value); renderLibraryAnimated(); };
});

// 自绘下拉：原生 select 只做数据源，点击后弹我们自己的菜单（有弹簧动画、深色样式）
function syncSelWraps() {
  document.querySelectorAll('.selwrap').forEach((w) => {
    const sel = w.querySelector('select');
    const btn = w.querySelector('.selbtn');
    const menu = w.querySelector('.selmenu');
    if (!sel || !btn || !menu) return;
    const opt = sel.options[sel.selectedIndex];
    const txt = btn.querySelector('.seltxt');
    if (txt) txt.textContent = opt ? opt.textContent.trim() : '';
    const on = !!(sel.classList.contains('on') || (sel.value && sel.value !== 'all' && sel.value !== 'time'));
    btn.classList.toggle('on', on);
    menu.querySelectorAll('button[data-v]').forEach((b) => b.classList.toggle('on', b.dataset.v === sel.value));
  });
}
function closeSelWraps(except) {
  document.querySelectorAll('.selwrap.open').forEach((w) => {
    if (w === except) return;
    w.classList.remove('open');
    const b = w.querySelector('.selbtn');
    if (b) b.setAttribute('aria-expanded', 'false');
  });
}
function initSelWraps() {
  document.querySelectorAll('.selwrap').forEach((w) => {
    if (w.dataset.ready) return;
    w.dataset.ready = '1';
    const sel = w.querySelector('select');
    if (!sel) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'selbtn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = '<span class="seltxt"></span><span class="selcar">▾</span>';
    const menu = document.createElement('div');
    menu.className = 'selmenu';
    menu.setAttribute('role', 'listbox');
    menu.innerHTML = [...sel.options].map((o) => `<button type="button" role="option" data-v="${esc(o.value)}">${esc(o.textContent)}</button>`).join('');
    w.appendChild(btn);
    w.appendChild(menu);
    btn.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      const open = w.classList.contains('open');
      closeSelWraps(w);
      w.classList.toggle('open', !open);
      btn.setAttribute('aria-expanded', String(!open));
    };
    menu.onclick = (e) => {
      const it = e.target.closest('button[data-v]');
      if (!it) return;
      e.preventDefault(); e.stopPropagation();
      sel.value = it.dataset.v;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      w.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      syncSelWraps();
    };
    syncSelWraps();
  });
  document.addEventListener('click', () => closeSelWraps());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSelWraps(); });
}
initSelWraps();
$('#fClear').onclick = () => clearAllFilters();

$('#toolbar').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c) return;
  $('#toolbar').querySelectorAll('.chip').forEach((x) => x.classList.remove('on'));
  c.classList.add('on'); timeFilter = c.dataset.t; renderLibraryAnimated();
  paintTabPill($('#toolbar'));
});
// 手机端筛选收起/展开。桌面端这个按钮由 CSS 隐藏，三行筛选仍然常驻。
const libFilterBtn = $('#libFilterBtn');
// 把筛选按钮挪进影视库标题行：手机上不再单独占一整行，且仍在标题右侧一眼可见。
{
  const libActs = document.querySelector('#card-lib .h2acts');
  const libFBox = $('#libFilterBox');
  if (libFilterBtn && libActs && libFBox) {
    libActs.insertBefore(libFilterBtn, libActs.firstChild);
    libFBox.remove();
  }
}
if (libFilterBtn) libFilterBtn.onclick = () => {
  const open = document.body.classList.toggle('lib-filter-open');
  libFilterBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) paintTabPill($('#toolbar'));
};
let libqT;
// 顶部这一个是全站唯一搜索框：影视库里输入即筛选，找片区回车才搜全网
$('#q').addEventListener('input', (e) => {
  const clr = $('#qClear');
  if (clr) clr.style.display = e.target.value ? '' : 'none';
  if (document.body.dataset.v !== 'lib') return;
  clearTimeout(libqT);
  libqT = setTimeout(() => {
    libQ = e.target.value.trim();
    libLimit = 80;
    renderLibraryAnimated();
  }, 250);
});
// 一键清空：清完把 input 事件再派发一次，影视库的筛选和找片的状态都能跟着刷新
if ($('#qClear')) $('#qClear').onclick = () => {
  const el = $('#q');
  el.value = '';
  $('#qClear').style.display = 'none';
  el.focus();
  if (document.body.dataset.v === 'find') {
    // 在找片页清空搜索：把上一轮的结果/筛选/翻页一起清掉，不然会留着一屏旧结果让人以为还在搜
    lastQuery = '';
    SEARCH_PAGES = []; searchPage = 1; searchNoMore = false; searchTotalPages = 0;
    if ($('#resCount')) $('#resCount').textContent = '';
    if ($('#notes')) $('#notes').textContent = '';
    if ($('#fbar')) $('#fbar').innerHTML = '';
    if ($('#fixbar')) { $('#fixbar').style.display = 'none'; $('#fixbar').innerHTML = ''; }
    if (typeof renderSearchIdle === 'function') renderSearchIdle();
    return;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

/* ---------------- 「我的」页快捷入口 ---------------- */
$('#meSettings').onclick = () => openSet();
$('#meScrape').onclick = () => {
  switchView('me', false);
  setTimeout(() => { const el = $('#card-me-tool'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
};
$('#meQueue').onclick = () => {
  switchView('find', false);
  setFindTab('queue', { noScroll: true });
  setTimeout(() => { const el = $('#card-queue'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 120);
};
$('#meSecurity').onclick = () => { openSet(); setSec('acct'); };
// 登录：没登录去登录页；已登录直接退出，退出后就能换账号
$('#meLogin').onclick = async () => {
  const logged = !!ME_ROLE && ME_ROLE !== 'guest';
  if (logged) {
    if (!confirm('退出登录？退出后可以用另一个账号登录。')) return;
    await api('POST', '/api/auth/logout').catch(() => {});
    hubTokenClear();
    location.href = '/login.html';
    return;
  }
  const next = '/#view=me';
  location.href = '/login.html?next=' + encodeURIComponent(next);
};
// 账号管理：直接拉开设置抽屉的「安全 / 用户」那一组，并滚到账号列表
$('#meAccounts').onclick = () => {
  openSet();
  setSec('acct', '#secUsers');
};
// 「每日热门」「追更」的设置卡本身在找片/追更页，这里给个直达按钮，省得找不到
$('#meDailySet').onclick = () => {
  switchView('find', false);
  setFindTab('daily', { noScroll: true });
  setDailySub('rules');
  setTimeout(() => { const el = $('#card-daily'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 120);
};
$('#meSubSet').onclick = () => {
  switchView('sub', false);
  setTimeout(() => { const el = $('#subInt'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 120);
};
// 筛选条现在是常驻的（排序 / 地区 / 年份 / 类型 / 评分都在明面上），不再有折叠按钮
$('#meRecentClear').onclick = async () => {
  if (!confirm('清空你自己这个账号的全部观看记录？\n其他人的记录不会受影响。')) return;
  RECENT = [];
  saveRecentLocal([]);
  renderContinueRow(); renderRecentFull();
  await api('POST', '/api/progress', { recent: [] }).catch(() => {});
  toast('已清空');
};

// 记住 tab 原始文字（后面要拼数量）
document.querySelectorAll('#tabs .tab').forEach((t) => { t.dataset.base = t.textContent.trim(); });
renderRecent();
// 顶栏吸顶：滚动后加玻璃底和阴影；高度同步给顶部提示条和滚动定位，避免被盖住
const appHeader = document.querySelector('.wrap > header');
function syncHeaderH() {
  if (appHeader) document.documentElement.style.setProperty('--hdr-h', appHeader.offsetHeight + 'px');
}
syncHeaderH();
window.addEventListener('resize', syncHeaderH, { passive: true });
if (appHeader && 'ResizeObserver' in window) new ResizeObserver(syncHeaderH).observe(appHeader);
window.addEventListener('scroll', () => { if (appHeader) appHeader.classList.toggle('stuck', window.scrollY > 6); }, { passive: true });

/* 手机上往下翻，顶栏让位、多露两行海报；往回翻一格立刻回来。
   只在窄屏做，电脑端顶栏一直吸着（鼠标用户要靠它切分区）。 */
(function headerAutoHide() {
  if (!appHeader) return;
  const narrow = window.matchMedia('(max-width: 820px)');
  let lastY = window.scrollY;
  let ticking = false;
  const reset = () => { appHeader.classList.remove('hdr-hide'); lastY = window.scrollY; };
  window.addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      if (!narrow.matches || document.body.classList.contains('ov-lock')) { appHeader.classList.remove('hdr-hide'); lastY = window.scrollY; return; }
      const y = window.scrollY;
      const dy = y - lastY;
      if (y < 80) appHeader.classList.remove('hdr-hide');           // 到顶就露出来
      else if (dy > 12) appHeader.classList.add('hdr-hide');        // 往下翻：收起
      else if (dy < -8) appHeader.classList.remove('hdr-hide');     // 往回翻一点：立刻回来
      lastY = y;
    });
  }, { passive: true });
  narrow.addEventListener && narrow.addEventListener('change', reset);
  // 抽屉/详情/面板打开时别再收着，免得上面少一截
  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('#setBtn,#tsBtn,#notifBtn')) reset();
  }, true);
})();

/* ---------------- 主动下载悬浮泡泡 ----------------
   只有当前账号自己点的下载（入库 / 转存 / 入库并播 / 自动挑最佳）才会出现；
   系统自动下载（每日推荐、追更等）没有主动标记，不会混进来。
   进度用泡泡水位 + 圆环显示；全部完成后爆炸打勾再自动收起；失败变红，点一下跳到下载列表。
   手机长按约 0.3 秒进入拖动，电脑按住拖就行；位置按账号存服务端，刷新/下次打开还在。 */
const DLB = {
  uid: '', items: [], active: [], failed: [], done: [], keepDone: new Map(),
  pendingDoneIds: [], ackedDone: new Set(), ackedFail: new Set(),
  rx: 1, ry: 1, x: 0, y: 0,
  timer: null, doneTimer: null, okTimer: null, reqSeq: 0, busy: false, again: false,
  dragging: false, press: null, suppressClick: false, doneAnimating: false,
  lastDoneCount: 0, failNotified: new Set(), tipShown: {},
};
const DLB_SIZE = 60;
const DLB_CIRC = 2 * Math.PI * 26;

function dlbCacheKey(uid) { return 'wb-dlb-pos:' + String(uid || 'local'); }

function dlbDefaultPos() {
  // 手机默认落在右下、但抬高到提示条上方，避免刚出现/失败提示把泡泡盖住；电脑默认贴右下角
  const narrow = window.matchMedia('(max-width:820px)').matches;
  return { rx: 1, ry: narrow ? 0.84 : 1 };
}

function dlbBounds() {
  const vw = Math.max(320, window.innerWidth || 360);
  const vh = Math.max(320, window.innerHeight || 640);
  const narrow = window.matchMedia('(max-width:820px)').matches;
  const vnav = document.querySelector('.vnav');
  let navH = 0;
  if (narrow && vnav) {
    const cs = getComputedStyle(vnav);
    if (cs.position === 'fixed') {
      const r = vnav.getBoundingClientRect();
      navH = Math.max(44, Math.round(r.height || 0));
    }
  }
  const mx = narrow ? 12 : 20;
  const minY = 12;
  const bottomReserve = narrow ? (navH || 58) + 12 : 20;
  return {
    minX: mx,
    maxX: Math.max(mx, vw - DLB_SIZE - mx),
    minY,
    maxY: Math.max(minY, vh - DLB_SIZE - bottomReserve),
  };
}

function dlbPlace() {
  const el = $('#dlb'); if (!el) return;
  const b = dlbBounds();
  const rx = Math.max(0, Math.min(1, Number(DLB.rx) || 0));
  const ry = Math.max(0, Math.min(1, Number(DLB.ry) || 0));
  DLB.rx = rx; DLB.ry = ry;
  DLB.x = b.minX + rx * (b.maxX - b.minX);
  DLB.y = b.minY + ry * (b.maxY - b.minY);
  el.style.transform = 'translate3d(' + DLB.x.toFixed(1) + 'px,' + DLB.y.toFixed(1) + 'px,0)';
}

function dlbClampViewport() {
  const el = $('#dlb'); if (!el || !el.classList.contains('on') || DLB.dragging) return;
  const b = dlbBounds();
  DLB.x = Math.max(b.minX, Math.min(b.maxX, Number(DLB.x) || 0));
  DLB.y = Math.max(b.minY, Math.min(b.maxY, Number(DLB.y) || 0));
  el.style.transform = 'translate3d(' + DLB.x.toFixed(1) + 'px,' + DLB.y.toFixed(1) + 'px,0)';
}

function dlbMaybeHint(uid) {
  const k = String(uid || 'local');
  if (DLB.tipShown[k]) return;
  DLB.tipShown[k] = true;
  try { if (localStorage.getItem('wb-dlb-tip:' + k)) return; localStorage.setItem('wb-dlb-tip:' + k, '1'); } catch (e) {}
  try { toast('点泡泡看下载进度，按住泡泡可拖动位置', { duration: 3600 }); } catch (e) {}
}

function dlbShow() {
  const el = $('#dlb'); if (!el) return;
  if (!el.classList.contains('on')) {
    el.hidden = false;
    el.classList.add('on');
    dlbPlace();
    dlbMaybeHint(DLB.uid);
  } else if (el.hidden) {
    el.hidden = false;
  }
}

function dlbHide() {
  const el = $('#dlb'); if (!el) return;
  clearTimeout(DLB.okTimer);
  el.hidden = true;
  el.classList.remove('on', 'is-active', 'is-fail', 'is-done', 'has-fail', 'dlb-okpulse', 'drag');
  document.body.classList.remove('dlb-dragging');
  DLB.dragging = false;
  DLB.press = null;
}

function dlbAllDone() {
  const m = new Map(DLB.keepDone || []);
  (DLB.done || []).forEach((x) => m.set(x.id, x));
  (DLB.pendingDoneIds || []).forEach((id) => { if (!m.has(id)) m.set(id, { id, percent: 100, title: '' }); });
  return Array.from(m.values());
}

function dlbNotifyFails(failed) {
  if (!failed || !failed.length) return;
  const fresh = failed.filter((x) => {
    const k = String(x.id) + ':' + String(Number(x.failedAt) || 0);
    if (DLB.failNotified.has(k)) return false;
    DLB.failNotified.add(k);
    return true;
  });
  if (!fresh.length) return;
  const first = fresh[0] || {};
  const more = fresh.length > 1 ? ' 等 ' + fresh.length + ' 个' : '';
  try { toast('下载失败：' + (first.title || '任务') + more + '，点悬浮泡泡看详情', { kind: 'bad', duration: 4500 }); } catch (e) {}
}

function dlbPulseOk() {
  const el = $('#dlb'); if (!el || el.classList.contains('is-done') || el.classList.contains('is-fail')) return;
  el.classList.remove('dlb-okpulse');
  void el.offsetWidth;
  el.classList.add('dlb-okpulse');
  clearTimeout(DLB.okTimer);
  DLB.okTimer = setTimeout(() => { try { el.classList.remove('dlb-okpulse'); } catch (e) {} }, 700);
}

function dlbPlayDone(doneAll) {
  if (!doneAll || !doneAll.length) return;
  const el = $('#dlb'); if (!el) return;
  if (DLB.doneAnimating) return;
  DLB.doneAnimating = true;
  const ids = doneAll.map((x) => String(x.id));
  DLB.pendingDoneIds = ids;
  clearTimeout(DLB.doneTimer);
  dlbShow();
  el.classList.remove('is-active', 'is-fail', 'has-fail', 'dlb-okpulse', 'drag');
  el.classList.remove('is-done');
  void el.offsetWidth;   // 重启打勾/爆炸动效
  el.classList.add('is-done');
  const badge = $('#dlbBadge');
  if (badge) {
    if (doneAll.length > 1) { badge.hidden = false; badge.textContent = String(doneAll.length); }
    else badge.hidden = true;
  }
  const prog = $('#dlbProg'), liquid = $('#dlbLiquid');
  if (prog) prog.style.strokeDashoffset = '0';
  if (liquid) { liquid.style.height = '100%'; liquid.style.opacity = '1'; }
  const btn = $('#dlbBtn');
  if (btn) { btn.setAttribute('aria-label', '下载完成'); btn.title = '下载完成'; }
  DLB.doneTimer = setTimeout(() => {
    DLB.doneAnimating = false;
    ids.forEach((id) => DLB.ackedDone.add(id));
    DLB.keepDone.clear();
    DLB.done = []; DLB.active = []; DLB.failed = [];
    DLB.pendingDoneIds = [];
    DLB.lastDoneCount = 0;
    try { api('POST', '/api/dl-bubble/ack', { ids, kind: 'done' }).catch(() => {}); } catch (e) {}
    dlbHide();
    dlbSchedule();
  }, 1600);
}

function dlbRender() {
  const el = $('#dlb'); if (!el) return;
  const active = DLB.active || [];
  const failed = (DLB.failed || []).filter((x) => !DLB.ackedFail.has(String(x.id)));
  const doneAll = dlbAllDone();
  const pctEl = $('#dlbPct'), capEl = $('#dlbCap'), badge = $('#dlbBadge'), prog = $('#dlbProg'), liquid = $('#dlbLiquid'), btn = $('#dlbBtn');
  if (active.length) {
    const total = active.length + doneAll.length;
    const sum = doneAll.length * 100 + active.reduce((s, x) => s + (Number(x.percent) || 0), 0);
    const pct = total ? Math.max(0, Math.min(100, Math.round(sum / total))) : 0;
    dlbShow();
    el.classList.remove('is-fail', 'is-done');
    el.classList.add('is-active');
    if (pctEl) pctEl.textContent = pct + '%';
    let cap = '下载中';
    if (!active.some((x) => x.state === 'downloading')) {
      if (active.every((x) => x.state === 'settling')) cap = '归档中';
      else if (active.every((x) => x.state === 'pending')) cap = '排队中';
      else if (active.some((x) => x.state === 'settle_failed')) cap = '重试中';
    }
    if (capEl) capEl.textContent = cap;
    if (prog) prog.style.strokeDashoffset = (DLB_CIRC * (1 - pct / 100)).toFixed(2);
    if (liquid) { liquid.style.height = pct + '%'; liquid.style.opacity = pct > 0 ? '1' : '0'; }
    const hasFail = failed.length > 0;
    el.classList.toggle('has-fail', hasFail);
    if (badge) {
      if (hasFail) { badge.hidden = false; badge.textContent = '!'; }
      else if (active.length > 1) { badge.hidden = false; badge.textContent = String(active.length); }
      else badge.hidden = true;
    }
    if (btn) {
      const label = '下载进度 ' + pct + '%，' + active.length + ' 个任务'
        + (hasFail ? '，另有 ' + failed.length + ' 个下载失败' : '') + '。点一下查看下载列表，按住可拖动位置';
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
    dlbNotifyFails(failed);
    const doneCount = doneAll.length;
    if (doneCount > 0 && DLB.lastDoneCount >= 0 && doneCount > DLB.lastDoneCount) dlbPulseOk();
    DLB.lastDoneCount = doneCount;
    return;
  }
  DLB.lastDoneCount = 0;
  if (failed.length) {
    dlbShow();
    el.classList.remove('is-active', 'is-done', 'has-fail');
    el.classList.add('is-fail');
    if (pctEl) pctEl.textContent = '!';
    if (capEl) capEl.textContent = '失败' + (failed.length > 1 ? ' ' + failed.length : '');
    if (prog) prog.style.strokeDashoffset = '0';
    if (badge) {
      if (failed.length > 1) { badge.hidden = false; badge.textContent = String(failed.length); }
      else badge.hidden = true;
    }
    if (btn) {
      const first = failed[0] || {};
      btn.setAttribute('aria-label', '下载失败 ' + failed.length + ' 个，点一下查看下载列表，按住可拖动位置');
      btn.title = '下载失败：' + (first.title || '任务') + (failed.length > 1 ? ' 等 ' + failed.length + ' 个' : '')
        + '。点一下查看下载列表，按住可拖动位置';
    }
    dlbNotifyFails(failed);
    return;
  }
  if (doneAll.length) {
    if (DLB.doneAnimating) return;
    dlbPlayDone(doneAll);
    return;
  }
  if (DLB.doneAnimating) return;
  DLB.keepDone.clear();
  dlbHide();
}

function dlbApply(r) {
  if (!r || !r.ok) return;
  const uid = String(r.uid || 'local');
  if (DLB.uid !== uid) dlbSetAccount(uid, true);
  const items = Array.isArray(r.items) ? r.items : [];
  const active = items.filter((x) => x && x.phase === 'active');
  const failed = items.filter((x) => x && x.phase === 'failed' && !DLB.ackedFail.has(String(x.id)));
  const done = items.filter((x) => x && x.phase === 'done' && !DLB.ackedDone.has(String(x.id)));
  DLB.active = active;
  DLB.failed = failed;
  DLB.done = done;
  if (active.length) {
    if (DLB.doneAnimating) {
      clearTimeout(DLB.doneTimer);
      DLB.doneAnimating = false;
      const el = $('#dlb'); if (el) el.classList.remove('is-done');
      (DLB.pendingDoneIds || []).forEach((id) => DLB.keepDone.set(id, { id, percent: 100, title: '' }));
      DLB.pendingDoneIds = [];
    }
    done.forEach((x) => DLB.keepDone.set(String(x.id), x));
    dlbRender();
    return;
  }
  if (failed.length) {
    const doneIds = new Set();
    done.forEach((x) => doneIds.add(String(x.id)));
    (DLB.keepDone || new Map()).forEach((v, id) => doneIds.add(String(id)));
    (DLB.pendingDoneIds || []).forEach((id) => doneIds.add(String(id)));
    if (DLB.doneAnimating) { clearTimeout(DLB.doneTimer); DLB.doneAnimating = false; }
    if (doneIds.size) {
      const arr = Array.from(doneIds);
      arr.forEach((id) => DLB.ackedDone.add(id));
      try { api('POST', '/api/dl-bubble/ack', { ids: arr, kind: 'done' }).catch(() => {}); } catch (e) {}
    }
    DLB.keepDone.clear(); DLB.pendingDoneIds = []; DLB.done = [];
    dlbRender();
    return;
  }
  const doneAll = dlbAllDone();
  if (doneAll.length) {
    if (DLB.doneAnimating) return;
    dlbPlayDone(doneAll);
    return;
  }
  DLB.keepDone.clear();
  DLB.lastDoneCount = 0;
  dlbHide();
}

function dlbSchedule() {
  clearTimeout(DLB.timer);
  const busy = (DLB.active && DLB.active.length) || (DLB.failed && DLB.failed.length)
    || DLB.doneAnimating || (DLB.done && DLB.done.length);
  const wait = busy ? 2000 : 15000;
  DLB.timer = setTimeout(() => {
    if (!document.hidden) dlbRefresh();
    else dlbSchedule();
  }, wait);
}

function dlbRefresh(force) {
  if (document.hidden && !force) return;
  if (DLB.busy) { if (force) DLB.again = true; return; }
  DLB.busy = true;
  const seq = ++DLB.reqSeq;
  api('GET', '/api/dl-bubble').then((r) => {
    if (seq !== DLB.reqSeq) return;
    dlbApply(r);
  }).catch(() => {}).finally(() => {
    DLB.busy = false;
    if (DLB.again) { DLB.again = false; dlbRefresh(true); }
    dlbSchedule();
  });
}

function dlbKick() {
  clearTimeout(DLB.timer);
  dlbRefresh(true);
}

function dlbSetAccount(uid, skipRefresh) {
  uid = String(uid || 'local');
  if (DLB.uid === uid) {
    if (!skipRefresh) dlbRefresh(true);
    return;
  }
  DLB.uid = uid;
  clearTimeout(DLB.doneTimer);
  clearTimeout(DLB.okTimer);
  DLB.doneAnimating = false; DLB.pendingDoneIds = [];
  DLB.keepDone = new Map();
  DLB.ackedDone = new Set(); DLB.ackedFail = new Set();
  DLB.failNotified = new Set(); DLB.lastDoneCount = 0;
  DLB.active = []; DLB.failed = []; DLB.done = [];
  dlbHide();
  const dp = dlbDefaultPos();
  DLB.rx = dp.rx; DLB.ry = dp.ry;
  try {
    const raw = localStorage.getItem(dlbCacheKey(uid));
    if (raw) {
      const p = JSON.parse(raw);
      if (p && Number.isFinite(Number(p.rx)) && Number.isFinite(Number(p.ry))) {
        DLB.rx = Math.min(1, Math.max(0, Number(p.rx)));
        DLB.ry = Math.min(1, Math.max(0, Number(p.ry)));
      }
    }
  } catch (e) {}
  dlbPlace();
  api('GET', '/api/ui-prefs').then((r) => {
    if (String((r && r.uid) || 'local') !== DLB.uid) return;
    const p = r && r.dlBubble;
    if (p && Number.isFinite(Number(p.rx)) && Number.isFinite(Number(p.ry))) {
      DLB.rx = Math.min(1, Math.max(0, Number(p.rx)));
      DLB.ry = Math.min(1, Math.max(0, Number(p.ry)));
      try { localStorage.setItem(dlbCacheKey(uid), JSON.stringify({ rx: DLB.rx, ry: DLB.ry })); } catch (e) {}
      if (!DLB.dragging) dlbPlace();
    }
  }).catch(() => {});
  if (!skipRefresh) dlbRefresh(true);
}

function dlbAccountChanged(uid) {
  try { dlbSetAccount(uid, false); } catch (e) {}
}

function dlbSavePos() {
  const uid = DLB.uid || 'local';
  try { localStorage.setItem(dlbCacheKey(uid), JSON.stringify({ rx: DLB.rx, ry: DLB.ry })); } catch (e) {}
  const payload = { dlBubble: { rx: DLB.rx, ry: DLB.ry } };
  DLB.saveP = (DLB.saveP || Promise.resolve()).catch(() => {}).then(() => api('POST', '/api/ui-prefs', payload)).catch(() => {});
}

function dlbGoQueue() {
  try {
    switchView('find', false);
    setFindTab('queue', { noScroll: true });
    if (typeof loadQueue === 'function') loadQueue();
    setTimeout(() => {
      const el = $('#card-queue');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 120);
  } catch (e) {
    try { location.hash = '#view=find'; } catch (e2) {}
  }
}

function dlbClick() {
  const el = $('#dlb'); if (!el) return;
  if (el.classList.contains('is-done')) return;
  const failIds = (DLB.failed || []).map((x) => String(x.id));
  if (failIds.length) {
    failIds.forEach((id) => DLB.ackedFail.add(id));
    DLB.failed = [];
    try { api('POST', '/api/dl-bubble/ack', { ids: failIds, kind: 'failed' }).catch(() => {}); } catch (e) {}
  }
  dlbGoQueue();
  if (!DLB.active || !DLB.active.length) dlbHide();
  else { try { dlbRender(); } catch (e) {} }
}

function dlbBeginDrag() {
  DLB.dragging = true;
  const el = $('#dlb'); if (el) el.classList.add('drag');
  document.body.classList.add('dlb-dragging');
}

function dlbEndDrag() {
  DLB.dragging = false;
  const el = $('#dlb'); if (el) el.classList.remove('drag');
  document.body.classList.remove('dlb-dragging');
}

function dlbPointerDown(e) {
  const btn = $('#dlbBtn'), el = $('#dlb');
  if (!btn || !el || DLB.doneAnimating || DLB.press) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const p = {
    id: e.pointerId, type: e.pointerType || 'mouse',
    sx: e.clientX, sy: e.clientY, ox: DLB.x, oy: DLB.y,
    moved: false, active: false, aborted: false, timer: null,
  };
  DLB.press = p;
  try { btn.setPointerCapture(e.pointerId); } catch (err) {}
  if (p.type !== 'mouse') {
    p.timer = setTimeout(() => {
      if (!DLB.press || DLB.press !== p || DLB.doneAnimating) return;
      p.active = true;
      p.moved = true;
      dlbBeginDrag();
      try { if (navigator.vibrate) navigator.vibrate(12); } catch (err) {}
    }, 280);
  }
}

function dlbPointerMove(e) {
  const p = DLB.press, el = $('#dlb'); if (!p || !el || p.id !== e.pointerId) return;
  const dx = e.clientX - p.sx, dy = e.clientY - p.sy;
  if (!p.active) {
    const dist = Math.hypot(dx, dy);
    if (p.type === 'mouse') {
      if (dist <= 4) return;
      p.active = true; p.moved = true;
      dlbBeginDrag();
    } else {
      if (dist > 10) {
        p.aborted = true;
        if (p.timer) { clearTimeout(p.timer); p.timer = null; }
      }
      return;
    }
  }
  p.moved = true;
  if (e.cancelable) e.preventDefault();
  const b = dlbBounds();
  const nx = Math.max(b.minX, Math.min(b.maxX, p.ox + dx));
  const ny = Math.max(b.minY, Math.min(b.maxY, p.oy + dy));
  DLB.x = nx; DLB.y = ny;
  el.style.transform = 'translate3d(' + nx.toFixed(1) + 'px,' + ny.toFixed(1) + 'px,0)';
}

function dlbPointerUp(e) {
  const p = DLB.press; if (!p || p.id !== e.pointerId) return;
  if (p.timer) { clearTimeout(p.timer); p.timer = null; }
  DLB.press = null;
  try { const btn = $('#dlbBtn'); if (btn) btn.releasePointerCapture(e.pointerId); } catch (err) {}
  if (p.active) {
    dlbEndDrag();
    if (e.type === 'pointerup') {
      const b = dlbBounds();
      DLB.rx = b.maxX > b.minX ? Math.min(1, Math.max(0, (DLB.x - b.minX) / (b.maxX - b.minX))) : 1;
      DLB.ry = b.maxY > b.minY ? Math.min(1, Math.max(0, (DLB.y - b.minY) / (b.maxY - b.minY))) : 1;
      dlbSavePos();
    }
    DLB.suppressClick = true;
    setTimeout(() => { DLB.suppressClick = false; }, 360);
  } else if (p.aborted || p.moved) {
    DLB.suppressClick = true;
    setTimeout(() => { DLB.suppressClick = false; }, 360);
  }
}

function dlbKeyDown(e) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const b = dlbBounds();
  const step = e.shiftKey ? 28 : 12;
  let x = Number.isFinite(DLB.x) ? DLB.x : b.maxX;
  let y = Number.isFinite(DLB.y) ? DLB.y : b.maxY;
  if (e.key === 'ArrowLeft') x -= step;
  if (e.key === 'ArrowRight') x += step;
  if (e.key === 'ArrowUp') y -= step;
  if (e.key === 'ArrowDown') y += step;
  x = Math.max(b.minX, Math.min(b.maxX, x));
  y = Math.max(b.minY, Math.min(b.maxY, y));
  DLB.rx = b.maxX > b.minX ? (x - b.minX) / (b.maxX - b.minX) : 1;
  DLB.ry = b.maxY > b.minY ? (y - b.minY) / (b.maxY - b.minY) : 1;
  DLB.x = x; DLB.y = y;
  dlbPlace();
  dlbSavePos();
}

(function dlbInitDom() {
  const btn = $('#dlbBtn'), prog = $('#dlbProg');
  if (!btn || !prog) return;
  prog.style.strokeDasharray = DLB_CIRC.toFixed(2);
  prog.style.strokeDashoffset = DLB_CIRC.toFixed(2);
  btn.addEventListener('click', (e) => {
    if (DLB.suppressClick || DLB.doneAnimating || DLB.dragging) { e.preventDefault(); return; }
    dlbClick();
  });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  btn.addEventListener('pointerdown', dlbPointerDown);
  btn.addEventListener('pointermove', dlbPointerMove);
  btn.addEventListener('pointerup', dlbPointerUp);
  btn.addEventListener('pointercancel', dlbPointerUp);
  btn.addEventListener('keydown', dlbKeyDown);
  window.addEventListener('resize', dlbClampViewport, { passive: true }); // 手机地址栏收缩只夹回可视区，不跟着漂
  window.addEventListener('orientationchange', () => setTimeout(() => { if (!DLB.dragging) dlbPlace(); }, 250));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) dlbRefresh(true); });
})();

/* ---- 首屏：只做「看片」必须的三件事，并行发出去，互不等待 ----
   以前是 loadStatus → loadQueue → loadSettings().then(loadLibrary).then(loadDup)
   再叠 8 个次要接口，远程链路上光「读状态」就转半天。 */
loadProgress();      // 我自己这个账号的「继续观看 / 最近观看」
setTimeout(() => { try { dlbRefresh(true); } catch (e) { /* 主动下载悬浮泡泡首次同步 */ } }, 0);
loadLibrary();       // 影片列表（服务端落盘缓存，秒回）
loadSettings();      // 外观 / 容量，不阻塞列表
loadMe();            // 当前账号名
// 状态、订阅、下载队列、刮削、安全日志、云下载……全部改成「点到哪一区才拉」，
// 打开网页和按 F5 都不会再出现「正在读取状态」。
// 只有云下载待归档这种后台任务，晚一点静默对齐一次就够了
setTimeout(() => { if (!document.hidden) loadCloudPending(); }, 12000);
// 手机没有 hover：首屏可视区这几张最常被点开，空闲时先把片源备好
setTimeout(() => { if (!document.hidden) prefetchVisible(); }, 3000);

// ---- 安全中心：看清谁能进，一键让所有设备重新登录 ----
async function loadSecurity() {
  if (!window.IS_OWNER) return;
  const r = await api('GET', '/api/security/state').catch(() => null);
  if (!r || !r.ok) return;
  $('#secLocal').textContent = r.local ? '这台电脑（免密码）' : '不是本机';
  $('#secPass').textContent = r.passEnabled ? (r.weakPass ? '开着（旧版弱口令，建议改）' : '开着') : '关着（只认账号）';
  $('#secUsers').textContent = r.activeUsers + ' 个可用' + (r.pending ? ' · ' + r.pending + ' 个待审批' : '') + (r.users > r.activeUsers ? ' · 共 ' + r.users + ' 个' : '');
  const badge = $('#secBadge');
  if (badge) badge.textContent = r.passEnabled && !r.activeUsers ? '⚠ 只有一把公用密码，没有账号' : '';
  const alert = r.alert || {};
  const alertState = $('#secAlertState');
  if (alertState) {
    if (alert.mailReady) alertState.textContent = alert.enabled ? '开着 · 邮件已配' : '关着 · 邮件已配';
    else alertState.textContent = alert.enabled ? '开着 · 邮件未配（发不出去）' : '关着 · 邮件未配';
  }
  const alertOn = $('#secAlertOn');
  if (alertOn) alertOn.checked = !!alert.enabled;
  const alertLog = $('#secAlertLog');
  if (alertLog) {
    const rows = (alert.recent || []).slice(0, 12).map((x) => {
      const t = String(x.at || '').replace('T', ' ').slice(5, 16);
      const lv = Number(x.level) >= 2 ? '严重' : Number(x.level) === 1 ? '提醒' : '记录';
      const ip = x.ip ? '  ' + x.ip : '';
      const geo = x.geo ? ' · ' + x.geo : '';
      const cnt = Number(x.count || 0) ? ' · ' + x.count + ' 次/' + (x.windowMin || 10) + ' 分钟' : '';
      const mail = x.mail === 'sent' ? ' · 邮件已发' : x.mail === 'failed' ? ' · 邮件失败' : x.mail === 'deduped' ? ' · 已合并' : '';
      return `${t}  [${lv}] ${x.title || x.type || '安全事件'}${ip}${geo}${cnt}${mail}`;
    }).join('\n');
    alertLog.textContent = rows || '（还没有安全事件）';
  }
  const log = (r.log || []).map((x) => {
    const t = String(x.at || '').replace('T', ' ').slice(5, 16);
    const act = x.action === 'login' ? '登录' : x.action === 'login:admin' ? '后台登录' : x.action === 'register' ? '注册申请' : x.action === 'security' ? '安全操作' : x.action;
    return `${t}  ${String(x.ip || '').padEnd(15)} ${act}  ${x.detail || ''}`;
  }).join('\n');
  $('#secLog').textContent = log || '（还没有记录）';
}
$('#secKick').onclick = async () => {
  if (!confirm('让所有设备重新登录？\n包括：你自己的手机、公司电脑、以前用访问密码登录过的所有浏览器。\n它们会立刻打不开，需要重新输入密码或账号。')) return;
  const b = $('#secKick');
  b.disabled = true;
  const r = await api('POST', '/api/security/kick').catch((e) => ({ ok: false, msg: e.message }));
  b.disabled = false;
  if (!r.ok) { toast(r.msg || '操作失败'); return; }
  toast('已全部踢下线：访问密码和账号会话都换了新的');
  loadSecurity();
  if (!$('#secLocal').textContent.includes('这台电脑')) setTimeout(() => location.href = '/login.html', 1200);
};
$('#secDisablePass').onclick = async () => {
  if (!confirm('关掉访问密码，改成「只能用账号登录」？\n\n关掉后：\n· 这台电脑照常免密打开\n· 其他设备（手机、公司电脑）必须用自己的账号登录\n· 建议先建好至少一个管理员账号')) return;
  const r = await api('POST', '/api/security/disable-pass').catch((e) => ({ ok: false, msg: e.message }));
  if (!r.ok) { toast(r.msg || '操作失败'); return; }
  toast('访问密码已关闭，现在只有本机能免密进');
  loadSecurity();
};
$('#secAlertOn').onchange = async (e) => {
  if (!window.IS_OWNER) { e.target.checked = false; return; }
  const want = !!e.target.checked;
  const r = await api('POST', '/api/security/alert', { enabled: want }).catch((x) => ({ ok: false, msg: x.message }));
  if (!r.ok) {
    e.target.checked = !want;
    toast(r.msg || '保存失败');
    return;
  }
  toast(want ? '安全告警已开启' : '安全告警已关闭');
  loadSecurity();
};
$('#secAlertTest').onclick = async () => {
  if (!window.IS_OWNER) return;
  const b = $('#secAlertTest');
  const old = b.textContent;
  b.disabled = true; b.textContent = '发送中…';
  const r = await api('POST', '/api/security/alert/test', {}).catch((e) => ({ ok: false, msg: e.message }));
  b.disabled = false; b.textContent = old;
  toast(r.ok ? '测试告警邮件已发送，去邮箱看看' : (r.msg || '发送失败'));
  loadSecurity();
};

/* ---- 运行守护：外部心跳 / 每日摘要 / 115 与下载异常 ---- */
function drawOps(o) {
  if (!o) return;
  const hb = o.heartbeat || {}, daily = o.daily || {}, al = o.alerts || {};
  if ($('#opsState')) {
    const parts = [
      hb.enabled ? (hb.lastOk ? '外部心跳正常' : '外部心跳失败') : '外部心跳关',
      daily.enabled ? '每日摘要开' : '每日摘要关',
      (al.n115 || al.download) ? '115/下载告警开' : '115/下载告警关',
    ];
    $('#opsState').textContent = parts.join(' · ') + (o.mailReady ? '' : ' · 邮件未配');
  }
  if ($('#opsHeartbeatOn')) $('#opsHeartbeatOn').checked = !!hb.enabled;
  if ($('#opsHeartbeatUrl')) $('#opsHeartbeatUrl').value = hb.url || '';
  if ($('#opsHeartbeatMin')) $('#opsHeartbeatMin').value = hb.everyMin || 5;
  if ($('#opsDailyOn')) $('#opsDailyOn').checked = !!daily.enabled;
  if ($('#opsDailyHour')) $('#opsDailyHour').value = Number.isFinite(Number(daily.hour)) ? Number(daily.hour) : 9;
  if ($('#opsLowSpace')) $('#opsLowSpace').value = Number(al.lowSpaceGB) || 20;
  if ($('#opsStuckMin')) $('#opsStuckMin').value = Number(al.stuckMin) || 30;
  if ($('#opsN115')) $('#opsN115').checked = al.n115 !== false;
  if ($('#opsDownload')) $('#opsDownload').checked = al.download !== false;
  if ($('#opsTip')) {
    const n = o.n115 || {};
    const d = o.download || {};
    const b = (o.backup && o.backup.cloud) || {};
    $('#opsTip').textContent = '115：' + (n.ok ? '在线，剩余 ' + ((Number(n.remain) || 0) / 1024 ** 3).toFixed(1) + ' GB' : (n.msg ? '异常 - ' + n.msg : '还没检查')) +
      ' · 下载：' + (d.running || 0) + ' 个进行中 / ' + (d.failed || 0) + ' 个失败' +
      ' · 云备份：' + (b.lastOk ? '上次成功' : (b.lastMsg ? '上次失败 - ' + b.lastMsg : '未开启'));
  }
}
async function loadOps() {
  if (!window.IS_ADMIN) return;
  try {
    const o = await api('GET', '/api/ops');
    if (o && o.ok !== false) drawOps(o);
  } catch (e) { if ($('#opsState')) $('#opsState').textContent = '读取失败'; }
}
async function saveOps() {
  const body = {
    action: 'save',
    heartbeat: {
      enabled: !!$('#opsHeartbeatOn').checked,
      url: $('#opsHeartbeatUrl').value.trim(),
      everyMin: Number($('#opsHeartbeatMin').value) || 5,
    },
    daily: { enabled: !!$('#opsDailyOn').checked, hour: Number($('#opsDailyHour').value) || 0 },
    alerts: {
      n115: !!$('#opsN115').checked,
      download: !!$('#opsDownload').checked,
      lowSpaceGB: Number($('#opsLowSpace').value) || 20,
      stuckMin: Number($('#opsStuckMin').value) || 30,
    },
  };
  const r = await api('POST', '/api/ops', body).catch((e) => ({ ok: false, msg: e.message }));
  if (!r || !r.ok) return toast((r && r.msg) || '保存失败');
  drawOps(r.status || {});
  toast('运行守护设置已保存');
}
async function opsAction(action, label) {
  const b = action === 'test' ? $('#opsTest') : action === 'daily' ? $('#opsDaily') : $('#opsHeartbeatTest');
  const old = b ? b.textContent : '';
  if (b) { b.disabled = true; b.textContent = '处理中…'; }
  const r = await api('POST', '/api/ops', { action }).catch((e) => ({ ok: false, msg: e.message }));
  if (b) { b.disabled = false; b.textContent = old; }
  if (r && r.status) drawOps(r.status);
  if (r && r.ok) { toast((label || '操作') + '完成'); loadOps(); }
  else toast((r && r.msg) || (label || '操作') + '失败');
}
$('#opsSave').onclick = () => { saveOps().catch(() => toast('保存失败')); };
$('#opsTest').onclick = () => { opsAction('test', '测试邮件').catch(() => toast('发送失败')); };
$('#opsDaily').onclick = () => { opsAction('daily', '每日摘要').catch(() => toast('发送失败')); };
$('#opsHeartbeatTest').onclick = () => { opsAction('heartbeat', '心跳测试').catch(() => toast('测试失败')); };

async function loadMe() {
  try {
    const r = await api('GET', '/api/auth/me');
    if (r && r.ok && r.user) {
      $('#meRow').style.display = '';
      const roleName = r.user.role === 'owner' ? '超级管理员' : r.user.role === 'admin' ? '管理员' : r.user.role === 'member' ? '普通账号' : '';
      $('#meName').textContent = r.user.name + (roleName && r.user.name !== roleName ? '（' + roleName + '）' : '');
    } else {
      $('#meRow').style.display = 'none';
    }
  } catch (e) { /* 忽略 */ }
}
$('#meLogout').onclick = async () => {
  if (!confirm('退出登录？下次要用手机号和密码重新登录。')) return;
  await api('POST', '/api/auth/logout').catch(() => {});
  // 只清 cookie 不够：app 每次启动会拿 localStorage 里的 hub_token 自动续回登录态
  hubTokenClear();
  location.href = '/login.html';
};
// 后台对齐降频：页面在后台完全不发请求，前台也不再每十几秒读一次状态
setInterval(() => { if (!document.hidden) loadStatus(); }, 120000);
// 队列轮询统一用上面的 8 秒定时器；这里不再重复，否则一次刷新会发两遍请求
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (document.body.dataset.v === 'find') loadQueue();
  if (document.body.dataset.v === 'sub') loadSubs();
});
setInterval(() => { if (!document.hidden && document.body.dataset.v === 'sub') loadSubs(); }, 60000);
// 影视库的静默对齐交给设置里的「静默同步」控制（默认 1 分钟，服务端有缓存几乎零成本）
/* 海报坏图兜底：豆瓣 404、手机端偶尔的坏图会显示成空块，
   这里统一在捕获阶段拦下来，换成按片名生成的中性占位。
   作品卡/置顶卡自带占位（.wtoposter/.wposter），由卡片自己处理，不能在这里再套一层。 */
document.addEventListener('error', (ev) => {
  const img = ev.target;
  if (!img || img.tagName !== 'IMG' || img.dataset.posterFallback) return;
  const src = String(img.getAttribute('src') || '');
  if (src.indexOf('/api/poster') < 0) return;
  if (img.closest('.wtoposter, .wposter')) return;
  img.dataset.posterFallback = '1';
  const host = img.closest('[data-n]');
  const name = String((host && host.dataset.n) || img.getAttribute('alt') || '影片');
  const ph = document.createElement('div');
  ph.className = 'img-fallback';
  ph.style.cssText = 'width:100%;height:100%;min-height:100%;display:flex;align-items:center;justify-content:center;'
    + 'text-align:center;padding:.35rem;font-size:.82rem;font-weight:500;color:var(--sub);word-break:break-all;line-height:1.4;'
    + 'background:linear-gradient(160deg,var(--card2),var(--card));border:1px solid var(--line)';
  ph.textContent = name.replace(/\s*[(（].*$/, '').slice(0, 10);
  if (img.parentNode) img.parentNode.replaceChild(ph, img);
}, true);

// 脚本完整跑到这里 → 告诉开头那个看门狗：页面是完整的，不用重试
window.__BOOT_OK__ = true;
try { sessionStorage.removeItem('wb-boot-retry'); } catch (e) {}

/* 长片名：真的被截断才允许点开看全文，点第二次收起；标题换了自动收回 */
(function () {
  var el = document.getElementById('pTitle');
  if (!el) return;
  function clipped() { return el.scrollHeight - el.clientHeight > 4 || el.scrollWidth - el.clientWidth > 4; }
  function sync() {
    if (el.classList.contains('expanded')) { el.classList.remove('trunc'); return; }
    el.classList.toggle('trunc', clipped());
  }
  el.addEventListener('click', function (e) {
    if (!el.classList.contains('expanded') && !clipped()) return;
    e.stopPropagation();
    el.classList.toggle('expanded');
    el.classList.toggle('trunc', !el.classList.contains('expanded') && clipped());
  });
  new MutationObserver(function () { el.classList.remove('expanded'); sync(); })
    .observe(el, { childList: true, characterData: true, subtree: true });
  window.addEventListener('resize', sync);
  setTimeout(sync, 400);
})();






/* 顶栏「远程看」入口：给家人看的连接说明，地址从 /api/net 现取，不写死 */
(function tsGuide() {
  const btn = $('#tsBtn'), panel = $('#tsPanel'), mask = $('#tsMask'), el = $('#tsAddr');
  if (!btn || !panel) return;
  let addr = '';
  function open() {
    panel.classList.add('on'); mask && mask.classList.add('on');
    btn.setAttribute('aria-expanded', 'true');
    if (!addr) fill();
  }
  function close() {
    panel.classList.remove('on'); mask && mask.classList.remove('on');
    btn.removeAttribute('aria-expanded');
  }
  async function fill() {
    try {
      const j = await (await fetch('/api/net', { cache: 'no-store' })).json();
      const t = j && j.ts && j.ts[0];
      if (t && t.url) addr = t.url;
      else if (j && j.port) addr = 'http://' + ((j.lans && j.lans[0] && j.lans[0].ip) || '127.0.0.1') + ':' + j.port;
    } catch (e) { /* 取不到就用兜底 */ }
    if (!addr) addr = 'http://' + (location.host || '127.0.0.1:7788');
    if (el) el.textContent = addr;
  }
  /* 复制：http 局域网访问不是安全上下文，navigator.clipboard 不可用，得留 execCommand 兜底 */
  function copyText(v, okMsg) {
    const done = () => { btnSay(uiLastBtn, '✓ 已复制'); toast(okMsg || ('已复制：' + v)); };
    const fail = () => toast('复制失败，长按手动选中复制');
    const legacy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = v; ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select(); ta.setSelectionRange(0, v.length);
        const ok = document.execCommand('copy');
        ta.remove();
        ok ? done() : fail();
      } catch (err) { fail(); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
      navigator.clipboard.writeText(v).then(done).catch(legacy);
    } else legacy();
  }
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (panel.classList.contains('on')) close(); else open();
  });
  mask && mask.addEventListener('click', close);
  const c = $('#tsClose'); if (c) c.addEventListener('click', close);
  const cp = $('#tsCopy'); if (cp) cp.addEventListener('click', () => {
    const v = addr || (el ? el.textContent : '');
    copyText(v, '已复制地址：' + v);
  });
  const cu = $('#tsCopyUser'); if (cu) cu.addEventListener('click', () => {
    const v = ($('#tsUser') && $('#tsUser').textContent || '').trim();
    if (v) copyText(v, '已复制账号：' + v);
  });
  const cw = $('#tsCopyPwd'); if (cw) cw.addEventListener('click', () => {
    const v = ($('#tsPwd') && $('#tsPwd').textContent || '').trim();
    if (v) copyText(v, '已复制密码，粘到密码栏就行');
  });
  const op = $('#tsOpen'); if (op) op.addEventListener('click', () => { if (addr) location.href = addr; });
  document.addEventListener('click', (e) => {
    if (panel.classList.contains('on') && !panel.contains(e.target) && !btn.contains(e.target)) close();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  fill();
})();

/* 外网进来（域名/局域网/tailnet）提示一次装 Tailscale；
   账号级别记进度：只关掉 = 下次登录还提，选「不再提醒」= 以后都不提 */
(function tsHintOnce() {
  const box = $('#tsHint'), addrEl = $('#tshAddr');
  if (!box) return;
  let marked = false, curUid = '';
  function remember(level) {
    if (marked || !level) return;
    marked = true;
    if (curUid) { api('POST', '/api/auth/ts-hint', { level }).catch(() => { /* 记不上不影响关闭 */ }); return; }
    // 用访问密码进来的、没账号的访客：只在「不再提醒」时记在本机浏览器里
    if (level === 2) { try { localStorage.setItem('wb-tshint-guest-never', '1'); } catch (e) {} }
  }
  function hide(level) {
    box.classList.remove('on');
    remember(level);
  }
  function fillAddr() {
    const fallback = () => { if (addrEl) addrEl.textContent = (location.host || '—'); };
    fetch('/api/net', { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => {
        const t = j && j.ts && j.ts[0];
        if (addrEl) addrEl.textContent = (t && t.url) || location.host;
      })
      .catch(fallback);
  }
  const later = $('#tshLater'), never = $('#tshNever'), go = $('#tshGo');
  if (later) later.addEventListener('click', () => hide(1));
  if (never) never.addEventListener('click', () => hide(2));
  if (go) go.addEventListener('click', () => {
    hide(1);
    const p = $('#tsPanel');
    if (p && !p.classList.contains('on')) $('#tsBtn').click();
  });
  box.addEventListener('click', (e) => { if (e.target === box) hide(1); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && box.classList.contains('on')) hide(1); });
  window.__tsHintCheck = function (s) {
    try {
      // 不是走 Tailscale 直连进来的，每次进来都弹一次；只有点了「不再提醒」才彻底闭嘴
      if (!s || !s.authed) return;
      const host = String(location.hostname || '');
      if (!host || host === 'localhost' || /^127\./.test(host)) return; // 服务器本机不打扰
      if (/^100\./.test(host)) return; // 已经走 Tailscale 进来的，不用再教
      const u = s.user || null;
      curUid = u ? String(u.id || u.name || u.phone || '') : '';
      // 有账号看账号自己的记录；用访问密码进来没账号的，看这台浏览器记没记过「不再提醒」
      const lv = u ? (Number(s.tsHint) || 0) : (localStorage.getItem('wb-tshint-guest-never') === '1' ? 2 : 0);
      if (lv >= 2) return;
      fillAddr();
      setTimeout(() => box.classList.add('on'), 700);
    } catch (e) { /* 忽略 */ }
  };
})();

/* 弹层打开时锁住底层页面：滚轮、触屏都别穿透到海报墙 */
/* 做法是拦住输入事件本身，不动滚动容器，所以开关面板时页面位置一点都不跳 */
(function overlayScrollLock() {
  const SEL = '#setDrawer.on,#notifPanel.on,#tsPanel.on,#tsHint.on,#detail.on,#modal.on,#qrModal.on,#player.on,.asheet.on,.daily-detail.on';
  const KEY = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '];
  let locked = false, tm = 0;
  function scrollableBox(el) {
    while (el && el.nodeType === 1 && el !== document.body && el !== document.documentElement) {
      const st = getComputedStyle(el);
      if (/(auto|scroll|overlay)/.test(st.overflowY || '') && el.scrollHeight - el.clientHeight > 2) return el;
      el = el.parentElement;
    }
    return null;
  }
  function sync() {
    locked = !!document.querySelector(SEL);
    document.body.classList.toggle('ov-lock', locked);
  }
  function kick() { clearTimeout(tm); tm = setTimeout(sync, 0); }
  new MutationObserver(kick).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
  sync();
  // 鼠标滚轮：不在弹层内的可滚区域，一律拦掉
  document.addEventListener('wheel', (e) => {
    if (!locked || e.ctrlKey) return;
    if (scrollableBox(e.target instanceof Element ? e.target : null)) return;
    e.preventDefault();
  }, { passive: false, capture: true });
  // 手机：不在弹层可滚区域里的手指滑动，直接拦掉；在可滚区域里则交给它自己滑，到底不带着页面一起拖
  document.addEventListener('touchmove', (e) => {
    if (!locked || e.touches.length !== 1) return;
    if (scrollableBox(e.target instanceof Element ? e.target : null)) return;
    if (e.cancelable) e.preventDefault();
  }, { passive: false });
  // 键盘翻页（空格 / 上下 / PgUp 等）：焦点不在输入框里时也拦掉
  document.addEventListener('keydown', (e) => {
    if (!locked || !KEY.includes(e.key) || e.altKey || e.metaKey) return;
    const t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
    if (scrollableBox(t instanceof Element ? t : null)) return;
    e.preventDefault();
  });
})();


/* 控制条真实高度交给 CSS：字幕永远贴在进度条上方。
   电脑端控制条是盖在画面上，留出整条高度；手机端控制条在画面下面，
   字幕只需离画面底 8px，不能把整条高度再算一遍。 */
(function pctlHeightVar() {
  const bar = document.getElementById('pCtl');
  const wrap = document.getElementById('pWrap');
  const stage = document.getElementById('pStage');
  if (!bar || !wrap || !stage) return;
  const set = () => {
    const h = Math.round(bar.offsetHeight || 0);
    if (h > 0) wrap.style.setProperty('--pctlh', h + 'px');
    const sr = stage.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    const overlay = br.top < sr.bottom - 2;
    // 字幕再往下压一个字号：文字底边几乎贴住控制条顶边。
    // 控制条本身有上内边距，层底可以压进去 8px，字不会压到按钮。
    const gap = overlay ? Math.max(2, h - 8) : 2;
    wrap.style.setProperty('--psubgap', gap + 'px');
  };
  set();
  try { new ResizeObserver(set).observe(bar); } catch (e) { /* 老浏览器退化成只算一次 */ }
  window.addEventListener('resize', set, { passive: true });
})();

/* ===== 20261215 · 海报从模糊到清晰 =====
   图还没到的时候先给一团糊的轮廓，到了再收清楚；比一下子砸出来柔和。
   只处理“晚到”的图：已经在缓存里、插入时就完整的图直接放行，不闪一下糊的。
   用 MutationObserver + 捕获阶段的 load 事件兜住所有后插入的海报，不用逐个渲染点去改。 */
(function posterReveal() {
  if (window.__posterRevealOn) return;
  window.__posterRevealOn = 1;
  const reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const SEL = 'img[src*="/api/poster"],img.poster';
  // 只给“快进屏幕”的图挂模糊，剩下的等滚近了再说，免得一屏四百张全挂 filter
  let io = null;
  if ('IntersectionObserver' in window) {
    io = new IntersectionObserver((ents) => {
      for (let i = 0; i < ents.length; i++) {
        if (!ents[i].isIntersecting) continue;
        const img = ents[i].target;
        io.unobserve(img);
        arm(img);
      }
    }, { rootMargin: '320px 0px' });
  }
  const fade = (img) => {
    if (!img || img.classList.contains('rv-on')) return;
    img.classList.add('rv-on');
    setTimeout(() => { img.classList.remove('rv', 'rv-on'); }, 780);
  };
  const mark = (img) => {
    if (!img || img.tagName !== 'IMG' || img.dataset.rvQueued) return;
    if (!img.matches(SEL)) return;
    // 置顶作品卡已经先预加载好海报再画出来，不需要模糊过渡，免得像闪了一下
    if (img.closest && img.closest('.wtoposter')) return;
    img.dataset.rvQueued = '1';
    // 只有快进屏幕的图才挂模糊：一屏 400 张全挂 filter，老机器/手机容易卡
    if (io) io.observe(img); else arm(img);
  };
  const arm = (img) => {
    if (!img || img.dataset.rvDone) return;
    img.dataset.rvDone = '1';
    if (reduce) return;
    // 缓存里已经有图：不糊，直接出来。只有“还在路上”的图才走模糊过渡。
    if (img.complete && img.naturalWidth) return;
    img.classList.add('rv');
    // 兜底：图片请求卡死、load/error 都不来时，6 秒后也得把模糊撤掉，不能一直糊着
    setTimeout(() => { if (!img.classList.contains('rv-on')) img.classList.remove('rv', 'rv-on'); }, 6000);
    img.addEventListener('load', () => fade(img), { once: true });
    img.addEventListener('error', () => fade(img), { once: true });
  };
  const scan = (node) => {
    if (!node) return;
    if (node.nodeType === 1 && node.tagName === 'IMG') { mark(node); return; }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    const list = node.querySelectorAll ? node.querySelectorAll(SEL) : null;
    if (list) for (let i = 0; i < list.length; i++) mark(list[i]);
  };
  scan(document);
  document.addEventListener('load', (e) => { if (e.target && e.target.tagName === 'IMG') mark(e.target); }, true);
  try {
    new MutationObserver((muts) => {
      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'attributes') { mark(m.target); continue; }
        for (let j = 0; j < m.addedNodes.length; j++) scan(m.addedNodes[j]);
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  } catch (e) { /* 老浏览器：只处理首屏那一批 */ }
})();


/* 局部按压反馈：顶栏/主操作/设置页按钮 + 开关。只加轻量 is-pressing 类，不拦截点击、不 preventDefault、不改原有业务逻辑 */
(function(){
  const BTN_SEL = '#hdrAi,#tsBtn,#setBtn,#setClose,#d115,#go,#goWeb,#best,#subAdd,#setDrawer .dbody button';
  const clearPress = () => document.querySelectorAll('.switch.is-pressing, button.is-pressing').forEach(el => el.classList.remove('is-pressing'));
  const markPress = (target) => {
    if (!target || !target.closest) return;
    const sw = target.closest('.switch');
    if (sw) {
      const input = sw.querySelector('input');
      if (!input || input.disabled) return;
      sw.classList.add('is-pressing');
      return;
    }
    const btn = target.closest(BTN_SEL);
    if (!btn || btn.disabled) return;
    btn.classList.add('is-pressing');
  };
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    markPress(e.target);
  }, true);
  document.addEventListener('pointerup', clearPress, true);
  document.addEventListener('pointercancel', clearPress, true);
  window.addEventListener('blur', clearPress);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearPress(); });
})();
