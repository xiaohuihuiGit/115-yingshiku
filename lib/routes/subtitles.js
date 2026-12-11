'use strict';
/*
 * 字幕 —— 115 挂的字幕 + 同目录字幕文件（自动按片名匹配），以及取字幕文本转 vtt
 * 属于「连接外部系统」里跟播放相关的那一小块；取流本身在 play.js，这里只管字幕清单与内容。
 */
const FINDER = require('../subtitle-finder');
module.exports = function subtitleRoutes(ctx) {
  const { N, is115SubUrl, subStem, toVtt, decodeSub, LIVE, isAdminReq } = ctx;

  return {
  // 缺字幕清单：后台扫，前端轮询 /api/subtitle/status
  'GET /api/subtitle/status': async () => FINDER.status(),
  'GET /api/subtitle/missing': async () => FINDER.missing(),
  'POST /api/subtitle/scan': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    if (FINDER.status().running) return { ok: false, msg: '已经在扫了，等这一轮结束' };
    const items = ((LIVE.cache && LIVE.cache.items) || []);
    FINDER.scan({ items, subStem, limit: Number(body && body.limit) || 60 }).catch((e) => console.log('[字幕] 扫描失败：' + e.message));
    return { ok: true, started: true, total: items.length };
  },
  'POST /api/subtitle/find': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return FINDER.find(body && body.item ? body.item : body);
  },
  'POST /api/subtitle/attach': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return FINDER.attach(String((body && body.videoCid) || ''), String((body && body.subId) || ''));
  },

  'GET /api/subtitle/list': async (req, u) => {
    const pc = String(u.searchParams.get('pc') || '');
    const list = [];
    if (!pc) return { ok: true, list };
    const seen = new Set();
    const push = (o) => {
      // 网页端 toVtt 只认 VTT/ASS/SRT；MicroDVD 的 .sub 不展示，避免点了报“没有对白”。
      if (/\.sub(?:$|\?)/i.test(String(o.name || '')) || /\.sub(?:$|\?)/i.test(String(o.url || ''))) return;
      const k = o.name + '|' + (o.url || '') + (o.pc || '');
      if (!seen.has(k)) { seen.add(k); list.push(o); }
    };
    // 1) 115 侧已经挂在这部片上的字幕
    const j = await N.getUrgent('https://webapi.115.com/files/video/subtitle?pickcode=' + encodeURIComponent(pc)).catch(() => null);
    const d = (j && j.data) || {};
    for (const s of [].concat(d.list || [], d.autoload || [])) {
      let su = String(s.url || s.sub_url || s.download_url || s.subtitle_url || '');
      if (!su) continue;
      if (su.startsWith('//')) su = 'https:' + su;
      if (su.startsWith('/')) su = 'https://115.com' + su;
      if (!is115SubUrl(su)) continue;
      push({ name: s.title || s.name || s.language || '115 字幕', lang: s.language || '', kind: '115', url: su, auto: false });
    }
    // 2) 同一个文件夹里的 .srt/.ass：片名主干对上的排最前，实现「自动匹配」
    let v = null;
    try { v = await N.videoInfo(pc); } catch (e) { v = null; }
    if (v && v.parent_id) {
      const rows = await N.listAll(String(v.parent_id), { urgent: true, gap: 120 }).catch(() => []);
      const stem = subStem(v.file_name || '');
      for (const x of rows) {
        if (!x.fid || !x.pc) continue;
        const nm = String(x.n || '');
        if (!/\.(srt|ass|ssa|vtt)$/i.test(nm)) continue;
        const st = subStem(nm);
        const auto = !!stem && !!st && (st === stem || st.startsWith(stem) || stem.startsWith(st));
        push({ name: nm, kind: '115file', pc: String(x.pc), size: Number(x.s) || 0, auto });
      }
    }
    list.sort((a, b) => (b.auto ? 1 : 0) - (a.auto ? 1 : 0) || String(a.name).localeCompare(String(b.name)));
    return { ok: true, list };
  },

  'GET /api/subtitle/text': async (req, u, body, res) => {
    const direct = String(u.searchParams.get('u') || '');
    const spc = String(u.searchParams.get('pc') || '');
    let target = direct;
    if (!target && spc) {
      const j = await N.getUrgent('https://webapi.115.com/files/download?pickcode=' + encodeURIComponent(spc)).catch(() => null);
      target = (j && (j.file_url || j.url || '')) || '';
    }
    if (!is115SubUrl(target)) return { ok: false, msg: '不允许的字幕地址' };
    const r = await N.hlsStream(target);
    if (!r.ok) return { ok: false, msg: '取字幕失败（' + r.status + '）' };
    const clen = Number((r.headers && r.headers.get && r.headers.get('content-length')) || 0);
    if (clen > 8 * 1024 * 1024) return { ok: false, msg: '字幕文件太大' };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) return { ok: false, msg: '字幕文件太大' };
    const vtt = toVtt(decodeSub(buf));
    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=1800' });
    res.end(vtt);
    return undefined;
  },
  };
};
