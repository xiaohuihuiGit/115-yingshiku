'use strict';
// 115 有些单音轨转码 master 会写 AUDIO="Audio-Group"，却没有对应的 #EXT-X-MEDIA 音轨行。
// 手机原生 HLS 会把它当“外置音轨”去等一个不存在的组，结果有画面没声音。
// 直连列表必须去掉这种悬空的 AUDIO 声明，同时保留正常的多音轨声明。
const assert = require('assert');
const { directList } = require('../lib/hls-direct');

const base = 'https://cpats01.115.com/a/b/master.m3u8';

// 1) 爱的多米诺 / 猎鹰1949 这类：只有一条音轨混在 TS 里，master 却带悬空 AUDIO。
const dangling = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=15000000,RESOLUTION=720x540,AUDIO="Audio-Group",NAME="YH"',
  'https://cpats01.115.com/a/b/720.m3u8',
  '',
].join('\n');
let out = directList(dangling, base, '');
assert.ok(!/\bAUDIO=/.test(out), '悬空音轨组必须去掉，否则手机原生播放器会没声音');
assert.ok(out.includes('RESOLUTION=720x540'), '画质属性不能误删');
assert.ok(out.includes('NAME="YH"'), '名称属性不能误删');
assert.ok(!/,,|:,|,$/m.test(out), '去掉属性后不能留下多余逗号');
assert.ok(out.includes('https://cpats01.115.com/a/b/720.m3u8'), '子列表地址仍应是 115 绝对地址');

// 2) 白蛇这类：有真实的多音轨组，AUDIO 声明必须保留。
const multi = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="Audio-Group",NAME="国语",DEFAULT=NO,AUTOSELECT=NO,URI="gd.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="Audio-Group",NAME="英语 AAC2.0",DEFAULT=YES,AUTOSELECT=YES,URI="en.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=15000000,RESOLUTION=3840x2160,AUDIO="Audio-Group"',
  '4k.m3u8',
  '',
].join('\n');
out = directList(multi, base, '');
assert.ok(/AUDIO="Audio-Group"/.test(out), '有真实音轨组时 AUDIO 声明要保留');
assert.ok(out.includes('URI="https://cpats01.115.com/a/b/gd.m3u8"'), '音轨 URI 应改成绝对地址');
assert.ok(out.includes('URI="https://cpats01.115.com/a/b/en.m3u8"'), '音轨 URI 应改成绝对地址');
assert.ok(out.includes('DEFAULT=YES') && out.includes('AUTOSELECT=YES'), '立体声应保持默认');

// 3) 部分音轨组缺失：只去掉指向不存在组的 AUDIO，保留有效组。
const partial = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="Audio-Group",NAME="国语 Stereo",DEFAULT=YES,AUTOSELECT=YES,URI="gd.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=720x540,AUDIO="Missing-Group"',
  'low.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,AUDIO="Audio-Group"',
  'high.m3u8',
  '',
].join('\n');
out = directList(partial, base, '');
const lines = out.split('\n');
const low = lines.find((l) => l.startsWith('#EXT-X-STREAM-INF') && l.includes('720x540'));
const high = lines.find((l) => l.startsWith('#EXT-X-STREAM-INF') && l.includes('1920x1080'));
assert.ok(low && !/\bAUDIO=/.test(low), '指向不存在组的 AUDIO 要去掉');
assert.ok(high && /AUDIO="Audio-Group"/.test(high), '指向存在组的 AUDIO 要保留');

console.log('hls-direct-audio PASS');