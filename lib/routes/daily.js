'use strict';
/*
 * 每日热门自动入库 —— 读设置、生成清单、跑一轮、清理旧批、重置口味
 * 注意 DAILY_BUSY / dailyDay 在 server.js 里是 let：这里只能拿 getter / reset 函数，
 * 直接注入值会拿到快照，运行中改了这边看不见。
 */
const DAILY_STATUS = require('../daily-status');
const DAILY_REASON = require('../daily-reason');
module.exports = function dailyRoutes(ctx) {
  const {
    DAY, LIVE, loadLive, N, SEC, store,
    reconcileLedger, syncAutoLedger, dailyNext, makeDailyPlan, dayStr, dailyRun, dailyPurge, dailyAuto,
    getDailyBusy, resetDailyDay, PRIVATE,
  } = ctx;

  // 影视库条目：owner 看全部；共享账号能看到被共享的私人条目。
  function visibleRows(req, rows) {
    if (!Array.isArray(rows)) return [];
    if (!PRIVATE || typeof PRIVATE.canAccessId !== 'function') return rows;
    return rows.filter((x) => !x || PRIVATE.canAccessId(req, x.id));
  }
  // 下载/入库记录：私人影片的记录只有超级管理员本人能看到，管理员和普通成员都隐藏。
  function visibleRecordRows(req, rows) {
    if (!Array.isArray(rows)) return [];
    if (!PRIVATE || typeof PRIVATE.filterRecords !== 'function') return rows;
    try { return PRIVATE.filterRecords(req, rows); } catch (e) { return []; }
  }
  function visibleNamedRows(req, rows, textOf) {
    if (!Array.isArray(rows)) return [];
    if (!PRIVATE || typeof PRIVATE.filterNamed !== 'function') return rows;
    try { return PRIVATE.filterNamed(req, rows, textOf); } catch (e) { return []; }
  }

  // 115 空间查询会走网盘队列，忙的时候能卡十几秒；每日推荐页不能为了这行小字
  // 把整页数据一起拖住。这里做 60 秒缓存 + 2 秒超时，查不到就先不显示空间。
  let spaceCached = null, spaceAt = 0, spacePending = null;
  async function readSpace() {
    if (spaceCached && Date.now() - spaceAt < 60000) return spaceCached;
    if (!spacePending) {
      spacePending = Promise.race([
        N.space(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('space timeout')), 2000)),
      ]).then((v) => {
        spaceCached = v;
        spaceAt = Date.now();
        return v;
      }).catch(() => null).finally(() => { spacePending = null; });
    }
    return spacePending;
  }

  return {
  'GET /api/daily': async (req) => {
    // 下载完成但台账漏记的，按真实队列补记；页面“已入库”和影视库页签才对得上
    try { syncAutoLedger(); } catch (e) { /* 补记失败不影响读取 */ }
    // 先把台账里「文件已经不在库里」的记录摘掉，页面就不会再显示早已删掉的条目
    try { reconcileLedger(); } catch (e) { /* 对账失败不影响读取 */ }
    const st = DAY.settings();
    const d = DAY.get();
    const lib = LIVE.cache || loadLive() || { items: [] };
    const libRows = visibleRows(req, lib.items || []);
    const libCount = libRows.length;
    const autoRows = visibleRecordRows(req, d.auto || []);
    const autoSize = autoRows.reduce((a, x) => a + (Number(x.size) || 0), 0);
    // 本批“已提交 / 已入库 / 下载中”分开统计：400GB 是提交配额，不等于已入库体积
    const batch = dayStr();
    const batchRows = visibleRecordRows(req, (store ? store.all() : []).filter((r) => r.auto && String(r.batch) === batch));
    const plannedOf = (r) => Number(r.plannedSize) || Number(r.size) || 0;
    const plannedRows = batchRows.filter((r) => !r.plannedReleased);
    const doneRows = batchRows.filter((r) => r.state === 'done' && r.moved);
    const activeRows = batchRows.filter((r) => ['pending', 'downloading', 'settling'].includes(r.state));
    const failedRows = batchRows.filter((r) => !['done', 'pending', 'downloading', 'settling'].includes(r.state));
    const batchStats = {
      batch,
      submitted: batchRows.length,
      // 计划额度：400GB 只算第一次提交；换源不重新扣，失败且没换成才释放。
      plannedSubmittedSize: plannedRows.reduce((a, r) => a + plannedOf(r), 0),
      // 实际体积：换源后的当前体积，和计划额度分开显示。
      submittedSize: batchRows.reduce((a, r) => a + (Number(r.size) || 0), 0),
      actualSubmittedSize: batchRows.reduce((a, r) => a + (Number(r.size) || 0), 0),
      switchExtraSize: batchRows.reduce((a, r) => a + Math.max(0, Number(r.switchDelta) || (Number(r.size) || 0) - plannedOf(r)), 0),
      done: doneRows.length,
      doneSize: doneRows.reduce((a, r) => a + (Number(r.size) || 0), 0),
      donePlannedSize: doneRows.reduce((a, r) => a + plannedOf(r), 0),
      downloading: activeRows.length,
      failed: failedRows.length,
      plannedReleased: batchRows.filter((r) => r.plannedReleased).length,
    };
    let sp = null;
    try { sp = await readSpace(); } catch (e) {}
    const waitRows = typeof DAY.waitingView === 'function' ? DAY.waitingView() : [];
    const waitVisible = visibleNamedRows(req, waitRows, (x) => [x && x.name, x && x.title].join(' '));
    // 每张推荐卡补上实时状态：已入库 / 下载中 / 未下载 / 没下成
    let planView = d.plan;
    try {
      const allRecs = visibleRecordRows(req, store ? store.all() : []);
      planView = DAILY_STATUS.decoratePlan(d.plan, allRecs, DAY.recoKey, batch);
      // 旧清单（升级前生成）没有 reasonShort/reasonLong，按卡片上现成的评分/口碑补一句，
      // 不用等第二天重跑才看到人话理由。
      if (planView && Array.isArray(planView.items)) {
        const batchYear = Number(String((planView && planView.batch) || batch || '').slice(0, 4)) || new Date().getFullYear();
        planView = {
          ...planView,
          items: planView.items.map((x) => {
            if (!x || (x.reasonShort && x.reasonLong)) return x;
            const r = DAILY_REASON.reasonFor(x, { year: batchYear });
            return { ...x, reasonShort: x.reasonShort || r.short, reasonLong: x.reasonLong || r.long };
          }),
        };
      }
    } catch (e) { planView = d.plan; }
    return {
      ok: true,
      settings: st,
      plan: planView,
      // 等片源队列上限 150 部，全部返回；不能截成 60 部导致页面写 60 部、后面几部看不见也没法核对
      waiting: { count: waitVisible.length, items: waitVisible },
      lastRun: d.lastRun,
      nextRun: dailyNext(st),
      history: (d.history || []).slice(0, 30),
      purgeLog: Array.isArray(d.purgeLog) ? d.purgeLog.slice(0, 30) : [],
      auto: {
        count: autoRows.length,
        size: autoSize,
        items: autoRows.slice(-60).reverse(),
        batches: [...new Set(autoRows.map((x) => x.batch))].sort().reverse(),
      },
      batchStats,
      taste: DAY.getTaste(),
      libCount,
      busy: getDailyBusy(),
      rbPass: SEC.status(),
      pending: SEC.pending().length,
      space: sp ? { total: sp.total, used: sp.used, remain: sp.remain } : null,
    };
  },

  // 保存设置：改完不用等下一次重启或下一轮，3 秒后立刻按新时间判断一次「到点没」
  // 轻量状态：只回设置和上次/下次时间，不碰网盘接口（设置页显示时间用，快）
  'GET /api/daily/status': async () => {
    const d = DAY.get();
    return { ok: true, settings: d.settings, lastRun: d.lastRun, nextRun: dailyNext(d.settings) };
  },

  'POST /api/daily/settings': async (req, u, body) => {
    const s = DAY.settings(body || {});
    resetDailyDay();   // 原名 dailyDay = ''：它在 server.js 里是 let，只能通过注入的 reset 改
    setTimeout(() => { try { dailyAuto(); } catch (e) { /* 忽略 */ } }, 3000);
    return { ok: true, settings: s, nextRun: dailyNext(s) };
  },

  // 保存回收站安全密钥（只落本机，不回传）
  'POST /api/daily/pass': async (req, u, body) => {
    const p = body && body.password != null ? String(body.password) : '';
    if (!p) { SEC.clearPass(); return { ok: true, cleared: true, rbPass: SEC.status() }; }
    const r = SEC.setPass(p);
    if (!r.ok) return { ok: false, msg: r.msg };
    // 校验是否真的能删：只读一次回收站确认密钥格式没问题，不做任何删除
    return { ok: true, rbPass: SEC.status() };
  },

  // 只生成推荐清单，不下载
  'POST /api/daily/plan': async (req, u, body) => {
    if (getDailyBusy()) return { ok: false, msg: '任务正在运行，稍后再试' };
    const limit = Math.max(60, Math.min(120, Number(body && body.limit) || 60));
    const planRes = await makeDailyPlan({ limit });
    const plan = planRes.list;
    const st = DAY.settings();
    const rich = plan.slice(0, 60);
    // 预览也顺手把在映新片同步进「等片源」，页面能直接看到排队情况
    try { if (planRes.waiting && planRes.waiting.length && typeof DAY.waitingSync === 'function') DAY.waitingSync(planRes.waiting); } catch (e) { /* 忽略 */ }
    DAY.setPlan(rich, { batch: dayStr(), preview: true, ownedSkip: planRes.ownedSkip, dislikeSkip: planRes.dislikeSkip || 0, rep: planRes.repMeta, watch: planRes.watchMeta });
    return { ok: true, count: rich.length, total: plan.length, items: rich, ownedSkip: planRes.ownedSkip, dislikeSkip: planRes.dislikeSkip || 0, rep: planRes.repMeta, quotaGB: st.quotaGB };
  },

  // 不感兴趣：这部以后不再推，同分类/同题材的也少推一点；立刻从当前清单隐藏
  'POST /api/daily/dislike': async (req, u, body) => {
    const name = String((body && body.name) || '').trim();
    if (!name) return { ok: false, msg: '缺少片名' };
    const rec = DAY.dislike(name, {
      dir: body && body.dir ? String(body.dir) : '',
      genres: body && Array.isArray(body.genres) ? body.genres : [],
    });
    if (!rec) return { ok: false, msg: '片名无效' };
    let removed = 0;
    try { removed = DAY.removePlanItem ? DAY.removePlanItem(name) : 0; } catch (e) { /* 隐藏失败下次生成也会跳过 */ }
    return { ok: true, name, removed, message: `以后少推《${name}》和同类` };
  },

  'POST /api/daily/run': async (req, u, body) => dailyRun({ planOnly: !!(body && body.planOnly) }),

  'POST /api/daily/purge': async (req, u, body) => {
    if (getDailyBusy()) return { ok: false, msg: '任务正在运行，稍后再试' };
    const items = await dailyPurge(body && body.batch ? String(body.batch) : undefined);
    const done = items.filter((x) => x.ok);
    const dropped = items.filter((x) => /已从台账移除/.test(x.why || '')).length;
    return { ok: true, count: done.length, dropped, items, freed: done.reduce((a, x) => a + (Number(x.size) || 0), 0) };
  },

  'POST /api/daily/taste/reset': async () => { DAY.resetTaste(); return { ok: true, taste: DAY.getTaste() }; },
  };
};
