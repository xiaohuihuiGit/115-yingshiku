'use strict';
// 115 转码 HLS 的「直连列表」改写：把 master 列表里的相对地址补成 115 CDN 绝对地址，
// 这样播放器拿到列表后可以直接向 115 拉分片，不再经过家里电脑 / Tailscale 中继。
// 115 的签名绑定 UA，调用方必须用「播放器自己的 UA」去换列表，播放器再用同一 UA 拉分片。

function directList(txt, baseUrl, q) {
  const base = new URL(baseUrl);
  const abs = (s) => { try { return new URL(s, base).href; } catch (e) { return s; } };
  const lines = String(txt || '').split('\n');
  const idxOf = (re) => lines.map((l, i) => (/^#/.test(l.trim()) && re.test(l) ? i : -1)).filter((i) => i >= 0);
  const audioIdx = idxOf(/#EXT-X-MEDIA.*TYPE=AUDIO/);
  // 列表里真实声明过的音轨组；STREAM-INF 的 AUDIO= 只能指向这些组。
  const audioGroups = new Set();
  for (const i of audioIdx) {
    const m = /GROUP-ID="([^"]+)"/.exec(lines[i]);
    if (m) audioGroups.add(m[1]);
  }
  const stereoIdx = audioIdx.filter((i) => /stereo|AAC2\.0/i.test(lines[i]));
  // 没有立体声时至少留一条默认音轨，否则 AUDIO= 指向空组，原生播放器会直接不播
  const preferAudio = new Set(stereoIdx.length ? stereoIdx : (audioIdx.length ? [audioIdx[0]] : []));
  const streamIdx = idxOf(/#EXT-X-STREAM-INF/);
  const hiIdx = streamIdx.filter((i) => /RESOLUTION=3840|BANDWIDTH=7500000|NAME="BD"|4k/i.test(lines[i]));
  // q=low 去掉 4K；q=max 只留 4K。只有 4K 一档时不过滤，不能把列表删空。
  const hasChoice = hiIdx.length > 0 && hiIdx.length < streamIdx.length;
  const dropHi = q === 'low' && hasChoice;
  const dropLow = q === 'max' && hasChoice;
  const out = [];
  let skipNext = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const s = line.trim();
    if (skipNext) { skipNext = false; continue; }
    if (audioIdx.includes(i)) {
      let t = s.replace(/URI="([^"]+)"/, (m0, uri) => `URI="${abs(uri)}"`);
      if (preferAudio.has(i)) {
        t = t.replace(/DEFAULT=NO/, 'DEFAULT=YES').replace(/AUTOSELECT=NO/, 'AUTOSELECT=YES');
      } else if (/AUTOSELECT=YES/.test(t)) {
        // 多声道音轨保留但不自动选中：安卓自动挑中 AC3/EAC3 会直接没声音
        t = t.replace(/DEFAULT=YES/, 'DEFAULT=NO').replace(/AUTOSELECT=YES/, 'AUTOSELECT=NO');
      }
      out.push(t);
      continue;
    }
    if (s.startsWith('#EXT-X-STREAM-INF')) {
      if ((dropHi && hiIdx.includes(i)) || (dropLow && !hiIdx.includes(i))) { skipNext = true; continue; }
      // 115 的单音轨转码会把音频混在 TS 里，却在 STREAM-INF 写 AUDIO="Audio-Group"
      // 而不给任何 #EXT-X-MEDIA 行。手机原生 HLS 会按外置音轨去找这个空组 → 有画面没声音。
      // 只清理指向不存在音轨组的 AUDIO 属性；真实多音轨组（如白蛇）保持不变。
      const am = /\bAUDIO="([^"]*)"/.exec(s);
      let t = line;
      if (am && !audioGroups.has(am[1])) {
        t = t.replace(/,\s*AUDIO="[^"]*"/i, '').replace(/\bAUDIO="[^"]*",?\s*/i, '');
      }
      out.push(t);
      continue;
    }
    if (s && !s.startsWith('#')) { out.push(abs(s)); continue; }
    out.push(line);
  }
  return out.join('\n');
}

module.exports = { directList };
