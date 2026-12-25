'use strict';
/*
 * AI 找片对话记录：按登录账号分文件保存，只能读写自己的记录。
 * 文件放在 data/db/ai-chat/<uid 的 sha256>.json，文件名不含原始 uid，避免路径穿越。
 * 每个账号最多保留 40 个对话，每个对话最多 30 轮问答。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PATHS = require('./paths');

const DIR = path.join(PATHS.DIRS.db, 'ai-chat');
const MAX_CONVS = 40;
const MAX_TURNS = 30;
let seq = 0;

function uidKey(uid) {
  return crypto.createHash('sha256').update(String(uid || 'guest')).digest('hex').slice(0, 40);
}
function fileOf(uid) {
  return path.join(DIR, uidKey(uid) + '.json');
}
function normStore(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const convs = (Array.isArray(o.convs) ? o.convs : []).filter((c) => c && c.id && Array.isArray(c.turns)).map((c) => ({
    id: String(c.id),
    title: String(c.title || '未命名对话').slice(0, 40),
    createdAt: Number(c.createdAt) || Date.now(),
    updatedAt: Number(c.updatedAt) || Number(c.createdAt) || Date.now(),
    turns: c.turns.filter((t) => t && typeof t === 'object' && t.q).slice(-MAX_TURNS),
  }));
  return { version: 1, convs: convs.slice(0, MAX_CONVS) };
}
function load(uid) {
  try {
    const raw = fs.readFileSync(fileOf(uid), 'utf8');
    return normStore(JSON.parse(raw));
  } catch (e) {
    return { version: 1, convs: [] };
  }
}
function save(uid, data) {
  fs.mkdirSync(DIR, { recursive: true });
  const file = fileOf(uid);
  const tmp = file + '.tmp-' + process.pid + '-' + (++seq);
  fs.writeFileSync(tmp, JSON.stringify(normStore(data)), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* 忽略 */ }
    fs.writeFileSync(file, JSON.stringify(normStore(data)), 'utf8');
  }
}
function summaryOf(c) {
  const last = c.turns[c.turns.length - 1] || {};
  return {
    id: c.id,
    title: c.title,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    turns: c.turns.length,
    lastQ: String(last.q || '').slice(0, 60),
  };
}
function list(uid) {
  return load(uid).convs
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(summaryOf);
}
function get(uid, cid) {
  const id = String(cid || '');
  if (!id) return null;
  const c = load(uid).convs.find((x) => x.id === id);
  return c || null;
}
function newId() {
  return 'c_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
}
function cleanTitle(q) {
  const s = String(q || '').replace(/\s+/g, ' ').trim();
  return (s.length > 28 ? s.slice(0, 28) + '…' : s) || '新对话';
}
// 保存一轮问答；同一 turnId 重试时覆盖旧结果，不重复追加。
function saveTurn(uid, cid, q, result, turnId) {
  const question = String(q || '').trim().slice(0, 120);
  if (!question) return null;
  const data = load(uid);
  const tid = String(turnId || '').slice(0, 60);
  let conv = cid ? data.convs.find((x) => x.id === String(cid)) : null;
  // 流式响应中途断开后前端会带同一个 turnId 重试：即使没带 cid，也复用已有对话，别再开一条重复记录。
  if (!conv && tid) conv = data.convs.find((x) => x.turns.some((t) => String(t.id || '') === tid)) || null;
  if (!conv) {
    conv = { id: newId(), title: cleanTitle(question), createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
    data.convs.unshift(conv);
  }
  const now = Date.now();
  const turn = { id: tid || ('t_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex')), q: question, at: now, result: result || null };
  const oldIdx = tid ? conv.turns.findIndex((t) => t.id === tid) : -1;
  if (oldIdx >= 0) conv.turns[oldIdx] = turn;
  else conv.turns.push(turn);
  if (conv.turns.length > MAX_TURNS) conv.turns = conv.turns.slice(-MAX_TURNS);
  conv.updatedAt = now;
  // 最近更新的对话排最前；只保留前 MAX_CONVS 个
  data.convs = [conv].concat(data.convs.filter((x) => x.id !== conv.id)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVS);
  save(uid, data);
  return { conversation: conv, summary: summaryOf(conv), turnId: turn.id };
}
function remove(uid, cid) {
  const id = String(cid || '');
  const data = load(uid);
  const before = data.convs.length;
  data.convs = data.convs.filter((x) => x.id !== id);
  if (data.convs.length !== before) save(uid, data);
  return { ok: true, removed: data.convs.length !== before };
}
function clear(uid) {
  save(uid, { version: 1, convs: [] });
  return { ok: true };
}

module.exports = { list, get, saveTurn, remove, clear, fileOf, uidKey, MAX_CONVS, MAX_TURNS };