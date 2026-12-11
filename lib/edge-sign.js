'use strict';
// 边缘 Worker 播放地址签名。
//
// Worker 手里有 115 Cookie，不能再让「拿到地址的人」直接调用。这里只签
// 真正需要的参数，q / _ 这类播放器附加参数不进签名，避免切画质时失效：
//   /d.m3u8  -> pc
//   /v.m3u8  -> pc + audio（audio 可选，115 音轨下标）
//   /l.m3u8  -> pc + u（115 子列表地址）
//   /s       -> u（115 分片地址）
//
// 签名串固定为：path + "\n" + k=v（按 SIGN_KEYS 里的固定顺序，值保持 URLSearchParams 解码后的原文）。
// Worker 端用同样的规则和 HMAC-SHA256 校验，详见 edge/worker.js。
const crypto = require('crypto');

const DEFAULT_TTL = 2 * 60 * 60;      // 主列表默认 2 小时
const MAX_TTL = 12 * 60 * 60;         // Worker 端最多认 12 小时

const SIGN_KEYS = {
  '/d.m3u8': ['pc'],
  '/v.m3u8': ['pc', 'audio'],
  '/l.m3u8': ['pc', 'u'],
  '/s': ['u'],
};

function canonical(pathname, params) {
  const keys = SIGN_KEYS[pathname] || [];
  return [String(pathname)]
    .concat(keys.filter((k) => params[k] != null && params[k] !== '').map((k) => k + '=' + String(params[k])))
    .join('\n');
}

function signParams(pathname, params, secret, ttlSec, nowSec) {
  const key = String(secret || '');
  if (!key) throw new Error('missing edge key');
  const ttl = Math.max(1, Math.min(MAX_TTL, Number(ttlSec) || DEFAULT_TTL));
  const now = Math.floor(Number(nowSec) || Date.now() / 1000);
  const e = String(now + ttl);
  const p = { ...(params || {}), e };
  const sig = crypto.createHmac('sha256', key).update(canonical(pathname, p), 'utf8').digest('base64url');
  return { e, sig, canonical: canonical(pathname, p) };
}

function signUrl(base, pathname, params, secret, ttlSec, nowSec) {
  const b = String(base || '').replace(/\/+$/, '');
  if (!b) return '';
  const { e, sig } = signParams(pathname, params, secret, ttlSec, nowSec);
  const q = new URLSearchParams();
  Object.keys(params || {}).forEach((k) => {
    if (params[k] != null && params[k] !== '') q.set(k, String(params[k]));
  });
  q.set('e', e);
  q.set('sig', sig);
  return b + pathname + '?' + q.toString();
}

function verify(pathname, params, secret, nowSec) {
  const key = String(secret || '');
  const sig = String((params && params.sig) || '');
  const e = Number((params && params.e) || 0);
  const now = Math.floor(Number(nowSec) || Date.now() / 1000);
  if (!key || !sig || !Number.isInteger(e) || e < now || e > now + MAX_TTL) return false;
  const want = crypto.createHmac('sha256', key).update(canonical(pathname, params), 'utf8').digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { DEFAULT_TTL, MAX_TTL, SIGN_KEYS, canonical, signParams, signUrl, verify };
