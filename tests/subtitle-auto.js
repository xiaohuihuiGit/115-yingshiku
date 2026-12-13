'use strict';
// 自动补字幕队列：排队去重、首次全量加载不动、running 不落盘
process.env.SUBTITLE_AUTO_NORUN = '1';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const PATHS = require('../lib/paths');
const SUBQ = require('../lib/subtitle-auto');

const CFG = PATHS.p('data', 'subtitle-auto.json');
const bak = fs.existsSync(CFG) ? fs.readFileSync(CFG, 'utf8') : null;
function restore() {
  if (bak === null) { try { fs.unlinkSync(CFG); } catch (e) {} }
  else fs.writeFileSync(CFG, bak);
  // 模块内缓存也要清掉，别把测试状态带进正式数据
  if (SUBQ.load().__test) delete SUBQ.load().__test;
}

try {
  const s = SUBQ.load();
  s.queue = []; s.done = {}; s.used = 0; SUBQ.save();

  // 1) 第一次全量加载（prev 为空）不动队列
  SUBQ.noteLibrary([{ id: '1', name: 'a.mkv', dir: '电影' }], []);
  assert.strictEqual(SUBQ.status().queue, 0, '首次加载不应排队');

  // 2) 新出现的片会排队，同一部重复出现不会排两次
  const prev = [{ id: '1', name: 'a.mkv', dir: '电影' }];
  const now = prev.concat([{ id: '2', name: 'b.mkv', dir: '电影' }, { id: '3', name: 'readme.txt', dir: '电影' }]);
  SUBQ.noteLibrary(now, prev);
  assert.strictEqual(SUBQ.status().queue, 1, '只排新视频，非视频不排');
  SUBQ.noteLibrary(now, prev);
  assert.strictEqual(SUBQ.status().queue, 1, '重复通知不重复排队');

  // 2b) 一次来 25 部也不能只排前 20 部，剩下 5 部会变成旧条目再也补不到
  const sMany = SUBQ.load(); sMany.queue = []; sMany.done = {}; SUBQ.save();
  const prevMany = [{ id: 'base', name: 'base.mkv', dir: '电影' }];
  const many = prevMany.concat(Array.from({ length: 25 }, (_, i) => ({ id: 'm' + i, name: 'm' + i + '.mkv', dir: '电影' })));
  SUBQ.noteLibrary(many, prevMany);
  assert.strictEqual(SUBQ.status().queue, 25, '一次新增 25 部应全部排队');

  // 3) 失败冷却：24 小时内不再排
  const st = SUBQ.load();
  st.queue = []; st.done = { '2': { state: 'fail', at: Date.now() } }; SUBQ.save();
  SUBQ.noteLibrary([{ id: '2', name: 'b.mkv', dir: '电影' }].concat(prev), prev);
  assert.strictEqual(SUBQ.status().queue, 0, '失败冷却期内不重试');

  // 4) running 不落盘
  const s2 = SUBQ.load(); s2.running = true; SUBQ.save();
  assert.strictEqual(JSON.parse(fs.readFileSync(CFG, 'utf8')).running, false, 'running 不能写进文件');

  console.log('subtitle-auto OK');
} finally {
  restore();
}
