'use strict';
/**
 * 从 115 的 HLS 分片（MPEG-TS）里读 PMT，看这条转码流到底有没有音轨。
 *
 * 为什么要自己读：
 *   115 转码会把音轨混进 TS（没有单独的 #EXT-X-MEDIA），
 *   所以 hls.js 的 audioTracks 永远是 0 条 —— 不能拿它判断“有没有声音”。
 *   真正可靠的是分片的 PMT：里面有没有 AAC / AC3 / EAC3 的 ES。
 *
 * 只读前 188*400 个包（约 75KB），足够覆盖 PAT/PMT，不必把整片下完。
 */

const AUDIO_TYPES = new Map([
  [0x03, 'MP3'],
  [0x04, 'MP3'],
  [0x0f, 'AAC'],
  [0x11, 'LATM'],
  [0x81, 'AC3'],
  [0x87, 'EAC3'],
  [0x82, 'DTS'],
  [0x85, 'DTS-HD'],
  [0x86, 'DTS-HD'],
  [0x8a, 'DTS'],
]);

function readSection(buf, pkt) {
  // pkt 指向 TS 包头；返回 { pid, tid, sec, end } 或 null
  if (buf[pkt] !== 0x47) return null;
  const pid = ((buf[pkt + 1] & 0x1f) << 8) | buf[pkt + 2];
  if (!(buf[pkt + 1] & 0x40)) return null; // 不是 PUSI，跳过
  let p = pkt + 4;
  const afc = (buf[pkt + 3] >> 4) & 0x3;
  if (afc === 2) p += 1 + buf[pkt + 4];
  else if (afc === 3) p += 1 + buf[pkt + 4];
  if (p >= buf.length || buf[p] !== 0) return null; // pointer_field 必须为 0
  const sec = p + 1 + buf[p];
  if (sec + 3 > buf.length) return null;
  const len = ((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2];
  return { pid, tid: buf[sec], sec, end: Math.min(buf.length, sec + 3 + len - 4) };
}

/**
 * @param {Buffer} buf 分片的前若干字节
 * @returns {{ok:boolean, hasAudio:boolean, audio:string[], video:string[], reason?:string}}
 */
function probeSegment(buf) {
  const n = Math.min(buf.length, 188 * 400);
  let pmtPid = null;
  // 1) PAT -> PMT PID
  for (let i = 0; i + 188 <= n; i += 188) {
    const s = readSection(buf, i);
    if (!s || s.tid !== 0x00) continue;
    for (let j = s.sec + 8; j + 4 <= s.end; j += 4) {
      const prog = (buf[j] << 8) | buf[j + 1];
      if (prog === 0) continue;
      pmtPid = ((buf[j + 2] & 0x1f) << 8) | buf[j + 3];
      break;
    }
    if (pmtPid != null) break;
  }
  if (pmtPid == null) return { ok: false, hasAudio: false, audio: [], video: [], reason: 'no-pat' };

  // 2) PMT -> 每个 ES 的 stream_type
  for (let i = 0; i + 188 <= n; i += 188) {
    const s = readSection(buf, i);
    if (!s || s.pid !== pmtPid || s.tid !== 0x02) continue;
    const audio = [];
    const video = [];
    // PMT: 3 字节头 + 9 字节固定字段 + 若干 ES（从 sec+12 开始）
    for (let j = s.sec + 12; j + 5 <= s.end;) {
      const st = buf[j];
      const len = ((buf[j + 3] & 0x0f) << 8) | buf[j + 4];
      const name = AUDIO_TYPES.get(st);
      if (name) audio.push(name);
      else if (st === 0x1b || st === 0x24 || st === 0x02 || st === 0x01 || st === 0x10) video.push(st === 0x24 ? 'HEVC' : 'H264');
      j += 5 + len;
    }
    return { ok: true, hasAudio: audio.length > 0, audio, video };
  }
  return { ok: false, hasAudio: false, audio: [], video: [], reason: 'no-pmt' };
}

module.exports = { probeSegment };
