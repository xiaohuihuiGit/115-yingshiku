'use strict';
/*
 * 字幕 —— 115 挂的字幕 + 同目录字幕文件（自动按片名匹配），以及取字幕文本转 vtt
 * 属于「连接外部系统」里跟播放相关的那一小块；取流本身在 play.js，这里只管字幕清单与内容。
 */
const fs = require('fs');
const path = require('path');
const FINDER = require('../subtitle-finder');
const ONLINE = require('../subtitle-online');
const SUBQ = require('../subtitle-auto');
const SUBB = require('../subtitle-batch');
const ASR = require('../subtitle-asr');
const GUARD = require('../subtitle-guard');
const EMBED = require('../subtitle-embed');
const PROVIDERS = require('../subtitle-providers');
const N115 = require('../n115');
const BACKUP115 = require('../backup115');
const PATHS = require('../paths');
const LOCAL = require('../local-subs');
const HS = require('../hardsub');

// 115 给的字幕下载地址（cdnfhnfile）经常回 403 no cookie value，
// 唯一稳的路子是让 115driver 按远端路径把文件拉下来。取到的文本按 pickcode 缓存 30 分钟。
const SUB_CACHE = PATHS.p('cache', 'subtitle-text');
// 目录 ID → 「影视库/电影/xxx」只解析一次；不缓存的话每取一个字幕都要把目录树扫一遍（十几秒）
const DIR_PATH = new Map();
async function remoteDirOf(cid) {
  const k = String(cid || '');
  if (!k) throw new Error('缺少目录');
  if (DIR_PATH.has(k)) return DIR_PATH.get(k);
  const p = await ONLINE.resolveRemoteDir(k);
  if (DIR_PATH.size > 200) DIR_PATH.clear();
  DIR_PATH.set(k, p);
  return p;
}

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
      let found = null;
      let onlineErr = null;
      try { found = await ONLINE.searchForVideo(v.file_name, meta); } catch (e) { onlineErr = e; }
      const best = found && found.best;
      if (best && best.id) {
        AUTO.msg = '找到「' + String(best.release || '').slice(0, 40) + '」，正在下载并挂到 115…';
        const r = await ONLINE.attach({ folderCid: String(v.parent_id), videoName: v.file_name, subtitleId: String(best.id) });
        AUTO.state = 'done'; AUTO.name = r.name || ''; AUTO.msg = '已挂上：' + (r.name || '字幕');
        return;
      }
      // 字幕站没有外挂字幕：不再只报错让用户干等，直接转后台「内封提取 → 语音识别」兜底。
      const raw = String((onlineErr && onlineErr.message) || '');
      if (/aborted|fetch failed|timed? ?out|ETIMEDOUT|socket|network/i.test(raw)) throw onlineErr;
      try {
        GUARD.priority({ pc, title: String(cnTitle || ''), folderCid: String(v.parent_id), name: v.file_name, dir: '' }).catch(() => {});
        let hasEmbed = false;
        try { const pr = await EMBED.probe(pc, v.file_name); hasEmbed = !!(pr && pr.best); } catch (e) { hasEmbed = false; }
        AUTO.state = 'queued';
        AUTO.msg = hasEmbed
          ? '字幕站没有外挂字幕，正在从原片提取内封中文字幕，好了会自动挂上…'
          : '字幕站没有外挂字幕，已转后台语音识别，好了会自动挂上…';
      } catch (e2) {
        AUTO.state = 'error';
        AUTO.msg = raw || '找字幕失败';
      }
    } catch (e) {
      AUTO.state = 'error';
      const raw = String((e && e.message) || '');
      AUTO.msg = /aborted|fetch failed|timed? ?out|ETIMEDOUT|socket|network/i.test(raw)
        ? '字幕站这会儿反应太慢，已转后台准备字幕，好了会自动挂上'
        : (raw || '找字幕失败');
      if (/aborted|fetch failed|timed? ?out|ETIMEDOUT|socket|network/i.test(raw)) {
        // 字幕站连不上时也别让这集空着：交给后台内封提取/识别
        GUARD.priority({ pc, title: String(cnTitle || '') }).catch(() => {});
        AUTO.state = 'queued';
        AUTO.msg = '字幕站这会儿连不上，已转后台准备字幕，好了会自动挂上…';
      }
    }
  })();
}
module.exports = function subtitleRoutes(ctx) {
  const { N, is115SubUrl, subStem, toVtt, decodeSub, LIVE, isAdminReq, isOwnerReq, PRIVATE } = ctx;

  // 私人片库：字幕清单、正文、缺字幕统计都不能把 owner 没共享的片子露给家人。
  const canPc = (req, pc) => !PRIVATE || !pc || typeof PRIVATE.canAccessPc !== 'function' || PRIVATE.canAccessPc(req, pc);
  const canId = (req, id) => !PRIVATE || !id || typeof PRIVATE.canAccessId !== 'function' || PRIVATE.canAccessId(req, id);
  function cleanMissing(req, o) {
    if (!o || !Array.isArray(o.items)) return o;
    if (!PRIVATE || typeof PRIVATE.canAccessPc !== 'function') return o;
    const items = o.items.filter((x) => !x || (canId(req, x.id || x.cid) && canPc(req, x.pc)));
    return { ...o, count: items.length, items };
  }

  // 取一份字幕并转成 VTT：磁盘缓存 → 115 直链 → 115driver 按目录+文件名拉。
  // 抽出来给「清单」和「文本」两个接口共用：清单在起播时就把文本一起带回去，
  // 浏览器不用再发第二个请求——那个请求会排在 6 条视频分片后面，慢的时候要等十几秒。
  async function subVtt(opts) {
    const direct = String((opts && opts.direct) || '');
    const spc = String((opts && opts.spc) || '');
    const nm = String((opts && opts.nm) || '');
    const dc = String((opts && opts.dc) || '');
    if (direct && !is115SubUrl(direct)) throw new Error('不允许的字幕地址');
    const useCache = !!(spc && nm && dc);
    fs.mkdirSync(SUB_CACHE, { recursive: true });
    const nmTag = require('crypto').createHash('sha1').update(nm).digest('hex').slice(0, 10);
    const cacheFile = useCache ? path.join(SUB_CACHE, spc.replace(/[^a-z0-9]/gi, '') + '-' + nmTag + '.vtt') : '';
    if (cacheFile) {
      try {
        const t = fs.readFileSync(cacheFile, 'utf8');
        if (t) return t;
      } catch (e) { /* 没缓存，往下走 */ }
    }
    let vtt = '';
    // 先走「带防刷 Cookie 的下载直链」：小文件一秒左右就回来，不用等 driver 扫目录树
    if (!direct && spc && typeof N.downloadFileBuffer === 'function') {
      try {
        const buf = await N.downloadFileBuffer(spc, 20000);
        vtt = toVtt(decodeSub(buf));
      } catch (e) { /* 直链不通再走老路 */ }
    }
    let target = direct;
    if (!vtt && !target && spc) {
      const j = await N.getUrgent('https://webapi.115.com/files/download?pickcode=' + encodeURIComponent(spc)).catch(() => null);
      target = (j && (j.file_url || j.url || '')) || '';
    }
    if (target && is115SubUrl(target)) {
      const r = await N.hlsStream(target);
      if (r.ok) {
        const clen = Number((r.headers && r.headers.get && r.headers.get('content-length')) || 0);
        if (clen > 8 * 1024 * 1024) throw new Error('字幕文件太大');
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 8 * 1024 * 1024) throw new Error('字幕文件太大');
        vtt = toVtt(decodeSub(buf));
      }
    }
    // 115 的 CDN 拒了（常见 403 no cookie value）：让 115driver 按目录 + 文件名把文件拉下来
    if (!vtt && spc && nm && dc) {
      const work = path.join(SUB_CACHE, 'dl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6));
      try {
        fs.mkdirSync(work, { recursive: true });
        const safe = nm.replace(/[\\/:*?"<>|]/g, '_');
        const out = path.join(work, safe);
        const remoteDir = await remoteDirOf(dc);
        await BACKUP115.cli(['download', remoteDir + '/' + nm, out], { timeout: 120000 });
        const buf = fs.readFileSync(out);
        if (buf.length > 8 * 1024 * 1024) throw new Error('字幕文件太大');
        vtt = toVtt(decodeSub(buf));
      } finally {
        try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
      }
    }
    if (!vtt) throw new Error('取字幕失败（115 没给下载地址）');
    if (cacheFile) { try { fs.writeFileSync(cacheFile, vtt); } catch (e) { /* 缓存失败不影响播放 */ } }
    return vtt;
  }

  return {
  // 缺字幕清单：后台扫，前端轮询 /api/subtitle/status
  'GET /api/subtitle/status': async (req) => {
    const s = FINDER.status();
    if (PRIVATE && typeof PRIVATE.viewer === 'function' && !PRIVATE.viewer(req).owner) {
      const m = cleanMissing(req, FINDER.missing());
      return { ...s, count: m.count };
    }
    return s;
  },
  'GET /api/subtitle/missing': async (req) => cleanMissing(req, FINDER.missing()),
  // 外站字幕源配置（Assrt / OpenSubtitles / ChineseSubFinder）：生态接入页读写
  'GET /api/subtitle/providers': async (req) => {
    if (!isOwnerReq(req)) return { ok: false, msg: '需要超级管理员权限' };
    return PROVIDERS.status();
  },
  'POST /api/subtitle/providers': async (req, u, body) => {
    if (!isOwnerReq(req)) return { ok: false, msg: '需要超级管理员权限' };
    const b = body || {};
    const patch = {};
    if (Array.isArray(b.order)) patch.order = b.order.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8);
    if (b.assrtToken != null) patch.assrtToken = String(b.assrtToken || '').trim();
    if (b.openSubtitlesKey != null) patch.openSubtitlesKey = String(b.openSubtitlesKey || '').trim();
    if (b.chineseSubFinderUrl != null) patch.chineseSubFinderUrl = String(b.chineseSubFinderUrl || '').trim();
    try {
      PROVIDERS.save(patch);
      return { ok: true, msg: '字幕源配置已保存', ...PROVIDERS.status() };
    } catch (e) {
      return { ok: false, msg: '保存失败：' + e.message };
    }
  },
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

  // 整季字幕包：老番字幕站没有时，把一季的 zip 丢进 data/subtitle-inbox，按集号配到每集
  'GET /api/subtitle/batch': async () => SUBB.status(),
  'POST /api/subtitle/batch': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    const b = body || {};
    let cid = String(b.folderCid || '');
    // 前端手里只有 pickcode：自己反查这一集所在的文件夹，别让入口因为拿不到目录而点不动
    if (!cid && b.pc) {
      const v = await N.videoInfo(String(b.pc)).catch(() => null);
      if (v && v.parent_id) cid = String(v.parent_id);
    }
    if (!cid) return { ok: false, msg: '拿不到这一季的目录' };
    return SUBB.startBatch(cid, !!b.dry);
  },

  // AI 识别补字幕：字幕站整站都没有的老片（迪迦这种），用语音识别自己出中文字幕
  'GET /api/subtitle/asr': async () => ASR.status(),
  'POST /api/subtitle/asr': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    const b = body || {};
    let cid = String(b.folderCid || '');
    // 前端只拿得到 pickcode：目录自己反查，别让按钮因为缺目录而变成空按钮
    if (!cid && b.pc) {
      const v = await N.videoInfo(String(b.pc)).catch(() => null);
      if (v && v.parent_id) cid = String(v.parent_id);
    }
    if (!cid) return { ok: false, msg: '缺少目录' };
    let dir = '';
    try { dir = await remoteDirOf(cid); } catch (e) { return { ok: false, msg: '拿不到这个目录在 115 上的路径：' + ((e && e.message) || '').slice(0, 60) }; }
    return ASR.start(cid, dir, Number(b.limit) || 0);
  },

  // 全库字幕守护：后台提前把剧集排好队，播放器只取现成的；打开某部剧只调优先级，不打断正在跑的那集
  'GET /api/subtitle/guard': async (req, u) => {
    let folderCid = u.searchParams.get('folderCid') || '';
    const title = u.searchParams.get('title') || '';
    const pc = u.searchParams.get('pc') || '';
    if (!folderCid && pc) {
      const v = await N.videoInfo(pc).catch(() => null);
      if (v && v.parent_id) folderCid = String(v.parent_id);
    }
    return GUARD.status({ folderCid, title });
  },
  'POST /api/subtitle/guard/priority': async (req, u, body) => {
    // 字幕守护队列是全站共享的，没有个人归属；提优先级只给管理员，普通成员不能改别人的队列顺序
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return GUARD.priority(body || {});
  },
  'POST /api/subtitle/guard/scan': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    GUARD.scanLibrary((LIVE.cache && LIVE.cache.items) || [], Number(body && body.limit) || 60).catch(() => {});
    return { ok: true, started: true };
  },
  'POST /api/subtitle/guard/toggle': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return GUARD.setEnabled(body && body.enabled !== false);
  },

  // 自动补字幕队列：新入库 / 每日推荐的片自动排队找中文，库里的存量片可一键补
  'GET /api/subtitle/queue': async () => SUBQ.status(),
  'POST /api/subtitle/queue': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    const b = body || {};
    const act = String(b.action || '');
    if (act === 'toggle') return SUBQ.setEnabled(b.enabled !== false && b.enabled !== 0 && b.enabled !== '0');
    if (act === 'backfill') return SUBQ.backfill((LIVE.cache && LIVE.cache.items) || [], Number(b.limit) || 20);
    if (act === 'run') { SUBQ.run(); return SUBQ.status(); }
    if (act === 'clear') { const st = SUBQ.load(); st.queue = []; SUBQ.save(); return SUBQ.status(); }
    return { ok: false, msg: '不认识的动作' };
  },

  'GET /api/subtitle/list': async (req, u) => {    const pc = String(u.searchParams.get('pc') || '');
    const list = [];
    if (!pc) return { ok: true, list };
    if (!canPc(req, pc)) return { ok: false, msg: '没有权限', list };
    const seen = new Set();
    const push = (o) => {
      // 网页端 toVtt 只认 VTT/ASS/SRT；MicroDVD 的 .sub 不展示，避免点了报“没有对白”。
      if (/\.sub(?:$|\?)/i.test(String(o.name || '')) || /\.sub(?:$|\?)/i.test(String(o.url || ''))) return;
      const k = o.name + '|' + (o.url || '') + (o.pc || '');
      if (!seen.has(k)) { seen.add(k); list.push(o); }
    };
    // 1) 内封轨道（115 的 /files/video/subtitle 返回的「[内置字幕]」）不再列进菜单：
    //    网页端切不了，列出来只会变成点了没反应的空按钮。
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
        push({ name: nm, kind: '115file', pc: String(x.pc), dir: String(v.parent_id), size: Number(x.s) || 0, auto });
      }
    }
    // 2.5) 本机字幕目录 / SRT 缓存 / AI 成品：按片名 + 集号匹配，排在同目录 115 字幕前面。
    //      本地读盘不用等 115，起播挂字幕会快很多。
    if (v && v.file_name) {
      try {
        for (const x of LOCAL.list(v.file_name, { limit: 12 })) {
          push({
            name: x.name, kind: 'local', root: x.root, rel: x.rel,
            size: x.size, auto: x.auto, source: x.source,
            url: '/api/subtitle/local?r=' + encodeURIComponent(x.root) + '&p=' + encodeURIComponent(x.rel),
          });
        }
      } catch (e) { /* 本地目录读不到不能拖垮 115 清单 */ }
    }
    // 本地缓存和 115 同目录若撞了同名文件，只留本机那份（带正文、读盘快），别在菜单里出现两条一样的字幕。
    const localNames = new Set(list.filter((x) => x.kind === 'local').map((x) => String(x.name || '').toLowerCase()));
    const deduped = list.filter((x) => !(x.kind === '115file' && localNames.has(String(x.name || '').toLowerCase())));
    // 剧集一个文件夹里躺着几十集的字幕，全列出来只会让人选错集（点了也是别的集的时间轴）。
    // 文件名带集号（第12集 / S01E03 / E12）就只留能对上本集的；电影这类没集号的照旧全列。
    const matched = deduped.filter((x) => x.auto);
    const epLike = /第\s*\d+\s*[集话期]|S\d{1,2}E\d{1,3}|(?<![A-Za-z])E\d{1,3}(?![A-Za-z])/i.test(String((v && v.file_name) || ''));
    const finalList = epLike ? matched : (matched.length ? matched : deduped);
    finalList.sort((a, b) => (b.auto ? 1 : 0) - (a.auto ? 1 : 0)
      || (a.kind === 'local' ? 0 : 1) - (b.kind === 'local' ? 0 : 1)
      || String(a.name).localeCompare(String(b.name)));
    // 原片画面里已经烧录字幕（已确认）：不让任何老客户端按 auto 自动叠加外挂字幕，
    // 避免两组字幕叠一起；用户想额外挂仍可在菜单里手动点其中一条。
    const hardsub = HS.peek(pc);
    if (hardsub === true) {
      for (const x of finalList) { if (x) x.auto = false; }
    }
    // 起播时顺手把这一集的字幕正文带回去（一般只有一份，十几 KB）。
    // 目的：自动挂字幕不用再发第二次请求，避免它排在视频分片下载后面等十几秒。
    // 本地字幕优先：读盘比走 115 快，而且 115 那边经常 403 要绕 driver。
    const topLocal = hardsub === true ? null : finalList.find((x) => x && x.auto && x.kind === 'local');
    const top = topLocal || (hardsub === true ? null : finalList.find((x) => x && x.auto && x.kind === '115file'));
    if (top) {
      try {
        if (top.kind === 'local') {
          const f = LOCAL.read(top.root, top.rel);
          if (f && f.size <= 1200 * 1024) top.text = toVtt(decodeSub(f.buf));
        } else {
          const t = await subVtt({ spc: top.pc, nm: top.name, dc: top.dir });
          if (t && t.length <= 1200 * 1024) top.text = t;
        }
      } catch (e) { /* 取不到就让前端点的时候再取，清单本身不能因此失败 */ }
    }
    return { ok: true, list: finalList, hardsub: hardsub === null ? null : hardsub };
  },

  // 原片是否自带硬字幕（烧录在画面里的字幕）：有缓存直接回，没有就抽帧判一次并缓存
  'GET /api/subtitle/hardsub': async (req, u) => {
    const pc = String(u.searchParams.get('pc') || '');
    if (!pc) return { ok: false, hardsub: null, msg: '缺少 pc' };
    if (!canPc(req, pc)) return { ok: false, hardsub: null, msg: '没有权限' };
    return HS.check(pc, req);
  },

  // 本地字幕取文本：只允许读设置里「字幕目录」和 data/cache 下的字幕缓存，路径越界直接拒。
  'GET /api/subtitle/local': async (req, u, body, res) => {
    const root = String(u.searchParams.get('r') || '');
    const rel = String(u.searchParams.get('p') || '');
    try {
      const f = LOCAL.read(root, rel);
      const vtt = toVtt(decodeSub(f.buf));
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=600' });
      res.end(vtt);
      return undefined;
    } catch (e) {
      return { ok: false, msg: '本地字幕读不出来：' + String((e && e.message) || '未知原因').slice(0, 80) };
    }
  },

  'GET /api/subtitle/text': async (req, u, body, res) => {
    const direct = String(u.searchParams.get('u') || '');
    const spc = String(u.searchParams.get('pc') || '');
    const nm = String(u.searchParams.get('n') || '');
    const dc = String(u.searchParams.get('d') || '');
    if (!canPc(req, spc)) return { ok: false, msg: '没有权限' };
    try {
      const vtt = await subVtt({ direct, spc, nm, dc });
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=1800' });
      res.end(vtt);
      return undefined;
    } catch (e) {
      const m = String((e && e.message) || '未知原因');
      return { ok: false, msg: /字幕文件太大|不允许的字幕地址/.test(m) ? m : '取字幕失败：' + m.slice(0, 80) };
    }
  },
  };
};
