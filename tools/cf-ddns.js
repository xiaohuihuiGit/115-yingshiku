'use strict';
// Cloudflare AAAA 动态解析：把本机的公网 IPv6 自动写到 v6.<你的域名>
// 用法：node tools/cf-ddns.js            更新一次
//      node tools/cf-ddns.js --watch    常驻，每 2 分钟检查一次（IPv6 前缀变化会自动改）
// 说明：很多宽带没有公网 IPv4（运营商大内网），所以只能走 IPv6 直连，不经过 Cloudflare 隧道。
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const CF = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'secrets', 'cf.json'), 'utf8'));
let zoneName = 'localhost';
try {
  const zone = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config', 'cf-zone.json'), 'utf8'));
  if (zone.name) zoneName = String(zone.name);
} catch (e) { /* 没有区域配置时退回 localhost，不再写死某个域名 */ }
const CFG_FILE = path.join(ROOT, 'data', 'config', 'ddns.json');
const cfg = fs.existsSync(CFG_FILE)
  ? JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'))
  : { name: 'v6.' + zoneName, proxied: false, ttl: 60 };

const API = 'https://api.cloudflare.com/client/v4';

async function cf(method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: {
      'X-Auth-Email': CF.email,
      'X-Auth-Key': CF.key,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.success) throw new Error((j.errors && j.errors.map((e) => e.message).join('; ')) || ('HTTP ' + r.status));
  return j.result;
}

// 取本机可用的公网 IPv6（240e/2408/2409/2xxx 这些全球单播地址，排除 fe80/fd/::1）
function localV6() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv6' && a.family !== 6) continue;
      const ip = String(a.address || '').split('%')[0];
      if (!/^[23][0-9a-f]{3}:/i.test(ip)) continue;      // 只要全球单播
      if (/^f[cd]/i.test(ip)) continue;
      out.push(ip);
    }
  }
  // 优先 240e/2408/2409（电信/联通/移动），再按字典序
  out.sort((x, y) => {
    const w = (s) => (/^240e/i.test(s) ? 0 : /^2408/i.test(s) ? 1 : /^2409/i.test(s) ? 2 : 3);
    return w(x) - w(y) || x.localeCompare(y);
  });
  return out[0] || '';
}

async function findRecord() {
  const list = await cf('GET', `/zones/${CF.zoneId}/dns_records?type=AAAA&name=${encodeURIComponent(cfg.name)}`);
  return (list || [])[0] || null;
}

async function sync(quiet) {
  const ip = localV6();
  if (!ip) {
    if (!quiet) console.log('[ddns] 本机还没有公网 IPv6 —— 先在路由器里打开 IPv6（网络设置 → IPv6 → 开启），再跑这个脚本');
    return false;
  }
  const rec = await findRecord();
  if (rec && rec.content === ip) {
    if (!quiet) console.log('[ddns] 没变化：' + cfg.name + ' → ' + ip);
    return true;
  }
  const body = { type: 'AAAA', name: cfg.name, content: ip, ttl: cfg.ttl, proxied: !!cfg.proxied };
  if (rec) await cf('PUT', `/zones/${CF.zoneId}/dns_records/${rec.id}`, body);
  else await cf('POST', `/zones/${CF.zoneId}/dns_records`, body);
  console.log('[ddns] 已更新 ' + cfg.name + ' → ' + ip + (cfg.proxied ? '（走 Cloudflare 代理）' : '（直连，最快）'));
  return true;
}

(async () => {
  try {
    const watch = process.argv.includes('--watch');
    if (!watch) { await sync(false); return; }
    await sync(false);
    setInterval(() => sync(true).catch((e) => console.log('[ddns] 失败：' + e.message)), 120000);
  } catch (e) {
    console.log('[ddns] 出错：' + e.message);
    process.exitCode = 1;
  }
})();
