'use strict';
/*
 * 2026-12-11 审计回归：把这次修掉的几类问题钉住，防止下次改代码又退回去。
 * 1) 普通/安全备份不能把 115 凭证、坏配置打进去（完整备份是用户有意保留的，不在这里改）
 * 2) 投屏令牌必须绑定 pc + 具体 URL，且过期不能用
 * 3) 115driver 的 Cookie 不能上命令行
 * 4) 空手机号登录要遍历所有管理员，不能只试第一个
 * 5) 网页端不能切的 .sub 字幕不再出现在清单里
 * 6) 字幕请求回来时切了集，旧字幕不能贴到新集
 * 7) und（未标语言）不能原样显示成音轨名
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];
function ok(name, fn) {
  try { fn(); pass++; } catch (e) { fails.push(name + ' → ' + e.message); }
}

// 1) 安全备份排除凭证与坏文件
ok('安全备份排除 115 凭证/坏配置', () => {
  const CB = require(path.join(ROOT, 'lib', 'codebackup'));
  const files = CB.listFiles(false, true);
  assert(Array.isArray(files) && files.length > 50, '文件清单异常');
  const bad = files.filter((x) => /(api-token|edge-key|emby302|scrape-settings|cloud-drives|sources|backup115|codebackup|ops|storage|edge-purge)\.json|\.corrupt-|\.bak|\.old/i.test(String(x)));
  assert.deepStrictEqual(bad, [], '安全备份里仍有敏感/坏文件：' + bad.slice(0, 5).join(', '));
});

// 2) 投屏令牌绑定 pc + URL，过期失效
ok('投屏令牌绑定 pc 与 URL', () => {
  const CT = require(path.join(ROOT, 'lib', 'cast-token'));
  const url = 'https://example.com/media/a.m3u8';
  const t = CT.sign('pc-123', url);
  const v = CT.verify(t, url);
  assert(v && v.pc === 'pc-123', '正常令牌应通过');
  assert.strictEqual(CT.verify(t, url + '?x=1'), null, '换 URL 不应通过');
  assert.strictEqual(CT.verify(t.slice(0, -1) + (t.slice(-1) === 'A' ? 'B' : 'A'), url), null, '改签名不应通过');
  const old = CT.sign('pc-123', url, Date.now() - CT.TTL - 1000);
  assert.strictEqual(CT.verify(old, url), null, '过期令牌不应通过');
});

// 3) 115driver 的 Cookie 不上命令行
ok('115driver Cookie 走环境变量', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'backup115.js'), 'utf8');
  assert(!/pexec\(CLI,\s*\['--cookie'/.test(src), '仍在命令行传 --cookie');
  assert(/DRIVER115_COOKIE/.test(src), '没有使用 DRIVER115_COOKIE');
});

// 4) 空手机号登录遍历全部管理员
ok('管理员登录遍历全部管理员', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'routes', 'auth.js'), 'utf8');
  assert(/const admins = USERS\.all\(\)\.filter/.test(src), '没有遍历管理员');
  assert(/for \(const uu of admins\)/.test(src), '仍是只试第一个管理员');
});

// 4b) 系统级设置只能超级管理员改；普通管理员最多做日常操作
ok('系统设置收口到超级管理员', () => {
  const files = ['lib/routes/mediaserver.js', 'lib/routes/plugins.js', 'lib/routes/emby302.js', 'lib/routes/cloud-drives.js']
    .map((x) => path.join(ROOT, x)).filter((x) => fs.existsSync(x));
  let checked = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert(/isOwnerReq/.test(src), path.basename(f) + ' 仍只用 isAdminReq');
    checked++;
  }
  // 运行版有字幕源配置；开源版没有这个接口，不能硬要求
  const subFile = path.join(ROOT, 'lib', 'routes', 'subtitles.js');
  if (fs.existsSync(subFile)) {
    const src = fs.readFileSync(subFile, 'utf8');
    if (/subtitle\/providers/.test(src)) {
      assert(/isOwnerReq/.test(src), '字幕源设置仍只用 isAdminReq');
      checked++;
    }
  }
  if (!checked) return; // 开源精简版没有这些系统设置接口
  assert(checked > 0, '没有找到需要 owner 的系统设置接口');
});

// 5) .sub 不进字幕清单
ok('网页端不支持的字幕不展示', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'routes', 'subtitles.js'), 'utf8');
  assert(/\\\.sub\(\?:\$\|\\\?\)/.test(src), '没有过滤 .sub');
  assert(!/\(srt\|ass\|ssa\|vtt\|sub\)/.test(src), '同目录扫描仍把 .sub 算进来');
});

// 6) 切集后旧字幕不能贴到新集；7) und 不显示成语言
ok('前端字幕竞态与 und 显示', () => {
  const candidates = ['public/js/app.20261121.js', 'public/js/app.js'].map((x) => path.join(ROOT, x)).filter((x) => fs.existsSync(x));
  assert(candidates.length, '找不到前端源码');
  const src = fs.readFileSync(candidates[0], 'utf8');
  assert(/seq !== pSubSeq \|\| String\(pCurPc\) !== reqPc/.test(src), 'loadSubList 没有丢弃切集后的旧结果');
  assert(/String\(pCurPc\) !== wantPc/.test(src), 'applySubEntry 没有校验当前集');
  assert(/默认音轨/.test(src), 'audioLabel 没有处理 und');
  // 开源版没有底栏短名函数 shortAudio，只在存在时检查
  if (/function shortAudio\s*\(/.test(src)) {
    assert(/replace\(\/\\bund\\b\/ig/.test(src), 'shortAudio 没有去掉 und');
  }
});

// 低码率选轨（仅运行版有 lowstream）
const lowPath = path.join(ROOT, 'lib', 'lowstream.js');
if (fs.existsSync(lowPath)) {
  ok('低码率优先中文音轨', () => {
    const L = require(lowPath);
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English 5.1",LANGUAGE="eng",DEFAULT=YES,URI="en.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="国语 5.1",LANGUAGE="zho",DEFAULT=NO,URI="zh.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="a"',
      'v.m3u8',
    ].join('\n');
    const pick = L._pickAudio(master, 'https://example.com/a/master.m3u8');
    assert(pick && /zh\.m3u8$/.test(pick.uri), '选中了非中文音轨：' + (pick && pick.uri));
  });
}

if (fails.length) {
  console.error('audit-fixes FAIL');
  fails.forEach((f) => console.error('  - ' + f));
  process.exit(1);
}
console.log('audit-fixes PASS（' + pass + ' 项断言）');
