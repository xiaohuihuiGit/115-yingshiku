'use strict';
// 片名标准库：只读地复用已经刮削下来的豆瓣/TMDB 元数据标题。
// 用途不是“猜片名”，而是给容错比对一个可信锚点：
// 只有查询片名本身是标准库里的正式标题时，才允许把库里「一个拉丁字母写错」的条目并进来。
// 这样「青蛇j起 ↔ 青蛇劫起」能认，而「青蛇缘起 ↔ 青蛇劫起」这种两个不同汉字不会被误并。
const fs = require('fs');
const P = require('./paths');

const FILE = P.p('cache', 'meta-cache.json');
let cache = { at: -1, titles: [] };

function load() {
  try {
    const st = fs.statSync(FILE);
    if (st.mtimeMs === cache.at) return cache.titles;
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
    const titles = [];
    Object.keys(j).forEach((k) => {
      const d = j[k] && j[k].data;
      // key 里可能有错的旧标题（例如刮削到别的条目），只用 data.title 作为正式名
      if (d && d.title) titles.push(String(d.title));
    });
    cache = { at: st.mtimeMs, titles };
    return titles;
  } catch (e) {
    return cache.titles || [];
  }
}

function all() { return load(); }

module.exports = { all };
