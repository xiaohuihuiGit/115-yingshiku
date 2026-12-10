'use strict';
// STRM 播放令牌：只给「某个片名 + 某一集/文件」签一个路径令牌。
//  - 不把 WebDAV 密码、115 Cookie 写进 .strm
//  - 不做短期过期：静态 .strm 文件可能放很久，过期会导致整库失效
//  - 只绑定单条路径：分享一集给别人，不会连带暴露其它集
//  - secret 可以一键轮换，轮换后所有旧 .strm 里的链接立即失效

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const JF = require('./json-safe');

function rel(p) { return path.join(__dirname, '..', p); }
const CFG = process.env.HUB115_STRM_CFG || rel('data/config/strm.json');

function valid(o) {
  return !!o && typeof o === 'object' && typeof o.secret === 'string' && o.secret.length >= 32;
}

function read() {
  try { return JF.read(CFG, valid); } catch (e) { return null; }
}

function newSecret() { return crypto.randomBytes(32).toString('base64url'); }

function ensureCfg() {
  const c = read();
  if (c) return c;
  const now = new Date().toISOString();
  const o = { version: 1, secret: newSecret(), createdAt: now, resetAt: now };
  try {
    if (fs.existsSync(CFG)) {
      const d = new Date();
      const z = (n) => String(n).padStart(2, '0');
      const stamp = d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
      fs.renameSync(CFG, CFG + '.corrupt-' + stamp);
    }
    JF.write(CFG, o, valid);
  } catch (e) { console.log('[strm] 令牌配置保存失败：' + e.message); }
  return o;
}

function resetCfg() {
  const c = ensureCfg();
  c.version = 1;
  c.secret = newSecret();
  c.resetAt = new Date().toISOString();
  if (!c.createdAt) c.createdAt = c.resetAt;
  JF.write(CFG, c, valid);
  return c;
}

function canonical(dir, title, fileName) {
  return [String(dir || ''), String(title || ''), String(fileName || '')].join('\n');
}

function sign(dir, title, fileName, secret) {
  return crypto.createHmac('sha256', secret).update(canonical(dir, title, fileName), 'utf8').digest('base64url');
}

function tokenFor(dir, title, fileName) {
  return sign(dir, title, fileName, ensureCfg().secret);
}

function verify(dir, title, fileName, token) {
  const got = String(token || '');
  if (!got) return false;
  const c = ensureCfg();
  const want = sign(dir, title, fileName, c.secret);
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function info() {
  const c = ensureCfg();
  return { createdAt: c.createdAt || '', resetAt: c.resetAt || c.createdAt || '' };
}

module.exports = { CFG, ensureCfg, resetCfg, tokenFor, verify, info };
