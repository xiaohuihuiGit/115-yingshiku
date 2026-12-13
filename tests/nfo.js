'use strict';
const assert = require('assert');
const NFO = require('../lib/nfo');

const data = {
  title: '测试 & 电影',
  year: 2026,
  intro: '一句 <简介> "引号"',
  rate: '8.1',
  region: '中国',
  types: ['剧情', '喜剧'],
  directors: ['导演甲'],
  actors: ['演员乙'],
};
const movie = NFO.movie(data, { title: data.title, year: data.year });
assert.ok(movie.includes('<movie>'), '电影 NFO 根节点');
assert.ok(movie.includes('<title>测试 &amp; 电影</title>'), 'XML 转义');
assert.ok(movie.includes('<plot>一句 &lt;简介&gt; &quot;引号&quot;</plot>'), '简介转义');
assert.ok(movie.includes('<genre>剧情</genre>'), '类型');
assert.ok(movie.includes('<poster>poster.jpg</poster>'), '海报名');

const tv = NFO.tvshow(data, { title: data.title, year: data.year });
assert.ok(tv.includes('<tvshow>'), '剧集 NFO 根节点');
assert.ok(tv.includes('<season>1</season>'), '剧集季号');

const ep = NFO.episode(data, { title: data.title, year: data.year }, { season: 2, episode: 3 });
assert.ok(ep.includes('<episodedetails>'), '单集 NFO 根节点');
assert.ok(ep.includes('<season>2</season>'), '单集季号');
assert.ok(ep.includes('<episode>3</episode>'), '单集集号');

console.log('nfo PASS');
