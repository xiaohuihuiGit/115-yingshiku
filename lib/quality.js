'use strict';
// 洗版/质量比较：只看文件名和体积，不读视频流。
// 用途：库里已有 1080P 时，判断新搜到的 4K/HDR/中字版是否值得换。
function score(name, sizeBytes) {
  const s = String(name || '');
  let q = 0;
  if (/remux/i.test(s)) q += 140;
  else if (/bdmv|原盘|iso\b/i.test(s)) q += 120;
  if (/2160p|4k|uhd/i.test(s)) q += 100;
  else if (/1080p|1080i/i.test(s)) q += 60;
  else if (/720p/i.test(s)) q += 20;
  if (/hdr10\+|hdr10|hdr/i.test(s)) q += 18;
  if (/\bdv\b|dolby\s*vision|dovi/i.test(s)) q += 14;
  if (/atmos|truehd|dts[- ]?hd|dts[- ]?x/i.test(s)) q += 10;
  if (/国英|国语|国配|多音轨|粤语/i.test(s)) q += 8;
  if (/中字|简繁|简体|繁体|双语/i.test(s)) q += 12;
  if (/web[- ]?dl|blu-?ray|bdrip/i.test(s)) q += 8;
  const n = Number(sizeBytes) || 0;
  if (n > 0) q += Math.min(25, Math.round(n / (5 * 1024 ** 3) * 5));
  return q;
}
function label(name) {
  const s = String(name || '');
  if (/remux/i.test(s)) return 'REMUX';
  if (/bdmv|原盘|iso\b/i.test(s)) return '原盘';
  if (/2160p|4k|uhd/i.test(s)) return '4K';
  if (/1080p|1080i/i.test(s)) return '1080P';
  if (/720p/i.test(s)) return '720P';
  return '其他';
}
function best(names) {
  let top = null;
  for (const n of (Array.isArray(names) ? names : [])) {
    const name = typeof n === 'string' ? n : (n && (n.name || n.title)) || '';
    const q = score(name, n && n.size);
    if (!top || q > top.score) top = { name, score: q, label: label(name) };
  }
  return top;
}
function better(existingNames, candidateName, candidateSize) {
  const old = best(existingNames);
  const next = { name: candidateName, score: score(candidateName, candidateSize), label: label(candidateName) };
  if (!old) return { ok: true, old: null, next, gain: next.score };
  const gain = next.score - old.score;
  return { ok: gain >= 40 || (label(next.name) === '4K' && label(old.name) !== '4K'), old, next, gain };
}
module.exports = { score, label, best, better };
