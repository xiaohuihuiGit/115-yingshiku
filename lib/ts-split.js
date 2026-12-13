'use strict';
// 把 115 的 15 秒大分片按关键帧切成 ~2 秒的小块，让手机先拿到一小块就出画面。
// 只做 TS 层的包切分，不解码、不重编码，PTS 原样保留。
function videoPid(buf) {
  // 从 PMT 里找第一路视频 PID
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47 || !(buf[i + 1] & 0x40)) continue;
    const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2];
    if (pid !== 0) continue;
    let p = i + 4;
    const afc = (buf[i + 3] >> 4) & 3;
    if (afc === 2 || afc === 3) p += 1 + buf[i + 4];
    if (p + 188 > buf.length || buf[p] !== 0) continue;
    const sec = p + 1 + buf[p];
    if (buf[sec] !== 0x00) continue;
    const slen = ((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2];
    const end = sec + 3 + slen - 4;
    let pmtPid = null;
    for (let j = sec + 8; j + 4 <= end; j += 4) {
      const prog = (buf[j] << 8) | buf[j + 1];
      if (prog) { pmtPid = ((buf[j + 2] & 0x1f) << 8) | buf[j + 3]; break; }
    }
    if (pmtPid == null) continue;
    for (let k = 0; k + 188 <= buf.length; k += 188) {
      if (buf[k] !== 0x47 || !(buf[k + 1] & 0x40)) continue;
      if ((((buf[k + 1] & 0x1f) << 8) | buf[k + 2]) !== pmtPid) continue;
      let q = k + 4;
      const a2 = (buf[k + 3] >> 4) & 3;
      if (a2 === 2 || a2 === 3) q += 1 + buf[k + 4];
      if (q + 188 > buf.length || buf[q] !== 0) continue;
      const s2 = q + 1 + buf[q];
      if (buf[s2] !== 0x02) continue;
      const l2 = ((buf[s2 + 1] & 0x0f) << 8) | buf[s2 + 2];
      const e2 = s2 + 3 + l2 - 4;
      let j2 = s2 + 12;
      while (j2 + 5 <= e2) {
        const type = buf[j2];
        const ep = ((buf[j2 + 1] & 0x1f) << 8) | buf[j2 + 2];
        if (type === 0x1b || type === 0x24) return ep;
        j2 += 5 + (((buf[j2 + 3] & 0x0f) << 8) | buf[j2 + 4]);
      }
    }
  }
  return null;
}
function splitTs(buf, totalSec, targetSec) {
  let vpid = videoPid(buf);
  if (!vpid) {
    // 兜底：找携带 00 00 01 E0 的 PES 起点，那就是视频 PID
    for (let o = 0; o + 188 <= buf.length; o += 188) {
      if (buf[o] !== 0x47 || !(buf[o + 1] & 0x40)) continue;
      const afc = (buf[o + 3] >> 4) & 3;
      let q = o + 4;
      if (afc === 2 || afc === 3) q += 1 + buf[o + 4];
      if (q + 4 < o + 188 && buf[q] === 0 && buf[q + 1] === 0 && buf[q + 2] === 1 && buf[q + 3] === 0xe0) {
        vpid = ((buf[o + 1] & 0x1f) << 8) | buf[o + 2];
        break;
      }
    }
  }
  if (!vpid) return null;
  const keys = [];
  for (let o = 0; o + 188 <= buf.length; o += 188) {
    if (buf[o] !== 0x47) continue;
    if ((((buf[o + 1] & 0x1f) << 8) | buf[o + 2]) !== vpid) continue;
    if (!(buf[o + 1] & 0x40)) continue;
    const afc = (buf[o + 3] >> 4) & 3;
    if (afc < 2 || !buf[o + 4]) continue;
    if (buf[o + 5] & 0x40) keys.push(o);
  }
  if (keys.length < 4) return null;
  const dur = Number(totalSec) || 15;
  const per = Math.max(1, Math.round(keys.length * Math.min(targetSec, dur / 2) / dur));
  const bounds = [];
  for (let i = 0; i < keys.length; i += per) bounds.push(keys[i]);
  bounds.push(buf.length);
  if (bounds.length < 3) return null;
  const prefix = buf.subarray(0, keys[0]);
  const parts = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const body = buf.subarray(bounds[i], bounds[i + 1]);
    parts.push(Buffer.concat([prefix, body]));
  }
  return { parts, dur: dur / parts.length };
}
module.exports = { splitTs };
