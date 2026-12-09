'use strict';
/*
 * 追更日历（按现有订阅数据做的轻量版）：
 *  - 不假装知道电视台的播出表，只把「最近检查发现了什么、现在缺几集、多久没查」讲清楚；
 *  - 等后面真接了 TMDB/TVDB 的 air_date，再把「下周几」补成真正日历。
 */
const SUB = require('./sub');

function day0(t) {
  const d = new Date(t || Date.now());
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function fmtAt(t) {
  if (!t) return '';
  try { return new Date(t).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return ''; }
}
function ago(t) {
  if (!t) return '还没查过';
  const m = Math.max(0, Math.round((Date.now() - Number(t)) / 60000));
  if (m < 60) return m + ' 分钟前';
  if (m < 1440) return Math.round(m / 60) + ' 小时前';
  return Math.round(m / 1440) + ' 天前';
}

function calendar(opts) {
  const intervalH = Math.max(1, Number(opts && opts.intervalH) || 6);
  const now = Date.now();
  const today0 = day0(now);
  const week0 = today0 - 6 * 86400000;
  const items = SUB.all().map((s) => {
    const hist = (Array.isArray(s.history) ? s.history : [])
      .filter((h) => h && Number(h.at) >= week0)
      .sort((a, b) => Number(b.at) - Number(a.at));
    const latest = Number(s.lastLatest) || 0;
    const eps = Number(s.eps) || 0;
    const missing = Math.max(0, eps - latest);
    const stale = !s.lastCheck || now - Number(s.lastCheck) > intervalH * 2 * 3600000;
    const state = !s.enabled ? 'off' : missing > 0 ? 'pending' : stale ? 'stale' : 'ok';
    return {
      id: s.id, title: s.title, year: s.year, season: s.season, quality: s.quality,
      dir: s.dir, mode: s.mode, enabled: s.enabled !== false,
      eps, latest, missing, state,
      lastCheck: s.lastCheck || 0, lastCheckText: ago(s.lastCheck),
      lastMsg: s.lastMsg || '',
      ownerName: s.ownerName || '超级管理员',
      history: hist.slice(0, 4).map((h) => ({ ...h, atText: fmtAt(h.at) })),
      events: hist.length,
    };
  });
  const week = items.filter((x) => x.events > 0).sort((a, b) => {
    const at = (x) => Math.max(...(x.history || []).map((h) => Number(h.at) || 0), 0);
    return at(b) - at(a);
  });
  const missing = items.filter((x) => x.missing > 0).sort((a, b) => b.missing - a.missing);
  const stale = items.filter((x) => x.state === 'stale');
  const today = items.filter((x) => (x.history || []).some((h) => Number(h.at) >= today0));
  return {
    ok: true,
    at: now,
    items,
    week,
    missing,
    stale,
    today,
    summary: {
      subs: items.length,
      updatedThisWeek: week.length,
      missingEps: missing.reduce((n, x) => n + x.missing, 0),
      stale: stale.length,
      today: today.length,
    },
  };
}

module.exports = { calendar };
