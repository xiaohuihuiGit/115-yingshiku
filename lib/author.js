'use strict';
// 作者署名信息：单一来源是根目录 AUTHOR.json；这里只读取和校验，不改任何文件。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'AUTHOR.json');

const FALLBACK = {
  name: '小灰灰',
  email: '3050162909@qq.com',
  qq: '3050162909',
  project: '115影视库',
  license: 'MIT',
  notice: 'MIT 授权，允许商用、修改与改名分发；请保留 LICENSE 与 NOTICE 中的版权与来源说明。',
};

function info() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Object.assign({}, FALLBACK, o || {});
  } catch (e) {
    return Object.assign({}, FALLBACK);
  }
}

const LEGAL = [
  { file: 'AUTHOR.json', needle: '"name": "小灰灰"', label: 'AUTHOR.json 作者信息' },
  { file: 'LICENSE', needle: 'Copyright (c) 2026 小灰灰', label: 'LICENSE 版权行' },
  { file: 'NOTICE', needle: '3050162909@qq.com', label: 'NOTICE 联系方式' },
  { file: 'README.md', needle: '## 作者', label: 'README 作者段' },
  { file: 'package.json', needle: '"author"', label: 'package.json author 字段' },
];

const UI = [
  { file: 'public/index.html', needle: 'id="authorCard"', label: '首页/我的页作者卡' },
  { file: 'public/login.html', needle: '小灰灰', label: '登录页署名' },
];

function scan(list) {
  const missing = [];
  for (const item of list) {
    try {
      const text = fs.readFileSync(path.join(ROOT, item.file), 'utf8');
      if (!text.includes(item.needle)) missing.push(item.label);
    } catch (e) {
      missing.push(item.label);
    }
  }
  return missing;
}

// legal：许可证/版权层面必须保留的内容；ui：界面署名，供自检提示用
function check() {
  const legalMissing = scan(LEGAL);
  const uiMissing = scan(UI);
  return {
    ok: legalMissing.length === 0 && uiMissing.length === 0,
    legalOk: legalMissing.length === 0,
    author: info(),
    missing: legalMissing.concat(uiMissing),
    legalMissing,
    uiMissing,
  };
}

module.exports = { info, check };
