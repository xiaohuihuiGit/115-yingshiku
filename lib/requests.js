'use strict';
/*
 * 家庭「想看」申请：普通成员提交片名，管理员审批。
 * 这不是下载器，审批通过后只是把片名交给现有搜索/下载流程，避免成员直接动 115。
 */
const fs = require('fs');
const JF = require('./json-safe');
const PATHS = require('./paths');

const FILE = PATHS.p('db', 'requests.json');
const STATUS = ['pending', 'approved', 'rejected', 'done'];

function valid(a) { return Array.isArray(a); }
function read() {
  const a = JF.read(FILE, valid);
  return Array.isArray(a) ? a : [];
}
function write(a) {
  try { JF.write(FILE, a, valid); } catch (e) { console.log('[requests] 保存失败：' + e.message); }
}
function all(filter) {
  const a = read().sort((x, y) => {
    const s = (v) => v === 'pending' ? 0 : 1;
    return s(x.status) - s(y.status) || Number(y.at) - Number(x.at);
  });
  if (!filter) return a;
  if (filter.uid) return a.filter((x) => String(x.uid) === String(filter.uid));
  return a;
}
function add(input) {
  const title = String((input && input.title) || '').trim().slice(0, 120);
  if (!title) return { ok: false, msg: '先写片名' };
  const uid = String((input && input.uid) || '');
  const now = Date.now();
  const a = read();
  const dup = a.find((x) => String(x.uid) === uid && x.status === 'pending' && x.title === title);
  if (dup) return { ok: false, msg: '这部已经在等审批了' };
  const item = {
    id: 'r_' + now.toString(36) + Math.random().toString(36).slice(2, 5),
    title,
    note: String((input && input.note) || '').trim().slice(0, 300),
    uid,
    name: String((input && input.name) || '').slice(0, 40),
    role: String((input && input.role) || 'member'),
    status: 'pending',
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
  if (!x) return { ok: false, msg: '申请不存在' };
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
  return { ok: out.length !== n, msg: out.length !== n ? '已删除' : '申请不存在' };
}
module.exports = { all, add, update, remove };
