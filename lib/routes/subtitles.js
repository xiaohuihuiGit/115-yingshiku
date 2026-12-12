'use strict';
/*
 * 字幕 —— 115 挂的字幕 + 同目录字幕文件（自动按片名匹配），以及取字幕文本转 vtt
 * 属于「连接外部系统」里跟播放相关的那一小块；取流本身在 play.js，这里只管字幕清单与内容。
 */
const FINDER = require('../subtitle-finder');
const ONLINE = require('../subtitle-online');
const N115 = require('../n115');

// 在线找中文字幕：一部片一次，后台跑（字幕站要下 zip、再传回 115，几十秒很正常）
const AUTO = { state: 'idle', msg: '', name: '', at: 0, pc: '' };
function autoStart(pc, cnTitle) {
  AUTO.state = 'running'; AUTO.msg = '正在字幕站按片名找…'; AUTO.name = ''; AUTO.at = Date.now(); AUTO.pc = String(pc);
  (async () => {
    try {
      const v = await N115.videoInfo(pc);
      if (!v || !v.file_name) throw new Error('拿不到这个视频的文件名');
      if (!v.parent_id) throw new Error('拿不到视频所在目录');
      // 文件名多半是英文（LEGO.Marvel...），字幕站是中文站：把影视库里的中文名一起带进去搜
      const meta = ONLINE.parseMeta(v.file_name, String(cnTitle || ''), '');
      const found = await ONLINE.searchForVideo(v.file_name, meta);
      const best = found && found.best;
      if (!best || !best.id) throw new Error('字幕站没有和这个版本对得上的中文');
      AUTO.msg = '找到「' + String(best.release || '').slice(0, 40) + '」，正在下载并挂到 115…';
      const r = await ONLINE.attach({ folderCid: String(v.parent_id), videoName: v.file_name, subtitleId: String(best.id) });
      AUTO.state = 'done'; AUTO.name = r.name || ''; AUTO.msg = '已挂上：' + (r.name || '字幕');
    } catch (e) {
      AUTO.state = 'error'; AUTO.msg = (e && e.message) || '找字幕失败';
    }
  })();
}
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

  // 播放器里「在线找中文字幕」：按片名去字幕站找，下好改成视频同名传回 115 同目录
  'GET /api/subtitle/auto': async () => ({ ok: true, ...AUTO }),
  'POST /api/subtitle/auto': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    const pc = String((body && body.pc) || '');
    if (!pc) return { ok: false, msg: '缺少 pickcode' };
    if (AUTO.state === 'running') return { ok: false, msg: '正在找了，等这一轮结束' };
    autoStart(pc, String((body && body.title) || ''));
    return { ok: true, started: true };
  },

  'GET /api/subtitle/list': async (req, u) => {    const pc = String(u.searchParams.get('pc') || '');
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
