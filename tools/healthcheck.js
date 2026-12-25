'use strict';
// 可在任意时间重跑：node tools/healthcheck.js；带 --public 时用 HUB_PUBLIC_URL 检查公网入口
// 只读检查，不写台账、不删缓存、不改设置。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const BASE = process.env.HUB115_BASE || 'http://127.0.0.1:7788';

const results = [];
function ok(name, detail) { results.push({ ok: true, name, detail }); }
function bad(name, detail) { results.push({ ok: false, name, detail }); }
async function get(url, timeout = 8000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json, text };
}
async function getRetry(url, timeout = 30000, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await get(url, timeout); } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw last;
}

(async () => {
  try {
    const s = await get(BASE + '/api/status');
    s.status === 200 ? ok('服务状态', 'HTTP 200') : bad('服务状态', 'HTTP ' + s.status);
  } catch (e) { bad('服务状态', e.message); }

  try {
    const a = await get(BASE + '/api/auth/state');
    const noToken = a.json && Object.prototype.hasOwnProperty.call(a.json, 'token') === false && !/\"token\"\s*:/.test(a.text);
    noToken ? ok('鉴权状态不泄漏 token', '无 token 字段') : bad('鉴权状态不泄漏 token', '响应里出现了 token');
  } catch (e) { bad('鉴权状态不泄漏 token', e.message); }

  try {
    const st = await get(BASE + '/api/storage');
    if (st.json && st.json.ok && Number(st.json.totalBytes) > 0 && st.json.settings) {
      ok('存储接口', `本机占用 ${(st.json.totalBytes / 1048576).toFixed(1)} MB，海报上限 ${st.json.settings.cacheCapMB} MB`);
      const bk = st.json.backup || {};
      Number(bk.count) > 0 ? ok('台账快照', `${bk.count} 份，${(Number(bk.bytes) / 1048576).toFixed(2)} MB`) : bad('台账快照', '没有每日快照');
    } else bad('存储接口', st.status + ' ' + st.text.slice(0, 120));
  } catch (e) { bad('存储接口', e.message); }

  try {
    const lib = path.join(ROOT, 'data', 'db', 'library.json');
    const db = JSON.parse(fs.readFileSync(lib, 'utf8'));
    Array.isArray(db.items) ? ok('台账可解析', `${db.items.length} 条`) : bad('台账可解析', 'items 不是数组');
  } catch (e) { bad('台账可解析', e.message); }

  try {
    const dbDir = path.join(ROOT, 'data', 'db');
    const f = JSON.parse(fs.readFileSync(path.join(dbDir, 'favorites.json'), 'utf8'));
    const s = JSON.parse(fs.readFileSync(path.join(dbDir, 'subs.json'), 'utf8'));
    const u = JSON.parse(fs.readFileSync(path.join(dbDir, 'users.json'), 'utf8'));
    const fc = Array.isArray(f)
      ? f.length
      : (Array.isArray(f.items)
        ? f.items.length
        : Object.values(f.users || {}).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0));
    const sc = Array.isArray(s) ? s.length : (s.items || []).length;
    const uc = Array.isArray(u.users) ? u.users.length : 0;
    ok('收藏/追更/账号可解析', `收藏 ${fc} 条，追更 ${sc} 条，账号 ${uc} 个`);
  } catch (e) { bad('收藏/追更/账号可解析', e.message); }

  // HTTPS：有证书就得真能握手，别只看「端口写着开了」
  try {
    const tlsDir = path.join(ROOT, 'data', 'secrets', 'https');
    const cf = path.join(tlsDir, 'fullchain.pem');
    const kf = path.join(tlsDir, 'privkey.pem');
    if (!fs.existsSync(cf) || !fs.existsSync(kf)) {
      bad('HTTPS 端口', '没有证书（跑 tools/make-cert.ps1 生成，重启后生效）');
    } else {
      const hsPort = Number(process.env.HTTPS_PORT || 7789);
      const code = await new Promise((resolve, reject) => {
        const rq = require('https').get({ host: '127.0.0.1', port: hsPort, path: '/', rejectUnauthorized: false, timeout: 8000 }, (r) => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
        rq.on('timeout', () => rq.destroy(new Error('握手超时')));
        rq.on('error', reject);
      });
      code === 200 ? ok('HTTPS 端口', hsPort + ' 握手成功，自签证书可用') : bad('HTTPS 端口', '返回 ' + code);
    }
  } catch (e) { bad('HTTPS 端口', e.message); }

  // 自发现：要问正在跑的服务，不能在本进程里新起一个 UDP（那样永远显示没监听）
  try {
    const net = await get(BASE + '/api/net');
    const d = (net.json && net.json.discovery) || {};
    if (d.listening) ok('局域网自发现', 'UDP ' + d.port + ' 在监听，已回 ' + (d.probes || 0) + ' 次问询');
    else bad('局域网自发现', d.err || 'UDP 没绑上（端口可能被占用）');
  } catch (e) { bad('局域网自发现', e.message); }

  try {
    const dbDir = path.join(ROOT, 'data', 'db');
    const n = JSON.parse(fs.readFileSync(path.join(dbDir, 'notifications.json'), 'utf8'));
    const d = JSON.parse(fs.readFileSync(path.join(dbDir, 'daily.json'), 'utf8'));
    const t = JSON.parse(fs.readFileSync(path.join(dbDir, 'taste.json'), 'utf8'));
    ok('通知/每日设置可解析', `通知 ${Array.isArray(n) ? n.length : 0} 条，每日设置 ${d && d.settings ? '有' : '缺'}，偏好 ${t && t.terms ? '有' : '缺'}`);
  } catch (e) { bad('通知/每日设置可解析', e.message); }

  try {
    const cfgDir = path.join(ROOT, 'data', 'config');    const read = (name) => {
      const p = path.join(cfgDir, name);
      if (!fs.existsSync(p)) return null;
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    };
    const a = read('access.json') || {};
    const st = read('storage.json') || {};
    const m = read('mail.json') || {};
    const sc = read('scrape-settings.json') || {};
    const dv = read('dav.json') || {};
    ok('访问/缓存/邮件/刮削配置可解析', `访问密码 ${a.enabled ? '开' : '关'}，缓存上限 ${st.cacheCapMB || '默认'} MB，邮件 ${m.host ? '已配' : '未配'}，刮削 ${sc.on === false ? '关' : '开'}，WebDAV ${dv.password ? '已配' : '未配'}`);
  } catch (e) { bad('访问/缓存/邮件/刮削配置可解析', e.message); }

  try {
    const p = path.join(ROOT, 'data', 'db', 'trash-time.json');
    const tt = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
    ok('回收站时间台账可解析', `${Object.keys(tt || {}).length} 条`);
  } catch (e) { bad('回收站时间台账可解析', e.message); }

  try {
    const p = path.join(ROOT, 'data', 'secrets', '115-cookie.json');
    if (!fs.existsSync(p)) { ok('115 登录态', '未登录'); } else {
      const c = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
      c.uid ? ok('115 登录态', '已登录') : bad('115 登录态', 'Cookie 里没有 uid');
    }
  } catch (e) { bad('115 登录态', e.message); }

  try {
    const cache = path.join(ROOT, 'data', 'cache', 'posters');
    const n = fs.existsSync(cache) ? fs.readdirSync(cache).filter((x) => fs.statSync(path.join(cache, x)).isFile()).length : 0;
    n > 0 ? ok('海报缓存存在', `${n} 张`) : bad('海报缓存存在', '没有海报文件');
  } catch (e) { bad('海报缓存存在', e.message); }

  try {
    const c = await getRetry(`http://127.0.0.1:7788/console.html`, 15000, 3);
    const hasTitle = /影视库控制台/.test(c.text) && /立即备份/.test(c.text);
    c.status === 200 && hasTitle ? ok('网页控制台', `HTTP 200，${Math.round(c.text.length / 1024)} KB`) : bad('网页控制台', 'HTTP ' + c.status + ' 或内容不全');
    const l = await getRetry(`http://127.0.0.1:7788/api/logs?lines=5`, 15000, 3);
    const logsOk = l.json && l.json.server && Array.isArray(l.json.server.lines);
    logsOk ? ok('日志接口', `server ${l.json.server.lines.length} 行 / access ${(l.json.access || {}).lines ? l.json.access.lines.length : 0} 行`) : bad('日志接口', '返回不完整');
  } catch (e) { bad('网页控制台', e.message); }


  try {
    // 安全响应头：防嗅探 / 防嵌入 / 禁 referrer / CSP，缺一个都算问题
    const r = await fetch(BASE + '/index.html', { signal: AbortSignal.timeout(10000) });
    const h = r.headers;
    const need = ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'content-security-policy'];
    const miss = need.filter((k) => !h.get(k));
    miss.length ? bad('安全响应头', '缺 ' + miss.join(' / ')) : ok('安全响应头', 'nosniff + frame + referrer + CSP 都在');
  } catch (e) { bad('安全响应头', e.message); }

  try {
    // 破坏性接口权限：清单文件存在、且 server.js 真的套了这层判断
    const authz = path.join(ROOT, 'lib', 'authz.js');
    const srv = path.join(ROOT, 'server.js');
    const a = fs.existsSync(authz) ? fs.readFileSync(authz, 'utf8') : '';
    const s = fs.existsSync(srv) ? fs.readFileSync(srv, 'utf8') : '';
    const covered = ['/api/file/delete', '/api/file/purge', '/api/repack', '/api/clear-tasks'].every((p) => a.includes(p));
    const wired = /AUTHZ\s*\.\s*needsAdmin/.test(s);
    covered && wired ? ok('破坏性接口权限', '删片/彻底删除/打包/清队列 已只对管理员开放')
      : bad('破坏性接口权限', (covered ? '' : '清单缺项；') + (wired ? '' : 'server.js 没接上 AUTHZ.needsAdmin'));
  } catch (e) { bad('破坏性接口权限', e.message); }

  if (process.argv.includes('--public') && process.env.HUB_PUBLIC_URL) {    try {
      const p = await getRetry(process.env.HUB_PUBLIC_URL.replace(/\/+$/, '') + '/api/auth/state', 30000, 3);
      const noToken = p.json && !Object.prototype.hasOwnProperty.call(p.json, 'token') && !/\"token\"\s*:/.test(p.text);
      p.status === 200 && noToken ? ok('公网鉴权状态', 'HTTP 200 且无 token') : bad('公网鉴权状态', p.status + ' ' + p.text.slice(0, 120));
    } catch (e) { bad('公网鉴权状态', e.message); }
  }

  for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' — ' + r.detail);
  const fail = results.filter((r) => !r.ok).length;
  console.log(fail ? `\n${fail} 项失败` : '\n全部通过');
  process.exit(fail ? 1 : 0);
})();
