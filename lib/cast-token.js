'use strict';
/*
 * 投屏短时令牌：电视不能带登录态，只能凭 URL 里的令牌拉流。
 * 令牌绑定「影片 pc + 具体 URL」的哈希，不能拿 A 片的令牌去拉 B 片；
 * 服务端只认令牌里的 pc，不认客户端另传的 pc。
 */
const crypto = require('crypto');
const TTL = 6 * 60 * 60 * 1000;
const SECRET = crypto.randomBytes(32);

function hashUrl(url) {
  return crypto.createHash('sha1').update(String(url || '')).digest('hex').slice(0, 16);
}

function sign(pc, url, now) {
  const exp = Math.floor(Number(now || Date.now()) + TTL);
  const body = Buffer.from(String(pc || '') + '|' + exp + '|' + hashUrl(url), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}

function verify(token, url, now) {
  const s = String(token || '');
  const cut = s.lastIndexOf('.');
  if (cut <= 0) return null;
  const body = s.slice(0, cut);
  const sig = s.slice(cut + 1);
  const want = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig.length !== want.length) return null;
  let same = false;
  try { same = crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)); } catch (e) { return null; }
  if (!same) return null;

  let payload;
  try { payload = Buffer.from(body, 'base64url').toString('utf8'); } catch (e) { return null; }
  const parts = payload.split('|');
  if (parts.length !== 3) return null;
  const pc = parts[0];
  const exp = Number(parts[1]);
  const urlHash = parts[2];
  if (!pc || !Number.isFinite(exp) || !urlHash) return null;
  if (Number(now || Date.now()) > exp) return null;
  if (url !== undefined && hashUrl(url) !== urlHash) return null;
  return { pc, exp, urlHash };
}

module.exports = { sign, verify, hashUrl, TTL };
