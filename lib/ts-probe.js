'use strict';
/**
 * 看一眼 115 转码出来的第一个 TS 分片，读出里面到底有没有音轨。
 *
 * 为什么要这一步：115 的 master 列表里有 AUDIO="Audio-Group"，但有些片
 * （尤其是原声是 TrueHD / AC3 / DTS 的 4K 原盘）它转码时直接把音轨丢了，
 * 分片里只有一路视频 PID。前端只看 hls.js 的 audioTracks 是看不出来的
 * （muxed 的 TS 本来就没有独立音轨列表），只能读 PMT。
 */

const VIDEO_TYPES = new Set([0x01, 0x02, 0x1b, 0x24, 0x10]); // MPEG1/2, H.264, HEVC, MPEG4
const AUDIO_TYPES = new Map([
  [0x03, 'MP3'], [0x04, 'MP3'], [0x0f, 'AAC'], [0x11, 'AAC-LATM'],
  [0x81, 'AC3'], [0x87, 'EAC3'], [0x82, 'DTS'], [0x86, 'DTS-HD'], [0x8a, 'DTS'],
]);

function parsePmt(buf) {
  const out = { audio: [], video: [], audioPid: null, videoPid: null };
  if (!buf || buf.length < 188) return { ok: false, msg: '分片太小', ...out };
  let pmtPid = null;

  // 先找 PAT，拿到 PMT 的 PID
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47) continue;
    if (!(buf[i + 1] & 0x40)) continue; // 只要 payload_unit_start
    const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2];
    if (pid !== 0) continue;
    const p = payloadOffset(buf, i);
    if (p < 0 || buf[p] !== 0) continue;
    const sec = p + 1 + buf[p];
    if (buf[sec] !== 0x00) continue;
    const slen = ((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2];
    const end = sec + 3 + slen - 4;
    for (let j = sec + 8; j + 4 <= end; j += 4) {
      const prog = (buf[j] << 8) | buf[j + 1];
      if (prog === 0) continue;
      pmtPid = ((buf[j + 2] & 0x1f) << 8) | buf[j + 3];
      break;
    }
    if (pmtPid != null) break;
  }
  if (pmtPid == null) return { ok: false, msg: '没找到 PMT', ...out };

  // 再读 PMT 里的 elementary streams
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47) continue;
    if (!(buf[i + 1] & 0x40)) continue;
    const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2];
    if (pid !== pmtPid) continue;
    const p = payloadOffset(buf, i);
    if (p < 0 || buf[p] !== 0) continue;
    const sec = p + 1 + buf[p];
    if (buf[sec] !== 0x02) continue;
    const slen = ((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2];
    const end = sec + 3 + slen - 4;
    let j = sec + 12; // 跳过 PMT 头
    while (j + 5 <= end) {
      const type = buf[j];
      const ep = ((buf[j + 1] & 0x1f) << 8) | buf[j + 2];
      const esLen = ((buf[j + 3] & 0x0f) << 8) | buf[j + 4];
      if (AUDIO_TYPES.has(type)) {
        out.audio.push({ pid: ep, type, codec: AUDIO_TYPES.get(type) });
      } else if (VIDEO_TYPES.has(type)) {
        const codec = type === 0x24 ? 'HEVC' : (type === 0x1b ? 'H264' : 'MPEG' + type);
        out.video.push({ pid: ep, type, codec });
      } else if (type === 0x06) {
        // 私有流：DTS 有时藏在 0x06 里，不能当音轨算，但记一下方便排查
        out.audio.push({ pid: ep, type, codec: 'PRIVATE' });
      }
      j += 5 + esLen;
    }
    out.audioPid = out.audio.length ? out.audio[0].pid : null;
    out.videoPid = out.video.length ? out.video[0].pid : null;
    return {
      ok: true,
      ...out,
      hasAudio: out.audio.length > 0,
      codecs: {
        video: out.video.map((x) => x.codec),
        audio: out.audio.map((x) => x.codec),
      },
    };
  }
  return { ok: false, msg: 'PMT 里没有流信息', ...out };
}

function payloadOffset(buf, i) {
  const afc = (buf[i + 3] >> 4) & 0x3;
  let p = i + 4;
  if (afc === 2) p += 1 + buf[i + 4];
  else if (afc === 3) p += 1 + buf[i + 4];
  return p + 188 <= buf.length ? p : -1;
}

// 在分片里找 ADTS 头，读 AAC 的 profile / 声道。
// 115 的 4K 片有时给的是 AAC-LTP 7.1（profile=4、8 声道），Chrome 的 MSE 解不了，
// 表现就是 bufferAppendError: audio SourceBuffer error，画面直接黑。
function sniffAdts(buf) {
  if (!buf || buf.length < 16) return null;
  for (let i = 0; i + 7 < buf.length; i++) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xf6) !== 0xf0) continue;
    const profile = ((buf[i + 2] >> 6) & 0x3) + 1;
    const sfIdx = (buf[i + 2] >> 2) & 0xf;
    const ch = ((buf[i + 2] & 0x1) << 2) | (buf[i + 3] >> 6);
    const frameLen = ((buf[i + 3] & 0x3) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
    if (profile < 1 || profile > 4 || sfIdx > 12 || ch < 1 || ch > 8 || frameLen < 7) continue;
    // 下一帧也得能对上，避免把视频数据里的 FF Fx 误判成音频
    const n = i + frameLen;
    if (n + 2 < buf.length && !(buf[n] === 0xff && (buf[n + 1] & 0xf6) === 0xf0)) continue;
    return { profile, sfIdx, channels: ch, codec: profile === 2 ? 'AAC-LC' : (profile === 4 ? 'AAC-LTP' : 'AAC-P' + profile) };
  }
  return null;
}

module.exports = { parsePmt, sniffAdts };
