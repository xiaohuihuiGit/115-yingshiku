'use strict';
// 每日推荐卡片状态：已入库 / 下载中 / 未下载 / 没下成。
// 台账记录（store.all 里的 auto 批次）和卡片片名用 recoKey 对齐；只读数据，不改任何记录。

const ACTIVE = new Set(['pending', 'downloading', 'settling']);
const PRIORITY = { inlib: 0, downloading: 1, failed: 2 };

function stateOfRecord(r) {
  if (!r) return { status: 'notdown', label: '未下载' };
  if (r.state === 'done' && r.moved) return { status: 'inlib', label: '已入库' };
  if (r.state === 'done') return { status: 'downloading', label: '归档中' };
  if (ACTIVE.has(r.state)) return { status: 'downloading', label: '下载中' };
  return { status: 'failed', label: '没下成' };
}

function decoratePlan(plan, records, recoKey, day) {
  if (!plan || !Array.isArray(plan.items)) return plan;
  const batch = String(plan.batch || day || '');
  const byKey = new Map();
  (Array.isArray(records) ? records : []).forEach((r) => {
    if (!r || !r.auto || String(r.batch || '') !== batch) return;
    const st = stateOfRecord(r);
    [r.pText, r.title, r.finalName].forEach((n) => {
      const k = recoKey ? recoKey(n) : '';
      if (!k) return;
      const prev = byKey.get(k);
      if (!prev || PRIORITY[st.status] < PRIORITY[prev.status]) byKey.set(k, st);
    });
  });
  return {
    ...plan,
    items: plan.items.map((x) => {
      const k = recoKey ? recoKey(x && x.name) : '';
      const st = (k && byKey.get(k)) || { status: 'notdown', label: '未下载' };
      return { ...x, status: st.status, statusLabel: st.label };
    }),
  };
}

module.exports = { stateOfRecord, decoratePlan };