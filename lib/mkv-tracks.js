'use strict';
/*
 * MKV 内封轨道探测：只读文件头，不下载整片。
 * 115 的在线转码流会丢音轨/字幕，但原片 MKV 的 Tracks 元素一般就在前几 MB，
 * 用 Range 取 8MB 解析 EBML，就能把「国语 DTS-HD 5.1」「简英双语 PGS」这些
 * 原片轨道如实列给播放器菜单。解析失败不影响播放，调用方当空列表处理。
 */

const CACHE = new Map(); // pc -> { at, data }
const TTL = 10 * 60 * 1000;
const HEAD_BYTES = 8 * 1024 * 1024;

function vint(buf, pos, keepMarker) {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) { len += 1; mask >>= 1; }
  if (len > 8 || pos + len > buf.length) return null;
  let val = keepMarker ? first : (first & (mask - 1));
  for (let i = 1; i < len; i += 1) val = val * 256 + buf[pos + i];
  const max = Math.pow(2, 7 * len) - 1;
  return { len, val, unknown: !keepMarker && val === max };
}

function uint(buf, start, end) {
  let n = 0;
  for (let i = start; i < end; i += 1) n = n * 256 + buf[i];
  return n;
}

function text(buf, start, end) {
  return Buffer.from(buf.slice(start, end)).toString('utf8').replace(/\0+$/, '').trim();
}

function children(buf, start, end, cb, depth) {
  let pos = start;
  while (pos < end && depth < 8) {
    const id = vint(buf, pos, true);
    if (!id) break;
    const size = vint(buf, pos + id.len, false);
    if (!size) break;
    const dataStart = pos + id.len + size.len;
    const dataEnd = size.unknown ? end : Math.min(end, dataStart + size.val);
    if (dataEnd <= dataStart) break;
    cb(id.val, dataStart, dataEnd, depth);
    pos = dataEnd;
  }
}

function parseTracks(buf) {
  const tracks = [];
  let current = null;
  function walk(id, start, end, depth) {
    if (id === 0x18538067) { children(buf, start, end, walk, depth + 1); return; } // Segment
    if (id === 0x1654AE6B) { children(buf, start, end, walk, depth + 1); return; } // Tracks
    if (id === 0xAE) { // TrackEntry
      current = { type: 0, codec: '', lang: '', name: '', channels: 0, width: 0, height: 0, def: 0 };
      tracks.push(current);
      children(buf, start, end, walk, depth + 1);
      current = null;
      return;
    }
    if (!current) return;
    if (id === 0xD7) current.num = uint(buf, start, end);                 // TrackNumber
    else if (id === 0x83) current.type = uint(buf, start, end);           // TrackType
    else if (id === 0x86) current.codec = text(buf, start, end);          // CodecID
    else if (id === 0x22B59C) current.lang = text(buf, start, end);       // Language
    else if (id === 0x22B59D) current.langIETF = text(buf, start, end);   // LanguageIETF
    else if (id === 0x536E) current.name = text(buf, start, end);         // Name
    else if (id === 0x88) current.def = uint(buf, start, end);            // FlagDefault
    else if (id === 0xE1) children(buf, start, end, walk, depth + 1);     // Audio
    else if (id === 0x9F) current.channels = uint(buf, start, end);       // Channels
    else if (id === 0xE0) children(buf, start, end, walk, depth + 1);     // Video
    else if (id === 0xB0) current.width = uint(buf, start, end);
    else if (id === 0xBA) current.height = uint(buf, start, end);
  }
  children(buf, 0, buf.length, walk, 0);
  return tracks
    .filter((t) => t.type === 2 || t.type === 17)
    .map((t) => ({
      type: t.type === 2 ? 'audio' : 'subtitle',
      codec: t.codec,
      lang: t.langIETF || t.lang,
      name: t.name,
      channels: t.channels,
      default: !!t.def,
    }));
}

async function readHead(url, cookie, ua) {
  const r = await fetch(url, {
    headers: {
      Range: 'bytes=0-' + (HEAD_BYTES - 1),
      Cookie: cookie || '',
      'User-Agent': ua || 'Mozilla/5.0',
      Referer: 'https://115.com/',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok && r.status !== 206) throw new Error('115 原片返回 ' + r.status);
  if (r.status === 206) return Buffer.from(await r.arrayBuffer());
  // 有些 CDN 不认 Range，会回 200 整片：只读前 8MB 就掐断，绝不把 27GB 拉下来。
  const reader = r.body && r.body.getReader();
  if (!reader) throw new Error('115 原片没有响应体');
  const chunks = [];
  let total = 0;
  while (total < HEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.length) {
      chunks.push(Buffer.from(value));
      total += value.length;
    }
  }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks, Math.min(total, HEAD_BYTES));
}

async function get(pc, N) {
  const key = String(pc || '');
  if (!key || !N || !N.originalFile) return { ok: false, msg: '缺少 pickcode' };
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const o = await N.originalFile(key).catch((e) => ({ ok: false, msg: e.message }));
  if (!o || !o.ok || !o.url) return { ok: false, msg: (o && o.msg) || '拿不到原片直链' };
  const buf = await readHead(o.url, o.cookie, o.ua);
  if (!(buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3)) {
    return { ok: true, tracks: [], note: '不是 MKV 文件头，暂不解析内封轨道' };
  }
  const tracks = parseTracks(buf);
  const data = { ok: true, tracks };
  CACHE.set(key, { at: Date.now(), data });
  return data;
}

module.exports = { get, parseTracks };
