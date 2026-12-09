'use strict';
// 账号系统：注册 → 管理员审批 → 登录。
// 密码 scrypt 加盐；会话用 HMAC 签名的 token（无状态，服务重启不掉线）。
const crypto = require('crypto');
const JF = require('./json-safe');

const FILE = require('./paths').p('db', 'users.json');
let DB = { secret: '', users: [] };
let BROKEN = false;

function valid(o) { return !!o && typeof o === 'object' && Array.isArray(o.users); }

function load() {
  try {
    const o = JF.read(FILE, valid);
    DB = { secret: (o && o.secret) || '', users: Array.isArray(o && o.users) ? o.users : [] };
  } catch (e) {
    BROKEN = true;
    DB = { secret: '', users: [] };
    console.log('[users] 账号文件损坏，已保留原文件并拒绝覆盖：' + e.message);
    return DB;
  }
  if (!DB.secret) { DB.secret = crypto.randomBytes(32).toString('hex'); save(); }
  return DB;
}
function save() {
  if (BROKEN) { console.log('[users] 数据损坏，拒绝覆盖'); return; }
  try {
    JF.write(FILE, DB, valid);
  } catch (e) {
    console.log('[users] 保存失败', e.message);
  }
}

const scrypt = (p, s) => crypto.scryptSync(String(p), String(s), 32).toString('hex');
const uid = () => 'u_' + crypto.randomBytes(6).toString('hex');

function hashPass(pass) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { algo: 'scrypt', salt, hash: scrypt(pass, salt) };
}

// 密码强度：至少 8 位，且同时有字母和数字
function passOk(p) {
  const s = String(p || '');
  if (s.length < 8) return '密码至少 8 位';
  if (!/[a-zA-Z]/.test(s) || !/\d/.test(s)) return '密码要同时包含字母和数字';
  return '';
}
function phoneOk(p) {
  const s = String(p || '').replace(/\s|-/g, '');
  if (!/^1[3-9]\d{9}$/.test(s)) return '手机号格式不对（11 位，1 开头）';
  return '';
}

function all() { return DB.users.slice(); }
function findById(id) { return DB.users.find((u) => u.id === id) || null; }
function findByPhone(phone) {
  const p = String(phone || '').replace(/\s|-/g, '');
  return DB.users.find((u) => u.phone === p) || null;
}
function displayName(u) { return String((u && (u.nickname || u.name)) || ''); }
// 「装 Tailscale 看外网」的提示等级：0 没提示过 / 1 提示过（只关掉）/ 2 以后别再提示
function tsHintOf(u) { return Math.max(0, Math.min(2, Number(u && u.tsHint) || 0)); }
function setTsHint(id, level) {
  const u = findById(id);
  if (!u) return { ok: false, msg: '没有这个账号' };
  u.tsHint = level === 2 ? 2 : 1;
  u.tsHintAt = Date.now();
  save();
  return { ok: true, tsHint: u.tsHint };
}
function publicOf(u) {
  if (!u) return null;
  return {
    id: u.id, name: displayName(u), realName: u.name || '', nickname: u.nickname || '',
    avatar: u.avatar || '', note: u.note || '', phone: u.phone,
    role: u.role, status: u.status, createdAt: u.createdAt || 0,
    approvedAt: u.approvedAt || 0, lastLogin: u.lastLogin || 0, ip: u.ip || '',
  };
}

// 昵称和头像只影响展示，不动登录用的手机号、密码和真实姓名
function updateProfile(id, patch = {}) {
  const u = findById(id);
  if (!u) return { ok: false, msg: '没有这个账号' };
  if (patch.nickname !== undefined) {
    const n = String(patch.nickname || '').trim();
    if (n.length > 20) return { ok: false, msg: '昵称最多 20 个字' };
    u.nickname = n;
  }
  if (patch.avatar !== undefined) {
    const a = String(patch.avatar || '');
    // 只收前端裁好的小图；拒绝外链和超大 base64，避免 users.json 被撑爆
    if (a && !/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(a)) return { ok: false, msg: '头像格式不对' };
    if (a.length > 220000) return { ok: false, msg: '头像太大了，重新选一张小图' };
    u.avatar = a;
  }
  save();
  return { ok: true, user: publicOf(u) };
}

// 注册：一律 pending，等管理员审批
function register({ name, note, phone, password }) {
  const n = String(name || '').trim();
  if (n.length < 2) return { ok: false, msg: '请填写你是谁（至少 2 个字，方便我认人）' };
  if (n.length > 20) return { ok: false, msg: '称呼太长了' };
  const pe = phoneOk(phone);
  if (pe) return { ok: false, msg: pe };
  const p = String(phone).replace(/\s|-/g, '');
  if (findByPhone(p)) return { ok: false, msg: '这个手机号已经注册过了' };
  const we = passOk(password);
  if (we) return { ok: false, msg: we };
  const u = {
    id: uid(), name: n, note: String(note || '').trim().slice(0, 60), phone: p,
    ...hashPass(password), role: 'member', status: 'pending',
    createdAt: Date.now(), approvedAt: 0, lastLogin: 0, ip: '',
  };
  DB.users.push(u);
  save();
  return { ok: true, user: publicOf(u) };
}

function approve(id) {
  const u = findById(id);
  if (!u) return { ok: false, msg: '没有这个账号' };
  u.status = 'active'; u.approvedAt = Date.now();
  save();
  return { ok: true, user: publicOf(u) };
}
function reject(id) {
  const u = findById(id);
  if (!u) return { ok: false, msg: '没有这个账号' };
  if (u.role === 'admin') return { ok: false, msg: '管理员账号不能删除' };
  DB.users = DB.users.filter((x) => x.id !== id);
  save();
  return { ok: true };
}
function setStatus(id, status) {
  const u = findById(id);
  if (!u) return { ok: false, msg: '没有这个账号' };
  if (u.role === 'admin' && status !== 'active') return { ok: false, msg: '管理员不能被停用' };
  u.status = status;
  save();
  return { ok: true, user: publicOf(u) };
}
function setRole(id, role) {
  const u = findById(id);
  if (!u) return { ok: false, msg: '没有这个账号' };
  u.role = role === 'admin' ? 'admin' : 'member';
  save();
  return { ok: true, user: publicOf(u) };
}
function resetPass(id, password) {
  const u = findById(id);
  if (!u) return { ok: false, msg: '没有这个账号' };
  const e = passOk(password);
  if (e) return { ok: false, msg: e };
  Object.assign(u, hashPass(password));
  // 只让这个账号的旧会话失效：token 里混入该账号自己的会话代数，
  // 不改全局 secret，不会把其他账号一起踢下线。
  u.sessionEpoch = (Number(u.sessionEpoch) || 0) + 1;
  save();
  return { ok: true, msg: '密码已重置，这个账号之前登录的设备都要重新登录' };
}

// 校验登录：手机号 + 密码
function verify(phone, password) {
  const u = findByPhone(phone);
  if (!u) return { ok: false, msg: '手机号或密码不对' };
  if (u.status === 'pending') return { ok: false, msg: '账号还在等管理员审批，通过后才能登录' };
  if (u.status === 'blocked') return { ok: false, msg: '这个账号已被停用' };
  const algo = u.algo || 'scrypt';
  const h = algo === 'scrypt' ? scrypt(password, u.salt) : '';
  const ok = h && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(u.hash));
  if (!ok) return { ok: false, msg: '手机号或密码不对' };
  u.lastLogin = Date.now();
  save();
  return { ok: true, user: u };
}

// 无状态会话 token：uid.exp.hmac
// 换会话密钥：所有账号的登录 token 立刻失效（用户要求「让所有设备重新登录」时用）
function rotateSecret() {
  DB.secret = crypto.randomBytes(32).toString('hex');
  save();
  return true;
}

function issue(u, days = 30) {
  const exp = Date.now() + days * 86400 * 1000;
  const body = u.id + '.' + exp;
  const epoch = Number(u.sessionEpoch) || 0;
  // 老账号 epoch=0 时仍用老签名，升级后现有登录不会被一次性全踢；
  // 重置过密码的账号 epoch>0，旧 token 的签名对不上，自动失效。
  const signed = epoch ? body + '.' + epoch : body;
  const sig = crypto.createHmac('sha256', DB.secret).update(signed).digest('base64url');
  return body + '.' + sig;
}
function verifyToken(token) {
  const t = String(token || '');
  const parts = t.split('.');
  if (parts.length !== 3) return null;
  const [id, exp, sig] = parts;
  if (Number(exp) < Date.now()) return null;
  const u = findById(id);
  if (!u || u.status !== 'active') return null;
  const body = id + '.' + exp;
  const epoch = Number(u.sessionEpoch) || 0;
  const signed = epoch ? body + '.' + epoch : body;
  const want = crypto.createHmac('sha256', DB.secret).update(signed).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return u;
}

// 首次使用：把原来的「访问密码」升级成一个管理员账号（手机号用 admin 占位）
function ensureAdmin(legacyCheck) {
  if (DB.users.some((u) => u.role === 'admin')) return null;
  if (typeof legacyCheck !== 'function') return null;
  const u = {
    id: uid(), name: '管理员', note: '由原访问密码升级', phone: 'admin',
    ...hashPass(crypto.randomBytes(9).toString('hex')),
    role: 'admin', status: 'active', createdAt: Date.now(), approvedAt: Date.now(),
    lastLogin: 0, ip: '', legacy: true,
  };
  DB.users.unshift(u);
  save();
  return publicOf(u);
}

const pendingCount = () => DB.users.filter((u) => u.status === 'pending').length;

module.exports = {
  load, all, findById, findByPhone, publicOf, displayName, register, approve, reject,
  setStatus, setRole, resetPass, verify, issue, verifyToken, ensureAdmin, rotateSecret,
  pendingCount, passOk, phoneOk, updateProfile, tsHintOf, setTsHint,
};
