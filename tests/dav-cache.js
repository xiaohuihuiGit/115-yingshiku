'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dav-cache-'));
process.env.HUB115_DAV_CACHE = path.join(temp, 'pickcodes.json');
const C = require('../lib/dav-cache');

try {
  C._clear();
  const a = { fid: 'f1', dir: '电影', title: '测试' };
  const b = { fid: 'f2', dir: '电影', title: '测试' };
  assert.strictEqual(C.get(a, 'a.mkv'), '', '空缓存应返回空');
  C.set(a, 'a.mkv', 'pc-a');
  C.set(b, 'a.mkv', 'pc-b');
  assert.strictEqual(C.get(a, 'a.mkv'), 'pc-a', '同文件名不同条目不能串');
  assert.strictEqual(C.get(b, 'a.mkv'), 'pc-b');
  assert.strictEqual(C.size(), 2);
  assert.strictEqual(C.del(a, 'a.mkv'), true);
  assert.strictEqual(C.get(a, 'a.mkv'), '');
  assert.strictEqual(C.del(a, 'a.mkv'), false);
  assert.ok(fs.existsSync(C.FILE), '缓存应落盘');
  console.log('dav-cache ok');
} finally {
  delete process.env.HUB115_DAV_CACHE;
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}