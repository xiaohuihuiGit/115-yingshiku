'use strict';
// 客户端来源识别：只有「连接真的来自本机」且没有可疑转发头时才算本机。
// 经本机反代（tailscale serve / cloudflared）进来时，真实来源由反代追加在 X-Forwarded-For 最右边；
// 最左边是客户端自己可以随便填的，绝不能采信。转发头声称 loopback 时用不可解析为内网的标记，
// 防止外部请求伪造 XFF: 127.0.0.1 蹭到本机免密管理员。

const LOOPBACK = new Set(['127.0.0.1', '::1']);
const FORWARDED_LOOPBACK = 'forwarded-loopback';
const IP_RE = /^[0-9a-fA-F:.]+$/;

function normIp(v) {
  return String(v == null ? '' : v).trim().replace(/^::ffff:/i, '');
}

function isLoopbackIp(ip) {
  return LOOPBACK.has(String(ip || ''));
}

function rawRemote(req) {
  return normIp(req && req.socket && req.socket.remoteAddress);
}

function forwardedIp(req) {
  const headers = (req && req.headers) || {};
  const cfRaw = headers['cf-connecting-ip'];
  if (cfRaw !== undefined && String(cfRaw).trim() !== '') {
    const cf = normIp(cfRaw);
    if (!IP_RE.test(cf)) return FORWARDED_LOOPBACK;
    return isLoopbackIp(cf) ? FORWARDED_LOOPBACK : cf;
  }
  const xffRaw = headers['x-forwarded-for'];
  if (xffRaw === undefined || String(xffRaw).trim() === '') return '';
  // 取最右一项（反代追加的真实来源），不取最左可伪造项；空项/畸形项按不可信处理
  const parts = String(xffRaw).split(',');
  const last = normIp(parts[parts.length - 1]);
  if (!last || !IP_RE.test(last)) return FORWARDED_LOOPBACK;
  return isLoopbackIp(last) ? FORWARDED_LOOPBACK : last;
}

function ipOf(req) {
  const raw = rawRemote(req);
  if (isLoopbackIp(raw) || raw === '') {
    const fwd = forwardedIp(req);
    if (fwd) return fwd;
  }
  return raw;
}

function isLocal(req) {
  // 没有 remoteAddress 的请求不能当本机；只有真实直连 loopback 且无转发头才是本机
  return isLoopbackIp(ipOf(req));
}

module.exports = { ipOf, isLocal, FORWARDED_LOOPBACK, isLoopbackIp };