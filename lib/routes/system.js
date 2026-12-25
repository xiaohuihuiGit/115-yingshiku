'use strict';
const STATS = require('../stats-dashboard');
/*
 * 内网主服务器 —— 状态、网络地址、本机存储/备份、访问密码
 * HTTPS_ON 在 server.js 里是 let（证书就绪后才置 true），这里只用 getter 读。
 */
module.exports = function systemRoutes(ctx) {
  const {
    N, store, playhouse, addrs, tailscaleInfo, PORT, urlOf, HOST, DISC,
    isHttpsOn, HTTPS_PORT, ACCESS, tunnelInfo,
    isAdminReq, STORAGE, BACKUP, DAY, isLocal,
    OPS, BACKUP115, CODEBACKUP,
    currentUser, progressUid,
    audit, actorOf, ipOf,
  } = ctx;

  // 备份快照的统计要遍历 60 份快照、十几万个文件（单次约 2 秒，同步 IO 会把整个服务卡住），
  // 控制台页面又会反复拉；这里按 30 秒缓存，写操作后清掉。
  let bpSnap = null;
  let storageSnap = null;
  function backupPacket(fresh) {
    if (!fresh && bpSnap && Date.now() - bpSnap.at < 30000) return bpSnap.data;
    // stats() 与 listDetailed() 原本各扫一遍目录，合并成一次 listDetailed
    const items = BACKUP.listDetailed();
    let bytes = 0, files = 0;
    for (const it of items) { bytes += it.bytes || 0; files += it.files || 0; }
    const backup = { count: items.length, bytes, files, latest: items.length ? items[0].name : null, keep: BACKUP.KEEP };
    const data = { backup, snapshots: items, offsite: BACKUP115.status(), code: CODEBACKUP.status() };
    bpSnap = { at: Date.now(), data };
    return data;
  }

  // 115 云接口（空间 / 离线任务 / 影视厅）串起来要 2~3 秒，未登录时还会逐个超时重试。
  // 状态接口先回本地快照，云查询放后台：首屏不再被这个固定延迟拖住。
  const STATUS_TTL = 30000;
  let statusSnap = null;   // { at, data } 最近一次云状态
  let statusJob = null;    // 正在跑的云查询，并发只跑一个

  async function loadCloudStatus() {
    const out = {};
    const risk = N && typeof N.authRiskNow === 'function' ? N.authRiskNow() : null;
    if (risk) { out.n115 = { ok: false, needVerify: true, msg: risk.msg, at: risk.at }; return out; }
    try { out.space = await N.space(); out.n115 = { ok: true }; }
    catch (e) { out.spaceError = e.message; out.n115 = { ok: /登录已失效|尚未登录/.test(e.message) ? false : true }; }
    // 115 掉线了：后面的接口全是噪音，直接给出明确结论，前端拿去弹扫码登录
    if (out.n115 && out.n115.ok === false) {
      out.n115.msg = out.spaceError;
      return out;
    }
    try {
      const sp = await N.offlineSpace();
      out.offline = { remain: sp.remain, singleLimit: sp.singleLimit };
      const tl = await N.offlineTasks(1, 50);
      out.offline.quota = tl.quota;
      out.offline.quotaTotal = tl.quotaTotal;
      out.offline.running = tl.tasks.filter((t) => t.percent < 100).length;
    } catch (e) { out.offlineError = e.message; }
    try {
      const ph = await playhouse();
      out.playhouse = { libCid: ph.libCid, dirs: ph.dirs };
    } catch (e) { out.playhouseError = e.message; }
    return out;
  }

  return {
  'GET /api/status': async () => {
    const counts = store.all().reduce((a, x) => { a[x.state || '?'] = (a[x.state || '?'] || 0) + 1; return a; }, {});
    const withRisk = (d) => {
      const risk = N && typeof N.authRiskNow === 'function' ? N.authRiskNow() : null;
      if (!risk) return d || {};
      return Object.assign({}, d || {}, { n115: { ok: false, needVerify: true, msg: risk.msg, at: risk.at } });
    };
    const withCounts = (d) => Object.assign({}, withRisk(d), { counts });

    // 快照还在有效期内：直接回，不再碰任何云接口。
    if (statusSnap && Date.now() - statusSnap.at < STATUS_TTL) return withCounts(statusSnap.data);

    // 后台补云状态。掉线只缓存 3 秒，别把故障钉死半分钟。
    if (!statusJob) {
      statusJob = loadCloudStatus()
        .then((data) => {
          const down = data && data.n115 && data.n115.ok === false;
          statusSnap = { at: Date.now() - (down ? STATUS_TTL - 3000 : 0), data };
          return data;
        })
        .catch((e) => {
          statusSnap = { at: Date.now(), data: { n115: { ok: true }, statusError: e.message } };
          return statusSnap.data;
        })
        .finally(() => { statusJob = null; });
    }

    // 有旧快照先回旧的，云查询在后台补；第一次只回本地信息。
    if (statusSnap) return withCounts(statusSnap.data);
    return withCounts({ n115: { ok: true }, pending: true, note: '状态同步中' });
  },

  // 这台机器现在能从哪些地址访问（设置面板里展示/复制用）
  'GET /api/net': async (req) => {
    const list = addrs();
    const tsi = await tailscaleInfo();
    // 「你这台设备」：面板上那几行只说服务器自己，用户在手机/笔记本上开着 Tailscale 也照样看不懂，
    // 所以按这次请求的来源 IP 去对本机/局域网/peer 列表，回一句「你从哪台设备、在不在同一个 tailnet」。
    const ip = String(ipOf(req || {}) || '');
    const tPeers = (tsi && tsi.ok ? tsi.peers : []) || [];
    const selfTs = (tsi && tsi.ok ? (tsi.self || []) : []);
    const loop = !ip || ip === '127.0.0.1' || ip === '::1';
    const hitPeer = tPeers.find((p) => p.ip === ip);
    const selfHit = selfTs.indexOf(ip) >= 0;
    const lanHit = list.find((x) => x.ip === ip && !x.ts && !x.v6);
    const tsHit = list.find((x) => x.ip === ip && x.ts);
    const client = {
      ip: loop ? '127.0.0.1' : ip,
      kind: loop ? 'local' : (selfHit || tsHit ? 'computer' : (hitPeer ? 'tailscale' : (lanHit ? 'lan' : 'public'))),
      name: selfHit ? ((tsi && tsi.host) || '') : (hitPeer ? hitPeer.name : ''),
      online: selfHit ? true : (hitPeer ? !!hitPeer.online : !!lanHit),
    };
    return {
      ok: true,
      client,
      port: PORT,
      local: `http://127.0.0.1:${PORT}`,
      lan: list.filter((x) => !x.ts && !x.v6).map((x) => ({ ip: x.ip, url: urlOf(x.ip), iface: x.iface })),
      ts: list.filter((x) => x.ts).map((x) => ({ ip: x.ip, url: urlOf(x.ip), iface: x.iface })),
      v6: list.filter((x) => x.v6).map((x) => ({ ip: x.ip, url: urlOf(x.ip), iface: x.iface })),
      host: HOST,
      tailscale: tsi,
      discovery: DISC.status(),
      https: {
        on: isHttpsOn(),
        port: HTTPS_PORT,
        local: isHttpsOn() ? `https://127.0.0.1:${HTTPS_PORT}` : '',
        lan: isHttpsOn() ? list.filter((x) => !x.ts && !x.v6).map((x) => ({ ip: x.ip, url: `https://${x.ip}:${HTTPS_PORT}`, iface: x.iface })) : [],
      },
      tunnel: { ...(await tunnelInfo()), passSet: !!ACCESS.state().enabled },
    };
  },

  // 本机缓存/日志的占用、上限和清理（只动 data/cache 与 data/logs，不碰台账、密钥、115 文件）
  // 扫描是同步 IO（几千个文件 + 备份统计），一次要 1~3 秒，期间整个服务都被拖住；页面反复拉它时缓存 30 秒。
  'GET /api/storage': async (req) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    if (storageSnap && Date.now() - storageSnap.at < 30000) return storageSnap.data;
    const data = { ok: true, ...STORAGE.stats(), settings: STORAGE.settings(), ...backupPacket() };
    storageSnap = { at: Date.now(), data };
    return data;
  },
  'POST /api/storage': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    storageSnap = null; bpSnap = null;
    body = body || {};
    if (body.action === 'save') {
      try {
        const settings = STORAGE.saveSettings(body);
        try {
          const bits = [];
          if (body.logCapMB != null) bits.push('日志上限 ' + settings.logCapMB + ' MB');
          if (body.cacheCapMB != null) bits.push('本机缓存总上限 ' + settings.cacheCapMB + ' MB');
          if (body.subtitleCacheCapMB != null) bits.push('字幕缓存上限 ' + settings.subtitleCacheCapMB + ' MB');
          if (body.srtCacheCapMB != null) bits.push('SRT 缓存上限 ' + settings.srtCacheCapMB + ' MB');
          if (body.asrCapMB != null) bits.push('AI 识别缓存上限 ' + settings.asrCapMB + ' MB');
          if (body.subtitleDir != null) bits.push('字幕目录 ' + settings.subtitleDir);
          if (body.autoTrim != null) bits.push(settings.autoTrim ? '自动清理开' : '自动清理关');
          audit(ipOf(req), 'settings', bits.join(' · ') || '存储设置', actorOf(req));
        } catch (e) { /* 忽略 */ }
        return { ok: true, settings, ...STORAGE.stats(), ...backupPacket() };
      } catch (e) {
        return { ok: false, msg: '保存失败：' + e.message };
      }
    }
    if (body.action === 'clean') {
      const r = STORAGE.clean(body.target, !!body.dryRun);
      if (r.error) return { ok: false, msg: '不认识的清理目标' };
      return { ok: true, ...r, ...STORAGE.stats(), settings: STORAGE.settings(), ...backupPacket() };
    }
    if (body.action === 'backup') {
      const b = BACKUP.create();
      return { ok: true, backup: b, ...STORAGE.stats(), settings: STORAGE.settings(), ...backupPacket() };
    }
    return { ok: false, msg: '不支持的操作' };
  },
  'GET /api/backup': async (req) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return { ok: true, ...backupPacket() };
  },
  'POST /api/backup': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    body = body || {};
    if (body.action !== 'restore') return { ok: false, msg: '不支持的操作' };
    try {
      const r = BACKUP.restore(String(body.snapshot || ''));
      try { DAY.reload(); } catch (e) { /* 恢复成功但热加载失败时，刷新页面/重启后也会读盘 */ }
      return { ok: true, ...r, ...backupPacket() };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  },

  // 115 云备份：手动跑一次 / 保存开关 / 查状态
  'GET /api/backup/115': async (req) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return BACKUP115.status();
  },
  'POST /api/backup/115': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    body = body || {};
    if (body.action === 'save') {
      const st = BACKUP115.save(body);
      audit(ipOf(req), 'settings', (st.enabled ? '开启' : '关闭') + ' 115 云备份', actorOf(req));
      return { ok: true, status: st };
    }
    if (body.action === 'run') {
      const r = await BACKUP115.runNow({ notify: true, forceMail: true });
      audit(ipOf(req), 'settings', r.ok ? '手动执行 115 云备份成功' : '手动执行 115 云备份失败', actorOf(req));
      return r;
    }
    return { ok: false, msg: '不支持的操作' };
  },

  // 项目代码备份：只打程序+运行环境，代码有变化才上传
  'GET /api/backup/code': async (req) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return CODEBACKUP.status();
  },
  'POST /api/backup/code': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    body = body || {};
    if (body.action === 'save') {
      const st = CODEBACKUP.save(body);
      audit(ipOf(req), 'settings', (st.enabled ? '开启' : '关闭') + ' 项目代码备份（' + (st.includeSecrets ? '完整包' : '普通包，不含登录态') + '）', actorOf(req));
      return { ok: true, status: st };
    }
    if (body.action === 'run') {
      const r = await CODEBACKUP.runNow({ notify: true, forceMail: true, force: body.force !== false });
      audit(ipOf(req), 'settings', r.ok ? ('手动打包项目代码成功' + (r.skipped ? '（未变化）' : '')) : '手动打包项目代码失败', actorOf(req));
      return r;
    }
    return { ok: false, msg: '不支持的操作' };
  },

  // 运行守护：外部心跳、每日摘要、115/下载异常
  'GET /api/ops': async (req) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return OPS.status();
  },
  'POST /api/ops': async (req, u, body) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    body = body || {};
    if (body.action === 'save') {
      const st = OPS.save(body);
      audit(ipOf(req), 'settings', '保存运行守护设置', actorOf(req));
      return { ok: true, status: st };
    }
    if (body.action === 'test') {
      const r = await OPS.testMail();
      audit(ipOf(req), 'settings', r.ok ? '发送运行守护测试邮件' : '运行守护测试邮件失败', actorOf(req));
      return r;
    }
    if (body.action === 'daily') {
      const r = await OPS.dailySummary(true);
      audit(ipOf(req), 'settings', r.ok ? '手动发送每日运行摘要' : '每日运行摘要失败', actorOf(req));
      return r;
    }
    if (body.action === 'heartbeat') {
      const r = await OPS.heartbeatTick(true);
      return { ok: !!r.ok, ...r };
    }
    if (body.action === 'check115') {
      const r = await OPS.check115();
      return { ok: !!r.ok, ...r };
    }
    if (body.action === 'checkDownload') {
      const r = await OPS.checkDownloads();
      return { ok: true, ...r };
    }
    return { ok: false, msg: '不支持的操作' };
  },

  // 管理员统计面板：今天谁在看、看完没有、卡了几次、下载失败多少
  'GET /api/stats/dashboard': async (req) => {
    if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
    return STATS.summary({ ownerName: '超级管理员', req });
  },
  'POST /api/stats/stall': async (req, u, body) => {
    const me = currentUser(req);
    const uid = progressUid ? progressUid(req, me) : String((me && me.id) || 'local');
    const r = STATS.noteStall(uid, String((body && body.pc) || ''), String((body && body.name) || ''));
    return r;
  },

  // 设置/关闭访问密码（关着的时候只允许本机操作，防止局域网里有人给你上锁）
  'POST /api/access': async (req, u, body) => {
    if (!isLocal(req) && !isAdminReq(req)) {
      return { ok: false, msg: '只有管理员或本机能修改访问密码' };
    }
    if (!ACCESS.state().enabled && !isLocal(req)) {
      return { ok: false, msg: '只能在这台电脑上设置密码' };
    }
    if (body.disable) {
      const r = ACCESS.disable();
      if (!r.ok) return r;
      return { ok: true, enabled: false };
    }
    const r = ACCESS.setPass(body.password);
    if (!r.ok) return r;
    return { ok: true, enabled: true };
  },
  };
};
