'use strict';
// github.com:443 被墙时用 GitHub API 提交（api.github.com 通）
// 用法：GH_TOKEN=xxx node tools/git-api-commit.js "<提交说明>" <文件1> <文件2> ...
const fs = require('fs');
const path = require('path');

const OWNER = 'xiaohuihuiGit';
const REPO = '115-yingshiku';
const BRANCH = 'main';
const TOKEN = process.env.GH_TOKEN;
if (!TOKEN) { console.error('缺 GH_TOKEN'); process.exit(1); }

const [msg, ...files] = process.argv.slice(2);
if (!msg || !files.length) { console.error('用法: node git-api-commit.js "说明" 文件...'); process.exit(1); }

const api = async (method, p, body) => {
  const r = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': '115hub-console',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
  if (!r.ok) throw new Error(method + ' ' + p + ' → ' + r.status + ' ' + text.slice(0, 300));
  return j;
};

(async () => {
  const ref = await api('GET', `/git/ref/heads/${BRANCH}`);
  const baseSha = ref.object.sha;
  const baseCommit = await api('GET', `/git/commits/${baseSha}`);

  const tree = [];
  for (const f of files) {
    const abs = path.resolve(f);
    const rel = path.relative(process.cwd(), abs).split(path.sep).join('/');
    const buf = fs.readFileSync(abs);
    const blob = await api('POST', '/git/blobs', { content: buf.toString('base64'), encoding: 'base64' });
    tree.push({ path: rel, mode: '100644', type: 'blob', sha: blob.sha });
    console.log('blob', rel, blob.sha.slice(0, 8), buf.length + 'B');
  }

  const newTree = await api('POST', '/git/trees', { base_tree: baseCommit.tree.sha, tree });
  const commit = await api('POST', '/git/commits', { message: msg, tree: newTree.sha, parents: [baseSha] });
  await api('PATCH', `/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: false });
  console.log('已提交 ' + commit.sha.slice(0, 7) + ' → ' + BRANCH);
})().catch((e) => { console.error('失败：' + e.message); process.exit(1); });
