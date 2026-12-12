'use strict';
// 独立字幕守护进程：不重启 7788 也能让后台队列继续跑；服务重启后由 server 自己接管。
// 用 guard.lock 保证同一时间只有一个进程在跑队列，避免服务端和 worker 同时发 ASR。
process.env.SUBTITLE_GUARD_NORUN = '1';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const G = require(path.join(ROOT, 'lib', 'subtitle-guard'));
if (!G.claim()) process.exit(0);
let items = [];
try {
  const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'cache', 'library-live.json'), 'utf8'));
  items = d.items || [];
} catch (e) { /* 没缓存就等扫描 */ }
G.boot(items);
setInterval(() => { try { G.tick(); } catch (e) {} }, 30000).unref();
