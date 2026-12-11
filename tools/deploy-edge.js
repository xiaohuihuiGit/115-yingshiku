'use strict';
// 一键把 edge/worker.js 部署到 Cloudflare（不用打开那个全英文的控制台）
//
// 用法（拿到 API Token 或 Global API Key 之后）：
//   set CF_TOKEN=你的API令牌          & node tools/deploy-edge.js
//   set CF_EMAIL=账号邮箱 & set CF_KEY=Global_API_Key & node tools/deploy-edge.js
//
// 脚本会：查账号 → 上传 Worker → 写入 COOKIE 和 EDGE_KEY 密钥 → 打开 workers.dev 子域 → 打印地址
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = 'https://api.cloudflare.com/client/v4';
const NAME = process.env.CF_NAME || 'hub-edge';
const TOKEN = process.env.CF_TOKEN || '';
const EMAIL = process.env.CF_EMAIL || '';
const KEY = process.env.CF_KEY || '';

function headers(extra) {
  const h = { ...extra };
  if (TOKEN) h.Authorization = 'Bearer ' + TOKEN;
  else if (EMAIL && KEY) { h['X-Auth-Email'] = EMAIL; h['X-Auth-Key'] = KEY; }
  return h;
}

async function api(p, opt = {}) {
  const r = await fetch(API + p, { ...opt, headers: headers(opt.headers || {}) });
  const j = await r.json().catch(() => ({}));
  if (!j.success) {
    const msg = (j.errors || []).map((e) => e.message).join('；') || ('HTTP ' + r.status);
    throw new Error(msg);
  }
  return j.result;
}

// 115 的 Cookie 串（从项目里的登录态拼出来，和设置页「复制 115 Cookie」一致）
function cookieString() {
  const p = path.join(__dirname, '..', 'data', 'secrets', '115-cookie.json');
  const c = JSON.parse(fs.readFileSync(p, 'utf8'));
  return `UID=${c.uid}; CID=${c.cid}; SEID=${c.seid || c.se}; KID=${c.kid}`;
}

// 边缘签名密钥：优先用环境变量，其次复用本地文件，最后生成一份。
// 这个值只写进 Cloudflare Secret 和本地 data/config/edge-key.txt，不打印、不进 Git。
function saveEdgeKey(key) {
  const p = path.join(__dirname, '..', 'data', 'config', 'edge-key.txt');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, key + '\n', { mode: 0o600 });
  return p;
}
function edgeKey() {
  const fromEnv = String(process.env.EDGE_KEY || '').trim();
  if (fromEnv) { saveEdgeKey(fromEnv); return fromEnv; }
  const p = path.join(__dirname, '..', 'data', 'config', 'edge-key.txt');
  try {
    const old = fs.readFileSync(p, 'utf8').trim();
    if (old) return old;
  } catch (e) { /* 第一次部署还没有 */ }
  const key = crypto.randomBytes(32).toString('hex');
  saveEdgeKey(key);
  return key;
}

(async () => {
  if (!TOKEN && !(EMAIL && KEY)) {
    console.log('缺凭据：设置环境变量 CF_TOKEN，或 CF_EMAIL + CF_KEY 后再运行');
    process.exit(1);
  }
  const accounts = await api('/accounts?per_page=50');
  if (!accounts.length) throw new Error('这个账号下没有 Cloudflare 账户');
  const acc = accounts[0];
  console.log('账号：', acc.name, '（' + acc.id + '）');

  const script = fs.readFileSync(path.join(__dirname, '..', 'edge', 'worker.js'), 'utf8');

  // 1) 上传脚本（ESM 模块）
  const meta = JSON.stringify({ main_module: 'worker.js', compatibility_date: '2024-11-01' });
  const form = new FormData();
  form.append('metadata', new Blob([meta], { type: 'application/json' }));
  form.append('worker.js', new Blob([script], { type: 'application/javascript+module' }), 'worker.js');
  await api(`/accounts/${acc.id}/workers/scripts/${NAME}`, { method: 'PUT', body: form });
  console.log('✓ 脚本已上传：', NAME);

  // 2) 写入 COOKIE 密钥（加密变量）
  const cookie = cookieString();
  await api(`/accounts/${acc.id}/workers/scripts/${NAME}/secrets`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'COOKIE', text: cookie, type: 'secret_text' }),
  });
  console.log('✓ COOKIE 已写入（' + cookie.length + ' 字符）');

  // 3) 写入调用者签名密钥：Worker 只认本机签出来的播放地址
  const key = edgeKey();
  await api(`/accounts/${acc.id}/workers/scripts/${NAME}/secrets`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'EDGE_KEY', text: key, type: 'secret_text' }),
  });
  console.log('✓ EDGE_KEY 已写入（本地密钥：data/config/edge-key.txt）');

  // 4) 允许公网访问（未绑定自定义域名时走 workers.dev）
  await api(`/accounts/${acc.id}/workers/scripts/${NAME}/subdomain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, previews_enabled: true }),
  }).catch((e) => console.log('（子域已开或无需处理：' + e.message + '）'));

  // 5) 拿 workers.dev 地址
  let sub = '';
  try {
    const s = await api(`/accounts/${acc.id}/workers/subdomain`);
    sub = (s && s.subdomain) || '';
  } catch (e) { /* 老账号可能没有子域 */ }
  const url = sub ? `https://${NAME}.${sub}.workers.dev` : `https://${NAME}.<你的子域>.workers.dev`;
  console.log('');
  console.log('✓ 部署完成，Worker 地址：' + url);
  fs.writeFileSync(path.join(__dirname, '..', 'data', 'config', 'edge-deployed.json'), JSON.stringify({ url, name: NAME, at: Date.now() }, null, 1));
  console.log('（地址已存到 data/config/edge-deployed.json，接下来把它填进「设置 → 边缘加速」就行）');
})().catch((e) => {
  console.error('✗ 失败：', e.message);
  process.exit(1);
});
