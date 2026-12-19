'use strict';
/*
 * 播放系统 —— 按系统拆路由的第六批最后一块（设置 / 账号 / 追更 / 台账 / 找片源 / 外部连接 之后）
 *
 * 6 个接口：播放信息、m3u8 改写、秒播直连、边缘直连、分片代理、选集列表。
 * 只搬家、不改逻辑。两个缓存 Map 传引用（PLAY_M3U8 / PLAY_DIRECT），
 * 里面存的是「这次播放的播放列表文本」，必须跨请求共享，不能每次新建。
 *
 * 「点开就播到这台电脑」（play-now 三个接口）不在这里：它其实会去网上搜片、提交离线再播，
 * 主体是下载流程，留到离线下载那一批一起定归属。
 */
const LINE = require('../line-test');
const MKV = require('../mkv-tracks');
module.exports = function playRoutes(ctx) {
  const { N, PLAY_M3U8, PLAY_DIRECT, warmPlaylist, playUrl, edgeDirectUrl, sourceMeta, resolvePlayTarget,
    is115PlayUrl, rewritePlaylist, directList, edgeBase, edgeUrl, audit, actorOf, ipOf, PRIVATE, friendlyN115 } = ctx;
  const zlib = require('zlib');

  // 私人片库的播放/取流统一在这里拦：列表藏起来还不够，知道 pc 直接拼地址也不能放。
  const canPc = (req, pc) => !PRIVATE || !pc || typeof PRIVATE.canAccessPc !== 'function' || PRIVATE.canAccessPc(req, pc);
  const canId = (req, id) => !PRIVATE || !id || typeof PRIVATE.canAccessId !== 'function' || PRIVATE.canAccessId(req, id);
  const DENY = { ok: false, msg: '没有权限' };

  // 115 的媒体列表是整部片的（实测 163KB），外网/手机过隧道时，
  // 光把这份文本拉完就要十几秒，播放器根本没机会去取分片。
  // m3u8 是纯文本，gzip 后通常只剩十几 KB，先把这一跳压小。
  function sendList(req, res, txt, status) {
    const code = status || 200;
    const hdr = { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' };
    const gzOk = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    if (gzOk && txt.length > 2048) {
      const buf = zlib.gzipSync(Buffer.from(txt), { level: 6 });
      hdr['Content-Encoding'] = 'gzip';
      hdr.Vary = 'Accept-Encoding';
      res.writeHead(code, hdr);
      res.end(buf);
      return;
    }
    res.writeHead(code, hdr);
    res.end(txt);
  }

  // 115 的 multitrack_list 里每一项都对应一个 audio_track 下标。
  // 给前端补上可直接加载的地址：有边缘就是 Worker 签名地址，没有就是本机代理地址。
  function srcMeta(v, pc) {
    const s = sourceMeta(v);
    if (s && Array.isArray(s.audioTracks)) {
      s.audioTracks = s.audioTracks.map((t) => ({ ...t, url: playUrl(pc, t.index) }));
    }
    return s;
  }

  // 单音轨片（尤其 DTS-HDMA / TrueHD 的 Remux）：115 的 multitrack_list 是空的，
  // 但转码分片里其实混了一条 AAC。以前直接按「没有音轨」回给前端，面板就会说
  // 「网页端播放没有声音」——实际有声音，纯属误报。这里读一次 PMT 确认真相。
  const MUX_PROBE = new Map();
  async function probeMuxedAudio(v, pc) {
    const key = pc + '|' + String(v.video_url || '').slice(-60);
    const hit = MUX_PROBE.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.val;
    let val = null;
    try {
      const { parsePmt } = require('../ts-probe');
      let listUrl = String(v.video_url || '');
      let txt = await N.hlsText(listUrl);
      let lines = txt.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
      if (/#EXT-X-STREAM-INF/.test(txt) && lines.length) {
        // master：取最低码率那一路，分片最小、探得最快
        listUrl = new URL(lines[lines.length - 1], listUrl).href;
        txt = await N.hlsText(listUrl);
        lines = txt.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
      }
      const seg = lines[0] ? new URL(lines[0], listUrl).href : '';
      if (!seg) throw new Error('没有分片');
      const ac = new AbortController();
      const timer = setTimeout(() => { try { ac.abort(); } catch (e) { /* 忽略 */ } }, 8000);
      let r;
      try { r = await N.hlsStream(seg, 'bytes=0-60000', ac.signal); } finally { clearTimeout(timer); }
      const buf = Buffer.from(await r.arrayBuffer());
      const pmt = parsePmt(buf);
      val = { hasAudio: !!(pmt && pmt.ok && pmt.hasAudio), codecs: (pmt && pmt.codecs && pmt.codecs.audio) || [] };
    } catch (e) {
      val = null;
    }
    MUX_PROBE.set(key, { at: Date.now(), val });
    while (MUX_PROBE.size > 60) MUX_PROBE.delete(MUX_PROBE.keys().next().value);
    return val;
  }

  // 单音轨片：115 不给 multitrack_list，但分片里可能混了 AAC。探一次，别误报「没声音」。
  async function srcMetaWithProbe(v, pc) {
    const s = srcMeta(v, pc);
    if (s && !s.audioCount && v && v.video_url) {
      const p = await probeMuxedAudio(v, pc);
      if (p && p.hasAudio) {
        s.audioCount = 1;
        s.audioTracks = [{ index: 0, title: '原声（混在画面里）', selected: true, muxed: true, ch: 2, webSafe: true }];
        s.muxed = true;
        if (p.codecs && p.codecs.length) s.audioCodec = p.codecs[0];
      }
    }
    return s;
  }

  // 115 的 m3u8 接口用 audio_track 选音轨，下标从 0 开始。
  // audio 为空时保持原地址；只有明确选了音轨才追加，避免影响默认播放。
  function withAudioTrack(url, audio) {
    if (!url || audio == null || String(audio) === '') return url;
    const i = Number(audio);
    if (!Number.isInteger(i) || i < 0) return url;
    try {
      const x = new URL(String(url));
      x.searchParams.set('audio_track', String(i));
      return x.href;
    } catch (e) {
      return url;
    }
  }

  // 115 的 master 里所有音轨都在，DEFAULT=YES 永远挂第一条（常是 7.1）。
  // 浏览器的 MSE 只认到 5.1，默认给 7.1 就是一起播就 bufferAppendError。
  // 这里把 DEFAULT 改成我们想让它先播的那条，客户端不用赌。
  function preferAudio(txt, want) {
    let order = 0;
    return txt.split('\n').map((line) => {
      if (!line.startsWith('#EXT-X-MEDIA')) return line;
      let idx = order;
      try {
        const m = decodeURIComponent(line).match(/audio\/(\d+)\.m3u8/);
        if (m) idx = Number(m[1]);
      } catch (e) { /* 用顺序兜底 */ }
      order += 1;
      const yes = idx === want;
      return line
        .replace(/DEFAULT=(YES|NO)/, 'DEFAULT=' + (yes ? 'YES' : 'NO'))
        .replace(/AUTOSELECT=(YES|NO)/, 'AUTOSELECT=' + (yes ? 'YES' : 'NO'));
    }).join('\n');
  }

  return {
    // 播放线路测速：只拿播放列表，不拉正片；给弱网时做参考
    'GET /api/play/test': async (req, u) => {
      const pc = String(u.searchParams.get('pc') || '');
      if (!pc) return { ok: false, msg: '缺少 pc' };
      if (!canPc(req, pc)) return DENY;
      return LINE.test(pc, edgeBase(), N);
    },

    // 原片内封轨道：只读 MKV 头，给字幕/音轨菜单列出「国语 DTS-HD」「简英双语 PGS」。
    // 115 的转码 HLS 经常把音轨和字幕全丢掉，这份清单是原片的真实情况。
    'GET /api/play/tracks': async (req, u) => {
      const pc = String(u.searchParams.get('pc') || '');
      if (!/^[a-z0-9]+$/i.test(pc)) return { ok: false, msg: '缺少 pc', tracks: [] };
      if (!canPc(req, pc)) return { ...DENY, tracks: [] };
      try { return await MKV.get(pc, N); }
      catch (e) { return { ok: false, msg: '内嵌轨道读取失败：' + e.message, tracks: [] }; }
    },

    // ---------- 在线播放（115 转码 HLS，经本机代理，浏览器拿不到 115 的 Cookie） ----------
    'GET /api/play/info': async (req, u) => {
      // 直接按 pickcode 播（选集/切清晰度时用）
      const directPc = String(u.searchParams.get('pc') || '');
      if (directPc) {
        if (!canPc(req, directPc)) return DENY;
        const v = await N.videoInfo(directPc);
        if (!v.video_url) return { ok: false, msg: '115 没给出可在线转码的流（原盘、杜比视界这类浏览器播不了），这类片请到「网易爆米花」里看' };
        warmPlaylist(v.video_url, directPc);
        audit(ipOf(req), 'play', v.file_name || directPc, actorOf(req));
        return {
          ok: true, title: v.file_name || '', dir: '', size: Number(v.file_size) || 0,
          duration: Number(v.play_long) || 0, thumb: v.thumb_url || '',
          width: Number(v.width) || 0, height: Number(v.height) || 0,
          defs: v.definition_list || {}, m3u8: playUrl(directPc), edge: !!edgeBase(),
          edgeBase: edgeBase(), pc: directPc, episodes: [], src: await srcMetaWithProbe(v, directPc),
        };
      }
      const id = String(u.searchParams.get('id') || '');
      if (!id) return { ok: false, msg: '缺少 id' };
      if (!canId(req, id)) return DENY;
      // 定位这一步任何一步出错（115 限流、条目刚被移动或删除）都回一句人话，
      // 不再让整条接口报 500、播放器上只显示「请求失败」
      let t;
      try { t = await resolvePlayTarget(id, String(u.searchParams.get('dir') || ''), String(u.searchParams.get('name') || '')); }
      catch (e) { return { ok: false, msg: friendlyN115(e) }; }
      audit(ipOf(req), 'play', t.name, actorOf(req));
      // 秒播直连不需要先问 115 拿 video_url（那一步由 /api/play/direct 做），
      // 省掉一次跨网往返，远程起播能快 1~2 秒。
      const fast = u.searchParams.get('fast') === '1';
      let v = null;
      if (!fast) {
        // 115 对 ISO/不支持的扩展名会直接抛「文件扩展名不正确无法播放」。
        // 以前这里没兜住，整条接口报 500，详情/播放器只看到「请求失败」；现在当成「拿不到转码流」往下走原片/友好提示。
        try { v = await N.videoInfo(t.pc); }
        catch (e) { v = { video_url: '', _err: String((e && e.message) || e || '拿不到播放信息') }; }
        if (!v || typeof v !== 'object') v = { video_url: '' };
      }
      // 同一个文件夹里常同时放 mkv / mp4 两个版本，或者 4K 原盘旁边还有一个 1080P。
      // 当前这个拿不到可转码流时，别直接判死刑：按选集顺序再试最多 3 个，
      // 找到能转的就自动切过去，用户不用自己猜哪个版本能播。
      if (!fast && (!v || !v.video_url) && (t.episodes || []).length > 1) {
        let tried = 0;
        for (const ep of t.episodes) {
          if (!ep.pc || ep.pc === t.pc || tried >= 3) continue;
          tried += 1;
          try {
            const alt = await N.videoInfo(ep.pc);
            if (alt && alt.video_url) {
              t.pc = String(ep.pc);
              t.name = String(t.name || '').replace(/ · .*$/, '') + ' · ' + ep.name;
              t.size = Number(ep.size) || Number(alt.file_size) || 0;
              v = alt;
              break;
            }
          } catch (e) { /* 这个版本也不行，继续试下一个 */ }
        }
      }
      if (!fast && !v.video_url) {
        // 115 没转码流，不代表原文件不能放：不少 1080P 的 mp4 只是还没进转码队列。
        // 优先找同目录的 mp4，拿 115 的原片直链，用「原画」模式交给浏览器。
        const cand = (t.episodes || []).filter((x) => x && x.pc);
        if (!cand.some((x) => x.pc === t.pc)) cand.unshift({ pc: t.pc, name: t.name, size: t.size });
        cand.sort((a, b) => (/\.mp4$/i.test(String(a.name || '')) ? 0 : 1) - (/\.mp4$/i.test(String(b.name || '')) ? 0 : 1));
        let picked = null;
        for (const ep of cand.slice(0, 4)) {
          try {
            const o = await N.originalFile(ep.pc);
            if (o && o.ok && o.url) { picked = { ep, o }; break; }
          } catch (e) { /* 换下一个版本 */ }
        }
        if (picked) {
          t.pc = String(picked.ep.pc);
          t.name = String(t.name || '').replace(/ · .*$/, '') + ' · ' + String(picked.ep.name || '');
          t.size = Number(picked.ep.size) || Number(picked.o.size) || 0;
          audit(ipOf(req), 'play-file', t.name, actorOf(req));
          return {
            ok: true,
            fileOnly: true,
            title: t.name,
            dir: t.dir,
            size: t.size,
            pc: t.pc,
            episodes: (t.episodes || []).map((x) => ({ pc: x.pc, name: x.name, size: x.size })),
            defs: {}, m3u8: '', edge: false, edgeBase: '', src: null,
            msg: '115 暂时没有转码流，已切到原画直连；如果画面卡，等一会儿再点重试',
          };
        }
      }
      if (!fast && !v.video_url) {
        const vErr = String(v._err || '');
        const unplayable = /扩展名|原盘|iso|bdmv|m2ts/i.test(vErr) || /\.(iso|m2ts)$/i.test(String(t.name || '')) || /bdmv/i.test(String(t.name || ''));
        return {
          ok: false,
          msg: unplayable
            ? '这个版本浏览器播不了（常见于 ISO 原盘 / 杜比视界），这类片请到「网易爆米花」里看'
            : ('这个版本暂时播不了' + (vErr ? '：' + vErr : '') + '，可以换一集/换个版本，或稍后再试'),
          pc: t.pc,
          title: t.name,
          // 这一集转不了码不代表整部片看不了：选集照给，用户可以直接跳别的集
          episodes: (t.episodes || []).map((x) => ({ pc: x.pc, name: x.name, size: x.size })),
          iso: unplayable,
        };
      }
      if (v && v.video_url) warmPlaylist(v.video_url, t.pc);
      return {
        ok: true,
        title: t.name,
        dir: t.dir,
        size: t.size,
        duration: Number(v && v.play_long) || 0,
        thumb: (v && v.thumb_url) || '',
        width: Number(v && v.width) || 0,
        height: Number(v && v.height) || 0,
        defs: (v && v.definition_list) || {},
        pc: t.pc,
        episodes: (t.episodes || []).map((x) => ({ pc: x.pc, name: x.name, size: x.size })),
        m3u8: playUrl(t.pc), edge: !!edgeDirectUrl(t.pc), edgeBase: edgeBase(),
        edgeDirect: edgeDirectUrl(t.pc),
        src: v ? await srcMetaWithProbe(v, t.pc) : null,
      };
    },

    // 原片直连：只把 115 的原文件字节转发给浏览器，不解码、不转码、不重封装。
    // 这样音轨、HDR、60 帧都保持原样；能不能播由浏览器的 HEVC/HDR 能力决定。
    'GET /api/play/file': async (req, u, body, res) => {
      const pc = String(u.searchParams.get('pc') || '');
      if (!/^[a-z0-9]+$/i.test(pc)) { res.writeHead(400); res.end('bad pc'); return undefined; }
      if (!canPc(req, pc)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('没有权限'); return undefined; }
      try {
        const o = await N.originalFile(pc);
        if (!o.ok) throw new Error(o.msg || '115 没给原文件直链');
        const reqHeaders = { 'User-Agent': o.ua, Cookie: o.cookie, Referer: 'https://115.com/' };
        if (req.headers.range) reqHeaders.Range = String(req.headers.range);
        const ac = new AbortController();
        const headerTimer = setTimeout(() => { try { ac.abort(); } catch (e) { /* 忽略 */ } }, 20000);
        res.once('close', () => { try { ac.abort(); } catch (e) { /* 忽略 */ } });
        let r;
        try {
          r = await fetch(o.url, { headers: reqHeaders, signal: ac.signal });
        } finally {
          clearTimeout(headerTimer);
        }
        if (!r.ok) {
          const t = await r.text().catch(() => '');
          throw new Error('115 原片 ' + r.status + (t ? '：' + t.slice(0, 80) : ''));
        }
        // 不能一律写 video/mp4：MKV 被标成 mp4 后，浏览器/播放器会按 MP4 解，
        // 常见结果是卡在“等第一帧”，或者只出画面不出声。按真实扩展名给类型，
        // 并加 inline 文件名，让原生播放器知道这是可直接播的视频而不是下载附件。
        const nm = String((o && o.name) || '');
        const ext = (nm.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
        const mt = ({
          mkv: 'video/x-matroska', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
          webm: 'video/webm', avi: 'video/x-msvideo', ts: 'video/mp2t', m2ts: 'video/mp2t',
          rmvb: 'application/vnd.rn-realmedia-vbr', iso: 'application/x-iso9660-image',
        })[ext.toLowerCase()] || 'application/octet-stream';
        const h = {
          'Content-Type': mt,
          'Cache-Control': 'no-store',
          'Accept-Ranges': 'bytes',
        };
        if (nm) {
          const base = nm.split('/').pop().replace(/[\r\n"]/g, '').trim();
          const ascii = base.replace(/[^\x20-\x7e]/g, '_');
          h['Content-Disposition'] = `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
        }
        ['content-length', 'content-range', 'last-modified', 'etag'].forEach((k) => {
          const v = r.headers.get(k);
          if (v) h[k.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())] = v;
        });
        res.writeHead(r.status, h);
        if (r.body) {
          const { Readable } = require('stream');
          const stream = Readable.fromWeb(r.body);
          res.on('close', () => { try { stream.destroy(); } catch (e) { /* 忽略 */ } });
          stream.pipe(res);
        } else { res.end(); }
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, msg: e && e.message ? e.message : '原片取流失败' }));
        } else { try { res.end(); } catch (x) { /* 忽略 */ } }
      }
      return undefined;
    },

    // m3u8 改写：把子列表/分片都指回本机，浏览器才能带着 Cookie 取到流
    'GET /api/play/m3u8': async (req, u, body, res) => {
      const pc = String(u.searchParams.get('pc') || '');
      const child = String(u.searchParams.get('u') || '');
      const audio = String(u.searchParams.get('audio') || '');
      if (pc && !canPc(req, pc)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('没有权限'); return undefined; }
      let url = child;
      let vTop = null;
      if (!url) {
        if (!pc) return { ok: false, msg: '缺少 pc' };
        const v = await N.videoInfo(pc);
        vTop = v;
        url = withAudioTrack(v.video_url, audio);
      }
      if (!is115PlayUrl(url)) return { ok: false, msg: '不允许的播放地址' };
      // master 的第一条音轨默认是 7.1，浏览器解不了；没指定就挑第一条能播的（≤5.1）
      let wantAudio = -1;
      if (vTop) {
        const meta = sourceMeta(vTop) || {};
        const tracks = Array.isArray(meta.audioTracks) ? meta.audioTracks : [];
        wantAudio = audio === '' ? NaN : Number(audio);
        if (!Number.isInteger(wantAudio) || wantAudio < 0) {
          wantAudio = tracks.findIndex((t) => t && t.webSafe !== false);
        }
        if (wantAudio < 0) wantAudio = 0;
      }
      const prefer = (txt) => (vTop && /#EXT-X-MEDIA/.test(txt) && /#EXT-X-STREAM-INF/.test(txt))
        ? preferAudio(txt, wantAudio) : txt;
      // 播放列表缓存 2 分钟：远程访问时这一步能省 1~2 秒
      const key = url + (audio ? '|a=' + audio : '');
      const hit = PLAY_M3U8.get(key);
      if (hit && Date.now() - hit.at < 2 * 60 * 1000) {
        // 缓存里可能是预热时写进去的原始 master（没改过 DEFAULT），这里补一次
        sendList(req, res, prefer(hit.txt));
        return undefined;
      }
      const txt = await N.hlsText(url);
      let out = rewritePlaylist(txt, new URL(url), pc);
      out = prefer(out);
      PLAY_M3U8.set(key, { at: Date.now(), txt: out });
      while (PLAY_M3U8.size > 80) PLAY_M3U8.delete(PLAY_M3U8.keys().next().value);
      sendList(req, res, out);
      return undefined;
    },

    // 秒播直连：只花一次小请求换列表，之后浏览器直接连 115 CDN（不经隧道 / 不占本地上行）
    'GET /api/play/direct': async (req, u, body, res) => {
      const pc = String(u.searchParams.get('pc') || '');
      const q = String(u.searchParams.get('q') || '');
      if (!/^[a-z0-9]+$/i.test(pc)) { res.writeHead(400); res.end('bad pc'); return undefined; }
      if (!canPc(req, pc)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('没有权限'); return undefined; }
      const ua = String(req.headers['user-agent'] || '').slice(0, 400);
      const key = pc + '|' + ua + '|' + q;
      const hit = PLAY_DIRECT.get(key);
      if (hit && Date.now() - hit.at < 4 * 60 * 1000) {
        sendList(req, res, hit.txt);
        return undefined;
      }
      try {
        const v = await N.videoInfo(pc);
        if (!v.video_url || !is115PlayUrl(v.video_url)) throw new Error('115 没给可播放地址');
        // 关键：用浏览器的 UA 换列表，签出来的 CDN 地址浏览器才有权直接请求
        const txt = await N.hlsText(v.video_url, ua || undefined);
        const out = directList(txt, v.video_url, q);
        PLAY_DIRECT.set(key, { at: Date.now(), txt: out });
        if (PLAY_DIRECT.size > 80) PLAY_DIRECT.delete(PLAY_DIRECT.keys().next().value);
        sendList(req, res, out);
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('直连取流失败：' + (e && e.message ? e.message : '未知错误'));
      }
      return undefined;
    },

    // 备用直连：本机服务连不上时，改让 Cloudflare Worker 代签（同样只传 1KB 列表）
    'GET /api/play/direct-edge': async (req, u, body, res) => {
      const b = edgeBase();
      if (!b) { res.writeHead(404); res.end('no edge'); return undefined; }
      const q = String(u.searchParams.get('q') || '');
      const pc = String(u.searchParams.get('pc') || '');
      if (!canPc(req, pc)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('没有权限'); return undefined; }
      const target = edgeUrl('/d.m3u8', { pc }, 10 * 60);
      if (!target) { res.writeHead(503); res.end('edge key missing'); return undefined; }
      try {
        const r = await fetch(target + (q ? '&q=' + encodeURIComponent(q) : ''), {
          headers: { 'User-Agent': String(req.headers['user-agent'] || '') },
          signal: AbortSignal.timeout(20000),
        });
        const txt = await r.text();
        res.writeHead(r.status, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
        res.end(txt);
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('边缘直连失败');
      }
      return undefined;
    },

    // 分片代理（支持 Range，便于拖动进度条）
    'GET /api/play/seg': async (req, u, body, res) => {
      const target = String(u.searchParams.get('u') || '');
      const pc = String(u.searchParams.get('pc') || '');
      if (pc && !canPc(req, pc)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('没有权限'); return undefined; }
      if (!is115PlayUrl(target)) { res.writeHead(400); res.end('bad url'); return undefined; }
      // 115 偶尔会把某个分片挂到很慢的节点（实测 79 秒才吐完 4MB）。
      // 客户端 hls.js 外网已放宽到 30 秒，这里留 45 秒兜底，避免服务端先掐断正常但慢的传输。
      const ac = new AbortController();
      let stream = null;
      const killer = setTimeout(() => { try { ac.abort(); res.destroy(); } catch (e) { /* 忽略 */ } }, 45000);
      res.on('close', () => {
        clearTimeout(killer);
        try { ac.abort(); } catch (e) { /* 已断开 */ }
        if (stream) { try { stream.destroy(); } catch (e) { /* 已断开 */ } }
      });
      const r = await N.hlsStream(target, req.headers.range, ac.signal);
      const h = {
        'Content-Type': r.headers.get('content-type') || 'video/mp2t',
        // 分片是不可变的，让浏览器缓存住：回看/拖动时不再重复走服务器
        'Cache-Control': 'public, max-age=86400, immutable',
      };
      ['content-length', 'content-range', 'accept-ranges'].forEach((k) => {
        const v = r.headers.get(k);
        if (v) h[k.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())] = v;
      });
      res.writeHead(r.status, h);
      if (r.body) {
        const { Readable } = require('stream');
        stream = Readable.fromWeb(r.body);
        stream.on('error', () => { try { res.destroy(); } catch (e) { /* 已断开 */ } });
        stream.pipe(res);
      } else { res.end(); }
      return undefined;
    },

    'GET /api/play/episodes': async (req, u) => {
      const id = String(u.searchParams.get('id') || '');
      if (!id) return { ok: false, msg: '缺少 id' };
      if (!canId(req, id)) return DENY;
      try {
        const t = await resolvePlayTarget(id, String(u.searchParams.get('dir') || ''), '');
        return { ok: true, episodes: (t.episodes || []).map((x) => ({ pc: x.pc, name: x.name, size: x.size })) };
      } catch (e) {
        return { ok: false, msg: friendlyN115(e), episodes: [] };
      }
    },
  };
};
