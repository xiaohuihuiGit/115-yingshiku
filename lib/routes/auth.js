'use strict';
const PLAYERLOG = require('../player-log');
/*
 * 账号系统 —— 站点密码 / 注册审批 / 登录态 / 管理员审批 / 安全踢下线
 *
 * 按系统拆路由的第二个样板（第一个是 lib/routes/maint.js 的设置页系统）。
 * 约定与 maint.js 一致：
 *   1. 工厂函数收 ctx（依赖显式传入），不 require server.js；
 *   2. 键名与原 server.js 完全一致；
 *   3. 只搬家，不改逻辑；搬完 node --check + 逐接口冒烟对比返回字段。
 */
module.exports = function authRoutes(ctx) {
  const {
    ACCESS, USERS, MAIL, SEC, tokenOf,
    audit, auditTail, auditRead, actorOf, readSystemLogs,
    ipOf, currentUser, authed, isLocal, ipScope, isHttps,
    ALLOW_PUBLIC, isAdminReq, isOwnerReq,
    regTooMany, bumpReg, tooMany, bumpFail, clearFail,
    deviceOf, GEO, ownerOf, saveOwnerProfile, getSettings,
  } = ctx;

  // 安全哨兵只拿展示用的来源信息，不参与鉴权。
  const secMeta = (req) => {
    const ip = ipOf(req);
    return {
      ip,
      scope: ipScope(ip),
      device: deviceOf(req),
      geo: (GEO && GEO.cached && GEO.cached(ip)) || '',
    };
  };
  const callSec = (name, ...args) => {
    try { if (SEC && typeof SEC[name] === 'function') return SEC[name](...args); } catch (e) { /* 安全告警不能影响登录本身 */ }
    return null;
  };
  // 注册总开关默认关闭；读不到设置也按关闭处理，避免配置坏掉时把申请入口敞开。
  const registrationOpen = () => {
    try {
      const s = typeof getSettings === 'function' ? getSettings() : null;
      return !!(s && s.registrationOpen === true);
    } catch (e) { return false; }
  };

  return {
    'GET /api/auth/state': async (req, u, body, res) => {
      const ip = ipOf(req);
      const me = currentUser(req);
      const st = ACCESS.state();
      // cookie 被手机浏览器清掉时，用前端存着的签名令牌把 cookie 续回去
      // （同一个令牌，不新建会话；鉴权失败不会走到这里）
      try {
        const tk = tokenOf ? tokenOf(req) : '';
        const okTok = !!tk && (!!me || (st.enabled && tk === st.token));
        if (res && okTok) {
          const sec = isHttps(req) ? '; Secure' : '';
          const ss = isHttps(req) ? 'SameSite=None' : 'SameSite=Lax';
          res.setHeader('Set-Cookie', 'hub_session=' + tk + '; Path=/; HttpOnly; ' + ss + '; Max-Age=2592000' + sec);
        }
      } catch (e) { /* 续 cookie 失败不影响接口本身 */ }
      return {
        ok: true, enabled: !!st.enabled, algo: st.algo, authed: authed(req), local: isLocal(req),
        ip, scope: ipScope(ip), https: isHttps(req), publicBlocked: !ALLOW_PUBLIC,
        user: me ? USERS.publicOf(me) : null,
        // 装 Tailscale 的引导：0 没提示过 / 1 提示过但没选「不再提醒」/ 2 别再提示
        // 没有账号记录（本机免密、老访问密码）一律当 2，不打扰管理员
        tsHint: me ? USERS.tsHintOf(me) : 2,
        admin: isAdminReq(req),
        owner: isOwnerReq ? isOwnerReq(req) : false,
        pending: isOwnerReq ? (isOwnerReq(req) ? USERS.pendingCount() : 0) : 0,
        registration: { open: registrationOpen(), needApprove: true },
      };
    },

    // 账号日志：管理员可看；按 uid 过滤，不传就全部账号。系统日志不在这里。
    'GET /api/logs/account': async (req, u) => {
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const uid = String(u.searchParams.get('uid') || '');
      const limit = Math.max(20, Math.min(300, Number(u.searchParams.get('limit')) || 160));
      const items = auditRead(uid, limit);
      // 旧日志没存归属地：打开日志页时补解析一次，结果会缓存，不重复查
      if (GEO && GEO.enrichRows) await GEO.enrichRows(items);
      return { ok: true, items };
    },

    // 系统运行日志：只有超级管理员能看，普通管理员看不到。
    'GET /api/logs/system': async (req, u) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能看系统日志' };
      const lines = Math.max(20, Math.min(500, Number(u.searchParams.get('lines')) || 120));
      return { ok: true, groups: readSystemLogs(lines) };
    },

    // 播放器日志：爆米花 / Infuse 调了哪部片、成没成，只有超级管理员能看
    'GET /api/logs/player': async (req, u) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能看播放器日志' };
      const lines = Math.max(20, Math.min(500, Number(u.searchParams.get('lines')) || 160));
      return { ok: true, ...PLAYERLOG.read(lines) };
    },

    // 注册：进来一律 pending，管理员审批后才能登录
    'POST /api/register': async (req, u, body) => {
      const ip = ipOf(req);
      if (!registrationOpen()) return { ok: false, msg: '新用户注册已暂停，请联系管理员' };
      if (regTooMany(ip)) {
        callSec('noteRegisterBlocked', secMeta(req));
        audit(ip, 'register:block', '注册请求过于频繁', { device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
        return { ok: false, msg: '注册太频繁了，过一会儿再试' };
      }
      const r = USERS.register(body || {});
      if (!r.ok) return r;
      bumpReg(ip);
      if (GEO) await GEO.lookup(ip).catch(() => {});
      audit(ip, 'register', r.user.name + ' / ' + r.user.phone, { ...r.user, device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
      // 发信提醒管理员（没配邮箱就只在站内提示，不影响注册）
      if (MAIL.ready()) {
        const txt = [
          '有人申请使用你的 115 影视库助手：',
          '',
          '称呼：' + r.user.name,
          '手机号：' + r.user.phone,
          '备注：' + (r.user.note || '（没填）'),
          '时间：' + new Date(r.user.createdAt).toLocaleString('zh-CN'),
          '来源 IP：' + ip,
          '',
          '通过 / 拒绝：打开网站 → 设置 → 账号管理',
        ].join('\n');
        MAIL.send({ subject: '【115 影视库】新注册待审批：' + r.user.name, text: txt })
          .catch((e) => console.log('[mail] 发送失败:', e.message));
      } else {
        console.log('[注册] 待审批：', r.user.name, r.user.phone, '（未配置发信邮箱，只在站内提醒）');
      }
      return { ok: true, needApprove: true, msg: '已提交，等管理员通过后就能登录' };
    },

    // 记住「装 Tailscale」这条提示处理到哪一步：1 只关掉（下次登录还会提） / 2 不再提醒
    'POST /api/auth/ts-hint': async (req, u, body) => {
      const me = currentUser(req);
      if (!me) return { ok: true, tsHint: 2, msg: '本机免密不用记' };
      const lv = Number(body && body.level) === 2 ? 2 : 1;
      const r = USERS.setTsHint(me.id, lv);
      return r;
    },

    'GET /api/auth/me': async (req) => {
      const me = currentUser(req);
      if (me) {
        const pub = USERS.publicOf(me);
        return { ok: true, user: { ...pub, role: isOwnerReq(req) ? 'owner' : pub.role }, admin: isAdminReq(req) };
      }
      // 本机免密没有注册用户记录，按超级管理员展示；
      // 访问密码降级后只算普通管理员，/api/auth/me 要显示管理员而不是游客
      const ownReq = !!(isOwnerReq && isOwnerReq(req));
      if (!ownReq) {
        if (isAdminReq && isAdminReq(req)) {
          return {
            ok: true,
            user: { name: '访问密码管理员', nickname: '', avatar: '', role: 'admin', access: true },
            admin: true,
          };
        }
        // 带了失效/被封禁账号的旧 token：不能把 owner 的昵称头像显示成当前用户
        return {
          ok: true,
          user: { name: '游客', nickname: '', avatar: '', role: 'guest' },
          admin: false,
        };
      }
      const o = ownerOf ? ownerOf() : { name: '超级管理员', avatar: '' };
      return {
        ok: true,
        user: { name: o.name || '超级管理员', nickname: '', avatar: o.avatar || '', role: 'owner' },
        admin: isAdminReq(req),
      };
    },

    // 当前账号的昵称 / 头像。只改自己的展示资料，不动手机号、密码和权限。
    'POST /api/auth/profile': async (req, u, body) => {
      const me = currentUser(req);
      const nick = body && (body.nickname !== undefined ? body.nickname : body.name);
      const avatar = body && body.avatar;
      if (me) {
        const r = USERS.updateProfile(me.id, { nickname: nick, avatar });
        if (!r.ok) return r;
        // 管理员账号同时更新 owner.json，观看记录、订阅归属等显示才会一致
        if (isOwnerReq(req) && saveOwnerProfile) {
          try { saveOwnerProfile({ name: r.user.name, avatar: r.user.avatar }); } catch (e) { /* 账号资料已保存，owner.json 失败不拦 */ }
        }
        try { audit(ipOf(req), 'profile', '更新昵称/头像', actorOf(req)); } catch (e) { /* 忽略 */ }
        return isOwnerReq(req) ? { ...r, user: { ...r.user, role: 'owner' } } : r;
      }
      if (!isOwnerReq(req)) return { ok: false, msg: '请先登录账号' };
      try {
        // 本机免密 / 老访问密码没有 me，但管理员其实有注册账号：两边同步，电脑和手机看到的才是同一个人
        const o0 = ownerOf ? ownerOf() : { uid: '' };
        let saved = null;
        if (o0.uid && USERS.findById(o0.uid)) {
          const r = USERS.updateProfile(o0.uid, { nickname: nick, avatar });
          if (!r.ok) return r;
          saved = r.user;
        }
        const o = saveOwnerProfile({
          name: saved ? saved.name : nick,
          avatar: saved ? saved.avatar : avatar,
        });
        try { audit(ipOf(req), 'profile', '更新管理员昵称/头像', actorOf(req)); } catch (e) { /* 忽略 */ }
        return {
          ok: true,
          user: {
            name: o.name, nickname: saved ? saved.nickname || '' : '', avatar: o.avatar || '',
            role: 'owner',
          },
        };
      } catch (e) {
        return { ok: false, msg: e.message || '保存失败' };
      }
    },

    'POST /api/auth/login': async (req, u, body, res) => {
      const ip = ipOf(req);
      if (tooMany(ip)) {
        callSec('noteLoginBlocked', secMeta(req));
        audit(ip, 'login:block', '登录尝试过于频繁', { device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
        return { ok: false, msg: '试太多次了，10 分钟后再试' };
      }
      const phone = String((body && body.phone) || '').trim();
      const pass = String((body && body.password) || '');
      const sec = isHttps(req) ? '; Secure' : '';
      // 豆包等 App 内置浏览器可能把站点当第三方 WebView，Lax cookie 会被丢掉；
      // HTTPS 下用 None + Secure，内嵌浏览器才肯把登录态存下来。
      const ss = isHttps(req) ? 'SameSite=None' : 'SameSite=Lax';

      // 普通账号：手机号 + 密码
      if (phone && phone !== 'admin') {
        const r = USERS.verify(phone, pass);
        if (!r.ok) {
          bumpFail(ip);
          callSec('noteLoginFail', secMeta(req));
          audit(ip, 'login:fail', '账号或密码不对', { device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
          await new Promise((x) => setTimeout(x, 350));
          return r;
        }
        clearFail(ip);
        callSec('loginSuccess', secMeta(req));
        const token = USERS.issue(r.user);
        res.setHeader('Set-Cookie', 'hub_session=' + token + '; Path=/; HttpOnly; ' + ss + '; Max-Age=2592000' + sec);
        if (GEO) await GEO.lookup(ip).catch(() => {});
        audit(ip, 'login', '登录成功', { ...r.user, device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
        return { ok: true, user: USERS.publicOf(r.user), token };
      }

      // 管理员：手机号留空或填 admin，用原来的「访问密码」
      if (ACCESS.check(pass)) {
        clearFail(ip);
        callSec('loginSuccess', secMeta(req));
        const st = ACCESS.state();
        const token = st.token;
        res.setHeader('Set-Cookie', 'hub_session=' + token + '; Path=/; HttpOnly; ' + ss + '; Max-Age=31536000' + sec);
        if (GEO) await GEO.lookup(ip).catch(() => {});
        audit(ip, 'login:admin', '访问密码登录', { uid: 'access', name: '访问密码', role: 'admin', device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
        return { ok: true, admin: true, token };
      }
      // 手机号留空/填 admin 时，逐个管理员试；只取第一个会让多管理员里的第二个永远登不上。
      const admins = USERS.all().filter((x) => x.role === 'admin' && x.phone !== 'admin');
      for (const uu of admins) {
        const r2 = USERS.verify(uu.phone, pass);
        if (r2.ok) {
          clearFail(ip);
          callSec('loginSuccess', secMeta(req));
          const token = USERS.issue(r2.user);
          res.setHeader('Set-Cookie', 'hub_session=' + token + '; Path=/; HttpOnly; ' + ss + '; Max-Age=2592000' + sec);
          if (GEO) await GEO.lookup(ip).catch(() => {});
          audit(ip, 'login:admin', uu.name, { ...r2.user, device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
          return { ok: true, user: USERS.publicOf(r2.user), admin: true, token };
        }
      }
      bumpFail(ip);
      callSec('noteLoginFail', secMeta(req));
      audit(ip, 'login:fail', '账号或密码不对', { device: deviceOf(req), geo: GEO ? GEO.cached(ip) : '' });
      await new Promise((r) => setTimeout(r, 350));
      return { ok: false, msg: '账号或密码不对' };
    },

    'GET /api/admin/users': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能管理账号' };
      return {
        ok: true, items: USERS.all().map(USERS.publicOf), pending: USERS.pendingCount(),
        ownerUid: ownerOf ? String(ownerOf().uid || '') : '',
        registration: { open: registrationOpen(), needApprove: true },
      };
    },

    'POST /api/admin/user': async (req, u, body) => {
      // 审批、停用、改角色、重置密码、直接建号，全部只归超级管理员。
      // 普通管理员连入口都不显示，后端也必须在这里再拦一次，不能靠外层路由兜底。
      if (!isOwnerReq(req)) return { ok: false, msg: '这个操作只有超级管理员能做（你现在登录的是普通管理员）' };
      if (!isAdminReq(req)) return { ok: false, msg: '需要管理员权限' };
      const act = String((body && body.act) || '');
      const id = String((body && body.id) || '');
      const ip = ipOf(req);
      let r;
      if (act === 'approve') r = USERS.approve(id);
      else if (act === 'reject') r = USERS.reject(id);
      else if (act === 'block') r = USERS.setStatus(id, 'blocked');
      else if (act === 'unblock') r = USERS.setStatus(id, 'active');
      else if (act === 'admin') r = USERS.setRole(id, 'admin');
      else if (act === 'member') {
        const oid = ownerOf ? String(ownerOf().uid || '') : '';
        if (oid && id === oid) return { ok: false, msg: '不能取消超级管理员自己的管理员权限' };
        r = USERS.setRole(id, 'member');
      }
      else if (act === 'reset') r = USERS.resetPass(id, body && body.password);
      else if (act === 'create') {
        // 管理员直接建一个可用账号（不用等「申请 → 审批」那一圈）
        const c = USERS.register({
          name: body && body.name, phone: body && body.phone,
          password: body && body.password, note: '管理员创建',
        });
        if (!c.ok) return c;
        const nid = c.user.id;
        USERS.approve(nid);
        if (body && body.role === 'admin') USERS.setRole(nid, 'admin');
        audit(ip, 'admin:create', nid + ' ' + (body && body.name), actorOf(req));
        return { ok: true, user: USERS.publicOf(USERS.findById(nid)) };
      }
      else return { ok: false, msg: '不支持的操作' };
      if (r.ok) audit(ip, 'admin:' + act, id, actorOf(req));
      return r;
    },

    'POST /api/auth/logout': async (req, u, body, res) => {
      try { audit(ipOf(req), 'logout', '退出登录', actorOf(req)); } catch (e) { /* 忽略 */ }
      res.setHeader('Set-Cookie', 'hub_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      return { ok: true };
    },

    // ---------- 安全：谁能进、一键踢掉所有设备 ----------
    'GET /api/security/state': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能看安全设置' };
      const st = ACCESS.state();
      const users = USERS.all();
      return {
        ok: true,
        local: isLocal(req),
        admin: isAdminReq(req),
        https: isHttps(req),
        passEnabled: !!st.enabled,
        passAlgo: st.algo || '',
        users: users.length,
        activeUsers: users.filter((u) => u.status === 'active').length,
        pending: users.filter((u) => u.status === 'pending').length,
        // 旧密码是几位、多久以前设的（老版本允许 4 位，这里提醒一下）
        weakPass: st.enabled && st.algo === 'sha256',
        log: auditTail(12),
        alert: SEC && SEC.settings ? SEC.settings() : null,
      };
    },

    // 安全告警总开关：只让超级管理员改
    'POST /api/security/alert': async (req, u, body) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能操作' };
      if (!SEC || !SEC.save) return { ok: false, msg: '安全告警模块没加载' };
      const enabled = !!(body && body.enabled);
      const alert = SEC.save({ enabled });
      audit(ipOf(req), 'security', enabled ? '开启安全告警邮件' : '关闭安全告警邮件', actorOf(req));
      return { ok: true, msg: enabled ? '安全告警已开启' : '安全告警已关闭', alert };
    },

    // 发一封测试告警邮件：确认收件箱真能收到，不只依赖“已保存”
    'POST /api/security/alert/test': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能操作' };
      if (!SEC || !SEC.testMail) return { ok: false, msg: '安全告警模块没加载' };
      const r = await SEC.testMail(secMeta(req));
      audit(ipOf(req), 'security', r.ok ? '发送安全告警测试邮件' : '安全告警测试邮件失败', actorOf(req));
      return r;
    },

    // 让所有设备重新登录：换访问令牌 + 换账号会话密钥
    'POST /api/security/kick': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能操作' };
      const had = ACCESS.state().enabled;
      if (had) ACCESS.rotate();
      USERS.rotateSecret();
      audit(ipOf(req), 'security', '强制所有设备重新登录', actorOf(req));
      return { ok: true, rotatedPass: had, users: USERS.all().length };
    },

    // 关掉访问密码，之后非本机只能用账号登录
    'POST /api/security/disable-pass': async (req) => {
      if (!isOwnerReq(req)) return { ok: false, msg: '只有超级管理员能操作' };
      // 关掉公用密码后，远程只靠账号登录。必须确认至少有一个「能管理」的账号，
      // 否则唯一活账号是普通成员，管理员自己从手机/外网就再也进不来了。
      if (!USERS.all().some((u) => u.status === 'active' && u.role === 'admin')) {
        return { ok: false, msg: '还没有可用的管理员账号，先建一个管理员账号再关密码，否则手机和外网就进不来了' };
      }
      ACCESS.disable();
      USERS.rotateSecret();
      audit(ipOf(req), 'security', '关闭访问密码，改为账号登录', actorOf(req));
      return { ok: true };
    },
  };
};
