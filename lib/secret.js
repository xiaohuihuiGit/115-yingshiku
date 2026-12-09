'use strict';
// 本地私密配置：115 回收站安全密钥（只落本机磁盘，永不出现在接口返回里）
const P = require('./paths');
const JF = require('./json-safe');
const F_PASS = P.p('secrets', 'rb-pass.json');
const F_PEND = P.p('db', 'rb-pending.json');

function validPass(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function validPending(o) { return !!o && typeof o === 'object' && Array.isArray(o.items); }

let pass = null;

function getPass() {
  if (pass !== null) return pass;
  if (process.env.RB_PASS) { pass = String(process.env.RB_PASS); return pass; }
  try {
    const o = JF.read(F_PASS, validPass);
    pass = (o && o.password) || '';
  } catch (e) {
    console.log('[secret] 安全密钥读取失败：' + e.message);
    pass = '';
  }
  return pass;
}

// 只接受 6 位数字；返回是否已保存
function setPass(p) {
  const v = String(p || '').trim();
  if (!/^\d{6}$/.test(v)) return { ok: false, msg: '安全密钥是 6 位数字' };
  try {
    JF.write(F_PASS, { password: v, at: Date.now() }, validPass);
    pass = v;
    return { ok: true };
  } catch (e) {
    return { ok: false, msg: '密钥保存失败：' + e.message };
  }
}
function clearPass() {
  try { JF.write(F_PASS, { password: '', at: Date.now() }, validPass); pass = ''; } catch (e) {
    console.log('[secret] 清除密钥失败：' + e.message);
  }
}
// 只告诉前端「有没有设置」，不回传密钥本身
function status() {
  const p = getPass();
  return { set: !!p, masked: p ? '••••••' : '' };
}

/* ---------- 待彻底删除队列（崩了也能接着干） ---------- */

function pending() {
  try {
    const o = JF.read(F_PEND, validPending);
    return Array.isArray(o && o.items) ? o.items : [];
  } catch (e) {
    console.log('[secret] 待删队列读取失败：' + e.message);
    return [];
  }
}
function savePending(items) {
  try { JF.write(F_PEND, { items: items || [] }, validPending); } catch (e) {
    console.log('[secret] 待删队列保存失败：' + e.message);
  }
}

module.exports = { getPass, setPass, clearPass, status, pending, savePending };
