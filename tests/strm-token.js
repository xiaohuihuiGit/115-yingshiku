'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'strm-token-'));
process.env.HUB115_STRM_CFG = path.join(temp, 'strm.json');

const T = require('../lib/strm-token');

try {
  const a = T.tokenFor('剧集', '测试剧', 'S01E01.mkv');
  const b = T.tokenFor('剧集', '测试剧', 'S01E01.mkv');
  assert.strictEqual(a, b, '同一路径的 token 应稳定');
  assert.ok(a.length >= 40, 'token 应有足够长度');
  assert.ok(T.verify('剧集', '测试剧', 'S01E01.mkv', a), '正确 token 应通过');
  assert.ok(!T.verify('剧集', '测试剧', 'S01E02.mkv', a), '别的集不能复用 token');
  assert.ok(!T.verify('电影', '测试剧', 'S01E01.mkv', a), '别的分类不能复用 token');
  assert.ok(!T.verify('剧集', '测试剧', 'S01E01.mkv', 'bad-token'), '错误 token 不应通过');
  assert.ok(fs.existsSync(process.env.HUB115_STRM_CFG), '令牌配置应落盘');
  const raw = JSON.parse(fs.readFileSync(process.env.HUB115_STRM_CFG, 'utf8'));
  assert.ok(raw.secret && raw.secret.length >= 32, 'secret 应是足够长的随机串');
  assert.ok(!JSON.stringify(raw).includes(a), '配置里不应保存明文 token');

  const info1 = T.info();
  const c = T.resetCfg();
  assert.ok(c.resetAt, 'reset 应返回重置时间');
  assert.ok(T.info().resetAt >= info1.resetAt, 'resetAt 应更新');
  assert.ok(!T.verify('剧集', '测试剧', 'S01E01.mkv', a), '轮换 secret 后旧 token 应失效');
  const c2 = T.tokenFor('剧集', '测试剧', 'S01E01.mkv');
  assert.ok(T.verify('剧集', '测试剧', 'S01E01.mkv', c2), '轮换后新 token 应可用');

  console.log('strm-token ok');
} finally {
  delete process.env.HUB115_STRM_CFG;
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}
