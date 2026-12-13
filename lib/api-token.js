'use strict';
const fs = require('fs');
const crypto = require('crypto');
const PATHS = require('./paths');
const FILE = PATHS.p('config', 'api-token.txt');

function ensure() {
  const env = String(process.env.HUB115_API_TOKEN || '').trim();
  if (env) return env;
  try {
    const t = fs.readFileSync(FILE, 'utf8').trim();
    if (t.length >= 16) return t;
  } catch (e) { /* 首次生成 */ }
  const t = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(PATHS.DIRS.config, { recursive: true });
    fs.writeFileSync(FILE, t + '\n', 'utf8');
  } catch (e) { /* 写不了就用内存里的，重启会换 */ }
  return t;
}

function verify(req) {
  const want = ensure();
  const h = String((req && req.headers && (req.headers.authorization || req.headers['x-api-token'])) || '');
  const got = h.replace(/^Bearer\s+/i, '').trim();
  if (!got || got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch (e) { return false; }
}

function hint() {
  const t = ensure();
  return t.slice(0, 4) + '…' + t.slice(-4);
}

module.exports = { ensure, verify, hint, FILE };
