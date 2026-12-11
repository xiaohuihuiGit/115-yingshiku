'use strict';
/*
 * 前端唯一构建出口。
 *
 * 源文件：public/js/app.js
 * 产物：  public/js/app.build.js
 * 版本：  源文件内容 sha256 前 12 位，写成 /js/app.build.js?v=<hash>
 *
 * 目的：不再手工维护多份 app 副本；index.html 只认这一个产物，
 * 每次构建换 query，浏览器不会继续吃旧缓存。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const SRC = path.join(ROOT, 'public', 'js', 'app.js');
const OUT = path.join(ROOT, 'public', 'js', 'app.build.js');
const INDEX = path.join(ROOT, 'public', 'index.html');
const MANIFEST = path.join(ROOT, 'public', 'js', 'app.build.json');

function fail(msg) {
  console.error('[build-frontend] ' + msg);
  process.exit(1);
}

if (!fs.existsSync(SRC)) fail('找不到源文件 ' + SRC);
const source = fs.readFileSync(SRC, 'utf8');
if (!source.trim()) fail('源文件是空的：' + SRC);

const hash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 12);
const version = String(pkg.version || '0.0.0') + '-' + hash;
fs.writeFileSync(OUT, source, 'utf8');

let html = fs.readFileSync(INDEX, 'utf8');
const nextTag = `<script src="/js/app.build.js?v=${hash}" defer></script>`;
const pattern = /<script\s+src="\/js\/app[^"\s]*\.js(?:\?v=[^"]*)?"\s+defer><\/script>/i;
if (!pattern.test(html)) fail('index.html 里没有找到前端 app 脚本标签');
html = html.replace(pattern, nextTag);
fs.writeFileSync(INDEX, html, 'utf8');

const manifest = {
  name: '115影视库前端',
  version,
  hash,
  source: 'public/js/app.js',
  output: 'public/js/app.build.js',
  bytes: Buffer.byteLength(source),
  builtAt: new Date().toISOString(),
};
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log('[build-frontend] ' + version);
console.log('[build-frontend] public/js/app.build.js (' + manifest.bytes + ' bytes)');
console.log('[build-frontend] index.html -> /js/app.build.js?v=' + hash);
