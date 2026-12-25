'use strict';
// 手机真全屏（挖孔/刘海/灵动岛）静态回归守卫：
// 1) iPhone Safari / WKWebView 没有 Element 全屏，必须优先走 video.webkitEnterFullscreen()；
// 2) 安卓 Chrome 等支持元素全屏的浏览器保留自定义控制条，但要核对全屏视口是否真的等于整块屏幕；
// 3) 原生全屏要同步字幕 TextTrack，退出时清掉假全屏/旋转残留；
// 4) 页面必须有 viewport-fit=cover，视频舞台在假全屏下也要铺满。
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'app.css'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.build.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.build.json'), 'utf8'));

assert.ok(/<meta name="viewport" content="[^"]*viewport-fit=cover/.test(html), 'index.html 缺少 viewport-fit=cover');
const cssVer = (css.match(/--wb-css-v:\s*([\w.-]+)/) || [])[1];
assert.ok(cssVer && html.includes(`app.css?v=${cssVer}`), 'index.html 的 CSS 版本没有同步');
assert.ok(html.includes(`/js/app.build.js?v=${manifest.hash}`), 'index.html 脚本版本与 app.build.json 不一致');
assert.ok(app.includes('webkitEnterFullscreen()'), '缺少 iPhone/原生 <video> 全屏调用');
assert.ok(app.includes("addEventListener('webkitbeginfullscreen'") && app.includes("addEventListener('webkitendfullscreen'"), '缺少原生视频全屏开始/结束监听');
assert.ok(app.includes("addTextTrack('subtitles'") && app.includes('new Cue('), '原生全屏没有同步字幕 TextTrack');
assert.ok(app.includes('function fsCoversScreen()') && app.includes('fsCoversScreen()'), '缺少全屏是否覆盖整块屏幕的判断');
assert.ok(app.includes('function webkitVideoFsReady()') && app.includes('enterNativeVideoFs()'), '缺少原生视频全屏兜底');
const enterAt = app.indexOf('async function enterFs()');
const enterBody = app.slice(enterAt, enterAt + 4200);
assert.ok(enterAt > 0 && enterBody.includes('hasElementFs()') && enterBody.includes('fsCoversScreen()') && enterBody.includes('enterNativeVideoFs()'), 'enterFs 没有按 元素全屏->覆盖检查->原生视频全屏 的顺序处理');
assert.ok(enterBody.includes("w.classList.contains('fsrot-wrap')"), '旋转兜底与真全屏分支缺少衔接');
assert.ok(/\.pwrap\.fsfill\s*\{[^}]*width:100vw\s*!important[^}]*height:100dvh\s*!important/s.test(css), '假全屏容器没有铺满视口');
assert.ok(/\.pwrap\.fsfill \.pstage video\s*\{[^}]*width:100%\s*!important[^}]*height:100%\s*!important/s.test(css), '全屏视频舞台没有铺满');
assert.ok(/\.pwrap\.fsfill\.fitcover \.pstage video\{[^}]*object-fit:cover/s.test(css), '横屏铺满模式没有用 object-fit:cover');
assert.ok(/\.pwrap\.fsfill \.phead[^{]*\{[^}]*safe-area-inset-left/s.test(css), '全屏顶栏没有避让左侧挖孔');
assert.ok(built.includes('webkitEnterFullscreen()') && built.includes('function fsCoversScreen()'), '前端构建产物没有同步最新全屏逻辑');

console.log('mobile-fullscreen PASS（原生 video 全屏 + 覆盖检测 + TextTrack 字幕 + 安全区）');
