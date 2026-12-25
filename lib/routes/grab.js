'use strict';
// 下载与任务（15 个接口）：一键入库、入库并播、云下载归档、整理散落文件、队列维护。
// 这些接口依赖 server.js 里的搜索、小心搬运、115 调用等能力，装配时用参数注入，
// 不在这里重新 require 一遍 —— 否则会出现两份实例，队列状态就不是同一份了。
module.exports = function buildGrabRoutes(dep) {
  const {
    dupOf, findWithFix, libIndex, DUP, N, S, C, site, store, previewOf,
    allOfflineTasks, QPSET, QP_TRY, settle, resolvePlayTarget, warmPlaylist,
    cloudCid, P, fixParsedTitle, playhouse, looksLikeVideo, settlePack,
    markLiveDirty, settleByLibrary, DAY, switchQueue, PRIVATE,
    audit, actorOf, ipOf, notifyAiDownload, uidOf, isAdminReq,
  } = dep;

  // 私人影片的下载记录只有超级管理员本人能看；管理员和普通成员一律当不存在。
  const canSeeRecord = (req, rec) => {
    if (!PRIVATE || typeof PRIVATE.canAccessRecord !== 'function') return true;
    try { return !!PRIVATE.canAccessRecord(req, rec); } catch (e) { return false; }
  };
  const filterRecords = (req, rows) => {
    if (!PRIVATE || typeof PRIVATE.filterRecords !== 'function') return rows;
    try { return PRIVATE.filterRecords(req, rows); } catch (e) { return []; }
  };
  const filterNamed = (req, items, textOf) => {
    if (!PRIVATE || typeof PRIVATE.filterNamed !== 'function') return items;
    try { return PRIVATE.filterNamed(req, items, textOf); } catch (e) { return []; }
  };
  const isPrivateOwner = (req) => {
    try { return !!(PRIVATE && typeof PRIVATE.viewer === 'function' && PRIVATE.viewer(req).owner); } catch (e) { return false; }
  };

  // 主动下载标记：只有用户自己点「入库 / 转存 / 入库并播 / 自动挑最佳」才写；
  // 每日推荐、追更等系统自动下载不带这个标记，悬浮泡泡就不会把它们混进来。
  const manualMeta = (req) => ({
    manual: true,
    manualUid: String((uidOf && uidOf(req)) || 'guest'),
    manualAt: Date.now(),
  });

  // 主动下载悬浮泡泡：done 只保留最近 2 分钟且没确认过动画的，避免下次打开又蹦出旧的完成泡泡。
  const BUBBLE_DONE_WINDOW = 120000;
  const bubblePhaseOf = (rec, now) => {
    const state = String((rec && rec.state) || '');
    if (state === 'pending' || state === 'downloading' || state === 'settling') return 'active';
    if (state === 'settle_failed' && rec.settleTransient === true) return 'active';   // 自动重试中，先别报失败
    if (state === 'dl_failed' || state === 'settle_failed' || state === 'move_failed') {
      const failedAt = Number(rec.failedAt) || 0;
      if (!rec.bubbleFailAckAt || failedAt > Number(rec.bubbleFailAckAt)) return 'failed';
      return 'hidden';
    }
    if (state === 'done') {
      const doneAt = Number(rec.settledAt) || 0;
      if (!doneAt || now - doneAt > BUBBLE_DONE_WINDOW) return 'hidden';
      return !rec.bubbleDoneAckAt ? 'done' : 'hidden';
    }
    return 'hidden';
  };

  // 115 列表接口被 WAF 挡住时，不要把 Aliyun 的 HTML 原样甩给页面。
  const n115Msg = (e) => {
    const s = String((e && e.message) || e || '');
    return /405|<!doctype|Unexpected token '<'/i.test(s)
      ? '115 网盘接口暂时被限流了（405），不是文件被删；过几分钟再试'
      : s;
  };

  // 存备选种子：换源时直接从这里取，不用重新搜一遍
  const altOf = (x) => x && (x.magnet || x.siteId) ? ({
    hash: String(x.hash || ''), title: String(x.title || ''), magnet: String(x.magnet || ''),
    quality: String(x.quality || ''), size: Number(x.size) || 0,
    siteId: String(x.siteId || ''), pText: String(x.pText || ''),
  }) : null;

  // 资源站作品页补来的磁力，标题常是英文发布名（Avengers Doomsday…），
  // 中文片名/别名放在 workTitle / workAliases；比对是否同名时一起认。
  const normTitleKey = (s) => String(s || '').toLowerCase().replace(/[\s\-_.:：·\[\]【（）()/\\]/g, '');
  const titleKeysOf = (x) => {
    const out = [];
    const add = (s) => {
      if (!s) return;
      const a = normTitleKey(s), p = normTitleKey(C.parse(s).title);
      if (a && !out.includes(a)) out.push(a);
      if (p && !out.includes(p)) out.push(p);
    };
    add(x.title);
    add(x.workTitle);
    String(x.workAliases || '').split('/').forEach(add);
    return out;
  };

  return {
  // 一键入库：搜一次，自动挑最佳版本提交离线
  'POST /api/grab-best': async (req, u, body) => {
    const q = String(body.q || '').trim();
    if (!q) return { ok: false, msg: '缺少片名' };
    const pref4k = body.pref4k !== false;
    // 库里已经有（同版本或别的版本）就先问一句，别白下一遍占空间
    if (!body.force) {
      const d = dupOf(q);
      if (d) {
        return {
          ok: false,
          dup: d,
          msg: d.level === 'same'
            ? '库里已经有这一版了：' + d.hits[0].name
            : '库里已有别的版本：' + d.hits[0].name,
        };
      }
    }
    const r = await findWithFix(q, { limit: 100 });
    const eff = (r.corrected && r.corrected.to) || q;   // 纠错过的，用正确片名打分
    let list = (r.items || []).filter((x) => x.kind !== 'pan' && (x.magnet || x.siteId) && x.sub !== '预告');
    if (!list.length) return { ok: false, msg: '没搜到可用种子', suggest: r.suggest || [] };

    // 把结果里「库里已有同版本」的先剔掉（除非 force）
    if (!body.force) {
      const idx = libIndex();
      const dropped = list.filter((x) => DUP.lookup(idx, x.title).level === 'same');
      const clean = list.filter((x) => DUP.lookup(idx, x.title).level !== 'same');
      if (!clean.length) {
        const l = dropped.length ? DUP.lookup(idx, dropped[0].title) : { hits: [] };
        return {
          ok: false,
          msg: '搜到的全是库里已有的同一版，没必要再下',
          dup: { level: 'same', hits: l.hits.slice(0, 3).map((h) => ({ id: h.id, name: h.name, dir: h.dir })) },
        };
      }
      list = clean;
    }

    // 115 的 singleLimit 是单文件上限，不是整包上限；整包按 150GB 自动换源/入库上限控制
    const cap = 150 * 1024 ** 3;
    const fit = list.filter((x) => !x.size || x.size <= cap);
    if (fit.length) list = fit;

    const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_.:：·\[\]【（）()]/g, '');
    const qn = norm(eff);
    const keysOf = (x) => titleKeysOf(x);
    const score = (x) => {
      let s = 0;
      const keys = keysOf(x);
      if (keys.includes(qn)) s += 100;                      // 片名完全一致
      else if (!keys.some((k) => k.includes(qn) || qn.includes(k))) s -= 20; // 名字对不上
      else if (keys.some((k) => k.startsWith(qn))) s -= 15;  // 续集/前传（沙丘2、沙丘：预言）
      if (x.sub) s += 30;                              // 有字幕
      if (pref4k && (x.quality === '4K' || x.quality === 'REMUX' || x.quality === '原盘')) s += 40;
      else if (x.quality === '1080P') s += 20;
      if (/国英|国语|国配|多音轨/i.test(x.title)) s += 12;
      if (/中字|简繁|简体|繁体/i.test(x.title)) s += 10;
      s += Math.min(x.seeders, 20);
      return s;
    };
    list.sort((a, b) => score(b) - score(a));
    const exact = list.filter((x) => keysOf(x).includes(qn));
    // 没有一模一样的片名时，不自动开下。先把最接近的拿出来问一句，
    // 用户确认后才用 allowApprox 继续，避免把“去你的鸟2026”下成别的片子。
    if (!exact.length && !body.allowApprox) {
      return {
        ok: false, needConfirm: true, approximate: true,
        pick: list[0], alts: list.slice(1, 6).map(altOf).filter(Boolean),
        msg: `没有找到和「${eff}」完全同名的资源；最接近的是「${list[0].title}」，确定要下这个吗？`,
      };
    }
    if (exact.length) list = exact.concat(list.filter((x) => !exact.includes(x)));
    const pick = list[0];
    const alts = list.slice(1, 6).map(altOf).filter(Boolean);

    const siteD = pick.siteId ? await site.btDetail(pick.siteId).catch(() => null) : null;
    const magnet = (siteD && siteD.ok && siteD.magnet) || pick.magnet;
    if (!magnet) return { ok: false, msg: '这条资源暂时取不到磁力，稍等一下再试', pick: pick.title };
    const g = await N.offlineAdd(magnet);
    if (!g.ok) return { ok: false, msg: g.msg, tried: pick.title };
    const rec = {
      id: g.hash || pick.hash,
      hash: g.hash || pick.hash,
      title: pick.title,
      pText: (siteD && siteD.pText) || '',
      siteId: pick.siteId || '',
      files: (siteD && siteD.files) || [],
      magnet,
      quality: pick.quality,
      size: pick.size || (siteD && S.parseSize(siteD.sizeText)) || 0,
      state: 'pending',
      percent: 0,
      progressAt: Date.now(),
      alts,
      addedAt: Date.now(),
      ...manualMeta(req),
    };
    store.upsert(rec);
    try { audit(ipOf(req), 'download:best', pick.title, actorOf(req)); } catch (e) { /* 忽略 */ }
    return { ok: true, picked: pick, hash: g.hash, preview: previewOf(rec), corrected: r.corrected || null, query: eff };
  },

  'POST /api/grab': async (req, u, body) => {
    body = body || {};
    const wantPrivate = body.private === true || body.privateOnly === true;
    // 「私人入库」只给超级管理员；管理员和普通成员就算自己发请求也一律拒绝
    if (wantPrivate && !isPrivateOwner(req)) return { ok: false, msg: '只有超级管理员可以用「私人入库」' };
    let url = body.magnet;
    let siteD = null;
    if (body.siteId) {
      siteD = await site.btDetail(body.siteId).catch(() => null);
      if (siteD && siteD.ok && siteD.magnet) url = siteD.magnet;
    }
    if (!url) return { ok: false, msg: body.siteId ? '这条资源暂时取不到磁力，稍等一下再试' : '缺少链接' };
    // 去重闸门：库里已有同一版就拦住，避免重复占空间
    if (!body.force) {
      const nm = body.title || (siteD && siteD.title) || '';
      const d = dupOf(nm);
      if (d) {
        return {
          ok: false,
          dup: d,
          msg: d.level === 'same'
            ? '库里已经有这一版：' + d.hits[0].name
            : '库里已有别的版本：' + d.hits[0].name,
        };
      }
    }
    const r = await N.offlineAdd(url);
    if (!r.ok) return r;
    const rec = {
      id: r.hash || body.hash || url.slice(-40),
      hash: r.hash || body.hash || '',
      title: body.title || (siteD && siteD.title) || r.name || '',
      pText: (body.pText || (siteD && siteD.pText) || ''),
      siteId: body.siteId || '',
      files: body.files || (siteD && siteD.files) || [],
      numFiles: Number(body.numFiles) || 0,
      magnet: url,
      quality: body.quality || '',
      size: Number(body.size) || (siteD && S.parseSize(siteD.sizeText)) || 0,
      state: 'pending',
      percent: 0,
      progressAt: Date.now(),
      addedAt: Date.now(),
      ...manualMeta(req),
      ...(wantPrivate ? { private: true, privateAt: Date.now() } : {}),
    };
    store.upsert(rec);
    try { audit(ipOf(req), wantPrivate ? 'download:private' : 'download', rec.title, actorOf(req)); } catch (e) { /* 忽略 */ }
    return { ok: true, hash: r.hash, preview: previewOf(rec), private: wantPrivate };
  },

  // ---------- 傻瓜式看片：一次点「入库并播」，服务端负责把它变成能播的流 ----------
  // 思路：搜到就立刻提交离线 → 前端每 0.7 秒问一次 /api/play-now/poll
  //       下完自动归档 → 归档完自动取 pickcode → 能播就把 pickcode 交回去，前端直接起播
  //       超过前端设的时限还不就绪，就留在后台，好了前端再弹「可以看了」
  'POST /api/play-now': async (req, u, body) => {
    body = body || {};
    const q = String(body.q || '').trim();
    const panUrl = String(body.panUrl || '');
    const noIso = body.noIso !== false;      // 默认避开 115 不给转码的原盘 / 杜比视界
    let magnet = String(body.magnet || '');
    let siteId = String(body.siteId || '');
    let title = String(body.title || '');
    let quality = String(body.quality || '');
    let size = Number(body.size) || 0;
    let files = body.files || [];
    let pText = String(body.pText || '');
    let hash = String(body.hash || '');
    let pick = null;
    let corrected = null;
    let alts = [];
    // 从 AI 找片点进来的：记下账号/对话/那一轮，下载并入库完成后往那条对话补可播放消息
    const aiCid = String(body.aiCid || '').trim().slice(0, 80);
    const aiMeta = aiCid ? {
      aiUid: String((uidOf && uidOf(req)) || 'guest'),
      aiCid,
      aiTurnId: String(body.aiTurnId || '').trim().slice(0, 80),
      aiTitle: String(body.aiTitle || body.q || '').trim().slice(0, 120),
    } : {};

    // 搜索列表里的资源站条目现在可能只带 siteId、没带磁力（站点隐藏了列表 hash）。
    // 用户点「入库并播」时按 siteId 现取一次磁力，取到就继续走原来的离线/起播流程。
    if (!magnet && siteId) {
      const sd = await site.btDetail(siteId).catch(() => null);
      if (sd && sd.ok && sd.magnet) {
        magnet = sd.magnet;
        if (!hash && sd.hash) hash = sd.hash;
        if (!title && sd.title) title = sd.title;
        if (!files || !files.length) files = sd.files || [];
        if (!pText && sd.pText) pText = sd.pText;
      }
      if (!magnet) return { ok: false, msg: '这条资源暂时取不到磁力，稍等一下再试', pick: title };
    }

    if (!magnet && !siteId) {
      if (!q) return { ok: false, msg: '缺少片名或链接' };
      const r = await findWithFix(q, { limit: 100 });
      const eff = (r.corrected && r.corrected.to) || q;
      corrected = r.corrected || null;
      let list = (r.items || []).filter((x) => x.kind !== 'pan' && (x.magnet || x.siteId) && x.sub !== '预告');
      if (!list.length) return { ok: false, msg: '网上没搜到能下载的版本', suggest: r.suggest || [], corrected };
      const cap = 150 * 1024 ** 3;
      const fit = list.filter((x) => !x.size || x.size <= cap);
      if (fit.length) list = fit;

      const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_.:：·\[\]【（）()]/g, '');
      const qn = norm(eff);
      const keysOf = (x) => titleKeysOf(x);
      const badVer = /(\.iso|bdmv|原盘|remux|杜比|dolby|\bdv\b|\buhd\b)/i;   // 115 不转码的类型
      const score = (x) => {
        let s = 0;
        const keys = keysOf(x);
        if (keys.includes(qn)) s += 100;
        else if (!keys.some((k) => k.includes(qn) || qn.includes(k))) s -= 20;
        else if (keys.some((k) => k.startsWith(qn))) s -= 15;
        if (x.sub) s += 30;
        if (x.quality === '4K' || x.quality === '1080P') s += 25;
        if (/国英|国语|国配|多音轨/i.test(x.title)) s += 12;
        if (/中字|简繁|简体|繁体/i.test(x.title)) s += 10;
        s += Math.min(x.seeders, 15);
        if (/\.mkv|\.mp4/i.test(x.title)) s += 10;
        if (noIso && badVer.test(x.title)) s -= 120;      // 能播的排前面，原盘垫底
        return s;
      };
      list.sort((a, b) => score(b) - score(a));
      const exact = list.filter((x) => keysOf(x).includes(qn));
      // 同「自动挑最佳版本」：没有完全同名时先确认，不直接起播一个不相干的片子。
      if (!exact.length && !body.allowApprox) {
        return {
          ok: false, needConfirm: true, approximate: true,
          pick: list[0], corrected,
          msg: `没有找到和「${eff}」完全同名的资源；最接近的是「${list[0].title}」，确定要继续吗？`,
        };
      }
      if (exact.length) list = exact.concat(list.filter((x) => !exact.includes(x)));
      pick = list[0];
      alts = list.slice(1, 6).map(altOf).filter(Boolean);
      siteId = String(pick.siteId || '');
      const siteD = siteId ? await site.btDetail(siteId).catch(() => null) : null;
      magnet = (siteD && siteD.ok && siteD.magnet) || pick.magnet;
      title = pick.title;
      quality = pick.quality || '';
      size = pick.size || 0;
      files = (siteD && siteD.files) || [];
      pText = (siteD && siteD.pText) || '';
      hash = String(pick.hash || '');
      // 种子里全是 ISO / m2ts 的话别白下，直接回话让用户换片
      const onlyIso = files.length && files.every((f) => /\.(iso|m2ts)$/i.test(String((f && f.name) || '')));
      if (onlyIso && noIso) {
        return { ok: false, msg: '只搜到原盘镜像（115 不能在线播），我帮你换个普通版本', onlyIso: true, pick: title };
      }
    }

    // 网盘分享链接：115 秒传，几秒就能进云下载，是最快能起播的一条路
    if (!magnet && panUrl) {
      const cloud = await cloudCid();
      if (!cloud) return { ok: false, msg: '未找到「云下载」目录' };
      const tr = await N.transferShare(panUrl, cloud);
      if (!tr.ok) return { ok: false, msg: tr.msg || '转存失败（链接可能失效或需要 VIP）', pick: title };
      const rec = store.upsert({
        id: 'pan_' + panUrl.replace(/\W/g, '').slice(-20),
        title: title || panUrl,
        panUrl, quality, size,
        state: 'pending', percent: 0, addedAt: Date.now(), quick: true, pan: true,
        ...manualMeta(req),
        ...aiMeta,
      });
    try { audit(ipOf(req), 'playnow:pan', rec.title, actorOf(req)); } catch (e) { /* 忽略 */ }
      return { ok: true, id: rec.id, pick: title, quality, pan: true, corrected: null };
    }

    const g = await N.offlineAdd(magnet);
    if (!g.ok) return { ok: false, msg: g.msg || '提交离线任务失败', pick: title };
    const rec = store.upsert({
      id: g.hash || hash || ('qp_' + Date.now()),
      hash: g.hash || hash,
      title, pText, siteId, files, magnet,
      quality, size,
      state: 'pending', percent: 0, addedAt: Date.now(), quick: true,
      progressAt: Date.now(), alts,
      ...manualMeta(req),
      ...aiMeta,
    });
    try { audit(ipOf(req), 'playnow', rec.title, actorOf(req)); } catch (e) { /* 忽略 */ }
    return { ok: true, id: rec.id, pick: title, quality, corrected, sizeText: size >= 1024 ** 3 ? (size / 1024 ** 3).toFixed(1) + 'GB' : (size ? Math.round(size / 1024 ** 2) + 'MB' : '') };
  },

  // 轮询一条「入库并播」的进度：download（在转存/下载）→ settling（归档中）→ ready / unsupported
  'GET /api/play-now/poll': async (req, u) => {
    const id = String(u.searchParams.get('id') || '');
    if (!id) return { ok: false, msg: '缺少 id' };
    let rec = store.all().find((x) => String(x.id) === id || String(x.hash) === id);
    if (!rec || !canSeeRecord(req, rec)) return { ok: true, stage: 'gone', msg: '这条已经不在队列里了' };

    let percent = Number(rec.percent) || 0;
    let taskSeen = false;
    if (!(rec.state === 'done' && rec.fid)) {
      try {
        const tl = await allOfflineTasks();
        const t = tl.find((x) => String(x.hash || '').toLowerCase() === String(rec.hash || '').toLowerCase());
        if (t) { taskSeen = true; percent = Math.max(percent, Number(t.percent) || 0); }
      } catch (e) { /* 拿不到进度就按本地记录走 */ }

      // 还在下：只有「真的看到任务在跑」才报百分比；
      // 115 下完会把任务从列表里撤掉，这时候报 0% 会让人以为它没开始下。
      if (!rec.pan && percent < 100 && (taskSeen || Date.now() - (Number(rec.addedAt) || Date.now()) < 20000)) {
        return { ok: true, stage: taskSeen ? 'download' : 'queue', percent: taskSeen ? percent : 0, title: rec.finalName || rec.title, pick: rec.title };
      }
      // 归档要搬几十个 G 的文件，可能好几分钟。这里改成「后台跑、立刻回话」，
      // 否则前端每 0.7 秒发的请求会卡在一次搬运里，浮层就一直停在旧进度上（表现为卡住不动）。
      if (!QPSET.has(String(rec.id)) && Date.now() - (Number(QP_TRY.get(String(rec.id))) || 0) > 8000) {
        QP_TRY.set(String(rec.id), Date.now());
        QPSET.add(String(rec.id));
        settle(rec)
          .then((done) => {
            if (done && done.fid) store.upsert({ id: rec.id, state: done.state || 'done', fid: done.fid, dir: done.dir, finalName: done.finalName, percent: 100 });
          })
          .catch((e) => { console.log('[入库并播] 归档失败', rec.title, e.message); })
          .finally(() => QPSET.delete(String(rec.id)));
      }
      return { ok: true, stage: 'settling', percent: 100, title: rec.finalName || rec.title, msg: '115 已经下完了，正在归档进影视库' };
    }

    let t;
    try {
      t = await resolvePlayTarget(String(rec.fid), String(rec.dir || ''), String(rec.finalName || ''));
    } catch (e) {
      return { ok: true, stage: 'unsupported', title: rec.finalName || rec.title, itemId: String(rec.fid), dir: rec.dir || '', msg: e.message };
    }
    const v = await N.videoInfo(t.pc).catch(() => null);
    if (!v || !v.video_url) {
      return { ok: true, stage: 'unsupported', title: rec.finalName || t.name || rec.title, itemId: String(rec.fid), dir: rec.dir || '', pc: t.pc, msg: '115 没给出能在线转码的流（原盘 / 杜比视界常见）' };
    }
    warmPlaylist(v.video_url, t.pc);
    // 补齐兜底：正常在 settle 完成时已经写过；老记录 / 归档路径没写过的，起播前再补一次（幂等）
    if (notifyAiDownload && rec.aiCid && !rec.aiNotifiedAt) { try { notifyAiDownload(rec); } catch (e) { /* 不打断起播 */ } }
    return { ok: true, stage: 'ready', title: rec.finalName || t.name || rec.title, itemId: String(rec.fid), dir: rec.dir || '', pc: t.pc };
  },

  // 后台跑完的那些：前端定时来问，好了就弹「可以看了」
  'GET /api/play-now/watch': async (req) => {
    const all = store.all().filter((x) => x.quick && !['deleted', 'purged'].includes(x.state));
    const items = filterRecords(req, all);
    // 兜底：下载完成/归档成功的记录，如果是当前账号从 AI 找片发起的，补写对话通知（幂等）
    if (notifyAiDownload) {
      const me = String((uidOf && uidOf(req)) || 'guest');
      for (const x of items) {
        if (!x.aiCid || x.aiNotifiedAt || x.state !== 'done' || !x.fid) continue;
        if (String(x.aiUid || 'guest') !== me) continue;
        try { notifyAiDownload(x); } catch (e) { /* 通知失败不影响队列提示 */ }
      }
    }
    return {
      ok: true,
      items: items.slice(0, 20).map((x) => ({
        id: x.id,
        title: x.finalName || x.title,
        state: x.state,
        percent: Number(x.percent) || 0,
        itemId: String(x.fid || ''),
        dir: x.dir || '',
        private: !!x.private,
        iso: (x.files || []).length > 0
          && (x.files || []).every((f) => /\.(iso|m2ts)$/i.test(String((f && f.name) || ''))),
      })),
    };
  },

  // ---------- 主动下载悬浮泡泡 ----------
  // 只返回当前账号自己主动点下载的任务；每日推荐、追更等系统任务没有 manual 标记，不会出现在这里。
  'GET /api/dl-bubble': async (req) => {
    const me = String((uidOf && uidOf(req)) || 'guest');
    const now = Date.now();
    const items = [];
    store.all().forEach((rec) => {
      if (!rec || rec.manual !== true) return;
      if (String(rec.manualUid || '') !== me) return;
      if (!canSeeRecord(req, rec)) return;
      const phase = bubblePhaseOf(rec, now);
      if (phase === 'hidden') return;
      let pct = Number(rec.percent) || 0;
      if (rec.state === 'settling' || rec.state === 'settle_failed') pct = 100;
      pct = Math.max(0, Math.min(100, Math.round(pct)));
      const err = String(rec.settleError || rec.switchError || (phase === 'failed' ? '下载失败' : '') || '').slice(0, 160);
      items.push({
        id: String(rec.id),
        title: String(rec.finalName || rec.title || '未命名影片').slice(0, 120),
        state: String(rec.state || ''),
        phase,
        percent: pct,
        size: Number(rec.size) || 0,
        failedAt: Number(rec.failedAt) || 0,
        settledAt: Number(rec.settledAt) || 0,
        error: err,
      });
    });
    return { ok: true, uid: me, now, items: items.slice(0, 30) };
  },

  'POST /api/dl-bubble/ack': async (req, u, body) => {
    const me = String((uidOf && uidOf(req)) || 'guest');
    const kind = body && body.kind === 'done' ? 'done' : 'failed';
    const raw = body && (Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []));
    const ids = (raw || []).map((x) => String(x)).filter(Boolean).slice(0, 20);
    if (!ids.length) return { ok: true, count: 0 };
    const rows = store.all();
    let count = 0;
    ids.forEach((id) => {
      const rec = rows.find((x) => x && String(x.id) === id);
      if (!rec || rec.manual !== true || String(rec.manualUid || '') !== me || !canSeeRecord(req, rec)) return;
      const patch = { id: rec.id };
      if (kind === 'done') {
        if (rec.state !== 'done') return;
        patch.bubbleDoneAckAt = Date.now();
      } else {
        if (!['dl_failed', 'settle_failed', 'move_failed'].includes(String(rec.state || ''))) return;
        patch.bubbleFailAckAt = Date.now();
      }
      store.upsert(patch);
      count++;
    });
    return { ok: true, count };
  },

  // 磁力详情：入库前预览「会建成什么文件夹、一共几集」
  'GET /api/bt': async (req, u) => {
    const id = u.searchParams.get('id') || u.searchParams.get('url') || '';
    if (!id) return { ok: false, msg: '缺少资源 ID' };
    const d = await site.btDetail(id);
    if (!d.ok) return { ok: false, msg: '资源页打不开（可能需要重新登录资源站）' };
    const rec = { title: d.title, pText: d.pText, files: d.files };
    return { ok: true, detail: d, preview: previewOf(rec) };
  },

  'GET /api/tasks': async () => {
    const tl = await N.offlineTasks(1, 100);
    return tl;
  },

  // 云下载里还没归档的条目（同簇文件会合并成一「包」展示）
  'GET /api/cloud/pending': async (req) => {
    let cloud;
    try { cloud = await cloudCid(); }
    catch (e) { return { ok: false, msg: n115Msg(e), items: [] }; }
    if (!cloud) return { ok: false, msg: '未找到「云下载」目录', items: [] };
    let rows;
    try { rows = await N.listAll(cloud); }
    catch (e) { return { ok: false, msg: n115Msg(e), items: [] }; }
    const items = [];
    const used = new Set();
    for (const x of rows) {
      if (used.has(String(x.fid || x.cid))) continue;
      const rec = { title: x.n };
      const pk = P.pickPack(rec, rows.filter((r) => !used.has(String(r.fid || r.cid))));
      const picked = pk.mode === 'none' ? [x] : pk.items;
      picked.forEach((r) => used.add(String(r.fid || r.cid)));
      const p = fixParsedTitle(C.parse(x.n));
      if (picked.length > 1) Object.assign(p, P.asPack(p));
      items.push({
        id: String(x.fid || x.cid),
        name: x.n,
        to: picked.length > 1 ? P.folderName(p) : C.buildName(p),
        dir: C.decide(p).dir,
        mode: picked.length > 1 ? 'pack' : 'single',
        count: picked.length,
        likely: looksLikeVideo(x.n) || picked.length > 1,
      });
    }
    return { ok: true, items: filterNamed(req, items, (x) => [x && x.name, x && x.to].join(' ')) };
  },

  // 把云下载里的条目批量归档（能聚成整包的一起搬进同一个文件夹）
  'POST /api/cloud/settle': async (req, u, body) => {
    let cloud;
    try { cloud = await cloudCid(); }
    catch (e) { return { ok: false, msg: n115Msg(e), items: [] }; }
    if (!cloud) return { ok: false, msg: '未找到「云下载」目录' };
    const ph = await playhouse();
    let rows;
    try { rows = await N.listAll(cloud); }
    catch (e) { return { ok: false, msg: n115Msg(e), items: [] }; }
    const all = body && body.all === true;
    const out = [], skipped = [];
    const used = new Set();
    for (const x of rows) {
      const xid = String(x.fid || x.cid);
      if (used.has(xid)) continue;
      const rest = rows.filter((r) => !used.has(String(r.fid || r.cid)));
      const rec = { title: x.n };
      const pk = P.pickPack(rec, rest);
      const picked = pk.mode === 'none' ? [x] : pk.items;
      if (!all && !looksLikeVideo(x.n) && picked.length < 2) { skipped.push(x.n); used.add(xid); continue; }
      picked.forEach((r) => used.add(String(r.fid || r.cid)));
      try {
        const r = await settlePack(rec, pk.mode === 'none' ? { mode: 'file', items: [x] } : pk, ph);
        out.push({ id: xid, from: x.n, to: r.finalName, dir: r.dir, mode: r.mode, count: r.fileCount, moved: r.moved });
        store.upsert({ id: xid, title: x.n, finalName: r.finalName, parsed: r.parsed, dir: r.dir, mode: r.mode, fileCount: r.fileCount, state: r.moved ? 'done' : 'move_failed', settledAt: Date.now(), addedAt: Date.now() });
      } catch (e) {
        out.push({ id: xid, from: x.n, error: e.message });
      }
      await N.sleep(500);
    }
    markLiveDirty(3000);
    return { ok: true, items: out, done: out.filter((x) => x.moved).length, skipped };
  },

  // 整理散落文件：把某个分类目录里同簇的散落视频收进文件夹
  'POST /api/repack': async (req, u, body) => {
    const ph = await playhouse();
    const dry = body && body.dry !== false;         // 默认只预览
    const only = body && body.dir ? String(body.dir) : '';
    const dirs = only ? { [only]: ph.dirs[only] } : ph.dirs;
    const report = [];
    for (const [name, cid] of Object.entries(dirs)) {
      if (!cid) continue;
      let rows;
      try { rows = await N.listAll(cid); } catch (e) { report.push({ dir: name, error: e.message }); continue; }
      // 只处理散落的视频文件（正在下载的 .td 之类不碰）
      const files = rows.filter((x) => x.fid && P.isVideo(x.n));
      const groups = P.clusterFiles(files).filter((g) => g.length >= 2);
      for (const g of groups) {
        const eps = g.filter((x) => P.episodeOf(x.n));
        if (eps.length < 2) continue;                 // 不像分集，跳过
        const rec = { title: g[0].n };
        const parsed = fixParsedTitle(C.parse(g[0].n));
        Object.assign(parsed, P.asPack(parsed));
        const folder = P.folderName(parsed);
        const plan = P.namePlan(parsed, g);
        const item = { dir: name, folder, count: g.length, eps: eps.length, sample: plan.slice(0, 2).map((x) => x.to) };
        if (!dry) {
          try {
            let folderCid = await N.mkdir(cid, folder);
            if (!folderCid) {
              const rows2 = await N.listAll(cid);
              const hit = rows2.find((x) => !x.fid && x.n === folder);
              folderCid = hit ? String(hit.cid) : null;
            }
            if (!folderCid) throw new Error('建文件夹失败');
            const moved = await N.moveMany(g.map((x) => String(x.fid)), folderCid);
            const r = await N.renameMany(plan);
            item.moved = moved;
            item.renamed = r.done;
          } catch (e) { item.error = e.message; }
        }
        report.push(item);
      }
    }
    if (!dry) markLiveDirty(3000);
    return { ok: true, dry, items: report, groups: report.length };
  },

  // 115 分享链接转存到「云下载」，再走自动入库
  'POST /api/grab-pan': async (req, u, body) => {
    const url = String(body.url || '');
    if (!url) return { ok: false, msg: '缺少分享链接' };
    // 去重闸门：网盘转存同样先去库里查一遍
    if (!body.force) {
      const d = dupOf(body.title || '');
      if (d) {
        return {
          ok: false,
          dup: d,
          msg: d.level === 'same'
            ? '库里已经有这一版：' + d.hits[0].name
            : '库里已有别的版本：' + d.hits[0].name,
        };
      }
    }
    const cloud = await cloudCid();
    if (!cloud) return { ok: false, msg: '未找到「云下载」目录' };
    const r = await N.transferShare(url, cloud);
    if (!r.ok) return { ok: false, msg: r.msg || '转存失败（链接可能失效或需要 VIP）' };
    store.upsert({
      id: 'pan_' + url.replace(/\W/g, '').slice(-20),
      title: body.title || url,
      panUrl: url,
      quality: body.quality || '',
      state: 'pending',
      percent: 0,
      addedAt: Date.now(),
      ...manualMeta(req),
    });
    return { ok: true, msg: '已转存到「云下载」，稍后自动入库' };
  },

  'POST /api/clear-tasks': async (req, u, body) => {
    const limit = Number(body.limit || 200);
    const tl = await N.offlineTasks(1, Math.min(limit, 100));
    const done = tl.tasks.filter((t) => t.percent >= 100).map((t) => t.hash);
    if (!done.length) return { ok: true, cleared: 0, msg: '没有已完成的任务' };
    let n = 0;
    for (let i = 0; i < done.length; i += 20) {
      const chunk = done.slice(i, i + 20);
      const ok = await N.offlineClear(chunk);
      if (ok) n += chunk.length;
      await N.sleep(1200);
    }
    return { ok: true, cleared: n, total: done.length };
  },

  'POST /api/settle': async (req, u, body) => {
    const rec = store.all().find((x) => x.id === body.id);
    if (!rec || !canSeeRecord(req, rec)) return { ok: false, msg: '记录不存在' };
    try {
      const r = await settle(rec);
      return { ok: true, item: r };
    } catch (e) {
      // 云下载里没有文件：很可能已经进库了（手动整理过 / 转存直入），对账而不是报错
      if (/没找到对应条目|还在转存/.test(e.message)) {
        const aligned = await settleByLibrary(rec, '手动入库时云下载里没有文件，库里已有').catch(() => null);
        if (aligned) return { ok: true, item: aligned };
      }
      return { ok: false, msg: e.message };
    }
  },

  // 换源：取消当前任务，并把 115 云下载里已经落了一半的文件一起清掉；
  // 配了回收站密钥的顺手彻底删除，绝不只是删一条队列记录。
  'POST /api/queue/switch': async (req, u, body) => {
    const id = String((body && body.id) || '');
    if (!id) return { ok: false, msg: '缺少 id' };
    const rec = store.all().find((x) => String(x.id) === id || String(x.hash) === id);
    if (rec && !canSeeRecord(req, rec)) return { ok: false, msg: '记录不存在' };
    const r = await switchQueue(id, { auto: false, reason: '手动换源' });
    try { audit(ipOf(req), 'queue:switch', (rec && rec.title) || id, actorOf(req)); } catch (e) { /* 忽略 */ }
    return r;
  },

  // 从下载队列移除一条：默认连 115 里的离线任务一起删（不动已经下到网盘的文件）
  'POST /api/queue/remove': async (req, u, body) => {
    const id = String((body && body.id) || '');
    if (!id) return { ok: false, msg: '缺少 id' };
    const rec = store.all().find((x) => String(x.id) === id || String(x.hash) === id);
    if (!rec) return { ok: false, msg: '记录不存在（可能已经同步移除了）' };
    if (!canSeeRecord(req, rec)) return { ok: false, msg: '记录不存在（可能已经同步移除了）' };
    let task = null;             // true=删了，false=还在跑，null=本来就不在 115 列表里
    let taskCompleted = false;
    if (body.delTask !== false && rec.hash) {
      try {
        const ok = await N.offlineClear([rec.hash]);
        if (ok) task = true;
        else {
          // 115 说没删成功：先确认任务是不是还在列表里。
          // 不在列表里=已经完成/已经被别处删掉，本地记录可以安全收走；
          // 还在列表里=可能仍在跑，绝不能只删本地记录让用户再也看不到它。
          let list = null;
          try { list = await allOfflineTasks(); } catch (e) { list = null; }
          if (list) {
            const t = list.find((x) => String(x.hash || '').toLowerCase() === String(rec.hash).toLowerCase());
            if (!t) task = null;
            else if (Number(t.status) === 2 || /成功/.test(String(t.statusText || ''))) { task = null; taskCompleted = true; }
            else task = false;
          } else {
            task = false;   // 连任务列表都读不到，按“还在”处理，先保记录
          }
          if (task === false && !body.force) {
            console.log('[队列] 删除离线任务失败，保留本地记录', rec.title, rec.hash);
            return {
              ok: false, kept: true, taskDeleted: false,
              msg: '115 里的任务没删掉，队列记录先保留着。可以再试一次，或确认后只移除本地记录。',
            };
          }
        }
      } catch (e) {
        task = false;
        console.log('[队列] 删除离线任务异常，保留本地记录', e.message);
        if (!body.force) {
          return {
            ok: false, kept: true, taskDeleted: false,
            msg: '连 115 时出错，任务状态没确认，队列记录先保留着。可以再试一次，或确认后只移除本地记录。',
          };
        }
      }
    }
    store.remove(rec.id);
    // 如果它已经被自动入库并记了台账，把台账也清掉，免得第二天又去删一遍
    try { DAY.untrack(rec.id); } catch (e) { /* 忽略 */ }
    markLiveDirty(1000);
    try { audit(ipOf(req), 'queue:remove', rec.title || rec.pText || rec.id, actorOf(req)); } catch (e) { /* 忽略 */ }
    return {
      ok: true, taskDeleted: task, taskCompleted, removed: rec.title || rec.pText || '',
      ...(task === false ? { msg: '已移除本地记录；115 任务可能还在跑，请到 115 里确认' } : {}),
    };
  },

  // 影视库台账读取已搬到 lib/routes/library.js（GET /api/library）

  // 一键清失败记录：只把队列里的失败条目收走，115 的离线任务和网盘文件都不动。
  // 管理员可清全部；普通登录账号只能清自己主动下载且自己有权看到的失败记录，不能顺手清掉别人的/系统自动任务。
  'POST /api/queue/clean-failed': async (req) => {
    const FAIL = ['dl_failed', 'settle_failed', 'move_failed'];
    const all = store.all();
    const admin = !!(isAdminReq && isAdminReq(req));
    const me = String((uidOf && uidOf(req)) || 'guest');
    const list = all.filter((x) => {
      if (!FAIL.includes(x.state)) return false;
      if (admin) return true;
      if (String(x.manualUid || '') !== me) return false;
      return canSeeRecord(req, x);
    });
    let n = 0;
    for (const rec of list) {
      store.remove(rec.id);
      try { DAY.untrack(rec.id); } catch (e) { /* 忽略 */ }
      n++;
    }
    markLiveDirty(1000);
    const tail = admin ? '' : '（只清你自己主动下载的失败记录）';
    return { ok: true, removed: n, msg: n ? `已清掉 ${n} 条失败记录${tail}（115 里的任务和网盘文件都没动）` : '没有失败记录' };
  },
  };
};