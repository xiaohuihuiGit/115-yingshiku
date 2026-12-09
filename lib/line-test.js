'use strict';
/*
 * 播放线路测速：只测「拿播放列表」这一小步，不下载正片。
 *  - 115 直连：问 115 要 video_url 再取 m3u8；
 *  - 边缘加速：Cloudflare Worker 代签的 /d.m3u8。
 * 结果按 pickcode 缓存 3 分钟，给播放器卡住时做参考。
 */
const cache = new Map();

async function timed(fn) {
  const t = Date.now();
  try {
    const r = await fn();
    return { ok: true, ms: Date.now() - t, value: r };
  } catch (e) {
    return { ok: false, ms: Date.now() - t, msg: e.message };
  }
}

async function test(pc, edgeBase, N) {
  const key = String(pc || '');
  if (!/^[a-z0-9]+$/i.test(key)) return { ok: false, msg: 'pickcode 不对' };
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 3 * 60 * 1000) return { ...hit.data, cached: true };
  const out = { ok: true, pc: key, at: Date.now(), lines: [] };

  const v = await timed(() => N.videoInfo(key));
  out.lines.push({ key: '115', label: '115 直连', ms: v.ms, ok: v.ok, msg: v.ok ? '' : v.msg });
  if (v.ok && v.value && v.value.video_url) {
    const h = await timed(() => N.hlsText(v.value.video_url));
    out.lines.push({ key: 'cdn', label: '115 播放列表', ms: h.ms, ok: h.ok, msg: h.ok ? '' : h.msg });
  } else {
    out.lines.push({ key: 'cdn', label: '115 播放列表', ms: 0, ok: false, msg: '没有可播放地址' });
  }

  const eb = String(edgeBase || '').replace(/\/+$/, '');
  if (/^https:\/\//.test(eb)) {
    const e = await timed(async () => {
      const r = await fetch(eb + '/d.m3u8?pc=' + encodeURIComponent(key), {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const txt = await r.text();
      if (!/#EXTM3U/.test(txt)) throw new Error('返回不是 m3u8');
      return txt.length;
    });
    out.lines.push({ key: 'edge', label: '边缘加速', ms: e.ms, ok: e.ok, msg: e.ok ? '' : e.msg });
  }

  const good = out.lines.filter((x) => x.ok && x.ms > 0).sort((a, b) => a.ms - b.ms);
  out.best = good[0] ? good[0].key : '';
  out.advice = good[0] ? ('优先走「' + good[0].label + '」，约 ' + good[0].ms + 'ms') : '两条都没测通，先换源或重试';
  cache.set(key, { at: Date.now(), data: out });
  while (cache.size > 60) cache.delete(cache.keys().next().value);
  return out;
}

module.exports = { test };
