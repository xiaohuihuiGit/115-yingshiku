'use strict';
// 每日推荐最终 60 条的分类保底。
// 关键点：保底必须发生在口碑排序之后，否则前面塞进去的电影会被“口碑未知”重新挤掉。

function catMin(st, cats, displayLimit) {
  const def = { 电影: 20, 剧集: 25, 动画: 10 };
  const src = (st && st.catMin && typeof st.catMin === 'object') ? st.catMin : {};
  const q = {};
  let total = 0;
  for (const d of cats) {
    let n = Number(src[d]);
    if (!Number.isFinite(n)) n = def[d] || 0;
    n = Math.max(0, Math.min(displayLimit, Math.floor(n)));
    q[d] = n;
    total += n;
  }
  // 保底加起来超过展示条数时按比例压回去，剩下的用 round-robin 补零头
  if (total > displayLimit) {
    const scale = displayLimit / total;
    let used = 0;
    for (const d of cats) { q[d] = Math.floor(q[d] * scale); used += q[d]; }
    let left = displayLimit - used;
    while (left > 0) {
      let moved = false;
      for (const d of cats) {
        if (left <= 0) break;
        q[d]++;
        left--;
        moved = true;
      }
      if (!moved) break;
    }
  }
  return q;
}

function balance(out, opt = {}) {
  const src = Array.isArray(out) ? out : [];
  const displayLimit = Math.max(1, Number(opt.displayLimit) || 60);
  const planLimit = Math.max(displayLimit, Number(opt.planLimit) || 120);
  const cats = (Array.isArray(opt.cats) && opt.cats.length
    ? opt.cats
    : [...new Set(src.map((x) => String(x.dir || '')))])
    .filter(Boolean);
  const tier = typeof opt.tier === 'function' ? opt.tier : (x) => {
    const v = x && x.rep && x.rep.verdict;
    return v === 'good' ? 0 : v === 'unknown' ? 1 : v === 'mixed' ? 2 : 3;
  };
  const quotas = catMin(opt.st, cats, displayLimit);
  const selected = [];
  const selectedSet = new Set();
  const countDir = {};
  const take = (x) => {
    if (!x || selectedSet.has(x) || selected.length >= displayLimit) return false;
    selectedSet.add(x);
    selected.push(x);
    const d = String(x.dir || '');
    countDir[d] = (countDir[d] || 0) + 1;
    return true;
  };

  // 先按分类拿够保底位；同一分类里先拿查过口碑的，避免“未知”占掉保底
  for (const d of cats) {
    const quota = Math.max(0, Number(quotas[d]) || 0);
    if (!quota) continue;
    const pool = src.filter((x) => String(x.dir || '') === d);
    for (const x of pool) {
      if ((countDir[d] || 0) >= quota) break;
      if (x.rep) take(x);
    }
    if ((countDir[d] || 0) < quota) {
      for (const x of pool) {
        if ((countDir[d] || 0) >= quota) break;
        if (!x.rep) take(x);
      }
    }
  }
  // 剩下的名额按口碑等级 + 分数补满
  for (const x of src) {
    if (selected.length >= displayLimit) break;
    take(x);
  }
  selected.sort((a, b) => tier(a) - tier(b) || (Number(b.score) || 0) - (Number(a.score) || 0));
  const rest = src.filter((x) => !selectedSet.has(x));
  return {
    list: selected.concat(rest).slice(0, planLimit),
    selected,
    catMin: quotas,
    displayLimit,
  };
}

module.exports = { catMin, balance };
