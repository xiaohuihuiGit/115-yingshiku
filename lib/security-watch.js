'use strict';
/*
 * 安全哨兵：只处理「公网来源」的登录失败和注册异常。
 *
 * 设计边界：
 *  - 本机 / 局域网 / Tailscale 的输错密码不告警，避免成员误报。
 *  - 只做记录、分级、邮件通知；不自动封 IP，不改密码，不停服务。
 *  - 邮件失败先入待发队列，下次启动或下一轮事件再重试，严重告警不静默丢。
 *  - 事件只记 IP、归属地、设备、次数、路径，不记密码、token、cookie。
 */
const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');
const JF = require('./json-safe');

const DEFAULT_CFG = {
  enabled: true,
  thresholds: {
    warn: 5,          // 10 分钟内失败 5 次：只记站内，不发邮件
    alert: 10,        // 10 分钟内失败 10 次：发 P1
    sustained: 20,    // 10 分钟内失败 20 次：发 P1「持续攻击」
    hourly: 20,       // 1 小时内失败 20 次：发 P1
    windowMin: 10,
    hourMin: 60,
    dedupeMin: 30,    // 同一 IP + 同一事件 30 分钟内只发一封
  },
};

function validObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
function validArr(o) { return Array.isArray(o); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }

function clampInt(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeCfg(input) {
  const out = clone(DEFAULT_CFG);
  if (!validObj(input)) return out;
  out.enabled = input.enabled !== false;
  const t = validObj(input.thresholds) ? input.thresholds : {};
  out.thresholds.warn = clampInt(t.warn, out.thresholds.warn, 2, 50);
  out.thresholds.alert = clampInt(t.alert, out.thresholds.alert, out.thresholds.warn + 1, 100);
  out.thresholds.sustained = clampInt(t.sustained, out.thresholds.sustained, out.thresholds.alert + 1, 200);
  out.thresholds.hourly = clampInt(t.hourly, out.thresholds.hourly, out.thresholds.alert + 1, 500);
  out.thresholds.windowMin = clampInt(t.windowMin, out.thresholds.windowMin, 5, 60);
  out.thresholds.hourMin = clampInt(t.hourMin, out.thresholds.hourMin, 30, 180);
  out.thresholds.dedupeMin = clampInt(t.dedupeMin, out.thresholds.dedupeMin, 10, 120);
  return out;
}

function create(opts) {
  const o = opts || {};
  const configFile = o.configFile || PATHS.p('config', 'security.json');
  const eventsFile = o.eventsFile || PATHS.p('db', 'security-events.json');
  const outboxFile = o.outboxFile || PATHS.p('db', 'security-outbox.json');
  const mail = o.mail || require('./mail');
  const now = o.now || (() => Date.now());

  let cfg = clone(DEFAULT_CFG);
  let events = [];
  let outbox = [];
  let flushing = false;
  let lastFlushAt = 0;
  let distributedAt = 0;
  const attempts = new Map();       // ip -> [{ at, kind }]
  const globalAttempts = [];        // [{ at, ip }]
  const milestones = new Map();      // ip:type -> ms
  const sentAt = new Map();          // type:ip -> ms

  function readArr(file) {
    try {
      const v = JF.read(file, validArr);
      return Array.isArray(v) ? v : [];
    } catch (e) {
      return [];
    }
  }

  function writeCfg() {
    try { JF.write(configFile, cfg, validObj); } catch (e) { console.log('[security] 保存配置失败：' + e.message); }
  }

  function writeEvents() {
    try { JF.write(eventsFile, events.slice(0, 200), validArr); } catch (e) { console.log('[security] 保存事件失败：' + e.message); }
  }

  function writeOutbox() {
    try { JF.write(outboxFile, outbox.slice(0, 30), validArr); } catch (e) { console.log('[security] 保存待发邮件失败：' + e.message); }
  }

  function load() {
    try {
      cfg = normalizeCfg(JF.read(configFile, validObj));
      if (!fs.existsSync(configFile)) writeCfg();
    } catch (e) {
      cfg = clone(DEFAULT_CFG);
      console.log('[security] 配置读取失败，使用默认值：' + e.message);
    }
    events = readArr(eventsFile).filter(validObj).slice(0, 200);
    outbox = readArr(outboxFile).filter(validObj).slice(0, 30);
    if (!fs.existsSync(eventsFile)) writeEvents();
    if (!fs.existsSync(outboxFile)) writeOutbox();
    return cfg;
  }

  function settings() {
    const pub = mail.publicCfg ? mail.publicCfg() : {};
    return {
      enabled: !!cfg.enabled,
      mailReady: !!(mail.ready && mail.ready()),
      to: pub.to || '',
      thresholds: { ...cfg.thresholds },
      recent: events.slice(0, 20),
      queued: outbox.length,
    };
  }

  function save(patch) {
    if (validObj(patch) && typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
    writeCfg();
    return settings();
  }

  function recent(n) {
    return events.slice(0, Math.max(1, Math.min(50, Number(n) || 20)));
  }

  function prune(t) {
    const cut60 = t - cfg.thresholds.hourMin * 60000;
    for (const [ip, list] of attempts) {
      const keep = list.filter((x) => Number(x.at) >= cut60);
      if (keep.length) attempts.set(ip, keep); else attempts.delete(ip);
    }
    while (globalAttempts.length && globalAttempts[0].at < cut60) globalAttempts.shift();
  }

  function subjectOf(type) {
    if (type === 'login_warn') return '【115影视库·安全提醒】登录失败次数偏多';
    if (type === 'login_alert') return '【115影视库·安全告警】疑似暴力破解';
    if (type === 'login_sustained') return '【115影视库·安全告警】持续暴力破解';
    if (type === 'login_hourly') return '【115影视库·安全告警】一小时内多次登录失败';
    if (type === 'login_distributed') return '【115影视库·安全告警】多个 IP 尝试登录';
    if (type === 'login_block') return '【115影视库·安全提醒】已临时限制登录';
    if (type === 'register_block') return '【115影视库·安全提醒】注册请求异常频繁';
    if (type === 'test') return '【115影视库】安全告警测试';
    return '【115影视库·安全提醒】安全事件';
  }

  function textOf(ev) {
    const when = new Date(Number(ev.atMs) || now()).toLocaleString('zh-CN', { hour12: false });
    const level = Number(ev.level) >= 2 ? '严重' : '提醒';
    const rows = [
      '115 影视库安全告警',
      '',
      '时间：' + when,
      '级别：' + level,
      '事件：' + (ev.title || '安全事件'),
      '来源 IP：' + (ev.ip || '未知'),
      '归属地：' + (ev.geo || '未知'),
      '设备：' + (ev.device || '未知'),
      '次数：' + (Number(ev.count) || 0) + ' 次 / ' + (Number(ev.windowMin) || cfg.thresholds.windowMin) + ' 分钟',
      '当前处理：' + (ev.action || '已记录，暂未自动封禁'),
    ];
    if (Array.isArray(ev.ips) && ev.ips.length) rows.push('涉及 IP：' + ev.ips.slice(0, 6).join('、'));
    rows.push('', '如果不是你本人操作，打开网站 → 我的 → 设置 → 安全与账号，查看最近安全事件；必要时点「让所有设备重新登录」。');
    return rows.join('\n');
  }

  function queueMail(ev) {
    const id = 'sm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    outbox.unshift({
      id,
      at: Number(ev.atMs) || now(),
      subject: ev.subject || subjectOf(ev.type),
      text: ev.text || textOf(ev),
      attempts: 0,
      nextAt: 0,
    });
    if (outbox.length > 30) outbox.length = 30;
    writeOutbox();
  }

  async function sendAlert(ev) {
    if (!cfg.enabled) { ev.mail = 'off'; writeEvents(); return { ok: false, skipped: 'off' }; }
    const key = String(ev.type || 'event') + ':' + String(ev.ip || '');
    const last = sentAt.get(key) || 0;
    const dedupeMs = cfg.thresholds.dedupeMin * 60000;
    if (last && now() - last < dedupeMs) { ev.mail = 'deduped'; writeEvents(); return { ok: false, skipped: 'deduped' }; }
    if (!mail.ready || !mail.ready()) { ev.mail = 'not-ready'; writeEvents(); queueMail(ev); return { ok: false, skipped: 'not-ready' }; }
    try {
      await mail.send({ subject: ev.subject, text: ev.text });
      sentAt.set(key, now());
      ev.mail = 'sent';
      writeEvents();
      return { ok: true };
    } catch (e) {
      ev.mail = 'failed';
      ev.mailError = String(e && e.message || '发送失败').slice(0, 120);
      writeEvents();
      queueMail(ev);
      return { ok: false, msg: ev.mailError };
    }
  }

  function record(ev) {
    events.unshift(ev);
    if (events.length > 200) events.length = 200;
    writeEvents();
  }

  function eventOf(type, level, meta, extra) {
    const m = meta || {};
    const t = now();
    const base = {
      id: 'se_' + t.toString(36) + Math.random().toString(36).slice(2, 6),
      at: new Date(t).toISOString(),
      atMs: t,
      type,
      level,
      title: extra && extra.title || '安全事件',
      ip: m.ip || '',
      scope: m.scope || '',
      geo: m.geo || '',
      device: m.device || '',
      count: extra && extra.count || 0,
      windowMin: extra && extra.windowMin || cfg.thresholds.windowMin,
      action: extra && extra.action || '已记录，暂未自动封禁',
      mail: level >= 2 ? 'pending' : 'not-required',
      ...(extra || {}),
    };
    base.subject = subjectOf(type);
    base.text = textOf(base);
    return base;
  }

  function noteEvent(ev) {
    record(ev);
    if (Number(ev.level) >= 2) {
      sendAlert(ev).catch(() => {});
      if (now() - lastFlushAt > 60000) {
        lastFlushAt = now();
        flush().catch(() => {});
      }
    }
    return ev;
  }

  function shouldMilestone(ip, key, t) {
    const k = ip + ':' + key;
    const last = milestones.get(k) || 0;
    if (last && t - last < cfg.thresholds.windowMin * 60000) return false;
    milestones.set(k, t);
    return true;
  }

  function noteLogin(meta, kind) {
    if (!validObj(meta) || !meta.ip) return null;
    // 只处理公网来源；本机 / 局域网 / Tailscale 正常输错不报
    if (meta.scope && meta.scope !== 'public') return null;

    const t = now();
    const ip = String(meta.ip);
    const list = attempts.get(ip) || [];
    list.push({ at: t, kind: kind || 'fail' });
    attempts.set(ip, list);
    globalAttempts.push({ at: t, ip });
    prune(t);

    const cur = attempts.get(ip) || [];
    const n10 = cur.filter((x) => x.at >= t - cfg.thresholds.windowMin * 60000).length;
    const n60 = cur.filter((x) => x.at >= t - cfg.thresholds.hourMin * 60000).length;
    const th = cfg.thresholds;

    let type = '', level = 0, title = '', action = '';
    if (n10 >= th.sustained && shouldMilestone(ip, 'sustained', t)) {
      type = 'login_sustained'; level = 2; title = '同一 IP 持续尝试登录';
      action = '登录已触发临时限制；如持续不断，建议点「让所有设备重新登录」';
    } else if (n10 >= th.alert && shouldMilestone(ip, 'alert', t)) {
      type = 'login_alert'; level = 2; title = '同一 IP 连续登录失败';
      action = '登录已触发临时限制，10 分钟后自动恢复';
    } else if (n60 >= th.hourly && n10 < th.alert && shouldMilestone(ip, 'hourly', t)) {
      type = 'login_hourly'; level = 2; title = '一小时内多次登录失败';
      action = '登录已触发临时限制；如果是你本人，请等 10 分钟后重试';
    } else if (n10 >= th.warn && shouldMilestone(ip, 'warn', t)) {
      type = 'login_warn'; level = 1; title = '同一 IP 登录失败次数偏多';
      action = '已记录；达到 10 次会自动发告警邮件';
    } else if (kind === 'blocked' && shouldMilestone(ip, 'block', t)) {
      type = 'login_block'; level = 0; title = '已临时限制登录';
      action = '10 分钟后自动恢复，不会永久封禁';
    }

    if (!type) return null;
    const ev = eventOf(type, level, meta, { title, count: n10, action });
    noteEvent(ev);

    // 多 IP 分布式尝试：10 分钟内总失败 20 次以上，且至少 3 个不同 IP
    const cut10 = t - cfg.thresholds.windowMin * 60000;
    const in10 = globalAttempts.filter((x) => x.at >= cut10);
    const ips = Array.from(new Set(in10.map((x) => x.ip))).filter(Boolean);
    if (in10.length >= th.sustained && ips.length >= 3 && (now() - distributedAt > th.dedupeMin * 60000)) {
      distributedAt = t;
      const dev = eventOf('login_distributed', 2, { ip: '多个 IP', scope: 'public', geo: '', device: '' }, {
        title: '多个 IP 同时尝试登录',
        count: in10.length,
        action: '已记录；请打开安全设置查看最近的登录失败来源',
        ips: ips.slice(0, 8),
      });
      noteEvent(dev);
    }
    return ev;
  }

  function noteLoginFail(meta) { return noteLogin(meta, 'fail'); }
  function noteLoginBlocked(meta) { return noteLogin(meta, 'blocked'); }

  function noteRegisterBlocked(meta) {
    if (!validObj(meta) || !meta.ip || (meta.scope && meta.scope !== 'public')) return null;
    const t = now();
    if (!shouldMilestone(meta.ip, 'register', t)) return null;
    const ev = eventOf('register_block', 1, meta, {
      title: '注册请求异常频繁',
      count: 1,
      action: '注册已被限流；如不是你本人操作，请留意来源 IP',
    });
    noteEvent(ev);
    return ev;
  }

  function loginSuccess(meta) {
    if (!validObj(meta) || !meta.ip) return;
    const ip = String(meta.ip);
    attempts.delete(ip);
    for (const k of Array.from(milestones.keys())) if (k.startsWith(ip + ':')) milestones.delete(k);
    for (let i = globalAttempts.length - 1; i >= 0; i--) if (globalAttempts[i].ip === ip) globalAttempts.splice(i, 1);
  }

  async function testMail(meta) {
    if (!mail.ready || !mail.ready()) return { ok: false, msg: '先把发信邮箱填全（含授权码）' };
    const ev = eventOf('test', 0, meta || {}, {
      title: '安全告警测试',
      count: 0,
      action: '这是一封测试邮件，说明告警发信链路可用',
    });
    try {
      await mail.send({ subject: ev.subject, text: ev.text });
      ev.mail = 'sent';
      record(ev);
      return { ok: true, msg: '测试邮件已发送，去邮箱看看' };
    } catch (e) {
      ev.mail = 'failed';
      ev.mailError = String(e && e.message || '发送失败').slice(0, 120);
      record(ev);
      return { ok: false, msg: '发送失败：' + ev.mailError };
    }
  }

  async function flush() {
    if (!cfg.enabled) return { ok: false, sent: 0, left: outbox.length, skipped: 'off' };
    if (flushing || !mail.ready || !mail.ready()) return { ok: false, sent: 0, left: outbox.length };
    flushing = true;
    let sent = 0;
    try {
      const t = now();
      for (let i = outbox.length - 1; i >= 0 && sent < 3; i--) {
        const item = outbox[i];
        if (Number(item.nextAt) && Number(item.nextAt) > t) continue;
        try {
          await mail.send({ subject: item.subject, text: item.text });
          outbox.splice(i, 1);
          sent++;
        } catch (e) {
          item.attempts = Number(item.attempts || 0) + 1;
          item.nextAt = t + Math.min(60, Math.pow(2, Math.min(6, item.attempts))) * 60000;
          item.lastError = String(e && e.message || '发送失败').slice(0, 120);
        }
      }
      writeOutbox();
      return { ok: true, sent, left: outbox.length };
    } finally {
      flushing = false;
    }
  }

  load();

  return {
    load, settings, save, recent, noteLoginFail, noteLoginBlocked, noteRegisterBlocked,
    loginSuccess, testMail, flush, _debug: { cfg: () => cfg, events: () => events, outbox: () => outbox },
  };
}

const DEFAULT = create();
DEFAULT.create = create;
DEFAULT.DEFAULT_CFG = DEFAULT_CFG;

module.exports = DEFAULT;
