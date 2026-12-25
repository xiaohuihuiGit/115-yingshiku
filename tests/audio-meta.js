'use strict';
const assert = require('assert');
const { normalizeMultiTrackList, audioTrackMeta, sourceMeta } = require('../lib/audio-meta');

// 115 开放平台/部分端返回对象形态：键是音轨下标，顺序可能乱。
const obj = {
  '1': { title: '立体声：中文-国语', is_selected: '0' },
  '0': { title: '5.1环绕声：英语', is_selected: '1' },
};
let list = normalizeMultiTrackList(obj);
assert.strictEqual(list.length, 2);
assert.strictEqual(list[0].title, '5.1环绕声：英语');
let meta = audioTrackMeta({ multitrack_list: obj });
assert.strictEqual(meta.length, 2);
assert.deepStrictEqual(meta.map((x) => x.index), [0, 1]);
assert.strictEqual(meta[0].selected, true);
assert.strictEqual(meta[0].webSafe, true);
assert.strictEqual(meta[1].title, '立体声：中文-国语');
assert.strictEqual(meta[1].webSafe, true);

// 数组形态保持兼容，7.1 标记为网页端不可解。
meta = audioTrackMeta({
  multitrack_list: [
    { title: '7.1环绕声：英语：英语', is_selected: 1 },
    { title: '5.1环绕声：中文-国语' },
  ],
});
assert.strictEqual(meta.length, 2);
assert.strictEqual(meta[0].ch, 8);
assert.strictEqual(meta[0].webSafe, false);
assert.strictEqual(meta[1].webSafe, true);

// 字符串 JSON（对象/数组）也能解析。
assert.strictEqual(normalizeMultiTrackList(JSON.stringify(obj)).length, 2);
assert.strictEqual(normalizeMultiTrackList(JSON.stringify(meta)).length, 2);

// 空对象、空字符串不能误报。
assert.strictEqual(audioTrackMeta({ multitrack_list: {} }).length, 0);
assert.strictEqual(audioTrackMeta({ multitrack_list: '' }).length, 0);

// sourceMeta 用对象形态的 multitrack_list 时必须识别出 2 条，不能再返回 0 条让探流兜底覆盖成单轨。
const src = sourceMeta({
  width: 1920, height: 1080, hdr_type: 'sdr',
  definition_list: { '4000': '1080P' },
  multitrack_list: obj,
});
assert.strictEqual(src.audioCount, 2);
assert.strictEqual(src.audioTracks.length, 2);
assert.strictEqual(src.audioTracks[1].title, '立体声：中文-国语');
assert.strictEqual(src.maxKbps, 4);

// 真的只有 1 条时如实返回 1 条。
const one = sourceMeta({ multitrack_list: { '0': { title: '立体声：英语' } } });
assert.strictEqual(one.audioCount, 1);
assert.strictEqual(one.audioTracks.length, 1);
console.log('audio-meta PASS');