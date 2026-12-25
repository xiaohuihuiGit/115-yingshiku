'use strict';
/*
 * 家庭「想看」清单：成员提交片名后直接进入每日推荐的自动找片流程，
 * 不再需要管理员审批。这里只记清单与用户信息，真正的搜索/下载由每日推荐完成。
 */
const fs = require('fs');
const JF = require('./json-safe');
const PATHS = require('./paths');

const FILE = PATHS.p('db', 'requests.json');
const STATUS = ['queued', 'downloading', 'done', 'expired', 'pending', 'approved', 'rejected'];
const ACTIVE = new Set(['queued', 'downloading', 'pending', 'approved']);

function valid(a) { return Array.isArray(a); }
function read() {
  const a = JF.read(FILE, valid);
  return Array.isArray(a) ? a : [];
}
function write(a) {
  try { JF.write(FILE, a, valid); } catch (e) { console.log('[requests] 保存失败：' + e.message); }
}
// 清单内去重用：只忽略空白和常见标点，不改变片名里的数字/季数
function titleKey(s) {
  return String(s || '').toLowerCase().replace(/[\s·:：,，.。!！?？()（）\[\]【】_\-—~～"“”'']/g, '');
}
function isActive(x) { return !!x && ACTIVE.has(String(x.status || 'queued')); }
function all(filter) {
  const a = read().sort((x, y) => {
    const s = (v) => isActive(v) ? 0 : 1;
    return s(x) - s(y) || Number(y.at) - Number(x.at);
  });
  if (!filter) return a;
  if (filter.uid) return a.filter((x) => String(x.uid) === String(filter.uid));
  return a;
}
function add(input) {
  const title = String((input && input.title) || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!title) return { ok: false, msg: '先写片名' };
  const uid = String((input && input.uid) || '');
  const now = Date.now();
  const a = read();
  const tk = titleKey(title);
  const dup = a.find((x) => String(x.uid) === uid && isActive(x) && titleKey(x.title) === tk);
  if (dup) return { ok: false, msg: '这部已经在想看清单里了，系统正在帮你找', dupId: dup.id };
  const item = {
    id: 'r_' + now.toString(36) + Math.random().toString(36).slice(2, 5),
    title,
    note: String((input && input.note) || '').trim().slice(0, 300),
    uid,
    name: String((input && input.name) || '').slice(0, 40),
    role: String((input && input.role) || 'member'),
    // 新清单直接进入「每日推荐自动找片」，不再有等审批状态
    status: 'queued',
    at: now,
    by: '',
    byName: '',
    atText: '',
  };
  a.unshift(item);
  write(a.slice(0, 500));
  return { ok: true, item };
}
function update(id, status, by) {
  if (!STATUS.includes(status)) return { ok: false, msg: '状态不对' };
  const a = read();
  const x = a.find((y) => String(y.id) === String(id));
  if (!x) return { ok: false, msg: '想看记录不存在' };
  x.status = status;
  x.by = String((by && by.uid) || '');
  x.byName = String((by && by.name) || '');
  x.atText = new Date().toLocaleString('zh-CN', { hour12: false });
  write(a);
  return { ok: true, item: x };
}
function remove(id) {
  const a = read();
  const n = a.length;
  const out = a.filter((x) => String(x.id) !== String(id));
  if (out.length !== n) write(out);
  return { ok: out.length !== n, msg: out.length !== n ? '已删除' : '想看记录不存在' };
}
module.exports = { all, add, update, remove, titleKey, isActive };