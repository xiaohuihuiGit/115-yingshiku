'use strict';
/*
 * 115 视频音轨元数据归一化。
 *
 * 115 的 /files/video 在不同端/接口形态下，multitrack_list 既可能是数组，
 * 也可能是「键为音轨下标」的对象（开放平台文档和社区实现里两种都出现过）。
 * 老代码只认数组：对象会被当成 0 条音轨，随后走单音轨探流兜底，
 * 把本来有多条音轨（例如英语 + 国语）的片子伪装成「原声混在画面里」，
 * 前端因此不显示音轨切换入口。这里统一收口成按下标排序的数组。
 */

function normalizeMultiTrackList(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { return []; }
  }
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    // 对象形式：键是音轨下标（"0" / "1"），先数字化排序，再兜住非数字键。
    const keys = Object.keys(raw);
    const numKeys = keys.filter((k) => /^\d+$/.test(k)).sort((a, b) => Number(a) - Number(b));
    const otherKeys = keys.filter((k) => !/^\d+$/.test(k));
    list = numKeys.concat(otherKeys).map((k) => raw[k]);
  }
  return list.filter((t) => t != null);
}

function boolOf(x) {
  if (x === true || x === 1) return true;
  const s = String(x == null ? '' : x).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

function audioTrackMeta(v) {
  const list = normalizeMultiTrackList(v && v.multitrack_list);
  // 声道数：115 的标题写的是「7.1环绕声 / 5.1环绕声 / 立体声」。
  // 浏览器 MSE 只认到 5.1（6 声道），7.1 的 AAC 一 append 就 bufferAppendError，
  // 所以前端要知道哪条能播，起播先挑能播的那条。
  const chOf = (t) => {
    const s = String(t || '');
    const m = s.match(/([1-8])\.([0-8])/);
    if (m) return Number(m[1]) + (Number(m[2]) > 0 ? 1 : 0);
    if (/立体声|stereo|双声道/i.test(s)) return 2;
    return 0;
  };
  return list.map((t, i) => {
    const raw = typeof t === 'string'
      ? t
      : (t && (t.title || t.name || t.label || t.language || t.lang));
    const title = String(raw || ('音轨 ' + (i + 1))).trim();
    const sel = !!(t && typeof t === 'object'
      && (boolOf(t.is_selected) || boolOf(t.selected) || boolOf(t.default)));
    const ch = chOf(title);
    return { index: i, title, selected: sel, ch, webSafe: !ch || ch <= 6 };
  });
}

function sourceMeta(v) {
  v = v || {};
  let al = v.audio_list;
  if (typeof al === 'string') {
    try { al = JSON.parse(al); } catch (e) { al = al.split(','); }
  }
  if (!Array.isArray(al)) al = [];
  const tracks = audioTrackMeta(v);
  const defs = v.definition_list || {};
  const bps = Object.keys(defs).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  return {
    width: Number(v.width) || 0,
    height: Number(v.height) || 0,
    hdr: String(v.hdr_type || '') || 'sdr',
    dolbyVision: Number(v.is_dolby_vision) > 0,
    audioCount: tracks.length || al.filter(Boolean).length,
    maxKbps: bps.length ? Math.round(Math.max(...bps) / 1000) : 0,
    defaultDef: Number(v.play_default_definition) || 0,
    audioTracks: tracks,
  };
}

module.exports = { normalizeMultiTrackList, audioTrackMeta, sourceMeta };