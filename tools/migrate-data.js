'use strict';
// 一次性迁移：把散落在 data/ 根目录的文件挪进分类子目录。
// 可以重复执行 —— 目标已存在就跳过，不会覆盖任何东西。
//
//   node tools/migrate-data.js
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'data');

const MAP = {
  config: ['access.json', 'edge.json', 'sources.json', 'mail.json', 'scrape-settings.json'],
  db: ['daily.json', 'taste.json', 'favorites.json', 'users.json', 'notifications.json',
    'subs.json', 'library.json', 'rb-pending.json', 'progress'],
  cache: ['library-live.json', 'meta-cache.json', 'scrape.json', 'reco-cache.json',
    'size-cache.json', 'playhouse.json', 'posters'],
  secrets: ['rb-pass.json', 'site-cookie.json', '115-cookie.json', '115-cookie.backup.json'],
  logs: ['audit.log', 'tunnel.log', 'server.log'],
};

let moved = 0, skipped = 0, missing = 0;

for (const [kind, files] of Object.entries(MAP)) {
  const dir = path.join(DATA, kind);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const from = path.join(DATA, f);
    const to = path.join(dir, f);
    if (!fs.existsSync(from)) { missing++; continue; }
    if (fs.existsSync(to)) { skipped++; console.log('跳过（目标已存在）:', kind + '/' + f); continue; }
    fs.renameSync(from, to);
    moved++;
    console.log('移动:', f, '→', kind + '/');
  }
}

// 兜底：data 根目录下如果还剩 json / log，提示一下，别悄悄漏掉
const left = fs.existsSync(DATA) ? fs.readdirSync(DATA).filter((f) => {
  const p = path.join(DATA, f);
  return fs.statSync(p).isFile() && /\.(json|log|txt|db)$/i.test(f);
}) : [];

console.log('');
console.log(`完成：移动 ${moved}，跳过 ${skipped}，不存在 ${missing}`);
if (left.length) console.log('还留在 data 根目录的文件（请确认是否要分类）：', left.join('、'));
