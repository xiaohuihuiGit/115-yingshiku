'use strict';
// 发 Release：创建 v2.1.2 并上传安装包（GitHub 直连在 PowerShell 里会 SSL 失败，统一用 node fetch）
const fs = require('fs');
const path = require('path');

const REPO = 'xiaohuihuiGit/115-yingshiku';
const VER = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
const ZIP = path.join(__dirname, '..', 'dist', '115-yingshiku-' + VER + '.zip');
const MANIFEST = path.join(__dirname, '..', 'version.json');

const token = process.env.GH_TOKEN;
if (!token) { console.error('缺 GH_TOKEN'); process.exit(1); }
if (!fs.existsSync(ZIP)) { console.error('缺安装包 ' + ZIP); process.exit(1); }

const H = {
  Authorization: 'Bearer ' + token,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': '115hub-release',
};

(async () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const notesFile = process.env.RELEASE_NOTES_FILE || path.join(__dirname, '..', 'docs', 'release-' + VER + '.md');
  const body = fs.existsSync(notesFile)
    ? fs.readFileSync(notesFile, 'utf8')
    : [
      manifest.notes || '',
      '',
      '- 大小：' + (manifest.size / 1048576).toFixed(1) + ' MB',
      '- sha256：`' + manifest.sha256 + '`',
    ].join('\n');
  const bodyFull = body + '\n\n---\n\n- 安装包大小：' + (manifest.size / 1048576).toFixed(1) + ' MB\n- sha256：`' + manifest.sha256 + '`';

  let rel = null;
  let r = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/v${VER}`, { headers: H });
  if (r.status === 200) { rel = await r.json(); console.log('已存在 release id=' + rel.id); }
  else {
    r = await fetch(`https://api.github.com/repos/${REPO}/releases`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag_name: 'v' + VER, name: 'v' + VER, body: bodyFull, target_commitish: 'main', draft: false, prerelease: false }),
    });
    const txt = await r.text();
    if (!r.ok) { console.error('建 release 失败 ' + r.status + ' ' + txt.slice(0, 400)); process.exit(1); }
    rel = JSON.parse(txt);
    console.log('新 release id=' + rel.id);
  }

  const name = '115-yingshiku-' + VER + '.zip';
  const old = (rel.assets || []).find((a) => a.name === name);
  if (old) {
    const d = await fetch(`https://api.github.com/repos/${REPO}/releases/assets/${old.id}`, { method: 'DELETE', headers: H });
    console.log('删旧同名资产 ' + old.id + ' => ' + d.status);
  }

  const buf = fs.readFileSync(ZIP);
  const up = await fetch(`https://uploads.github.com/repos/${REPO}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/zip', 'Content-Length': String(buf.length) },
    body: buf,
  });
  const out = await up.text();
  if (!up.ok) { console.error('上传失败 ' + up.status + ' ' + out.slice(0, 400)); process.exit(1); }
  const asset = JSON.parse(out);
  console.log('上传完成：' + asset.name + ' ' + asset.size + ' 字节');
  console.log('直链：' + asset.browser_download_url);
})();
