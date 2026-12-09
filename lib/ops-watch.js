'use strict';
/*
 * 运行守护：外部心跳 + 每日摘要 + 115 / 下载异常告警。
 *
 * 和 security-watch 的分工：
 *  - security-watch 管「谁在敲门」：公网登录失败、暴力破解；
 *  - ops-watch 管「本机有没有异常」：服务还活着吗、115 掉线没有、空间够不够、
 *    下载是不是卡住/失败、备份有没有成功。
 *
 * 所有告警都遵守「同一件事冷却一段时间」，避免一晚上发几十封。
 */
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');
const N = require('./n115');
const MAIL = require('./mail');
try { MAIL.load(); } catch (e) { /* server 启动时会再 load 一次 */ }
const BACKUP = require('./backup');
const BACKUP115 = require('./backup115');
let store = null;
try { store = require('./store'); } catch (e) { store = null; }

const CONFIG = PATHS.p('config', 'ops.json');
const STATE = PATHS.p('db', 'ops-state.json');
const SEC_EVENTS = PATHS.p('db', 'security-events.json');

const DEFAULT = {
  enabled: true,
  heartbeat: { enabled: false, url: '', everyMin: 5, lastAt: 0, lastOk: false, lastMsg: '', misses: 0 },
  daily: { enabled: true, hour: 9, lastDay: '' },
  alerts: { n115: true, download: true, lowSpaceGB: 20, stuckMin: 30, cooldownMin: 360 },
};

function validObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function validArr(o) { return Array.isArray(o); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function clampInt(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalize(input) {
  const out = clone(DEFAULT);
  if (!validObj(input)) return out;
  out.enabled = input.enabled !== false;
  if (validObj(input.heartbeat)) {
    out.heartbeat.enabled = input.heartbeat.enabled === true;
    out.heartbeat.url = typeof input.heartbeat.url === 'string' ? input.heartbeat.url.trim().slice(0, 500) : '';
    out.heartbeat.everyMin = clampInt(input.heartbeat.everyMin, 5, 1, 60);
    out.heartbeat.lastAt = Number(input.heartbeat.lastAt) || 0;
    out.heartbeat.lastOk = input.heartbeat.lastOk === true;
    out.heartbeat.lastMsg = typeof input.heartbeat.lastMsg === 'string' ? input.heartbeat.lastMsg.slice(0, 200) : '';
    out.heartbeat.misses = clampInt(input.heartbeat.misses, 0, 0, 999);
  }
  if (validObj(input.daily)) {
    out.daily.enabled = input.daily.enabled !== false;
    out.daily.hour = clampInt(input.daily.hour, 9, 0, 23);
    out.daily.lastDay = typeof input.daily.lastDay === 'string' ? input.daily.lastDay : '';
  }
  if (validObj(input.alerts)) {
    out.alerts.n115 = input.alerts.n115 !== false;
    out.alerts.download = input.alerts.download !== false;
    out.alerts.lowSpaceGB = clampInt(input.alerts.lowSpaceGB, 20, 1, 10240);
    out.alerts.stuckMin = clampInt(input.alerts.stuckMin, 30, 5, 1440);
    out.alerts.cooldownMin = clampInt(input.alerts.cooldownMin, 360, 30, 1440);
  }
  return out;
}

function loadCfg() {
  try { return normalize(JF.read(CONFIG, validObj)); }
  catch (e) { return clone(DEFAULT); }
}
function saveCfg(cfg) {
  try { JF.write(CONFIG, cfg, validObj); } catch (e) { console.log('[运行守护] 保存配置失败：' + e.message); }
}

let cfg = loadCfg();
let state = { at: 0, n115: null, download: {}, alerts: {}, dailyLast: '', heartbeat: {} };
try { state = { ...state, ...(JF.read(STATE, validObj) || {}) }; } catch (e) { /* 首次运行 */ }
state.alerts = state.alerts || {};
state.download = state.download || {};
state.heartbeat = state.heartbeat || {};
let saveStateTimer = null;
function saveState() {
  if (saveStateTimer) return;
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    try { JF.write(STATE, state, validObj); } catch (e) { /* 忽略 */ }
  }, 500);
}

function dayStr(d) {
  const x = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
}

function cooldown(key, minutes) {
  const last = Number(state.alerts[key] || 0);
  const ms = (minutes || cfg.alerts.cooldownMin) * 60000;
  if (last && Date.now() - last < ms) return false;
  state.alerts[key] = Date.now();
  saveState();
  return true;
}

async function mailNotify(subject, text, key, minutes) {
  if (key && !cooldown(key, minutes)) return { ok: false, skipped: 'cooldown' };
  try {
    if (!MAIL.ready || !MAIL.ready()) {
      console.log('[运行守护] 邮件未配置，跳过：' + subject);
      return { ok: false, skipped: 'mail-not-ready' };
    }
    await MAIL.send({ subject, text });
    return { ok: true };
  } catch (e) {
    console.log('[运行守护] 邮件失败：' + e.message);
    return { ok: false, msg: e.message };
  }
}

function securitySummary() {
  let events = [];
  try { events = (JF.read(SEC_EVENTS, validArr) || []).filter(validObj); } catch (e) { /* 忽略 */ }
  const cut = Date.now() - 24 * 3600 * 1000;
  const recent = events.filter((e) => Number(e.atMs || 0) >= cut);
  return {
    count: recent.length,
    alerts: recent.filter((e) => Number(e.level) >= 2).length,
    last: recent.slice(0, 5).map((e) => ({ title: e.title, ip: e.ip, at: e.at, mail: e.mail })),
  };
}

async function check115() {
  const out = { at: Date.now(), ok: null, msg: '', total: 0, used: 0, remain: 0 };
  try {
    const login = await N.checkLogin();
    out.ok = !!login.ok;
    out.msg = login.msg || '';
    if (out.ok) {
      const sp = await N.space();
      out.total = sp.total; out.used = sp.used; out.remain = sp.remain;
    }
  } catch (e) {
    out.ok = false;
    out.msg = e.message;
  }
  state.n115 = out;
  saveState();
  if (!cfg.alerts.n115) return out;
  if (!out.ok) {
    await mailNotify('【115影视库·运行告警】115 登录失效', '时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) + '\n115 连接失败：' + (out.msg || '未知') + '\n\n影响：每日推荐、追更、下载和播放都可能停。请打开网站 → 设置 → 115 扫码重新登录。', 'n115_login', 360);
    return out;
  }
  const low = cfg.alerts.lowSpaceGB * 1024 ** 3;
  if (out.remain > 0 && out.remain < low) {
    await mailNotify('【115影视库·运行告警】115 空间不足', '时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) + '\n剩余空间：' + (out.remain / 1024 ** 3).toFixed(1) + ' GB\n阈值：' + cfg.alerts.lowSpaceGB + ' GB\n\n建议先清理回收站，或关掉今天的自动入库。', 'n115_space', 720);
  }
  return out;
}

async function checkDownloads() {
  const out = { at: Date.now(), total: 0, running: 0, failed: 0, stuck: [], mail: false };
  if (!cfg.alerts.download) { state.download = out; saveState(); return out; }
  let tasks = [];
  try {
    const r = await N.offlineTasks(1, 100);
    tasks = r.tasks || [];
    out.total = r.total || tasks.length;
  } catch (e) {
    out.error = e.message;
  }
  const now = Date.now();
  const next = {};
  for (const t of tasks) {
    const key = String(t.hash || t.name || '');
    if (!key) continue;
    const p = Number(t.percent) || 0;
    const failed = Number(t.status) === -1 || /失败/.test(String(t.statusText || ''));
    if (failed) {
      out.failed++;
      if (cooldown('dl_fail:' + key, 360)) {
        out.mail = true;
        await mailNotify('【115影视库·运行告警】下载任务失败', '任务：' + (t.name || key) + '\n状态：' + (t.statusText || '失败') + '\n进度：' + p + '%\n\n打开网站 → 下载列表，可直接换源；如果连续失败，建议换个版本。', '');
      }
      next[key] = { p, at: now, name: t.name, failed: true };
      continue;
    }
    if (p >= 100) { next[key] = { p, at: now, name: t.name }; continue; }
    out.running++;
    const old = state.download[key];
    if (old && old.p === p && now - Number(old.at || 0) >= cfg.alerts.stuckMin * 60000) {
      out.stuck.push({ name: t.name, percent: p, minutes: Math.round((now - old.at) / 60000) });
      if (cooldown('dl_stuck:' + key, 360)) {
        out.mail = true;
        await mailNotify('【115影视库·运行告警】下载卡住了', '任务：' + (t.name || key) + '\n进度：' + p + '%\n已卡住：' + Math.round((now - old.at) / 60000) + ' 分钟\n\n打开网站 → 下载列表 → 换源；如果 115 整体限速，先暂停今天的自动入库。', '');
      }
      next[key] = { p, at: old.at, name: t.name, stuck: true };
    } else {
      next[key] = { p, at: old && old.p === p ? old.at : now, name: t.name };
    }
  }
  // 本机台账里刚失败的条目也算，避免 115 任务已消失但队列还挂着
  try {
    if (store) {
      const fails = store.all().filter((x) => ['dl_failed', 'settle_failed', 'move_failed'].includes(x.state));
      out.queueFailed = fails.length;
      const newest = fails.filter((x) => now - Number(x.failedAt || x.updatedAt || 0) < 24 * 3600 * 1000);
      for (const f of newest.slice(0, 5)) {
        const key = 'q:' + String(f.id || f.title || '');
        if (!cooldown(key, 720)) continue;
        out.mail = true;
        await mailNotify('【115影视库·运行告警】入库失败', '片子：' + (f.title || f.finalName || f.id) + '\n原因：' + (f.settleError || f.switchError || '未知') + '\n\n打开网站 → 下载列表，可重试归档或换源。', '');
      }
    }
  } catch (e) { /* 忽略 */ }
  state.download = next;
  saveState();
  return out;
}

async function heartbeatTick(force) {
  if (!cfg.heartbeat.enabled || !cfg.heartbeat.url) return { ok: false, skipped: 'not-configured' };
  const every = cfg.heartbeat.everyMin * 60000;
  if (!force && cfg.heartbeat.lastAt && Date.now() - cfg.heartbeat.lastAt < every) return { ok: false, skipped: 'not-due' };
  let ok = false, msg = '';
  try {
    const r = await fetch(cfg.heartbeat.url, { method: 'GET', signal: AbortSignal.timeout(12000), redirect: 'follow' });
    ok = r.ok;
    msg = 'HTTP ' + r.status;
  } catch (e) {
    msg = e.message;
  }
  cfg.heartbeat.lastAt = Date.now();
  cfg.heartbeat.lastOk = ok;
  cfg.heartbeat.lastMsg = String(msg).slice(0, 200);
  cfg.heartbeat.misses = ok ? 0 : (Number(cfg.heartbeat.misses) || 0) + 1;
  saveCfg(cfg);
  state.heartbeat = { at: cfg.heartbeat.lastAt, ok, msg: cfg.heartbeat.lastMsg, misses: cfg.heartbeat.misses };
  saveState();
  // 连续两次失败：外面那只眼睛应该已经告警了；这里再补一封，防止对方没配通知
  if (!ok && cfg.heartbeat.misses >= 2) {
    await mailNotify('【115影视库·运行告警】外部心跳失败', '时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) + '\n心跳地址：' + cfg.heartbeat.url + '\n连续失败：' + cfg.heartbeat.misses + ' 次\n最后错误：' + cfg.heartbeat.lastMsg + '\n\n如果整台机器断网/断电，本机也发不出邮件；请确认外部监控（Healthchecks / Uptime Kuma）那边已经配了通知。', 'heartbeat', 360);
  }
  return { ok, msg: cfg.heartbeat.lastMsg, misses: cfg.heartbeat.misses };
}

let dailyTryAt = 0;
async function dailySummary(force) {
  const now = new Date();
  const today = dayStr(now);
  if (!force && (!cfg.daily.enabled || now.getHours() < cfg.daily.hour || cfg.daily.lastDay === today)) {
    return { ok: false, skipped: 'not-due' };
  }
  if (!force && Date.now() - dailyTryAt < 30 * 60 * 1000) return { ok: false, skipped: 'retry-wait' };
  dailyTryAt = Date.now();
  const n115 = state.n115 || await check115();
  const dl = state.download && state.download.at ? state.download : await checkDownloads();
  const sec = securitySummary();
  const local = BACKUP.stats();
  const cloud = BACKUP115.status();
  const up = Math.round(process.uptime());
  const days = Math.floor(up / 86400), hours = Math.floor((up % 86400) / 3600), mins = Math.floor((up % 3600) / 60);
  const lines = [
    '115 影视库 · 每日运行摘要',
    '',
    '时间：' + now.toLocaleString('zh-CN', { hour12: false }),
    '服务：运行 ' + (days ? days + ' 天 ' : '') + hours + ' 小时 ' + mins + ' 分钟（PID ' + process.pid + '）',
    '115：' + (n115.ok ? '在线，剩余 ' + ((n115.remain || 0) / 1024 ** 3).toFixed(1) + ' GB' : '异常 - ' + (n115.msg || '未知')),
    '安全：最近 24 小时 ' + sec.count + ' 条事件，其中严重 ' + sec.alerts + ' 条',
    '下载：' + (dl.running || 0) + ' 个进行中，' + (dl.failed || 0) + ' 个失败，' + ((dl.stuck || []).length) + ' 个卡住',
    '本机快照：' + local.count + ' 份，最近 ' + (local.latest || '无'),
    '115 云备份：' + (cloud.lastOk ? '成功，最近 ' + (cloud.lastFile || '') : '未成功' + (cloud.lastMsg ? '（' + cloud.lastMsg + '）' : '')),
    '外部心跳：' + (cfg.heartbeat.enabled ? (cfg.heartbeat.lastOk ? '正常' : '失败 ' + (cfg.heartbeat.lastMsg || '')) : '未开启'),
  ];
  if (sec.last.length) {
    lines.push('', '最近安全事件：');
    sec.last.forEach((e) => lines.push('- ' + (e.title || '事件') + ' / ' + (e.ip || '') + ' / 邮件 ' + (e.mail || '—')));
  }
  if ((dl.stuck || []).length) {
    lines.push('', '卡住的下载：');
    dl.stuck.slice(0, 8).forEach((x) => lines.push('- ' + x.name + '（' + x.percent + '%，' + x.minutes + ' 分钟没动）'));
  }
  lines.push('', '打开网站 → 我的 → 设置 → 安全与账号 / 存储与缓存，处理异常。');
  try {
    if (!MAIL.ready || !MAIL.ready()) return { ok: false, msg: '还没配置发信邮箱' };
    await MAIL.send({ subject: '【115影视库】每日运行摘要 ' + today, text: lines.join('\n') });
    cfg.daily.lastDay = today;
    saveCfg(cfg);
    state.dailyLast = today;
    saveState();
    return { ok: true, msg: '每日摘要已发送' };
  } catch (e) {
    return { ok: false, msg: '发送失败：' + e.message };
  }
}

function status() {
  const cloud = BACKUP115.status();
  return {
    ok: true,
    enabled: cfg.enabled,
    heartbeat: { ...cfg.heartbeat },
    daily: { ...cfg.daily },
    alerts: { ...cfg.alerts },
    n115: state.n115 || null,
    download: {
      at: state.download.at || 0,
      total: state.download.total || 0,
      running: state.download.running || 0,
      failed: state.download.failed || 0,
      stuck: state.download.stuck || [],
      queueFailed: state.download.queueFailed || 0,
    },
    security: securitySummary(),
    backup: { local: BACKUP.stats(), cloud },
    mailReady: !!(MAIL.ready && MAIL.ready()),
  };
}

function save(patch) {
  if (validObj(patch)) {
    if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
    if (validObj(patch.heartbeat)) {
      if (typeof patch.heartbeat.enabled === 'boolean') cfg.heartbeat.enabled = patch.heartbeat.enabled;
      if (patch.heartbeat.url != null) cfg.heartbeat.url = String(patch.heartbeat.url).trim().slice(0, 500);
      if (patch.heartbeat.everyMin != null) cfg.heartbeat.everyMin = clampInt(patch.heartbeat.everyMin, cfg.heartbeat.everyMin, 1, 60);
    }
    if (validObj(patch.daily)) {
      if (typeof patch.daily.enabled === 'boolean') cfg.daily.enabled = patch.daily.enabled;
      if (patch.daily.hour != null) cfg.daily.hour = clampInt(patch.daily.hour, cfg.daily.hour, 0, 23);
    }
    if (validObj(patch.alerts)) {
      if (typeof patch.alerts.n115 === 'boolean') cfg.alerts.n115 = patch.alerts.n115;
      if (typeof patch.alerts.download === 'boolean') cfg.alerts.download = patch.alerts.download;
      if (patch.alerts.lowSpaceGB != null) cfg.alerts.lowSpaceGB = clampInt(patch.alerts.lowSpaceGB, cfg.alerts.lowSpaceGB, 1, 10240);
      if (patch.alerts.stuckMin != null) cfg.alerts.stuckMin = clampInt(patch.alerts.stuckMin, cfg.alerts.stuckMin, 5, 1440);
      if (patch.alerts.cooldownMin != null) cfg.alerts.cooldownMin = clampInt(patch.alerts.cooldownMin, cfg.alerts.cooldownMin, 30, 1440);
    }
  }
  saveCfg(cfg);
  return status();
}

async function testMail() {
  if (!MAIL.ready || !MAIL.ready()) return { ok: false, msg: '还没配置发信邮箱' };
  try {
    await MAIL.send({
      subject: '【115影视库】运行守护测试',
      text: '这是一封运行守护测试邮件。\n时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) + '\n说明：外部心跳、每日摘要、115/下载异常告警共用这条发信链路。',
    });
    return { ok: true, msg: '测试邮件已发送' };
  } catch (e) {
    return { ok: false, msg: '发送失败：' + e.message };
  }
}

let timer = null;
let starting = false;
function start() {
  if (starting) return;
  starting = true;
  // 每 30 秒看一次，各任务自己判断到点没有
  timer = setInterval(() => {
    if (!cfg.enabled) return;
    heartbeatTick().catch(() => {});
    const now = new Date();
    if (cfg.daily.enabled && now.getHours() >= cfg.daily.hour && cfg.daily.lastDay !== dayStr(now)) {
      dailySummary(false).catch(() => {});
    }
  }, 30 * 1000);
  timer.unref();
  setTimeout(() => { heartbeatTick(true).catch(() => {}); }, 20 * 1000).unref();
  setTimeout(() => { check115().catch(() => {}); }, 30 * 1000).unref();
  setInterval(() => { check115().catch(() => {}); }, 15 * 60 * 1000).unref();
  setInterval(() => { checkDownloads().catch(() => {}); }, 10 * 60 * 1000).unref();
  setTimeout(() => { checkDownloads().catch(() => {}); }, 90 * 1000).unref();
}

module.exports = { status, save, start, testMail, dailySummary, heartbeatTick, check115, checkDownloads, _cfg: () => cfg };
