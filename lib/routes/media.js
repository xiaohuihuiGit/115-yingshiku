'use strict';
/*
 * 外部连接 · 第一半：海报代理 / 刮削（海报评分简介）/ 详情
 * 按系统拆路由的第六批（设置 / 账号 / 追更 / 台账 / 找片源 之后）
 *
 * 只搬家、不改逻辑；键名与返回字段保持原样。
 * 播放、投屏、邮件、edge 属于同一批的后半，等这半边稳定后再搬，避免一次动太多。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function mediaRoutes(ctx) {
  const { PATHS, LIVE, SCRAPE, META, RECS, isAdminReq, markLiveDirty, EDGE, edgeBase, edgeKey, saveEdge, audit, actorOf, ipOf, N, MAIL,
    CAST_DEVICES, DLNA, newCastToken, castTokenOk, lanBase, is115PlayUrl, PRIVATE, favs, accountUid } = ctx;
  const uidOf = (req) => {
    try { if (typeof accountUid === 'function') return String(accountUid(req) || 'local'); } catch (e) { /* 忽略 */ }
    return 'local';
  };
  const starOf = (req, id, fallback) => {
    try {
      if (favs && typeof favs.hasFor === 'function') return favs.hasFor(uidOf(req), id);
    } catch (e) { /* 忽略 */ }
    return !!fallback;
  };

  // 取不到图时回一张 1×1 透明图 + 404。以前是回 200 加一段 JSON，
  // 浏览器把 JSON 当图片解码失败，卡片上就会闪一下裂图。
  const PLACEHOLDER = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const noPoster = (res) => {
    res.writeHead(404, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': PLACEHOLDER.length });
    res.end(PLACEHOLDER);
    return undefined;                   // 响应已写完
  };
  const libItems = (req) => {
    const rows = (LIVE.cache && LIVE.cache.items) || [];
    return PRIVATE && typeof PRIVATE.visibleItems === 'function' ? PRIVATE.visibleItems(req, rows) : rows;
  };

  return {
    // ---------- 海报代理（绕开豆瓣/猫眼的防盗链，本地缓存 30 天）----------
    'GET /api/poster': async (req, u, body, res) => {
      let pu;
      try { pu = new URL(String(u.searchParams.get('u') || '')); } catch (e) { return noPoster(res); }
      const host = pu.hostname.toLowerCase();
      const okHost = /(^|\.)doubanio\.com$/.test(host) || /(^|\.)douban\.com$/.test(host)
        || /(^|\.)tmdb\.org$/.test(host) || /(^|\.)mzstatic\.com$/.test(host)
        || /(^|\.)bgm\.tv$/.test(host) || /(^|\.)tvmaze\.com$/.test(host)
        || /(^|\.)tutu\.pm$/.test(host);   // 资源站作品海报（作品卡 / 切季用）
      if (!okHost) return noPoster(res);

      const dir = PATHS.p('cache', 'posters');
      const key = crypto.createHash('sha1').update(host + pu.pathname + '?' + pu.search).digest('hex');
      const hit = ['jpg', 'png', 'webp'].map((e) => path.join(dir, key + '.' + e)).find((f) => fs.existsSync(f));
      if (hit) {
        res.writeHead(200, { 'Content-Type': hit.endsWith('.png') ? 'image/png' : hit.endsWith('.webp') ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'public, max-age=2592000' });
        return fs.createReadStream(hit).pipe(res);
      }

      const referer = /douban/.test(host) ? 'https://movie.douban.com/' : (pu.origin + '/');
      const imgHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Referer: referer,
        Accept: 'image/*',
      };
      // 慢图床不能把海报请求一直挂住：单张图最多等 6 秒，超时就走下面的换图床兜底。
      let r = await fetch(pu.href, { headers: imgHeaders, signal: AbortSignal.timeout(6000) }).catch(() => null);
      // 豆瓣有些海报给的是带签名的 qnmob3-sign 地址，签名过期后固定 403；
      // 同一张图的 path 在 img9 这类稳定图床上还在，换 host 再取一次，别让整张卡片变空。
      if ((!r || !r.ok) && /\.doubanio\.com$/.test(host)) {
        const alt = 'https://img9.doubanio.com' + pu.pathname;
        r = await fetch(alt, { headers: imgHeaders, signal: AbortSignal.timeout(6000) }).catch(() => null);
      }
      if (!r || !r.ok) return noPoster(res);
      // 图床抽风时会用 200 回一段 JSON / HTML，这种不能当图片存进缓存
      const ct = String(r.headers.get('content-type') || 'image/jpeg');
      if (!/^image\//i.test(ct)) return noPoster(res);
      const buf = Buffer.from(await r.arrayBuffer());
      const ext = /png/.test(ct) ? 'png' : /webp/.test(ct) ? 'webp' : 'jpg';
      try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, key + '.' + ext), buf);
      } catch (e) { /* 存不下就算了，不影响显示 */ }
      res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=2592000' });
      res.end(buf);
      return undefined;                 // 响应已写完
    },

    'POST /api/meta': async (req, u, body) => {
      const list = Array.isArray(body && body.items) ? body.items : [];
      const map = await META.lookupMany(list);
      return { ok: true, map };
    },

    // ---------- 刮削（海报 / 评分 / 简介）----------
    // 服务端一次算好，前端直接拿：{ 片名: {img, rate, year} }
    'GET /api/posters': async (req) => {
      const items = libItems(req);
      const map = {};
      items.forEach((x) => {
        const d = SCRAPE.get(x.name);
        if (d && (d.img || d.rate)) {
          map[x.name] = {
            img: d.img || '', rate: d.rate || '', year: d.year || '',
            types: (d.types || []).slice(0, 4), region: d.region || '',
          };
        }
      });
      return { ok: true, count: Object.keys(map).length, map, at: Date.now() };
    },

    'GET /api/scrape/status': async (req) => {
      const st = SCRAPE.status();
      // 说明文件（.nfo 之类）不算片子，不混进「库里有几部 / 几部有海报」里
      const items = libItems(req).filter((x) => !SCRAPE.isSidecar(x.name));
      let withPoster = 0, tracked = 0;
      items.forEach((x) => { if (SCRAPE.get(x.name)) withPoster++; });
      return { ok: true, ...st, libTotal: items.length, libWithPoster: withPoster, tracked, settings: SCRAPE.settings() };
    },

    'GET /api/scrape/settings': async () => ({ ok: true, settings: SCRAPE.settings() }),

    'POST /api/scrape/settings': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      try {
        const s = SCRAPE.saveSettings(body || {});
        return { ok: true, settings: s };
      } catch (e) {
        return { ok: false, msg: '保存失败：' + e.message };
      }
    },

    // 开始刮削：mode=missing 只补缺的 / all 全部重刮
    'POST /api/scrape/run': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const mode = (body && body.mode) === 'all' ? 'all' : 'missing';
      // 说明文件（.nfo 之类）不送去刮
      const items = ((LIVE.cache && LIVE.cache.items) || []).filter((x) => x.name && !SCRAPE.isSidecar(x.name));
      if (!items.length) return { ok: false, msg: '影视库还是空的，先入库再刮削' };
      if (SCRAPE.status().running) return { ok: false, msg: '已经在刮了，别重复启动' };
      // 后台跑，接口立刻返回，前端轮询进度
      SCRAPE.runBatch(items.map((x) => ({ name: x.name })), { mode })
        .then((r) => { console.log('[刮削] 完成', r.ok, '成功', r.ok, '没找到', r.miss); markLiveDirty(1500); })
        .catch((e) => console.log('[刮削] 出错', e.message));
      return { ok: true, started: true, total: items.length, mode };
    },

    'POST /api/scrape/stop': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return SCRAPE.stop();
    },

    // 单条刮削（详情页「重新刮削」按钮用）
    'POST /api/scrape/one': async (req, u, body) => {
      const name = String((body && body.name) || '');
      if (!name) return { ok: false, msg: '缺少片名' };
      const r = await SCRAPE.resolve(name, { force: !!(body && body.force) });
      return { ok: !!r.data, data: r.data, cached: r.cached };
    },

    // ---------- 详情页：库里条目 + 豆瓣资料（含简介）+ 是否文件夹 ----------
    'GET /api/detail': async (req, u) => {
      const id = String(u.searchParams.get('id') || '');
      const dir = String(u.searchParams.get('dir') || '');
      const name = String(u.searchParams.get('name') || '');
      if (PRIVATE && id && typeof PRIVATE.canAccessId === 'function' && !PRIVATE.canAccessId(req, id)) {
        return { ok: false, msg: '没有权限' };
      }
      const cached = ((LIVE.cache && LIVE.cache.items) || []).find((x) => String(x.id) === id);
      const item = cached || { id, name, dir, isDir: /文件夹/.test('') };
      const nm = name || item.name || '';
      // inLib：这份文件是不是真在库里。详情页可能只是「资源站的作品资料」（库里一份文件都没有），
      // 前端必须靠这个标记决定给「播放」还是「入库并播」，不能拿作品资料假装能播。
      const itemOut = { id: item.id, name: nm, dir: item.dir || dir, size: item.size || 0, isDir: !!item.isDir, star: starOf(req, item.id, item.star), tracked: !!item.tracked, inLib: !!cached };
      // 详情页的「季数」：豆瓣 TV 条目能给出同系列的兄弟季；这里统一补一次，
      // 前端只负责展示和跳转，不靠用户重新搜索。
      const attachSeasons = async (metaOut) => {
        if (!metaOut) return;
        const title = String(metaOut.title || nm || '');
        const types = (metaOut.types || []).join(' ');
        const likelySeries = !!metaOut.isTv
          || /第\s*[零一二三四五六七八九十\d]{1,3}\s*季|年番\s*\d|season\s*\d|s\d{1,2}/i.test(title)
          || /动画|剧集|电视剧|连续剧/.test(types);
        if (!likelySeries && !metaOut.id) return;
        try {
          const list = await META.seasonsOf(title, metaOut.id, metaOut);
          if (Array.isArray(list) && list.length > 1) metaOut.seasons = list;
        } catch (e) { /* 查不到季列表不影响详情页 */ }
      };
      // 刮削过的先用刮削缓存（快、且多源合并过），没刮过再走老的豆瓣接口
      const y = (String(nm).match(/(19|20)\d{2}/) || [])[0] || '';
      let t = String(nm).split(/[(（\[【]/)[0].trim();
      t = t.replace(/\b(4K|2160p|1080p|720p|HDR|REMUX|WEB-?DL|BluRay|S\d{1,2})\b.*$/i, '').trim() || nm;
      const sc = SCRAPE.get(nm);
      let metaOut = null;
      if (sc && (sc.img || sc.rate || sc.intro)) {
        metaOut = {
          title: sc.title || nm, year: sc.year || '', rate: sc.rate || '', img: sc.img || '',
          intro: sc.intro || '', types: sc.types || [], directors: sc.directors || [],
          actors: sc.actors || [], region: sc.region || '', episodes: sc.episodes || '',
          aka: [], isTv: !!sc.isTv, sources: sc.sources || [],
        };
        // 老刮削缓存只存了海报/评分，intro 可能是空的：别直接返回「暂无简介」，
        // 按片名+年份定位豆瓣条目后补详情简介（失败再由猫眼短评兜底）。
        if (!metaOut.intro) {
          try {
            const st = sc.title || t || nm;
            const sy = y || String(sc.year || '');
            const map = await META.lookupMany([{ title: st, year: sy }]).catch(() => ({}));
            const dm = map[META.norm(st) + '|' + sy] || Object.values(map)[0];
            if (dm && dm.id) {
              const full = await META.fullMeta(dm.id, !!dm.isTv).catch(() => null);
              if (full && full.intro) metaOut.intro = full.intro;
            }
          } catch (e) { /* 补不到简介时走下面的猫眼兜底 */ }
        }
        if (!metaOut.intro) {
          try {
            const my = await RECS.maoyanLookup(metaOut.title || t || nm);
            if (my && my.note) {
              metaOut.intro = my.note;
              metaOut.maoyan = my.rate || 0;
              metaOut.release = my.release || '';
              metaOut.sources = [...new Set([...(metaOut.sources || []), '猫眼'])];
            }
          } catch (e) { /* 补位失败不影响详情页 */ }
        }
        await attachSeasons(metaOut);
        return { ok: true, item: itemOut, scraped: true, meta: metaOut };
      }
      const map = await META.lookupMany([{ title: t, year: y }]).catch(() => ({}));
      const meta = map[META.norm(t) + '|' + y] || null;
      let full = null;
      if (meta && meta.id) full = await META.fullMeta(meta.id, meta.isTv).catch(() => null);
      metaOut = meta ? { ...meta, intro: (full && full.intro) || '', aka: (full && full.aka) || [] } : null;
      // 豆瓣查不到、或是有条目但没简介时，去猫眼补：购票评分 / 上映信息 / 一句话短评
      // （猫眼没有长简介接口，只能补到这些，别在前端假装是豆瓣简介）
      if (!metaOut || !metaOut.intro) {
        try {
          const my = await RECS.maoyanLookup(t || nm);
          if (my) {
            metaOut = metaOut || { title: t || nm, year: '', rate: '', img: '', directors: [], actors: [], types: [], region: '', intro: '' };
            if (!metaOut.rate && my.rate) metaOut.rate = String(my.rate);
            if (!metaOut.intro && my.note) metaOut.intro = my.note;
            if (!metaOut.img && my.img) metaOut.img = my.img;
            metaOut.maoyan = my.rate || 0;
            metaOut.release = my.release || '';
            metaOut.sources = [...(metaOut.sources || []), '猫眼'];
          }
        } catch (e) { /* 补位失败不影响详情页 */ }
      }
      await attachSeasons(metaOut);
      return { ok: true, item: itemOut, meta: metaOut };
    },

    // ---------- 投屏（DLNA）：找电视 → 推地址 → 遥控 ----------
    'GET /api/cast/devices': async () => {
      if (Date.now() - CAST_DEVICES.at < 15000 && CAST_DEVICES.list.length) {
        return { ok: true, devices: CAST_DEVICES.list, cached: true };
      }
      const list = await DLNA.discover(3200);
      CAST_DEVICES.at = Date.now();
      CAST_DEVICES.list = list;
      return { ok: true, devices: list, lan: lanBase() };
    },

    'POST /api/cast/play': async (req, u, body) => {
      const pc = String((body && body.pc) || '');
      const id = String((body && body.deviceId) || '');
      const title = String((body && body.name) || '');
      if (!pc || !id) return { ok: false, msg: '缺少参数' };
      if (PRIVATE && typeof PRIVATE.canAccessPc === 'function' && !PRIVATE.canAccessPc(req, pc)) {
        return { ok: false, msg: '没有权限' };
      }
      const dev = CAST_DEVICES.list.find((d) => d.id === id);
      if (!dev) return { ok: false, msg: '设备不在了，点一下「重新找电视」' };
      const t = newCastToken(pc, '');
      const url = lanBase() + '/api/cast/stream?t=' + t;
      // 先按 HLS 推；电视不认就换成通用的 mp4 声明再试一次
      let r = await DLNA.play(dev, url, title, 'application/vnd.apple.mpegurl');
      if (!r.ok) r = await DLNA.play(dev, url, title, 'video/mp4');
      audit(ipOf(req), 'cast', dev.name + ' · ' + title, actorOf(req));
      return r.ok ? { ok: true, device: dev.name, url } : { ok: false, msg: r.msg };
    },

    'POST /api/cast/control': async (req, u, body) => {
      const id = String((body && body.deviceId) || '');
      const dev = CAST_DEVICES.list.find((d) => d.id === id);
      if (!dev) return { ok: false, msg: '设备不在了，重新找一次电视' };
      const r = await DLNA.control(dev, String((body && body.action) || ''), body && body.arg);
      return { ok: !!r.ok, msg: r.msg || '' };
    },

    // 电视拉 m3u8：不用登录，凭短时签名放行；令牌绑定 pc 和具体 URL
    'GET /api/cast/stream': async (req, u, body, res) => {
      const child = String(u.searchParams.get('u') || '');
      const rec = castTokenOk(u.searchParams.get('t'), child || '');
      if (!rec) { res.writeHead(403); res.end('cast token expired'); return undefined; }
      const pc = rec.pc;
      let url = child;
      if (!url) {
        const v = await N.videoInfo(pc);
        url = v.video_url;
      }
      if (!is115PlayUrl(url)) { res.writeHead(400); res.end('bad url'); return undefined; }
      const txt = await N.hlsText(url);
      const base = new URL(url);
      const master = /#EXT-X-STREAM-INF/.test(txt);
      const host = String(req.headers.host || '');
      const origin = /^https?:/i.test(host) ? host : ('http://' + host);
      const out = txt.split('\n').map((line) => {
        const s = line.trim();
        if (!s || s.startsWith('#')) return line;
        const abs = new URL(s, base).href;
        const childToken = newCastToken(rec.pc, abs);
        return master
          ? `${origin}/api/cast/stream?t=${childToken}&u=${encodeURIComponent(abs)}`
          : `${origin}/api/cast/seg?t=${childToken}&u=${encodeURIComponent(abs)}`;
      }).join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(out);
      return undefined;
    },

    // 电视拉分片：同样凭令牌放行
    'GET /api/cast/seg': async (req, u, body, res) => {
      const target = String(u.searchParams.get('u') || '');
      const rec = castTokenOk(u.searchParams.get('t'), target);
      if (!rec) { res.writeHead(403); res.end('cast token expired'); return undefined; }
      if (!is115PlayUrl(target)) { res.writeHead(400); res.end('bad url'); return undefined; }
      const ac = new AbortController();
      res.on('close', () => { try { ac.abort(); } catch (e) { /* 已断开 */ } });
      const r = await N.hlsStream(target, req.headers.range, ac.signal);
      const h = {
        'Content-Type': r.headers.get('content-type') || 'video/mp2t',
        'Cache-Control': 'public, max-age=86400, immutable',
      };
      ['content-length', 'content-range', 'accept-ranges'].forEach((k) => {
        const v = r.headers.get(k);
        if (v) h[k.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())] = v;
      });
      res.writeHead(r.status, h);
      if (r.body) {
        const { Readable } = require('stream');
        const stream = Readable.fromWeb(r.body);
        stream.on('error', () => { try { res.destroy(); } catch (e) { /* 已断开 */ } });
        res.on('close', () => { try { stream.destroy(); } catch (e) { /* 已断开 */ } });
        stream.pipe(res);
      } else res.end();
      return undefined;
    },

    // ---- 边缘加速（Cloudflare Worker）：只在网络慢或 115 直连被限速时才用 ----
    'GET /api/edge': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const active = !!edgeBase() && !!edgeKey();
      return { ok: true, base: EDGE.base || '', active, hasKey: !!edgeKey() };
    },
    'POST /api/edge': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const base = String((body && body.base) || '').trim().replace(/\/+$/, '');
      if (base && !/^https:\/\/[^\s]+$/i.test(base)) return { ok: false, msg: '要填 https 开头的地址' };
      if (!saveEdge({ base })) return { ok: false, msg: '边缘配置保存失败，已保留原文件；请检查 edge.json 备份' };
      audit(ipOf(req), 'edge', base || '(清空)', actorOf(req));
      const active = !!edgeBase() && !!edgeKey();
      return { ok: true, base, active, hasKey: !!edgeKey(), msg: base && !edgeKey() ? '地址已保存，但还缺边缘密钥；请用 tools/deploy-edge.js 重新部署 Worker' : '' };
    },
    // 取当前 115 Cookie（只给管理员看，方便粘到 Worker 的 COOKIE 变量里）
    'GET /api/edge/cookie': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const c = await N.loadCookie().catch(() => null);
      if (!c || !c.uid) return { ok: false, msg: '115 还没登录，先去扫码' };
      return { ok: true, cookie: `UID=${c.uid}; CID=${c.cid}; SEID=${c.seid || c.se || ''}; KID=${c.kid || ''}` };
    },

    'POST /api/edge/test': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const b = edgeBase();
      if (!b) return { ok: false, msg: '还没填边缘地址' };
      if (!edgeKey()) return { ok: false, msg: '还没生成边缘密钥；请用 tools/deploy-edge.js 重新部署 Worker' };
      try {
        const ctrl = new AbortController();
        // 实测国内到 Cloudflare 边缘单程 6–7 秒很常见，原来 8 秒超时会把「能用」误报成「连不上」，
        // 这里放宽到 15 秒；只是检测按钮，不影响播放本身。
        const t = setTimeout(() => ctrl.abort(), 15000);
        const r = await fetch(b + '/ping', { signal: ctrl.signal });
        clearTimeout(t);
        const txt = (await r.text()).slice(0, 120);
        if (!r.ok) return { ok: false, msg: '边缘返回 ' + r.status + '：' + txt };
        return { ok: true, msg: '边缘在线：' + txt };
      } catch (e) {
        return { ok: false, msg: '连不上边缘：' + e.message };
      }
    },

    // ---- 发信配置（找回密码、通知靠它）----
    'GET /api/mail': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      return { ok: true, ...MAIL.publicCfg() };
    },
    'POST /api/mail': async (req, u, body) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const patch = {};
      ['host', 'port', 'user', 'to'].forEach((k) => { if (body[k] != null) patch[k] = String(body[k]).trim(); });
      if (body.pass) patch.pass = String(body.pass);
      if (body.secure != null) patch.secure = !!body.secure;
      if (patch.port) patch.port = Number(patch.port) || 465;
      MAIL.save(patch);
      if (MAIL.broken && MAIL.broken()) return { ok: false, msg: '邮件配置损坏，已保留原文件并拒绝覆盖；请先恢复 mail.json 的备份' };
      return { ok: true, ...MAIL.publicCfg() };
    },
    'POST /api/mail/test': async (req) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      if (!MAIL.ready()) return { ok: false, msg: '先把发信邮箱填全（含授权码）' };
      try {
        await MAIL.send({ subject: '【115 影视库】测试邮件', text: '收到这封说明发信配置没问题。' });
        return { ok: true, msg: '已发送，去邮箱看看' };
      } catch (e) {
        return { ok: false, msg: '发送失败：' + e.message };
      }
    },
  };
};
