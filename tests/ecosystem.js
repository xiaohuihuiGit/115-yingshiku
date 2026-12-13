'use strict';
// 生态接入的纯逻辑单测：分享链接识别、插件发现、Emby302 默认关闭。
const assert = require('assert');
const CLOUD = require('../lib/cloud-drives');
const PLUGINS = require('../lib/plugins');
const EMBY = require('../lib/emby302');

let n = 0;
function ok(name, cond) { assert.ok(cond, name); n++; console.log('ok ' + name); }

const q = CLOUD.parseShare('https://pan.quark.cn/s/abc123?pwd=1a2b');
ok('夸克链接识别', q.ok && q.provider === 'quark' && q.shareId === 'abc123' && q.passcode === '1a2b');
const uc = CLOUD.parseShare('https://drive.uc.cn/s/def456');
ok('UC 链接识别', uc.ok && uc.provider === 'uc' && uc.shareId === 'def456');
const p123 = CLOUD.parseShare('https://www.123pan.com/s/xyz789');
ok('123 链接识别', p123.ok && p123.provider === 'pan123');
const bad = CLOUD.parseShare('https://example.com/not-a-share');
ok('非分享链接拒绝', bad.ok === false);
ok('插件示例可发现', PLUGINS.available().includes('example'));
ok('Emby302 默认关闭', EMBY.status().enabled === false);

console.log('\n生态接入 PASS（' + n + ' 项）');
