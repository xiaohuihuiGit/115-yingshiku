'use strict';
// 访问口令：非本机访问需要密码。
// 安全要点：
//  - 密码只存本机，使用 scrypt + 随机盐（比裸 sha256 抗暴力）
//  - 旧版 sha256 口令仍可校验，登录成功后自动升级为 scrypt
//  - 改密码会换 token，所有已登录设备失效
const crypto = require('crypto');
const JF = require('./json-safe');

const FILE = require('./paths').p('config', 'access.json');
let C = { enabled: false, salt: '', hash: '', token: '', algo: '' };
let BROKEN = false;

function valid(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

function load() {
  try {
    const o = JF.read(FILE, valid);
    C = {
      enabled: !!(o && o.enabled), salt: (o && o.salt) || '', hash: (o && o.hash) || '',
      token: (o && o.token) || '', algo: (o && o.algo) || '',
    };
  } catch (e) {
    BROKEN = true;
    C = { enabled: false, salt: '', hash: '', token: '', algo: '' };
    console.log('[access] 访问配置损坏，已保留原文件并拒绝覆盖：' + e.message);
  }
  if (C.enabled && (!C.hash || !C.token)) C.enabled = false;
  return C;
}
function save() {
  if (BROKEN) return false;
  try { JF.write(FILE, C, valid); return true; } catch (e) {
    console.log('[access] 保存失败：' + e.message);
    return false;
  }
}
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function scrypt(pass, salt) { return crypto.scryptSync(String(pass), String(salt), 32).toString('hex'); }

function state() {
  return { enabled: !!(C.enabled && C.hash), token: C.enabled ? C.token : '', algo: C.algo || 'sha256' };
}

function setPass(pass) {
  const p = String(pass || '').trim();
  if (p.length < 6) return { ok: false, msg: '密码太短，至少 6 位（建议字母+数字，别用 123456）' };
  if (BROKEN) return { ok: false, msg: '访问密码配置损坏，请先恢复 access.json 的备份' };
  C.salt = crypto.randomBytes(16).toString('hex');
  C.hash = scrypt(p, C.salt);
  C.algo = 'scrypt';
  C.token = crypto.randomBytes(24).toString('hex');   // 改密码 → 所有已登录设备失效
  C.enabled = true;
  if (!save()) return { ok: false, msg: '访问密码保存失败，请检查磁盘或 access.json 备份' };
  return { ok: true };
}

// 只换登录令牌、不改密码：所有拿旧 cookie 的设备立刻失效
function rotate() {
  if (!C.enabled) return { ok: false, msg: '访问密码没开' };
  if (BROKEN) return { ok: false, msg: '访问密码配置损坏，请先恢复 access.json 的备份' };
  C.token = crypto.randomBytes(24).toString('hex');
  if (!save()) return { ok: false, msg: '登录令牌保存失败，请检查磁盘或 access.json 备份' };
  return { ok: true };
}

function disable() {
  if (BROKEN) return { ok: false, msg: '访问密码配置损坏，请先恢复 access.json 的备份' };
  C.enabled = false;
  C.token = '';
  C.hash = '';
  C.salt = '';
  C.algo = '';
  if (!save()) return { ok: false, msg: '关闭访问密码保存失败，请检查磁盘或 access.json 备份' };
  return { ok: true };
}

function check(pass) {
  if (!C.hash) return false;
  const h = C.algo === 'scrypt' ? scrypt(pass, C.salt) : sha(C.salt + ':' + String(pass || ''));
  const a = Buffer.from(h);
  const b = Buffer.from(C.hash);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  // 旧格式校验通过：顺手升级到 scrypt
  if (ok && C.algo !== 'scrypt') { try { setPass(pass); } catch (e) { /* 忽略 */ } }
  return ok;
}

load();

module.exports = { load, save, state, setPass, disable, check, rotate };
