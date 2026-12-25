'use strict';
// 播放时屏幕常亮回归（静态守卫）：
// 1) 播放器必须申请 Screen Wake Lock，并在开始/继续播放、暂停/关闭/报错/播完/投屏时配对释放；
// 2) 没有原生 API 或非 HTTPS 时要有隐藏静音循环视频兜底，且服务端 CSP/Permissions-Policy 放行；
// 3) 兜底数据必须是有效视频，不能是一段坏 base64。
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.build.js'), 'utf8');

// 1) 原生 Screen Wake Lock
assert.ok(app.includes("navigator.wakeLock.request('screen')"), '缺少 Screen Wake Lock 申请');
const wakeModStart = app.indexOf('function wakeHolding()');
const wakeModEnd = app.indexOf('function closePlayer()');
const wakeMod = app.slice(wakeModStart, wakeModEnd);
assert.ok(wakeModStart > 0 && wakeModEnd > wakeModStart, '找不到屏幕常亮模块');
assert.ok(/document\.visibilityState === 'hidden'/.test(wakeMod), '切后台/回前台要释放并补回常亮');
assert.ok(/wakeDropLock\(\)/.test(wakeMod) && /wakeEnsure\(\)/.test(wakeMod), 'visibilitychange 要成对处理');
assert.ok(/pointerdown/.test(wakeMod), '没有手势时兜底视频需要在点按时补播');

// 2) 生命周期配对：开始/继续 + 暂停/关播放器/报错/结束/投屏
const playItemAt = app.indexOf('async function playItem(');
const playItemBody = app.slice(playItemAt, playItemAt + 5000);
assert.ok(playItemBody.includes("$('#player').classList.add('on')") && playItemBody.includes('wakeStart()'), '打开播放器时要启动常亮');
const resumeAt = app.indexOf('function resumePlayback()');
assert.ok(app.slice(resumeAt, resumeAt + 500).includes('wakeStart()'), '继续播放时要重新拿常亮锁');
const startAt = app.indexOf('function startPlayback(');
assert.ok(app.slice(startAt, startAt + 2500).includes('wakeStart()'), '起播/切线路时要保持常亮');
const pauseAt = app.indexOf("v.addEventListener('pause'");
assert.ok(app.slice(pauseAt, pauseAt + 500).includes('wakeStop()'), '暂停/播完时要释放常亮');
const endedAt = app.indexOf("v.addEventListener('ended'");
assert.ok(app.slice(endedAt, endedAt + 400).includes('wakeStop()'), '播放结束时要释放常亮');
const closeAt = app.indexOf('function closePlayer()');
assert.ok(app.slice(closeAt, closeAt + 500).includes('wakeStop()'), '关闭播放器时要释放常亮');
const errAt = app.indexOf('function showPlayerError(');
assert.ok(app.slice(errAt, errAt + 500).includes('wakeStop()'), '播放报错时要释放常亮');
const castAt = app.indexOf('async function castTo(');
assert.ok(app.slice(castAt, castAt + 1500).includes('wakeStop()'), '投屏后手机端要释放常亮');

// 3) 兜底视频与 CSP/权限头
const mediaMatch = app.match(/const P_WAKE_FALLBACK_MP4 = '(data:video\/mp4;base64,([A-Za-z0-9+/=]+))';/);
assert.ok(mediaMatch, '缺少兜底视频数据');
assert.ok(/^[A-Za-z0-9+/=]+$/.test(mediaMatch[2]), '兜底视频 base64 含非法字符');
assert.ok(mediaMatch[2].length > 1000 && mediaMatch[2].length % 4 === 0, '兜底视频 base64 长度不合法，可能被截断或多字符');
const wakeBuf = Buffer.from(mediaMatch[2], 'base64');
assert.ok(wakeBuf.length > 1000 && wakeBuf.toString('base64') === mediaMatch[2], '兜底视频 base64 无法无损还原');
assert.ok(/el\.muted = true/.test(wakeMod) && /el\.loop = true/.test(wakeMod), '兜底视频必须静音循环');
assert.ok(/playsinline/.test(wakeMod), '兜底视频必须 playsinline');
assert.ok(/screen-wake-lock=\(self\)/.test(server), '服务端 Permissions-Policy 未放行 screen-wake-lock');
assert.ok(/media-src 'self' blob: data:/.test(server), '服务端 CSP 未放行兜底视频 data:');
assert.ok(/<video id="pv"[^>]*playsinline/.test(html), '主播放器要保持 playsinline');
assert.ok(built.includes("navigator.wakeLock.request('screen')"), '前端构建产物没有同步更新');

console.log('wake-lock PASS（原生锁 + 隐藏视频兜底 + 生命周期 + CSP/权限头）');